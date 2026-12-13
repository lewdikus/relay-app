import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  createHaceReviewRecord,
  getHaceReview,
  getProject,
  getSettings,
  getStage,
  listHaceReviewsForStage,
  updateHaceReview,
} from '../db/index.js';
import {
  ensureDownloadedIfNeeded,
  getMimeType,
  resolveSafeClientsPath,
  resolveStageDeliverables,
} from './dropbox-preview.js';
import type {
  HaceReviewComment,
  HaceReviewLink,
  HaceReviewRecord,
  HaceStatusInfo,
  ProjectRecord,
  StageRecord,
} from '../../shared/types.js';

export type HaceMode = 'real' | 'test';

interface HaceCredEntry {
  base_url: string;
  project_name?: string;
  project_id: string;
  token: string;
  hmac_key_hex: string;
}

interface HaceCredStore {
  real?: HaceCredEntry;
  test?: HaceCredEntry;
}

export interface HaceSignedPayload {
  review_id: string;
  status: 'completed' | 'expired' | 'canceled';
  decision?: 'approved' | 'changes_requested';
  decided_at?: string;
  reviewer?: string;
  identity?: string;
  summary?: string;
  comments: HaceReviewComment[];
  canceled_at?: string;
  replaced_by?: string;
  expired_at?: string;
}

const CREDS_PATH = path.resolve(process.cwd(), 'data', 'hace-credentials.json');
const USER_AGENT = 'relay/1';
const SIGN_PREFIX = 'hace-review-result-v1\n';
const TERMINAL_STATUSES = new Set(['completed', 'expired', 'canceled']);
const MAX_SINGLE_FILE_BYTES = 25 * 1024 * 1024;
const MAX_TOTAL_REVIEW_BYTES = 50 * 1024 * 1024;
const MAX_INLINE_FILE_BYTES = 256 * 1024;
const MAX_INLINE_TOTAL_BYTES = 1_800_000; // comfortably under 4 MB JSON body limit after base64 expansion
const RASTER_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif', '.bmp', '.ico']);
const HTML_EXTS = new Set(['.html', '.htm']);
const PREVIEW_EXTS = new Set([
  '.html',
  '.htm',
  '.css',
  '.js',
  '.mjs',
  '.json',
  '.map',
  '.txt',
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.avif',
  '.svg',
  '.ico',
  '.woff',
  '.woff2',
  '.ttf',
  '.otf',
  '.mp4',
  '.webm',
]);
const VIDEO_EXTS = new Set(['.mp4', '.webm', '.mov', '.m4v', '.ogv', '.mkv', '.avi']);
const PREVIEW_SKIP_DIRS = new Set(['node_modules', '.git', '.next', '.cache', 'target', '__pycache__']);
const MAX_PREVIEW_FILES = 1000;

export function hasVisualHaceDeliverables(project: ProjectRecord, stage: StageRecord): boolean {
  const deliverables = resolveStageDeliverables(project, stage);
  return deliverables.some((item) => {
    if (item.kind === 'folder') return false;
    const ext = path.extname(item.name).toLowerCase();
    return RASTER_EXTS.has(ext) || HTML_EXTS.has(ext);
  });
}

function isValidPreviewRelPath(relPosix: string): boolean {
  if (!relPosix || relPosix.length > 512 || relPosix.startsWith('/')) return false;
  if (/[\x00-\x1f\x7f%?#]/.test(relPosix)) return false;
  const segments = relPosix.split('/');
  return segments.every((seg) => seg && seg !== '.' && seg !== '..');
}

function loadCredStore(): HaceCredStore {
  if (!fs.existsSync(CREDS_PATH)) return {};
  try {
    return JSON.parse(fs.readFileSync(CREDS_PATH, 'utf8')) as HaceCredStore;
  } catch {
    return {};
  }
}

export function getHaceCreds(mode: HaceMode = 'real'): HaceCredEntry | null {
  const store = loadCredStore();
  const entry = store[mode];
  if (!entry?.base_url || !entry?.project_id || !entry?.token || !entry?.hmac_key_hex) {
    return null;
  }
  return {
    ...entry,
    base_url: entry.base_url.replace(/\/+$/, ''),
  };
}

export function isHaceConfigured(mode: HaceMode = 'real'): boolean {
  return Boolean(getHaceCreds(mode));
}

export function getHaceStatusInfo(): HaceStatusInfo {
  const real = getHaceCreds('real');
  const test = getHaceCreds('test');
  const settings = getSettings();
  return {
    configured: Boolean(real),
    base_url: real?.base_url || 'https://review.hace.cloud',
    project_id: real?.project_id || null,
    project_name: real?.project_name || null,
    test_configured: Boolean(test),
    test_project_id: test?.project_id || null,
    default_reviewer_email: settings.hace_default_reviewer_email || 'luke@joinamply.com',
  };
}

/**
 * Exact Section 4 verifier from HACE-API-CONTRACT.md.
 * Never re-serializes payload; uses exact wire string and constant-time MAC check.
 */
export function verifyHaceResult(
  body: unknown,
  hmacKeyHex: string,
  expectedReviewId: string
): HaceSignedPayload {
  if (body === null || typeof body !== 'object') {
    throw new Error('Hace result body is not an object');
  }
  const obj = body as Record<string, unknown>;
  const status = String(obj.status || '');
  if (!TERMINAL_STATUSES.has(status)) {
    throw new Error(`Not a signed terminal result: status ${status}`);
  }
  if (typeof obj.payload !== 'string') {
    throw new Error('Hace result payload must be a string');
  }
  if (typeof obj.sig !== 'string' || !/^[0-9a-f]{64}$/.test(obj.sig)) {
    throw new Error('Hace result sig must be 64 lowercase hex characters');
  }
  const key = Buffer.from(hmacKeyHex, 'hex');
  if (key.length < 32) {
    throw new Error('Hace HMAC key must be at least 32 bytes');
  }
  const expected = crypto
    .createHmac('sha256', key)
    .update(SIGN_PREFIX + obj.payload, 'utf8')
    .digest();
  const given = Buffer.from(obj.sig, 'hex');
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
    throw new Error('Hace result signature mismatch');
  }
  const parsed = JSON.parse(obj.payload) as HaceSignedPayload;
  if (parsed.review_id !== expectedReviewId) {
    throw new Error('Hace result review_id mismatch');
  }
  if (parsed.status !== status) {
    throw new Error('Hace result status mismatch');
  }
  if (!Array.isArray(parsed.comments)) {
    parsed.comments = [];
  }
  return parsed;
}

export function hmacEmailHex(hmacKeyHex: string, email: string): string {
  const key = Buffer.from(hmacKeyHex, 'hex');
  return crypto.createHmac('sha256', key).update(email.trim().toLowerCase(), 'utf8').digest('hex');
}

export function matchReviewerEmail(
  hmacKeyHex: string,
  reviewerHash: string | undefined,
  links: HaceReviewLink[]
): string | null {
  if (!reviewerHash) return null;
  const target = reviewerHash.trim().toLowerCase();
  for (const link of links) {
    if (hmacEmailHex(hmacKeyHex, link.email) === target) {
      return link.email;
    }
  }
  return null;
}

export function parseReviewerEmails(raw: string | string[] | undefined): string[] {
  const list = Array.isArray(raw)
    ? raw
    : String(raw || '')
        .split(/[\s,;]+/)
        .map((s) => s.trim())
        .filter(Boolean);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of list) {
    const email = item.trim().toLowerCase();
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) continue;
    if (seen.has(email)) continue;
    seen.add(email);
    out.push(email);
    if (out.length >= 20) break;
  }
  return out;
}

export function resolveReviewersForProject(
  project: ProjectRecord,
  override?: string | string[]
): string[] {
  const fromOverride = parseReviewerEmails(override);
  if (fromOverride.length > 0) return fromOverride;

  const fromProject = parseReviewerEmails(project.reviewer_email);
  if (fromProject.length > 0) return fromProject;

  const settings = getSettings();
  const fromDefault = parseReviewerEmails(
    settings.hace_default_reviewer_email || 'luke@joinamply.com'
  );
  return fromDefault.length > 0 ? fromDefault : ['luke@joinamply.com'];
}

function cleanOneLine(text: string, maxChars: number): string {
  const cleaned = String(text || '')
    .replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return 'Review';
  return cleaned.length <= maxChars ? cleaned : cleaned.slice(0, maxChars - 1) + '…';
}

function cleanMultiLine(text: string, maxChars: number): string {
  const cleaned = String(text || '').replace(/\0/g, '').trim();
  if (!cleaned) return 'Review deliverables against stage requirements.';
  return cleaned.length <= maxChars ? cleaned : cleaned.slice(0, maxChars - 1) + '…';
}

function inferImageWidth(fileName: string, buf: Buffer): number {
  // Check PNG IHDR width (bytes 16..20)
  if (
    buf.length >= 24 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47
  ) {
    const w = buf.readUInt32BE(16);
    if (w >= 1 && w <= 16384) return w;
  }
  const lower = fileName.toLowerCase();
  if (lower.includes('390') || lower.includes('mobile') || lower.includes('phone')) return 390;
  if (lower.includes('768') || lower.includes('tablet')) return 768;
  return 1440;
}

function baseMimeType(filePath: string): string {
  return getMimeType(filePath).split(';')[0].trim() || 'application/octet-stream';
}

export async function pingHace(mode: HaceMode = 'real'): Promise<{
  ok: boolean;
  project?: string;
  error?: string;
}> {
  const creds = getHaceCreds(mode);
  if (!creds) return { ok: false, error: `Hace (${mode}) credentials not configured.` };
  try {
    const res = await fetch(`${creds.base_url}/v1/ping`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${creds.token}`,
        'User-Agent': USER_AGENT,
      },
    });
    const text = await res.text();
    if (!res.ok) {
      return { ok: false, error: `HTTP ${res.status}: ${text.slice(0, 200)}` };
    }
    const json = JSON.parse(text) as { ok?: boolean; project?: string };
    return { ok: Boolean(json.ok), project: json.project };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

export async function openHaceReviewForStage(params: {
  projectId: string;
  stageId: string;
  reviewers?: string | string[];
  mode?: HaceMode;
  expiresDays?: number;
}): Promise<HaceReviewRecord> {
  const mode: HaceMode = params.mode || 'real';
  const creds = getHaceCreds(mode);
  if (!creds) {
    throw new Error(`Hace (${mode}) credentials are not configured.`);
  }

  const project = getProject(params.projectId);
  const stage = getStage(params.stageId);
  if (!project || !stage || stage.project_id !== project.id) {
    throw new Error('Project or stage not found.');
  }

  const reviewers = resolveReviewersForProject(project, params.reviewers);
  if (reviewers.length === 0) {
    throw new Error('At least one valid reviewer email is required.');
  }

  // Track previous round in the same mode (previous_review_id must belong to the same Hace project!)
  const priorSameMode = listHaceReviewsForStage(stage.id).filter((r) => r.mode === mode);
  const latestPrior = priorSameMode[priorSameMode.length - 1] || null;
  const roundNumber = latestPrior ? latestPrior.round_number + 1 : 1;

  // Gather verified Dropbox deliverable files for this stage
  const deliverables = resolveStageDeliverables(project, stage).filter((d) => d.kind !== 'folder');
  const screenshots: Array<{
    width: number;
    name: string;
    sha256: string;
    size: number;
    base64?: string;
  }> = [];
  const attachments: Array<{
    n: number;
    name: string;
    mime: string;
    sha256: string;
    size: number;
    base64?: string;
  }> = [];
  const fileBuffersBySha = new Map<string, Buffer>();
  let totalUniqueBytes = 0;
  let totalInlineBytes = 0;
  let attachmentIndex = 1;

  // If the stage produced a static HTML page, bundle its folder into Hace's live `preview`
  let preview: {
    commit: string;
    page: string;
    files: Array<{ path: string; sha256: string; size: number; base64?: string }>;
  } | null = null;

  const htmlDeliverables = deliverables.filter((d) =>
    HTML_EXTS.has(path.extname(d.name).toLowerCase())
  );
  // Pick the entry HTML page: prefer the most recently modified HTML file (e.g. a new boards.html from Round 2),
  // breaking ties (within 10s) in favor of index.html.
  const rankedHtml = htmlDeliverables
    .map((d) => {
      const r = resolveSafeClientsPath(d.relPath);
      return { d, mtimeMs: r && !r.stat.isDirectory() ? r.stat.mtimeMs : 0 };
    })
    .filter((x) => x.mtimeMs > 0);
  const newestMtime = rankedHtml.reduce((m, x) => Math.max(m, x.mtimeMs), 0);
  const recentIndex = rankedHtml.find(
    (x) => x.d.name.toLowerCase() === 'index.html' && newestMtime - x.mtimeMs <= 10_000
  );
  const newestHtml = rankedHtml.sort((a, b) => b.mtimeMs - a.mtimeMs)[0];
  const entryHtml =
    recentIndex?.d ||
    newestHtml?.d ||
    htmlDeliverables.find((d) => d.name.toLowerCase() === 'index.html') ||
    htmlDeliverables[0];
  if (entryHtml) {
    const resolvedEntry = resolveSafeClientsPath(entryHtml.relPath);
    if (resolvedEntry && !resolvedEntry.stat.isDirectory()) {
      const rootDir = path.dirname(resolvedEntry.absPath);
      const entryPage = path.basename(resolvedEntry.absPath);
      const previewFiles: Array<{ path: string; sha256: string; size: number; base64?: string }> = [];
      const seenPaths = new Set<string>();

      const walkPreview = (dir: string, depth: number) => {
        if (depth > 5 || previewFiles.length >= MAX_PREVIEW_FILES) return;
        let entries: fs.Dirent[];
        try {
          entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const ent of entries) {
          if (previewFiles.length >= MAX_PREVIEW_FILES) break;
          if (ent.name.startsWith('.') || PREVIEW_SKIP_DIRS.has(ent.name)) continue;
          const abs = path.join(dir, ent.name);
          if (ent.isDirectory()) {
            walkPreview(abs, depth + 1);
            continue;
          }
          if (!ent.isFile()) continue;
          const fileExt = path.extname(ent.name).toLowerCase();
          if (!PREVIEW_EXTS.has(fileExt)) continue;
          const relPosix = path.relative(rootDir, abs).split(path.sep).join('/');
          if (!isValidPreviewRelPath(relPosix) || seenPaths.has(relPosix)) continue;
          try {
            const st = fs.statSync(abs);
            if (st.size <= 0 || st.size > MAX_SINGLE_FILE_BYTES) continue;
            ensureDownloadedIfNeeded(abs);
            const buf = fs.readFileSync(abs);
            if (buf.length <= 0 || buf.length > MAX_SINGLE_FILE_BYTES) continue;

            const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
            const isNewSha = !fileBuffersBySha.has(sha256);
            if (isNewSha) {
              if (totalUniqueBytes + buf.length > MAX_TOTAL_REVIEW_BYTES) continue;
              totalUniqueBytes += buf.length;
              fileBuffersBySha.set(sha256, buf);
            }

            const canInline =
              buf.length <= MAX_INLINE_FILE_BYTES &&
              totalInlineBytes + buf.length <= MAX_INLINE_TOTAL_BYTES;
            const inlineB64 = canInline ? buf.toString('base64') : undefined;
            if (inlineB64) totalInlineBytes += buf.length;

            seenPaths.add(relPosix);
            const fEntry: { path: string; sha256: string; size: number; base64?: string } = {
              path: relPosix,
              sha256,
              size: buf.length,
            };
            if (inlineB64) fEntry.base64 = inlineB64;
            previewFiles.push(fEntry);
          } catch {
            // Skip unreadable asset cleanly
          }
        }
      };

      walkPreview(rootDir, 0);
      if (previewFiles.length > 0 && seenPaths.has(entryPage)) {
        preview = {
          commit: `${stage.id}-r${roundNumber}`,
          page: entryPage,
          files: previewFiles,
        };
      }
    }
  }

  for (const item of deliverables) {
    const resolved = resolveSafeClientsPath(item.relPath);
    if (!resolved || resolved.stat.isDirectory()) continue;
    if (resolved.stat.size <= 0 || resolved.stat.size > MAX_SINGLE_FILE_BYTES) continue;

    try {
      ensureDownloadedIfNeeded(resolved.absPath);
      const buf = fs.readFileSync(resolved.absPath);
      if (buf.length <= 0 || buf.length > MAX_SINGLE_FILE_BYTES) continue;

      const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
      const isNewSha = !fileBuffersBySha.has(sha256);
      if (isNewSha) {
        if (totalUniqueBytes + buf.length > MAX_TOTAL_REVIEW_BYTES) continue;
        totalUniqueBytes += buf.length;
        fileBuffersBySha.set(sha256, buf);
      }

      const canInline =
        buf.length <= MAX_INLINE_FILE_BYTES &&
        totalInlineBytes + buf.length <= MAX_INLINE_TOTAL_BYTES;
      const inlineB64 = canInline ? buf.toString('base64') : undefined;
      if (inlineB64) totalInlineBytes += buf.length;

      const ext = path.extname(item.name).toLowerCase();
      // Skip video files for hosted review.hace.cloud until Phase V ships video review
      if (VIDEO_EXTS.has(ext)) continue;
      const safeName = cleanOneLine(item.name, 500);

      if (RASTER_EXTS.has(ext) && screenshots.length < 100) {
        const entry: {
          width: number;
          name: string;
          sha256: string;
          size: number;
          base64?: string;
        } = {
          width: inferImageWidth(safeName, buf),
          name: safeName,
          sha256,
          size: buf.length,
        };
        if (inlineB64) entry.base64 = inlineB64;
        screenshots.push(entry);
      } else if (attachments.length < 100) {
        const entry: {
          n: number;
          name: string;
          mime: string;
          sha256: string;
          size: number;
          base64?: string;
        } = {
          n: attachmentIndex++,
          name: safeName,
          mime: baseMimeType(safeName),
          sha256,
          size: buf.length,
        };
        if (inlineB64) entry.base64 = inlineB64;
        attachments.push(entry);
      }
    } catch {
      // Skip unreadable file cleanly
    }
  }

  if (screenshots.length === 0 && !preview) {
    throw new Error(
      'Hace review needs a web preview (.html) or screenshots (.png, .jpg, .webp, .gif). Review docs, PDFs, and video directly in Relay (or share from the Hace Mac app).'
    );
  }

  const expiresDays = Math.min(Math.max(Number(params.expiresDays) || 14, 1), 89);
  const expiresAt = new Date(Date.now() + expiresDays * 24 * 3600 * 1000).toISOString();

  const doneWhen = cleanMultiLine(
    stage.deliverables.length > 0
      ? stage.deliverables.join('\n')
      : stage.description || `Reviewer approves ${stage.title}`,
    9000
  );

  const specParts: string[] = [
    `Project: ${project.title}${project.client ? ` (${project.client})` : ''}`,
    `Stage ${stage.position}: ${stage.title}`,
  ];
  if (project.brief?.summary) {
    specParts.push('', 'Brief:', project.brief.summary);
  }
  if (project.brief?.requirements?.length) {
    specParts.push('', 'Requirements:', ...project.brief.requirements.map((r) => `- ${r}`));
  }
  if (stage.description) {
    specParts.push('', 'Stage goal:', stage.description);
  }
  if (stage.output_summary) {
    specParts.push('', 'Agent summary:', stage.output_summary);
  }
  const spec = cleanMultiLine(specParts.join('\n'), 180_000);

  const title = cleanOneLine(
    `${stage.title} — ${project.title}${roundNumber > 1 ? ` (Round ${roundNumber})` : ''}`,
    900
  );

  // Never send null for optional fields (per contract section 7.9)
  const body: Record<string, unknown> = {
    project: creds.project_id,
    title,
    expires_at: expiresAt,
    stage: {
      id: cleanOneLine(stage.id, 200),
      name: cleanOneLine(stage.title, 200),
      done_when: doneWhen,
    },
    reviewers,
    spec,
    screenshots,
    files: attachments,
  };
  if (preview) {
    body.preview = preview;
  } else if (screenshots.length === 0) {
    body.preview_omitted =
      'No screenshots or static web build in this stage; review the attached files in Details.';
  }
  if (latestPrior) {
    body.previous_review_id = latestPrior.id;
  }

  const idempotencyKey = `relay-${stage.id}-r${roundNumber}-${Date.now()}-${crypto
    .randomBytes(4)
    .toString('hex')}`;

  const createRes = await fetch(`${creds.base_url}/v1/reviews`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${creds.token}`,
      'Content-Type': 'application/json',
      'Idempotency-Key': idempotencyKey,
      'User-Agent': USER_AGENT,
    },
    body: JSON.stringify(body),
  });

  const createText = await createRes.text();
  if (!createRes.ok) {
    throw new Error(`Hace create failed (HTTP ${createRes.status}): ${createText.slice(0, 300)}`);
  }

  const created = JSON.parse(createText) as {
    review_id: string;
    links: HaceReviewLink[];
    upload_urls: Array<{ sha256: string; url: string }>;
  };

  let status: HaceReviewRecord['status'] =
    created.upload_urls && created.upload_urls.length > 0 ? 'uploading' : 'open';

  // Upload any non-inline files via PUT /v1/reviews/{id}/files/{sha256}
  for (const up of created.upload_urls || []) {
    const buf = fileBuffersBySha.get(up.sha256);
    if (!buf) continue;
    const uploadUrl = up.url.startsWith('http') ? up.url : `${creds.base_url}${up.url}`;
    const putRes = await fetch(uploadUrl, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${creds.token}`,
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(buf.length),
        'User-Agent': USER_AGENT,
      },
      body: new Uint8Array(buf),
    });
    const putText = await putRes.text();
    if (!putRes.ok) {
      throw new Error(
        `Hace file upload failed for ${up.sha256.slice(0, 12)} (HTTP ${putRes.status}): ${putText.slice(0, 200)}`
      );
    }
    try {
      const putJson = JSON.parse(putText) as { files_complete?: boolean };
      if (putJson.files_complete) {
        status = 'open';
      }
    } catch {
      // ignore
    }
  }

  // If there was a still-open prior review in the same mode, cancel it with replaced_by pointing to this new round
  if (latestPrior && (latestPrior.status === 'open' || latestPrior.status === 'uploading')) {
    try {
      await cancelHaceReview(latestPrior.id, `Superseded by round ${roundNumber}`, created.review_id);
    } catch {
      // Non-fatal
    }
  }

  const record = createHaceReviewRecord({
    id: created.review_id,
    project_id: project.id,
    stage_id: stage.id,
    mode,
    round_number: roundNumber,
    previous_review_id: latestPrior?.id || null,
    status,
    links: created.links || [],
    expires_at: expiresAt,
  });

  return record;
}

export async function fetchHaceReviewStatus(reviewId: string): Promise<{
  record: HaceReviewRecord;
  justBecameTerminal: boolean;
  payload?: HaceSignedPayload;
}> {
  const existing = getHaceReview(reviewId);
  if (!existing) throw new Error(`Hace review '${reviewId}' not found.`);

  if (TERMINAL_STATUSES.has(existing.status)) {
    return { record: existing, justBecameTerminal: false };
  }

  const creds = getHaceCreds(existing.mode);
  if (!creds) throw new Error(`Hace (${existing.mode}) credentials missing.`);

  const res = await fetch(`${creds.base_url}/v1/reviews/${existing.id}`, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${creds.token}`,
      'User-Agent': USER_AGENT,
    },
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Hace poll failed (HTTP ${res.status}): ${text.slice(0, 200)}`);
  }

  const body = JSON.parse(text) as { status?: string; payload?: string; sig?: string };
  const status = String(body.status || '');

  if (status === 'uploading' || status === 'open') {
    const updated =
      status !== existing.status
        ? updateHaceReview(existing.id, { status: status as 'uploading' | 'open' })!
        : existing;
    return { record: updated, justBecameTerminal: false };
  }

  // Terminal: MUST verify HMAC-SHA256 signature BEFORE trusting or storing
  const payload = verifyHaceResult(body, creds.hmac_key_hex, existing.id);
  const reviewerEmail = matchReviewerEmail(creds.hmac_key_hex, payload.reviewer, existing.links);

  const updated = updateHaceReview(existing.id, {
    status: payload.status,
    decision: payload.decision || null,
    reviewer_email: reviewerEmail,
    identity: payload.identity || null,
    summary: payload.summary || null,
    comments: payload.comments || [],
    decided_at: payload.decided_at || payload.expired_at || payload.canceled_at || null,
  })!;

  return { record: updated, justBecameTerminal: true, payload };
}

export async function cancelHaceReview(
  reviewId: string,
  reason?: string,
  replacedBy?: string
): Promise<HaceReviewRecord> {
  const existing = getHaceReview(reviewId);
  if (!existing) throw new Error(`Hace review '${reviewId}' not found.`);

  const creds = getHaceCreds(existing.mode);
  if (!creds) throw new Error(`Hace (${existing.mode}) credentials missing.`);

  const body: Record<string, unknown> = {};
  if (reason && reason.trim()) body.reason = reason.trim();
  if (replacedBy && replacedBy.trim()) body.replaced_by = replacedBy.trim();

  const hasBody = Object.keys(body).length > 0;
  const res = await fetch(`${creds.base_url}/v1/reviews/${existing.id}/cancel`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${creds.token}`,
      'User-Agent': USER_AGENT,
      ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(hasBody ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  const parsed = JSON.parse(text) as Record<string, unknown>;

  if (res.status === 409) {
    // Already completed or expired: verify signed result in error.details (contract section 5)
    const errObj = parsed.error as { details?: unknown } | undefined;
    if (errObj?.details) {
      const payload = verifyHaceResult(errObj.details, creds.hmac_key_hex, existing.id);
      const reviewerEmail = matchReviewerEmail(creds.hmac_key_hex, payload.reviewer, existing.links);
      return updateHaceReview(existing.id, {
        status: payload.status,
        decision: payload.decision || null,
        reviewer_email: reviewerEmail,
        identity: payload.identity || null,
        summary: payload.summary || null,
        comments: payload.comments || [],
        decided_at: payload.decided_at || payload.expired_at || null,
      })!;
    }
    throw new Error(`Hace cancel conflict: ${text.slice(0, 200)}`);
  }

  if (!res.ok) {
    throw new Error(`Hace cancel failed (HTTP ${res.status}): ${text.slice(0, 200)}`);
  }

  const payload = verifyHaceResult(parsed, creds.hmac_key_hex, existing.id);
  return updateHaceReview(existing.id, {
    status: 'canceled',
    decided_at: payload.canceled_at || new Date().toISOString(),
  })!;
}

export function formatHacePin(pin: HaceReviewComment['pin']): string {
  if ('element' in pin) return `element "${pin.element}"`;
  if (typeof pin.width === 'number') return `region (${pin.x}, ${pin.y}, width ${pin.width})`;
  return `point (${pin.x}, ${pin.y})`;
}

export function formatHaceChangesFeedback(review: HaceReviewRecord): string {
  const who = review.reviewer_email || 'Reviewer';
  const lines: string[] = [
    `Hace review Round ${review.round_number} (${review.id}) requested changes from ${who}.`,
  ];
  if (review.summary) {
    lines.push('', `Reviewer summary: ${review.summary}`);
  }
  if (review.comments && review.comments.length > 0) {
    lines.push('', 'Pinned comments to address:');
    review.comments.forEach((c, idx) => {
      lines.push(`${idx + 1}. [${formatHacePin(c.pin)}] ${c.text}`);
    });
  }
  lines.push(
    '',
    'Address every comment above, update the deliverable files in Dropbox, and summarize what changed for the next review round.'
  );
  return lines.join('\n');
}
