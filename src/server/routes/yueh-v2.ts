import { Router, type NextFunction, type Request, type Response } from 'express';
import fs from 'node:fs';
import multer from 'multer';
import path from 'node:path';
import {
  computeFileSha256,
  createYuehV2Device,
  deleteYuehV2PushSubByEndpoint,
  getAgent,
  getNeedsYouItem,
  getProject,
  getProjectWithStages,
  getRoutine,
  getRoutineRun,
  getStage,
  getUploadedFile,
  listAgents,
  listChatTurnEvents,
  listChatTurns,
  listNeedsYouItems,
  listProjects,
  listRoutineRuns,
  listRoutines,
  listStages,
  listYuehV2PushSubs,
  listYuehV2ReadBriefIds,
  makeId,
  markYuehV2BriefRead,
  recordUploadedFile,
  redeemPairingCode,
  UPLOADS_DIR,
  updateProject,
  updateRoutine,
  updateYuehV2Device,
  upsertYuehV2PushSub,
  verifyYuehV2Token,
  type YuehV2Device,
} from '../db/index.js';
import {
  buildStudioDigest,
  buildUsageAnalytics,
  cancelChatTurn,
  handleNeedsYouAnswer,
  intakeProject,
  setProjectPriority,
  startChatTurn,
} from '../services/orchestrator.js';
import {
  answerRoutineBatchItem,
  computeNextRoutineRun,
  getRoutineBatchUndoState,
  getZonedParts,
  launchRoutineRun,
  undoRoutineBatchAnswer,
} from '../services/routines.js';
import { eventBus, type StudioEvent } from '../services/event-bus.js';
import { workerHub } from '../services/worker-hub.js';
import { getMimeType } from '../services/dropbox-preview.js';
import {
  consumeWebAuthnChallenge,
  getOrCreateVapidKeys,
  issueWebAuthnChallenge,
  verifyWebAuthnAssertion,
} from '../services/yueh-v2-push.js';

export const yuehV2Router = Router();

const BRAIN_BASE_URL = (process.env.BRAIN_BASE_URL || 'https://lucy.tail0aec10.ts.net').replace(/\/+$/, '');
const MAX_CHAT_UPLOAD_BYTES = 100 * 1024 * 1024; // 100 MB chat uploads (lifted from 25 MB)

const chatUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => {
      fs.mkdirSync(UPLOADS_DIR, { recursive: true });
      cb(null, UPLOADS_DIR);
    },
    filename: (_req, file, cb) => {
      const safe = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
      cb(null, `${Date.now()}_${safe}`);
    },
  }),
  limits: { fileSize: MAX_CHAT_UPLOAD_BYTES },
});

interface AuthedRequest extends Request {
  yuehDevice?: YuehV2Device;
}

function extractBearer(req: Request): string {
  const auth = req.headers.authorization || '';
  if (auth.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim();
  const q = typeof req.query.token === 'string' ? req.query.token.trim() : '';
  return q;
}

function requireDeviceAuth(req: AuthedRequest, res: Response, next: NextFunction): void {
  const token = extractBearer(req);
  const device = verifyYuehV2Token(token);
  if (!device) {
    res.status(401).json({ error: 'Unauthorized. Pair this device first via POST /yueh/api/auth/pair.' });
    return;
  }
  req.yuehDevice = device;
  next();
}

// ---------- 1. Device Pairing, Auth, Settings & Face ID Passkeys ----------

yuehV2Router.post('/auth/pair', (req, res) => {
  const code = String(req.body?.code || '').trim();
  const name = String(req.body?.name || req.body?.device_name || 'Phone').trim();
  if (!code) {
    res.status(400).json({ error: 'Pairing code required.' });
    return;
  }
  // Redeem Relay's standard one-time Yueh pairing code and issue a Yueh v2 device token
  const redeemed = redeemPairingCode(code, `Yueh v2 · ${name}`);
  if (!redeemed) {
    res.status(400).json({ error: 'Invalid or expired pairing code.' });
    return;
  }
  const { device, token } = createYuehV2Device(name);
  res.status(201).json({
    device_id: device.id,
    name: device.name,
    token,
    vapid_public_key: getOrCreateVapidKeys().publicKey,
  });
});

yuehV2Router.get('/auth/me', requireDeviceAuth, (req: AuthedRequest, res) => {
  const dev = req.yuehDevice!;
  const pushSubs = listYuehV2PushSubs(dev.id);
  res.json({
    device: {
      id: dev.id,
      name: dev.name,
      has_passkey: Boolean(dev.passkey_credential_id && dev.passkey_public_key_spki),
      push_enabled: pushSubs.length > 0,
      quiet_hours_start: dev.quiet_hours_start,
      quiet_hours_end: dev.quiet_hours_end,
      push_batch_mode: dev.push_batch_mode,
      push_daily_brief: dev.push_daily_brief,
      last_seen_at: dev.last_seen_at,
    },
    vapid_public_key: getOrCreateVapidKeys().publicKey,
  });
});

yuehV2Router.patch('/auth/settings', requireDeviceAuth, (req: AuthedRequest, res) => {
  const dev = req.yuehDevice!;
  const body = req.body || {};
  const updated = updateYuehV2Device(dev.id, {
    name: typeof body.name === 'string' && body.name.trim() ? body.name.trim() : undefined,
    quiet_hours_start:
      body.quiet_hours_start !== undefined ? (body.quiet_hours_start ? String(body.quiet_hours_start) : null) : undefined,
    quiet_hours_end:
      body.quiet_hours_end !== undefined ? (body.quiet_hours_end ? String(body.quiet_hours_end) : null) : undefined,
    push_batch_mode:
      body.push_batch_mode === 'immediate' || body.push_batch_mode === '9am' || body.push_batch_mode === '9am_4pm'
        ? body.push_batch_mode
        : undefined,
    push_daily_brief: typeof body.push_daily_brief === 'boolean' ? body.push_daily_brief : undefined,
  });
  res.json({ device: updated });
});

yuehV2Router.post('/auth/passkey/register/challenge', requireDeviceAuth, (req: AuthedRequest, res) => {
  const dev = req.yuehDevice!;
  const challenge = issueWebAuthnChallenge(dev.id, 'register');
  const rpId = String(req.headers['x-forwarded-host'] || req.headers.host || 'localhost').split(':')[0];
  res.json({
    challenge,
    rp: { id: rpId, name: 'Yueh' },
    user: { id: dev.id, name: dev.name, displayName: dev.name },
    pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
    authenticatorSelection: {
      authenticatorAttachment: 'platform',
      userVerification: 'required',
      residentKey: 'preferred',
    },
  });
});

yuehV2Router.post('/auth/passkey/register', requireDeviceAuth, (req: AuthedRequest, res) => {
  const dev = req.yuehDevice!;
  const challenge = String(req.body?.challenge || '');
  const credentialId = String(req.body?.credential_id || '');
  const publicKeySpki = String(req.body?.public_key_spki || '');
  if (!consumeWebAuthnChallenge(challenge, dev.id, 'register')) {
    res.status(400).json({ error: 'Invalid or expired passkey registration challenge.' });
    return;
  }
  if (!credentialId || !publicKeySpki) {
    res.status(400).json({ error: 'credential_id and public_key_spki are required.' });
    return;
  }
  updateYuehV2Device(dev.id, {
    passkey_credential_id: credentialId,
    passkey_public_key_spki: publicKeySpki,
    passkey_sign_count: 0,
  });
  res.json({ ok: true, has_passkey: true });
});

yuehV2Router.post('/auth/passkey/verify/challenge', requireDeviceAuth, (req: AuthedRequest, res) => {
  const dev = req.yuehDevice!;
  if (!dev.passkey_credential_id) {
    res.status(400).json({ error: 'No passkey registered on this device.' });
    return;
  }
  const challenge = issueWebAuthnChallenge(dev.id, 'verify');
  const rpId = String(req.headers['x-forwarded-host'] || req.headers.host || 'localhost').split(':')[0];
  res.json({
    challenge,
    rpId,
    allowCredentials: [{ type: 'public-key', id: dev.passkey_credential_id }],
    userVerification: 'required',
  });
});

// ---------- 2. Web Push Subscriptions ----------

yuehV2Router.get('/push/vapid-key', requireDeviceAuth, (_req, res) => {
  res.json({ public_key: getOrCreateVapidKeys().publicKey });
});

yuehV2Router.post('/push/subscribe', requireDeviceAuth, (req: AuthedRequest, res) => {
  const endpoint = String(req.body?.endpoint || '').trim();
  const p256dh = String(req.body?.keys?.p256dh || req.body?.p256dh || '').trim();
  const auth = String(req.body?.keys?.auth || req.body?.auth || '').trim();
  if (!endpoint || !p256dh || !auth) {
    res.status(400).json({ error: 'endpoint, p256dh, and auth keys are required.' });
    return;
  }
  const sub = upsertYuehV2PushSub({
    device_id: req.yuehDevice!.id,
    endpoint,
    p256dh,
    auth,
  });
  res.status(201).json({ ok: true, id: sub.id });
});

yuehV2Router.delete('/push/subscribe', requireDeviceAuth, (req: AuthedRequest, res) => {
  const endpoint = String(req.body?.endpoint || '').trim();
  if (endpoint) deleteYuehV2PushSubByEndpoint(endpoint);
  res.json({ ok: true });
});

// ---------- 3. Live Change Stream (SSE) ----------

yuehV2Router.get('/events', requireDeviceAuth, (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();
  res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, at: new Date().toISOString() })}\n\n`);

  const onEvent = (ev: StudioEvent) => {
    try {
      res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
    } catch {
      // client closed
    }
  };
  eventBus.on('studio', onEvent);
  const keepalive = setInterval(() => {
    try {
      res.write(`: ping\n\n`);
    } catch {
      // ignore
    }
  }, 25_000);

  req.on('close', () => {
    clearInterval(keepalive);
    eventBus.off('studio', onEvent);
  });
});

// ---------- 4. Full-Text Needs You + Grouped Routine Batch Cards + 20s Undo ----------

yuehV2Router.get('/needs-you', requireDeviceAuth, (_req, res) => {
  const waiting = listNeedsYouItems({ state: 'waiting', limit: 200 }).items;
  const answeredToday = listNeedsYouItems({ state: 'answered', limit: 60 }).items.filter(
    (it) => Date.now() - Date.parse(it.answered_at || it.updated_at) < 24 * 3600_000
  );

  // Group routine decision_item cards by routine_run_id into ONE grouped batch card per run
  const groupedRuns = new Map<string, typeof waiting>();
  const standaloneWaiting: typeof waiting = [];

  for (const it of waiting) {
    const meta = (it.meta || {}) as { routine_run_id?: string; routine_card_type?: string };
    if (meta.routine_run_id && meta.routine_card_type === 'decision_item') {
      const arr = groupedRuns.get(meta.routine_run_id) || [];
      arr.push(it);
      groupedRuns.set(meta.routine_run_id, arr);
    } else {
      standaloneWaiting.push(it);
    }
  }

  const formatItem = (it: (typeof waiting)[number]) => {
    const project = it.project_id ? getProject(it.project_id) : null;
    const stage = it.stage_id ? getStage(it.stage_id) : null;
    const meta = (it.meta || {}) as Record<string, unknown>;
    return {
      id: it.id,
      kind: it.kind,
      title: it.title,
      body: it.body, // FULL text — zero 600-char cutoff
      risk: it.risk,
      machine: it.machine,
      from_agent:
        (typeof meta.agent_name === 'string' && meta.agent_name) ||
        (stage?.owner ? getAgent(stage.owner)?.name || stage.owner : null),
      project: project ? { id: project.id, title: project.title, client: project.client } : null,
      stage: stage ? { id: stage.id, title: stage.title, owner: stage.owner, state: stage.state } : null,
      answer_mode: it.answer_mode,
      require_face_id: it.require_face_id,
      state: it.state,
      options: it.options,
      files: (it.files || []).map((f) => ({
        ...f,
        stream_url: f.id ? `/yueh/api/files/${encodeURIComponent(f.id)}` : f.url,
      })),
      created_at: it.created_at,
      expires_at: it.expires_at,
      answered:
        it.state === 'answered'
          ? { option_id: it.answered_option_id, text: it.answered_text, at: it.answered_at }
          : null,
      meta,
    };
  };

  const routineBatches = Array.from(groupedRuns.entries()).map(([runId, items]) => {
    const run = getRoutineRun(runId);
    const routine = run ? getRoutine(run.routine_id) : null;
    const undo = getRoutineBatchUndoState(runId);
    return {
      id: `batch_${runId}`,
      kind: 'routine_batch',
      routine_run_id: runId,
      routine: routine ? { id: routine.id, name: routine.name, slug: routine.slug, agent_id: routine.agent_id } : null,
      title: `${routine?.name || 'Routine'} · ${run?.decision_payload?.items.length || items.length} items`,
      summary: run?.decision_payload?.summary || run?.summary || '',
      created_at: run?.started_at || items[0]?.created_at,
      expires_at: items[0]?.expires_at || null,
      undo_until: undo.undo_until,
      pending_item_numbers: undo.pending_item_numbers,
      items: (run?.decision_payload?.items || []).map((row) => ({
        ...row,
        default_edit_text: row.suggested_text || '',
      })),
    };
  });

  res.json({
    waiting: [...routineBatches, ...standaloneWaiting.map(formatItem)],
    handled_today: answeredToday.map(formatItem),
    waiting_count: routineBatches.length + standaloneWaiting.length,
  });
});

yuehV2Router.post('/needs-you/:itemId/answer', requireDeviceAuth, async (req: AuthedRequest, res) => {
  const itemId = String(req.params.itemId);
  const body = req.body || {};

  // Grouped routine batch row answer (`batch_<runId>`)
  if (itemId.startsWith('batch_')) {
    const runId = itemId.slice('batch_'.length);
    const itemNumber = Number(body.item_number);
    const optionId =
      body.option_id === 'edit' || body.option_id === 'skip' ? body.option_id : 'approve';
    const result = answerRoutineBatchItem({
      runId,
      itemNumber,
      optionId,
      answerText: typeof body.text === 'string' ? body.text : body.answer_text,
    });
    if (!result.ok) {
      res.status(result.statusCode || 400).json({ error: result.error });
      return;
    }
    res.json(result);
    return;
  }

  const existing = getNeedsYouItem(itemId);
  if (!existing) {
    res.status(404).json({ error: 'Item not found.' });
    return;
  }

  // Enforce Face ID passkey assertion if item requires Face ID
  if (existing.require_face_id && existing.answer_mode !== 'machine_only') {
    const dev = req.yuehDevice!;
    const pk = body.passkey;
    if (!dev.passkey_public_key_spki || !pk) {
      res.status(403).json({ error: 'Face ID passkey confirmation is required for this item.' });
      return;
    }
    if (!consumeWebAuthnChallenge(String(pk.challenge || ''), dev.id, 'verify')) {
      res.status(403).json({ error: 'Invalid or expired passkey challenge.' });
      return;
    }
    const origin = String(req.headers.origin || `https://${req.headers['x-forwarded-host'] || req.headers.host}`);
    const rpId = new URL(origin).hostname;
    const check = verifyWebAuthnAssertion({
      publicKeySpkiBase64: dev.passkey_public_key_spki,
      expectedOrigin: origin,
      expectedRpId: rpId,
      expectedChallenge: String(pk.challenge || ''),
      clientDataJSONBase64Url: String(pk.clientDataJSON || ''),
      authenticatorDataBase64Url: String(pk.authenticatorData || ''),
      signatureBase64Url: String(pk.signature || ''),
      previousSignCount: dev.passkey_sign_count,
    });
    if (!check.ok) {
      res.status(403).json({ error: check.error });
      return;
    }
    updateYuehV2Device(dev.id, { passkey_sign_count: check.newSignCount });
  }

  const out = await handleNeedsYouAnswer({
    itemId: existing.id,
    option_id: String(body.option_id || ''),
    text: typeof body.text === 'string' ? body.text : body.answer_text,
    device: `yueh-v2:${req.yuehDevice!.name}`,
  });
  if (!out.ok) {
    res.status(400).json({ error: out.error });
    return;
  }
  res.json(out);
});

yuehV2Router.post('/needs-you/routine-run/:runId/undo', requireDeviceAuth, (req, res) => {
  const itemNumber =
    req.body?.item_number !== undefined && req.body?.item_number !== null
      ? Number(req.body.item_number)
      : undefined;
  const result = undoRoutineBatchAnswer(String(req.params.runId), itemNumber);
  if (!result.ok) {
    res.status(result.statusCode || 400).json({ error: result.error });
    return;
  }
  res.json(result);
});

// ---------- 5. Authenticated File & Video Byte-Range Streaming ----------

yuehV2Router.get('/files/:fileId', requireDeviceAuth, (req, res) => {
  const rec = getUploadedFile(String(req.params.fileId));
  if (!rec || !rec.stored_path || !fs.existsSync(rec.stored_path)) {
    res.status(404).json({ error: 'File not found.' });
    return;
  }
  const stat = fs.statSync(rec.stored_path);
  const mime = rec.mime_type || getMimeType(rec.name);
  const range = req.headers.range;
  res.setHeader('Content-Type', mime);
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('X-Content-Type-Options', 'nosniff');

  if (range) {
    const m = range.match(/^bytes=(\d+)-(\d*)$/);
    if (m) {
      const start = Math.min(Number(m[1]), stat.size - 1);
      const end = m[2] ? Math.min(Number(m[2]), stat.size - 1) : stat.size - 1;
      res.status(206);
      res.setHeader('Content-Range', `bytes ${start}-${end}/${stat.size}`);
      res.setHeader('Content-Length', String(end - start + 1));
      fs.createReadStream(rec.stored_path, { start, end }).pipe(res);
      return;
    }
  }
  res.setHeader('Content-Length', String(stat.size));
  fs.createReadStream(rec.stored_path).pipe(res);
});

// ---------- 6. Daily Briefs Archive + Live Studio Digest ----------

yuehV2Router.get('/briefs', requireDeviceAuth, (req: AuthedRequest, res) => {
  const briefRoutines = listRoutines().filter((r) =>
    /(brief|meeting-prep|external-call|end-of-day|weekly-review)/i.test(r.slug)
  );
  const briefRoutineById = new Map(briefRoutines.map((r) => [r.id, r]));
  const readIds = listYuehV2ReadBriefIds(req.yuehDevice!.id);
  const runs = listRoutineRuns(undefined, 200)
    .filter((run) => briefRoutineById.has(run.routine_id))
    .map((run) => {
      const r = briefRoutineById.get(run.routine_id)!;
      const dateKey = getZonedParts(new Date(run.started_at), r.timezone || 'America/Denver').dateKey;
      return {
        id: run.id,
        date: dateKey,
        routine: { id: r.id, slug: r.slug, name: r.name, agent_id: r.agent_id },
        kind: run.kind,
        status: run.status,
        summary: run.summary,
        body: run.raw_output || run.summary,
        error: run.error,
        started_at: run.started_at,
        finished_at: run.finished_at,
        unread: !readIds.has(run.id),
      };
    });

  res.json({
    brief_routines: briefRoutines,
    briefs: runs,
    studio_digest: buildStudioDigest(),
  });
});

yuehV2Router.post('/briefs/:runId/read', requireDeviceAuth, (req: AuthedRequest, res) => {
  markYuehV2BriefRead(req.yuehDevice!.id, String(req.params.runId));
  res.json({ ok: true });
});

// ---------- 7. Agents & Full Chat History (with Luke's prompts & 100 MB uploads) ----------

yuehV2Router.get('/agents', requireDeviceAuth, (_req, res) => {
  const agents = listAgents().map((a) => ({
    id: a.id,
    name: a.name,
    title: a.title,
    specialty: a.specialty,
    machine_name: a.machine_name,
    status: a.status, // online | busy | offline
    active_task_id: a.active_task_id,
    last_seen_at: a.last_seen_at,
  }));
  res.json({ agents });
});

yuehV2Router.get('/chat/:agentId/history', requireDeviceAuth, (req, res) => {
  const agentId = String(req.params.agentId).toLowerCase();
  const limit = Math.max(1, Math.min(200, Number(req.query.limit) || 60));
  const turns = listChatTurns(agentId, limit)
    .reverse()
    .map((t) => ({
      id: t.id,
      agent_id: t.agent_id,
      conversation_id: t.conversation_id,
      project_id: t.project_id,
      prompt: t.prompt, // Luke's own sent text preserved across reloads
      files: (t.files || []).map((f) => ({
        ...f,
        stream_url: f.id ? `/yueh/api/files/${encodeURIComponent(f.id)}` : f.url,
      })),
      status: t.status,
      reply: t.reply,
      created_at: t.created_at,
      updated_at: t.updated_at,
      events: listChatTurnEvents(t.id),
    }));
  res.json({ agent_id: agentId, turns });
});

yuehV2Router.post(
  '/chat/:agentId/send',
  requireDeviceAuth,
  chatUpload.array('files', 10),
  async (req, res) => {
    const agentId = String(req.params.agentId).toLowerCase();
    const prompt = String(req.body?.prompt || '').trim();
    const uploadedFiles = ((req.files as Express.Multer.File[]) || []).map((f) => {
      const id = makeId('fil');
      const sha256 = computeFileSha256(f.path);
      recordUploadedFile({
        id,
        name: f.originalname,
        stored_path: f.path,
        mime_type: f.mimetype || getMimeType(f.originalname),
        size: f.size,
        sha256,
      });
      return {
        id,
        name: f.originalname,
        url: `/uploads/${path.basename(f.path)}`,
        mime_type: f.mimetype || getMimeType(f.originalname),
        size: f.size,
        sha256,
      };
    });
    if (!prompt && uploadedFiles.length === 0) {
      res.status(400).json({ error: 'Prompt or file required.' });
      return;
    }
    const { turn } = await startChatTurn({
      agent_id: agentId,
      prompt: prompt || 'See attached file(s).',
      project_id: typeof req.body?.project_id === 'string' ? req.body.project_id : null,
      files: uploadedFiles,
    });
    res.status(201).json({ turn });
  }
);

yuehV2Router.post('/chat/turns/:turnId/cancel', requireDeviceAuth, (req, res) => {
  const turn = cancelChatTurn(String(req.params.turnId));
  if (!turn) {
    res.status(404).json({ error: 'Turn not found.' });
    return;
  }
  res.json({ turn });
});

// ---------- 8. Studio (Projects, Routines, Mac Status, Spend) ----------

yuehV2Router.get('/studio', requireDeviceAuth, (_req, res) => {
  const projects = listProjects().map((p) => {
    const stages = listStages(p.id);
    return {
      ...p,
      stages: stages.map((s) => ({
        id: s.id,
        position: s.position,
        title: s.title,
        owner: s.owner,
        state: s.state,
      })),
    };
  });
  const routines = listRoutines();
  const recentRuns = listRoutineRuns(undefined, 80);
  const telemetry = workerHub.getAllAgentTelemetry();
  const macs = listAgents().map((a) => {
    const t = telemetry[a.id];
    return {
      agent_id: a.id,
      agent_name: a.name,
      machine_name: a.machine_name,
      connected: Boolean(t?.connected || a.status !== 'offline'),
      status: a.status,
      active_stages: t?.activeStages ?? 0,
      max_concurrent_stages: a.max_concurrent_stages ?? t?.maxConcurrentStages ?? 1,
      weekly_pct: t?.planUsage?.weeklyPct ?? null,
      five_hour_pct: t?.planUsage?.fiveHourPct ?? null,
      resets_at: t?.planUsage?.resetsAt ?? null,
      disk_free_gb: t?.diskHealth?.freeGb ?? null,
      disk_total_gb: t?.diskHealth?.totalGb ?? null,
      disk_free_pct: t?.diskHealth?.freePct ?? null,
      claude_account: t?.providerAccounts?.claude ?? null,
      codex_account: t?.providerAccounts?.codex ?? null,
      gemini_account: t?.providerAccounts?.gemini ?? null,
      updated_at: t?.updatedAt ? new Date(t.updatedAt).toISOString() : a.last_seen_at,
    };
  });

  res.json({
    projects,
    routines,
    recent_runs: recentRuns,
    macs,
    usage_7d: buildUsageAnalytics('7d'),
  });
});

yuehV2Router.post('/projects', requireDeviceAuth, async (req, res) => {
  const title = String(req.body?.title || '').trim();
  if (!title) {
    res.status(400).json({ error: 'Project title required.' });
    return;
  }
  const { project } = await intakeProject({
    title,
    direction: String(req.body?.direction || '').trim(),
    client: String(req.body?.client || '').trim(),
    source: 'yueh',
    links: Array.isArray(req.body?.links) ? req.body.links.map(String) : [],
    autonomy_mode: req.body?.autonomy_mode === 'brief_and_final' ? 'brief_and_final' : 'checkpoints',
    async_planning: true,
  });
  res.status(201).json({ project });
});

yuehV2Router.patch('/projects/:id', requireDeviceAuth, (req, res) => {
  const id = String(req.params.id);
  const existing = getProject(id);
  if (!existing) {
    res.status(404).json({ error: 'Project not found.' });
    return;
  }
  if (req.body?.priority !== undefined) {
    const p = Number(req.body.priority);
    if (p === 0 || p === 1 || p === 2) setProjectPriority(id, p);
  }
  if (req.body?.state === 'paused' || req.body?.state === 'in_progress') {
    updateProject(id, { state: req.body.state });
  }
  res.json({ project: getProjectWithStages(id) });
});

yuehV2Router.patch('/routines/:id', requireDeviceAuth, (req, res) => {
  const existing = getRoutine(String(req.params.id));
  if (!existing) {
    res.status(404).json({ error: 'Routine not found.' });
    return;
  }
  const enabled = typeof req.body?.enabled === 'boolean' ? req.body.enabled : existing.enabled;
  const nextRun =
    enabled && !existing.enabled ? computeNextRoutineRun(existing, new Date()) : existing.next_run_at;
  const routine = updateRoutine(existing.id, { enabled, next_run_at: nextRun });
  res.json({ routine });
});

yuehV2Router.post('/routines/:id/run', requireDeviceAuth, (req, res) => {
  const result = launchRoutineRun(String(req.params.id), {
    kind: req.body?.dry_run ? 'dry_run' : 'manual',
    dryRun: Boolean(req.body?.dry_run),
  });
  if (!result.ok) {
    res.status(result.statusCode || 400).json({ error: result.error });
    return;
  }
  res.status(201).json({ run: result.run });
});

// ---------- 9. Brain Proxy + Apple Shortcut Inbox (forwards to Lucy's Mac) ----------

function getBrainAuthHeaders(): Record<string, string> {
  const fromEnv = String(process.env.BRAIN_API_TOKEN || '').trim();
  if (fromEnv) return { Authorization: `Bearer ${fromEnv}` };
  try {
    const dataDir = process.env.RELAY_DATA_DIR || path.resolve(process.cwd(), 'data');
    const tokPath = path.join(dataDir, 'brain-token');
    if (fs.existsSync(tokPath)) {
      const fromFile = fs.readFileSync(tokPath, 'utf8').trim();
      if (fromFile) return { Authorization: `Bearer ${fromFile}` };
    }
  } catch {
    // non-fatal
  }
  return {};
}

async function proxyBrainGet(targetPathAndQuery: string, req: Request, res: Response): Promise<void> {
  try {
    const headers: Record<string, string> = { ...getBrainAuthHeaders() };
    if (req.headers.range) headers.Range = String(req.headers.range);
    const upstream = await fetch(`${BRAIN_BASE_URL}${targetPathAndQuery}`, { headers });
    res.status(upstream.status);
    for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'cache-control']) {
      const val = upstream.headers.get(h);
      if (val) res.setHeader(h, val);
    }
    const buf = Buffer.from(await upstream.arrayBuffer());
    res.end(buf);
  } catch (err) {
    res.status(502).json({ error: `Lucy's Mac isn't answering (${(err as Error).message}).` });
  }
}

yuehV2Router.get('/brain/items', requireDeviceAuth, (req, res) => {
  const qs = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
  void proxyBrainGet(`/api/items${qs}`, req, res);
});

yuehV2Router.get('/brain/items/:id', requireDeviceAuth, (req, res) => {
  void proxyBrainGet(`/api/items/${encodeURIComponent(String(req.params.id))}`, req, res);
});

yuehV2Router.post('/brain/items/:id', requireDeviceAuth, async (req, res) => {
  try {
    const upstream = await fetch(`${BRAIN_BASE_URL}/api/items/${encodeURIComponent(String(req.params.id))}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Brain': '1', ...getBrainAuthHeaders() },
      body: JSON.stringify(req.body || {}),
    });
    const text = await upstream.text();
    res.status(upstream.status).type('application/json').send(text);
  } catch (err) {
    res.status(502).json({ error: `Lucy's Mac isn't answering (${(err as Error).message}).` });
  }
});

yuehV2Router.get('/brain/choices', requireDeviceAuth, (req, res) => {
  void proxyBrainGet('/api/choices', req, res);
});

yuehV2Router.get('/brain/library/{*splat}', requireDeviceAuth, (req, res) => {
  const subPath = req.path.replace(/^\/brain/, '');
  void proxyBrainGet(subPath, req, res);
});

async function forwardBrainInbox(req: Request, res: Response): Promise<void> {
  try {
    const qs = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
    const ct = String(req.headers['content-type'] || 'application/json');
    const isJson = ct.includes('application/json');
    const fetchBody: BodyInit = isJson
      ? JSON.stringify(req.body || {})
      : new Uint8Array(Buffer.isBuffer(req.body) ? req.body : Buffer.from(String(req.body || '')));
    const upstream = await fetch(`${BRAIN_BASE_URL}/inbox${qs}`, {
      method: 'POST',
      headers: { 'Content-Type': ct, 'X-Brain': '1', ...getBrainAuthHeaders() },
      body: fetchBody,
    });
    const text = await upstream.text();
    res.status(upstream.status).type('application/json').send(text);
  } catch (err) {
    res.status(502).json({ error: `Lucy's Mac isn't answering (${(err as Error).message}).` });
  }
}

yuehV2Router.post('/brain/inbox', requireDeviceAuth, (req, res) => {
  void forwardBrainInbox(req, res);
});

yuehV2Router.post('/shortcut/inbox', requireDeviceAuth, (req, res) => {
  void forwardBrainInbox(req, res);
});
