import { Router, type Request, type Response, type NextFunction } from 'express';
import multer from 'multer';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  computeFileSha256,
  createStudioRule,
  getNeedsYouItem,
  getProject,
  getProjectWithStages,
  getSettings,
  getStage,
  getUploadedFile,
  hasRunningTurnInConversation,
  listAgents,
  listConversationTurnEvents,
  listMetaProposals,
  listNeedsYouItems,
  listProjectTemplates,
  listProjects,
  listStages,
  listStudioRules,
  makeId,
  recordUploadedFile,
  redeemPairingCode,
  UPLOADS_DIR,
  updateProject,
  updateStage,
  verifyApiKey,
} from '../db/index.js';
import {
  approveMetaProposal,
  buildStudioDigest,
  buildUsageAnalytics,
  cancelChatTurn,
  createProjectFromTemplate,
  dismissMetaProposal,
  handleNeedsYouAnswer,
  intakeProject,
  setProjectPriority,
  startChatTurn,
  startProjectPipeline,
} from '../services/orchestrator.js';
import { eventBus } from '../services/event-bus.js';
import { mirrorRelayRulesToSkillsRepo } from '../services/github-sync.js';
import type { NeedsYouItem, ProjectAttachment } from '../../shared/types.js';

export const yuehRouter = Router();

const MAX_FILE_BYTES = 25 * 1024 * 1024;

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, UPLOADS_DIR),
    filename: (_req, file, cb) => {
      const safe = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
      cb(null, `${Date.now()}_${safe}`);
    },
  }),
  limits: { fileSize: MAX_FILE_BYTES },
});

function extractBearer(req: Request): string {
  const auth = req.headers.authorization || '';
  if (auth.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim();
  const alt = req.headers['x-api-key'];
  return typeof alt === 'string' ? alt.trim() : '';
}

function requireYuehAuth(req: Request, res: Response, next: NextFunction): void {
  const token = extractBearer(req);
  const key = verifyApiKey(token, ['yueh']);
  if (!key) {
    res.status(401).json({
      error: 'Unauthorized. Pair once via POST /v0/pair or provide a valid Bearer token.',
    });
    return;
  }
  next();
}

type YuehFileKind = 'md' | 'txt' | 'png' | 'jpeg' | 'webp';

function detectYuehFileKind(name: string, mime?: string): YuehFileKind | null {
  const m = (mime || '').toLowerCase();
  const ext = path.extname(name || '').toLowerCase();
  // Explicitly disallow SVG and HTML per Yueh contract
  if (m.includes('svg') || m.includes('html') || ext === '.svg' || ext === '.html' || ext === '.htm') {
    return null;
  }
  if (ext === '.md' || ext === '.markdown' || m === 'text/markdown') return 'md';
  if (ext === '.txt' || m === 'text/plain') return 'txt';
  if (ext === '.png' || m === 'image/png') return 'png';
  if (ext === '.jpg' || ext === '.jpeg' || m === 'image/jpeg') return 'jpeg';
  if (ext === '.webp' || m === 'image/webp') return 'webp';
  return null;
}

function mimeForYuehFileKind(kind: YuehFileKind): string {
  switch (kind) {
    case 'md':
      return 'text/markdown; charset=utf-8';
    case 'txt':
      return 'text/plain; charset=utf-8';
    case 'png':
      return 'image/png';
    case 'jpeg':
      return 'image/jpeg';
    case 'webp':
      return 'image/webp';
  }
}

interface ResolvedAskFile {
  name: string;
  kind: YuehFileKind;
  size: number;
  sha256: string;
  stored_path: string;
  mime_type: string;
}

function resolveAllowedAskFiles(files: ProjectAttachment[]): ResolvedAskFile[] {
  const out: ResolvedAskFile[] = [];
  for (const f of files || []) {
    const kind = detectYuehFileKind(f.name, f.mime_type);
    if (!kind) continue;

    let storedPath = '';
    let size = f.size || 0;
    let sha256 = f.sha256 || '';
    let mime = f.mime_type || mimeForYuehFileKind(kind);

    if (f.id) {
      const rec = getUploadedFile(f.id);
      if (rec && rec.stored_path && fs.existsSync(rec.stored_path)) {
        storedPath = rec.stored_path;
        size = rec.size;
        sha256 = rec.sha256;
        mime = rec.mime_type || mime;
      }
    }
    if (!storedPath && f.url && f.url.startsWith('/uploads/')) {
      const candidate = path.join(UPLOADS_DIR, path.basename(f.url));
      if (fs.existsSync(candidate)) {
        storedPath = candidate;
        const stat = fs.statSync(candidate);
        size = stat.size;
        sha256 = sha256 || computeFileSha256(candidate);
      }
    }
    if (!storedPath || size <= 0 || size > MAX_FILE_BYTES || !sha256) continue;

    out.push({
      name: f.name,
      kind,
      size,
      sha256,
      stored_path: storedPath,
      mime_type: mime,
    });
  }
  return out;
}

function mapYuehKind(
  item: NeedsYouItem
): 'approval' | 'question' | 'review' | 'test' | 'account' | 'secret' | 'computer_use' | 'spend' | 'info' {
  if (item.state === 'info' || item.kind === 'info') return 'info';
  if (item.kind === 'brief_approval' || item.kind === 'stage_approval') return 'approval';
  if (item.kind === 'stage_failed') return 'review';
  if (item.kind === 'secret_ask') return 'secret';
  if (item.kind === 'account_ask') return 'account';
  return 'question';
}

function mapYuehAnswerMode(
  item: NeedsYouItem
): 'phone' | 'signed_phone' | 'on_machine' | 'on_mac' | 'none' {
  if (item.state === 'info') return 'none';
  if (item.answer_mode === 'phone_signed') return 'signed_phone';
  if (item.answer_mode === 'machine_only') return 'on_machine';
  return 'phone';
}

function clampStr(v: string, max: number): string {
  const clean = (v || '').trim();
  if (clean.length <= max) return clean;
  return clean.slice(0, max - 1) + '…';
}

function clampBodyPreservingLinks(v: string, max: number): string {
  const clean = (v || '').trim();
  if (clean.length <= max) return clean;
  // Preserve trailing Hace review link block intact so Yueh never truncates a review URL mid-link
  const haceMatch = clean.match(/(\n\n(?:Review interactive preview in Hace:|Review link\b)[\s\S]*)$/i);
  if (haceMatch && haceMatch[1].length < max - 40) {
    const suffix = haceMatch[1];
    const headBudget = max - suffix.length;
    const head = clean.slice(0, clean.length - suffix.length).trim();
    return clampStr(head, headBudget) + suffix;
  }
  return clampStr(clean, max);
}

function sanitizeFileName(name: string): string {
  const cleaned = (name || 'file.txt').replace(/[/\\:]/g, '_').trim() || 'file.txt';
  return cleaned.length <= 80 ? cleaned : cleaned.slice(0, 80);
}

function mapStageStateForYueh(
  state: string
): 'not_started' | 'with_agent' | 'reported' | 'needs_luke' {
  if (state === 'running') return 'with_agent';
  if (state === 'needs_approval' || state === 'failed') return 'needs_luke';
  if (state === 'completed' || state === 'skipped') return 'reported';
  return 'not_started';
}

function serializeV0Item(item: NeedsYouItem): Record<string, unknown> | null {
  const settings = getSettings();
  const source = settings.yueh_source_prefix || 'kynes';
  const project = item.project_id ? getProject(item.project_id) : null;
  const stage = item.stage_id ? getStage(item.stage_id) : null;

  // Guarantee id starts with `<source>:` matching Yueh's `kynes:<seg>/<seg>` rule
  const id = item.external_id.startsWith(`${source}:`)
    ? item.external_id
    : `${source}:ask/${item.id.replace(/[^a-zA-Z0-9_-]/g, '')}`;

  const machine = clampStr((item.machine || 'Studio hub').replace(/\.local$/, ''), 40) || 'Studio hub';
  const title = clampStr(item.title || 'Update', 200);
  const body = clampBodyPreservingLinks(item.body || '', 600);
  const isInfo = item.state === 'info' || item.kind === 'info';

  // Info items: Yueh ONLY accepts (1) stage decision or (2) spending-cap notice
  if (isInfo) {
    const meta = (item.meta || {}) as Record<string, unknown>;
    const infoType = meta.info_type;

    const baseInfo: Record<string, unknown> = {
      id,
      source,
      kind: 'info',
      title,
      body,
      risk: item.risk,
      machine,
      created_at: item.created_at,
      expires_at: null,
      answer_mode: 'none',
      confirm: 'none',
      state: 'info',
      options: [],
      answered: null,
      at: item.created_at,
      push: false,
    };

    if (project) {
      baseInfo.project = {
        id: clampStr(project.id, 64),
        name: clampStr(project.title, 80),
      };
      if (project.client) {
        baseInfo.client = clampStr(project.client, 80);
      }
    }

    if (infoType === 'spending_cap') {
      const spent = Number(meta.spent_usd);
      const cap = Number(meta.cap_usd);
      if (!Number.isFinite(spent) || !Number.isFinite(cap) || spent < 0 || cap < 0) {
        return null;
      }
      baseInfo.cap = { spent_usd: spent, cap_usd: cap };
      return baseInfo;
    }

    if (infoType === 'stage_decision') {
      const outcome = meta.outcome === 'approved' || meta.outcome === 'sent_back' ? meta.outcome : null;
      const stageId = String(meta.stage_id || stage?.id || '').trim();
      const stageName = String(meta.stage_name || stage?.title || '').trim();
      if (!outcome || !stageId || !stageName) return null;
      baseInfo.stage = {
        id: clampStr(stageId, 64),
        name: clampStr(stageName, 80),
      };
      baseInfo.outcome = outcome;
      const via = typeof meta.via === 'string' && /^[a-z0-9-]{1,40}$/.test(meta.via) ? meta.via : 'relay';
      baseInfo.via = via;
      return baseInfo;
    }

    // Any other info item (e.g. generic brief/project news) is not sent to Yueh
    return null;
  }

  const resolvedFiles = resolveAllowedAskFiles(item.files);
  const answerMode = mapYuehAnswerMode(item);
  const mappedAnswerOption =
    item.answered_option_id === 'other' || item.answered_option_id === 'own'
      ? 'own'
      : item.answered_option_id;

  const base: Record<string, unknown> = {
    id,
    source,
    kind: mapYuehKind(item),
    title,
    body,
    risk: item.risk,
    machine,
    created_at: item.created_at,
    expires_at: item.expires_at,
    answer_mode: answerMode,
    confirm:
      item.require_face_id && answerMode !== 'on_machine' && answerMode !== 'on_mac'
        ? 'face_id'
        : 'none',
    state: item.state,
    options: item.options.slice(0, 8).map((o) => {
      const opt: Record<string, unknown> = {
        id: clampStr(o.id, 64),
        label: clampStr(o.label, 120),
        style: o.style,
      };
      if (
        o.input &&
        (o.input.type === 'text' || o.input.type === 'value' || o.input.type === 'level')
      ) {
        const inp: Record<string, unknown> = {
          type: o.input.type,
          label: clampStr(String(o.input.label || 'Your answer').trim() || 'Your answer', 80),
          required: Boolean(o.input.required),
        };
        if (o.input.type === 'level' && Array.isArray(o.input.choices) && o.input.choices.length > 0) {
          const choices = o.input.choices
            .slice(0, 12)
            .map((c) => clampStr(String(c).trim(), 40))
            .filter(Boolean);
          if (choices.length > 0) {
            inp.choices = choices;
          }
        }
        opt.input = inp;
      }
      return opt;
    }),
    answered:
      item.state === 'answered' && mappedAnswerOption
        ? {
            option: clampStr(mappedAnswerOption, 64),
            device: clampStr(item.answered_device || 'yueh', 64),
            at: item.answered_at || item.updated_at,
            ...(item.answered_text ? { input: clampStr(item.answered_text, 600) } : {}),
          }
        : null,
  };

  const meta = (item.meta || {}) as Record<string, unknown>;
  const fromAgentRaw =
    typeof meta.agent_name === 'string' && meta.agent_name.trim()
      ? meta.agent_name.trim()
      : stage?.owner
        ? stage.owner.charAt(0).toUpperCase() + stage.owner.slice(1)
        : '';
  if (fromAgentRaw) {
    base.from_agent = clampStr(fromAgentRaw, 40);
  }

  if (project) {
    base.project = {
      id: clampStr(project.id, 64),
      name: clampStr(project.title, 80),
    };
    if (project.client) {
      base.client = clampStr(project.client, 80);
    }
  }

  if (stage) {
    base.stage = {
      id: clampStr(stage.id, 64),
      name: clampStr(stage.title, 80),
    };
  }

  if (item.stages && item.stages.length > 0) {
    const cleanStages: Record<string, unknown>[] = [];
    const seenIds = new Set<string>();
    for (let i = 0; i < Math.min(item.stages.length, 40); i++) {
      const s = item.stages[i] as unknown as Record<string, unknown>;
      const rawId = String(s.id || '').trim() || `stage_${i + 1}`;
      const rawName = String(s.title || s.name || '').trim();
      if (!rawName) continue;
      const safeId = clampStr(rawId, 64);
      if (seenIds.has(safeId)) continue;
      seenIds.add(safeId);
      const row: Record<string, unknown> = {
        id: safeId,
        name: clampStr(rawName, 80),
        agent: { state: mapStageStateForYueh(String(s.state || 'pending')) },
      };
      const owner = String(s.owner || s.agent || '').trim().toLowerCase();
      if (owner === 'cami' || owner === 'adam' || owner === 'bob') {
        row.owner = owner;
      }
      cleanStages.push(row);
    }
    if (cleanStages.length > 0) {
      base.stages = cleanStages;
    }
  }

  if (resolvedFiles.length > 0) {
    base.files = resolvedFiles.slice(0, 10).map((f, idx) => ({
      n: idx,
      name: sanitizeFileName(f.name),
      kind: f.kind,
      size: f.size,
      sha256: f.sha256,
    }));
  }

  return base;
}

function normalizeAgentId(raw: string): string {
  const low = raw.toLowerCase().trim();
  if (low === 'kynes' || low === 'relay' || low === 'orchestrator') return 'orchestrator';
  return low;
}

// 1. Pair (no token required; loopback-only enforced by server mount)
yuehRouter.post('/pair', (req, res) => {
  const code = String(req.body?.code || '').trim();
  if (!code) {
    res.status(400).json({ error: 'Missing pairing code' });
    return;
  }
  const client = typeof req.body?.client === 'string' ? req.body.client : 'yueh';
  const result = redeemPairingCode(code, client === 'yueh' ? 'Yueh desktop' : client);
  if (!result.ok) {
    res.status(result.code).json({ error: result.error });
    return;
  }
  res.json({
    token: result.token,
    paired: true,
    source: getSettings().yueh_source_prefix || 'kynes',
  });
});

// 2. Needs-you list: GET /v0/needs-you?since=<cursor>
yuehRouter.get('/needs-you', requireYuehAuth, (req, res) => {
  const sinceRaw = req.query.since ?? req.query.cursor;
  const sinceNum = sinceRaw !== undefined && sinceRaw !== '' ? Number(sinceRaw) : 0;
  const limitRaw = req.query.limit ? Number(req.query.limit) : 100;
  const state = typeof req.query.state === 'string' ? req.query.state : undefined;

  const { items, next_cursor } = listNeedsYouItems({
    cursor: Number.isFinite(sinceNum) && sinceNum > 0 ? sinceNum : 0,
    limit: Number.isFinite(limitRaw) ? limitRaw : 100,
    state,
  });

  const cursor =
    next_cursor || (Number.isFinite(sinceNum) && sinceNum > 0 ? String(sinceNum) : '0');

  res.json({
    items: items.map(serializeV0Item).filter((x): x is Record<string, unknown> => x !== null),
    cursor,
  });
});

// 3. Answer: POST /v0/needs-you/<id>/answer (handles both URL-encoded and unencoded slash IDs)
async function handleAnswerRequest(rawItemId: string, req: Request, res: Response) {
  const option = String(req.body?.option ?? req.body?.option_id ?? '').trim();
  if (!option) {
    res.status(400).json({ error: 'Missing option' });
    return;
  }
  const input =
    typeof req.body?.input === 'string'
      ? req.body.input
      : typeof req.body?.text === 'string'
        ? req.body.text
        : undefined;
  const device = typeof req.body?.device === 'string' ? req.body.device : 'yueh';
  const pressedAt =
    typeof req.body?.pressed_at === 'string'
      ? req.body.pressed_at
      : typeof req.body?.answered_at === 'string'
        ? req.body.answered_at
        : undefined;
  const nonce = typeof req.body?.nonce === 'string' ? req.body.nonce : undefined;

  const result = await handleNeedsYouAnswer({
    itemId: decodeURIComponent(rawItemId),
    option_id: option,
    text: input,
    device,
    answered_at: pressedAt,
    nonce,
    save_rule:
      req.body?.save_rule && typeof req.body.save_rule === 'object'
        ? {
            scope: req.body.save_rule.scope === 'client' ? 'client' : 'studio',
            client: typeof req.body.save_rule.client === 'string' ? req.body.save_rule.client : undefined,
            title: typeof req.body.save_rule.title === 'string' ? req.body.save_rule.title : undefined,
            body: typeof req.body.save_rule.body === 'string' ? req.body.save_rule.body : undefined,
            review_by:
              typeof req.body.save_rule.review_by === 'string' ? req.body.save_rule.review_by : null,
          }
        : undefined,
  });

  if (!result.ok) {
    res.status(result.code).json({ error: result.error });
    return;
  }

  const answeredAt = pressedAt || result.item.answered_at || result.item.updated_at;
  const entry = {
    option,
    input: input ?? null,
    device,
    at: answeredAt,
    pressed_at: answeredAt,
    nonce: nonce ?? null,
    seen_files: Array.isArray(req.body?.seen_files) ? req.body.seen_files : undefined,
    confirmed: typeof req.body?.confirmed === 'boolean' ? req.body.confirmed : undefined,
  };

  res.json({
    written: true,
    entry,
    item: serializeV0Item(result.item),
  });
}

yuehRouter.post('/needs-you/:id/answer', requireYuehAuth, async (req, res) => {
  await handleAnswerRequest(String(req.params.id), req, res);
});

yuehRouter.post('/needs-you/:prefix/:suffix/answer', requireYuehAuth, async (req, res) => {
  await handleAnswerRequest(`${req.params.prefix}/${req.params.suffix}`, req, res);
});

// 4. File on an ask: GET /v0/needs-you/<id>/files/<n>
function handleAskFileDownload(rawItemId: string, rawIndex: string, res: Response) {
  const item = getNeedsYouItem(decodeURIComponent(rawItemId));
  if (!item) {
    res.status(404).json({ error: 'Item not found' });
    return;
  }
  const idx = Number(rawIndex);
  const files = resolveAllowedAskFiles(item.files);
  if (!Number.isInteger(idx) || idx < 0 || idx >= files.length) {
    res.status(404).json({ error: 'File not found on item' });
    return;
  }
  const file = files[idx];
  if (!fs.existsSync(file.stored_path)) {
    res.status(404).json({ error: 'File bytes missing' });
    return;
  }
  res.setHeader('Content-Type', file.mime_type);
  res.setHeader('Content-Length', String(file.size));
  res.setHeader('X-Content-Type-Options', 'nosniff');
  fs.createReadStream(file.stored_path).pipe(res);
}

yuehRouter.get('/needs-you/:id/files/:n', requireYuehAuth, (req, res) => {
  handleAskFileDownload(String(req.params.id), String(req.params.n), res);
});

yuehRouter.get('/needs-you/:prefix/:suffix/files/:n', requireYuehAuth, (req, res) => {
  handleAskFileDownload(`${req.params.prefix}/${req.params.suffix}`, String(req.params.n), res);
});

// 5. Upload & download files: POST /v0/files, GET /v0/files/:fileId
yuehRouter.post('/files', requireYuehAuth, upload.single('file'), (req, res) => {
  if (req.file) {
    const id = makeId('fil');
    const saved = recordUploadedFile({
      id,
      name: req.file.originalname,
      stored_path: req.file.path,
      mime_type: req.file.mimetype,
      size: req.file.size,
    });
    res.status(201).json({
      file_id: saved.id,
      sha256: saved.sha256,
      name: saved.name,
      size: saved.size,
      mime_type: saved.mime_type,
    });
    return;
  }

  const name = String(req.body?.name || '').trim();
  const base64 = String(req.body?.base64 || req.body?.content_base64 || '').trim();
  if (name && base64) {
    const buf = Buffer.from(base64, 'base64');
    if (buf.length > MAX_FILE_BYTES) {
      res.status(413).json({ error: 'File exceeds 25 MB limit' });
      return;
    }
    const id = makeId('fil');
    const safe = name.replace(/[^a-zA-Z0-9._-]/g, '_');
    const storedPath = path.join(UPLOADS_DIR, `${Date.now()}_${safe}`);
    fs.writeFileSync(storedPath, buf);
    const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
    const saved = recordUploadedFile({
      id,
      name,
      stored_path: storedPath,
      mime_type: String(req.body?.mime || req.body?.mime_type || 'application/octet-stream'),
      size: buf.length,
      sha256,
    });
    res.status(201).json({
      file_id: saved.id,
      sha256: saved.sha256,
      name: saved.name,
      size: saved.size,
      mime_type: saved.mime_type,
    });
    return;
  }

  res.status(400).json({ error: 'Provide multipart field "file"' });
});

yuehRouter.get('/files/:fileId', requireYuehAuth, (req, res) => {
  const rec = getUploadedFile(String(req.params.fileId));
  if (!rec || !rec.stored_path || !fs.existsSync(rec.stored_path)) {
    res.status(404).json({ error: 'File not found' });
    return;
  }
  if (rec.size > MAX_FILE_BYTES) {
    res.status(413).json({ error: 'File exceeds 25 MB limit' });
    return;
  }
  res.setHeader('Content-Type', rec.mime_type || 'application/octet-stream');
  res.setHeader('Content-Length', String(rec.size));
  res.setHeader('X-Content-Type-Options', 'nosniff');
  fs.createReadStream(rec.stored_path).pipe(res);
});

// 6. Project intake & status: POST /v0/projects, GET /v0/projects, GET /v0/projects/:id
yuehRouter.post('/projects', requireYuehAuth, async (req, res) => {
  const title = String(req.body?.title || '').trim();
  if (!title) {
    res.status(400).json({ error: 'Missing project title' });
    return;
  }

  const headerKey = req.headers['idempotency-key'];
  const idempotency_key =
    (typeof headerKey === 'string' && headerKey.trim()) ||
    (typeof req.body?.idempotency_key === 'string' && req.body.idempotency_key.trim()) ||
    null;

  const direction = String(req.body?.direction || req.body?.description || '').trim();
  const client = String(req.body?.client_name ?? req.body?.client ?? '').trim();
  const rawLinks = Array.isArray(req.body?.reference_urls)
    ? req.body.reference_urls
    : Array.isArray(req.body?.links)
      ? req.body.links
      : [];
  const links = rawLinks.map(String).filter(Boolean);

  // Convert Yueh's { name, mime, base64 } attachments into persisted files with sha256
  const attachments: ProjectAttachment[] = [];
  if (Array.isArray(req.body?.attachments)) {
    for (const rawAtt of req.body.attachments) {
      if (!rawAtt || typeof rawAtt !== 'object') continue;
      if (typeof rawAtt.base64 === 'string' && rawAtt.base64.trim()) {
        const buf = Buffer.from(rawAtt.base64, 'base64');
        if (buf.length <= MAX_FILE_BYTES) {
          const id = makeId('fil');
          const attName = String(rawAtt.name || 'attachment.bin');
          const safe = attName.replace(/[^a-zA-Z0-9._-]/g, '_');
          const storedPath = path.join(UPLOADS_DIR, `${Date.now()}_${safe}`);
          fs.writeFileSync(storedPath, buf);
          const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
          attachments.push(
            recordUploadedFile({
              id,
              name: attName,
              stored_path: storedPath,
              mime_type: String(rawAtt.mime || rawAtt.mime_type || 'application/octet-stream'),
              size: buf.length,
              sha256,
            })
          );
        }
      } else if (typeof rawAtt.id === 'string' && typeof rawAtt.name === 'string') {
        attachments.push(rawAtt as ProjectAttachment);
      }
    }
  }

  let assignees: string[] | undefined;
  const rawWho = req.body?.assignees || req.body?.who || req.body?.team;
  if (Array.isArray(rawWho)) {
    assignees = rawWho.map(String);
  } else if (typeof rawWho === 'string' && rawWho.trim()) {
    assignees = rawWho.split(/[,\s]+/).filter(Boolean);
  }

  const { project, deduplicated } = await intakeProject({
    title,
    direction,
    client,
    source: 'yueh',
    links,
    attachments,
    assignees,
    idempotency_key,
    async_planning: true,
  });

  const body: Record<string, unknown> = {
    project_id: project.id,
    id: project.external_id,
    status_url: `/v0/projects/${project.id}`,
    state: project.state,
    brief: project.brief,
    stages: project.stages.map((s) => ({
      id: s.id,
      title: s.title,
      owner: s.owner,
      state: s.state,
    })),
  };
  if (deduplicated) {
    body.repeat = true;
  }

  res.status(deduplicated ? 200 : 201).json(body);
});

yuehRouter.get('/projects', requireYuehAuth, (_req, res) => {
  const projects = listProjects().map((p) => ({
    project_id: p.id,
    id: p.external_id,
    title: p.title,
    client_name: p.client,
    client: p.client,
    state: p.state,
    status_url: `/v0/projects/${p.id}`,
    stages: p.stages.map((s) => ({
      id: s.id,
      title: s.title,
      owner: s.owner,
      state: s.state,
    })),
    updated_at: p.updated_at,
  }));
  res.json({ projects });
});

function handleGetProject(rawId: string, res: Response) {
  const proj = getProjectWithStages(decodeURIComponent(rawId));
  if (!proj) {
    res.status(404).json({ error: 'Project not found' });
    return;
  }
  res.json({
    project_id: proj.id,
    id: proj.external_id,
    title: proj.title,
    client_name: proj.client,
    client: proj.client,
    direction: proj.direction,
    state: proj.state,
    status_url: `/v0/projects/${proj.id}`,
    brief: proj.brief,
    stages: proj.stages.map((s) => ({
      id: s.id,
      title: s.title,
      owner: s.owner,
      state: s.state,
      deliverables: s.deliverables,
      output_summary: s.output_summary,
      artifacts: s.artifacts,
    })),
    items: (proj.items || [])
      .map(serializeV0Item)
      .filter((x): x is Record<string, unknown> => x !== null),
    updated_at: proj.updated_at,
  });
}

yuehRouter.get('/projects/:id', requireYuehAuth, (req, res) => {
  handleGetProject(String(req.params.id), res);
});

yuehRouter.get('/projects/:prefix/:suffix', requireYuehAuth, (req, res) => {
  handleGetProject(`${req.params.prefix}/${req.params.suffix}`, res);
});

// 7. Agent list: GET /v0/agents -> plain JSON array
yuehRouter.get('/agents', requireYuehAuth, (_req, res) => {
  const settings = getSettings();
  const agents = listAgents();
  res.json([
    {
      id: 'orchestrator',
      name: settings.hub_name || 'Relay',
      role: 'Orchestrator',
      title: 'Orchestrator',
      specialty:
        settings.relay_description ||
        'Turns briefs into stages, routes each stage to the right agent, runs reviews and asks you only when it needs a decision.',
      status: 'online',
      machine: 'This Mac',
    },
    ...agents.map((a) => ({
      id: a.id,
      name: a.name,
      role: a.title,
      title: a.title,
      specialty: a.specialty,
      machine: a.machine_name,
      status: a.status === 'offline' && !a.run_on_hub ? 'offline' : 'online',
    })),
  ]);
});

// 8. Chat turns: POST /v0/agents/:id/turns
yuehRouter.post('/agents/:agentId/turns', requireYuehAuth, async (req, res) => {
  const agentId = normalizeAgentId(String(req.params.agentId));
  const text = String(req.body?.text ?? req.body?.prompt ?? req.body?.message ?? '').trim();
  if (!text) {
    res.status(400).json({ error: 'Missing text' });
    return;
  }

  const conversation_id =
    typeof req.body?.conversation_id === 'string' && req.body.conversation_id.trim()
      ? req.body.conversation_id.trim()
      : null;

  const headerKey = req.headers['idempotency-key'];
  const clientMsgId =
    (typeof req.body?.client_msg_id === 'string' && req.body.client_msg_id.trim()) ||
    (typeof headerKey === 'string' && headerKey.trim()) ||
    (typeof req.body?.idempotency_key === 'string' && req.body.idempotency_key.trim()) ||
    null;

  const files: ProjectAttachment[] = [];
  if (Array.isArray(req.body?.file_ids)) {
    for (const fid of req.body.file_ids) {
      const rec = getUploadedFile(String(fid));
      if (rec) {
        files.push({
          id: rec.id,
          name: rec.name,
          url: `/uploads/${path.basename(rec.stored_path)}`,
          mime_type: rec.mime_type,
          size: rec.size,
          sha256: rec.sha256,
        });
      }
    }
  } else if (Array.isArray(req.body?.files)) {
    files.push(...(req.body.files as ProjectAttachment[]));
  }

  const project_id = typeof req.body?.project_id === 'string' ? req.body.project_id : null;

  const { turn, deduplicated } = await startChatTurn({
    agent_id: agentId,
    conversation_id,
    prompt: text,
    project_id,
    files,
    idempotency_key: clientMsgId,
  });

  res.status(deduplicated ? 200 : 201).json({
    turn_id: turn.id,
    queued: true,
    ...(deduplicated ? { repeat: true } : {}),
  });
});

// 9. Chat events long-poll: GET /v0/agents/:id/turns?conversation_id=...&since=...
yuehRouter.get('/agents/:agentId/turns', requireYuehAuth, async (req, res) => {
  const agentId = normalizeAgentId(String(req.params.agentId));
  const conversationId =
    typeof req.query.conversation_id === 'string' && req.query.conversation_id.trim()
      ? req.query.conversation_id.trim()
      : null;
  const sinceRaw = req.query.since ?? req.query.after;
  const since = sinceRaw !== undefined && sinceRaw !== '' ? Number(sinceRaw) : 0;
  const safeSince = Number.isFinite(since) && since > 0 ? since : 0;
  const timeoutMs = Math.min(Math.max(Number(req.query.timeout) || 20_000, 500), 30_000);

  let events = listConversationTurnEvents(agentId, conversationId, safeSince);
  if (events.length === 0 && hasRunningTurnInConversation(agentId, conversationId)) {
    await eventBus.waitForConversationEvent(agentId, conversationId, timeoutMs);
    events = listConversationTurnEvents(agentId, conversationId, safeSince);
  }

  const cursor = events.length > 0 ? String(events[events.length - 1].seq) : String(safeSince);

  res.json({
    events: events.map((e) => ({
      seq: e.seq,
      turn_id: e.turn_id,
      type: e.type,
      ...e.data,
      data: e.data,
      created_at: e.created_at,
    })),
    cursor,
  });
});

// 10. Cancel turn: POST /v0/agents/:id/turns/:turnId/cancel
yuehRouter.post('/agents/:agentId/turns/:turnId/cancel', requireYuehAuth, (req, res) => {
  const turn = cancelChatTurn(String(req.params.turnId));
  if (!turn) {
    res.status(404).json({ error: 'Turn not found' });
    return;
  }
  res.json({ cancelled: true, turn_id: turn.id, status: turn.status });
});

// 11. Studio Daily Digest: GET /v0/digest
yuehRouter.get('/digest', requireYuehAuth, (_req, res) => {
  res.json(buildStudioDigest());
});

// 12. Spend & Usage Analytics: GET /v0/usage?window=7d|30d|all
yuehRouter.get('/usage', requireYuehAuth, (req, res) => {
  const raw = String(req.query.window || '7d');
  const win = raw === '30d' || raw === 'all' ? raw : '7d';
  res.json(buildUsageAnalytics(win));
});

// 13. Remote Project Controls: Priority / Pause / Resume
yuehRouter.post('/projects/:id/priority', requireYuehAuth, (req, res) => {
  const raw = Number(req.body?.priority ?? 0);
  const priority = (raw >= 2 ? 2 : raw === 1 ? 1 : 0) as 0 | 1 | 2;
  const project = setProjectPriority(String(req.params.id), priority);
  if (!project) {
    res.status(404).json({ error: 'Project not found' });
    return;
  }
  res.json({ ok: true, project_id: project.id, priority: project.priority, state: project.state });
});

yuehRouter.post('/projects/:id/pause', requireYuehAuth, (req, res) => {
  const project = updateProject(String(req.params.id), { state: 'paused' });
  if (!project) {
    res.status(404).json({ error: 'Project not found' });
    return;
  }
  for (const st of listStages(project.id)) {
    if (st.state === 'queued') {
      updateStage(st.id, { state: 'pending' });
    }
  }
  eventBus.publish({ type: 'project.updated', projectId: project.id });
  res.json({ ok: true, project_id: project.id, state: 'paused' });
});

yuehRouter.post('/projects/:id/resume', requireYuehAuth, async (req, res) => {
  try {
    const project = await startProjectPipeline(String(req.params.id));
    res.json({ ok: true, project_id: project.id, state: project.state });
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});

// 14. Templates & Launch from Template (empty by default until Luke saves templates)
yuehRouter.get('/templates', requireYuehAuth, (_req, res) => {
  res.json({ templates: listProjectTemplates() });
});

yuehRouter.post('/projects/from-template', requireYuehAuth, async (req, res) => {
  try {
    const templateId = String(req.body?.template_id || '').trim();
    if (!templateId) {
      res.status(400).json({ error: 'template_id is required.' });
      return;
    }
    const project = await createProjectFromTemplate({
      templateId,
      title: typeof req.body?.title === 'string' ? req.body.title : undefined,
      client: typeof req.body?.client === 'string' ? req.body.client : undefined,
      direction: typeof req.body?.direction === 'string' ? req.body.direction : undefined,
      priority:
        req.body?.priority !== undefined
          ? (Math.max(0, Math.min(2, Number(req.body.priority))) as 0 | 1 | 2)
          : undefined,
      autoStart: Boolean(req.body?.auto_start),
      source: 'yueh',
    });
    res.status(201).json({ ok: true, project_id: project.id, title: project.title, state: project.state });
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});

// 15. Studio Rules & Client Facts from Yueh (empty by default, opt-in)
yuehRouter.get('/rules', requireYuehAuth, (_req, res) => {
  res.json({ rules: listStudioRules() });
});

yuehRouter.post('/rules', requireYuehAuth, (req, res) => {
  const title = String(req.body?.title || '').trim();
  const body = String(req.body?.body || '').trim();
  if (!title || !body) {
    res.status(400).json({ error: 'title and body are required.' });
    return;
  }
  const scope = req.body?.scope === 'client' ? 'client' : 'studio';
  const client = scope === 'client' ? String(req.body?.client || '').trim() : '';
  const rule = createStudioRule({
    scope,
    client,
    title,
    body,
    review_by: typeof req.body?.review_by === 'string' && req.body.review_by.trim() ? req.body.review_by.trim() : null,
  });
  try {
    mirrorRelayRulesToSkillsRepo(listStudioRules());
  } catch {
    // Non-fatal
  }
  res.status(201).json({ rule });
});

// 16. Cross-Project Meta-Review Proposals
yuehRouter.get('/meta-proposals', requireYuehAuth, (_req, res) => {
  res.json({ proposals: listMetaProposals('pending') });
});

yuehRouter.post('/meta-proposals/:id/approve', requireYuehAuth, (req, res) => {
  const out = approveMetaProposal(String(req.params.id), {
    title: typeof req.body?.title === 'string' ? req.body.title : undefined,
    body: typeof req.body?.body === 'string' ? req.body.body : undefined,
    review_by:
      req.body?.review_by !== undefined
        ? req.body.review_by
          ? String(req.body.review_by)
          : null
        : undefined,
  });
  if (!out) {
    res.status(404).json({ error: 'Pending proposal not found' });
    return;
  }
  res.json(out);
});

yuehRouter.post('/meta-proposals/:id/dismiss', requireYuehAuth, (req, res) => {
  const proposal = dismissMetaProposal(String(req.params.id));
  if (!proposal) {
    res.status(404).json({ error: 'Pending proposal not found' });
    return;
  }
  res.json({ proposal });
});
