export interface Env {
  DB: D1Database;
  RELAY_HUB_SECRET: string;
}

interface AgencyRow {
  id: string;
  name: string;
  api_key_hash: string;
  api_key_prefix: string;
  webhook_url: string | null;
  webhook_secret: string;
  active: number;
  created_at: string;
  updated_at: string;
}

interface RequestRow {
  id: string;
  agency_id: string;
  external_ref: string | null;
  idempotency_key: string | null;
  kind: string;
  task_type: string;
  title: string;
  client: string;
  direction: string;
  inputs_json: string;
  callback_url: string | null;
  status: string;
  relay_project_id: string | null;
  relay_stage_id: string | null;
  progress_text: string | null;
  hace_links_json: string;
  deliverables_json: string;
  stages_json: string;
  error_message: string | null;
  claimed_at: string | null;
  completed_at: string | null;
  created_at: string;
  updated_at: string;
}

interface EventRow {
  id: string;
  request_id: string;
  agency_id: string;
  direction: string;
  event_type: string;
  payload_json: string;
  relay_acked_at: string | null;
  webhook_status: string;
  webhook_attempts: number;
  webhook_next_retry_at: string | null;
  webhook_last_status: number | null;
  webhook_last_error: string | null;
  created_at: string;
}

const VALID_KINDS = new Set(['task', 'project']);
const VALID_STATUSES = new Set([
  'queued',
  'accepted',
  'waiting_approval',
  'in_progress',
  'review_ready',
  'completed',
  'failed',
  'canceled',
]);
const RETRY_DELAYS_SEC = [120, 600, 1800, 7200, 21600]; // 2m, 10m, 30m, 2h, 6h

function nowIso(): string {
  return new Date().toISOString();
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

function randomHex(bytes: number): string {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
}

async function sha256Hex(input: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
}

async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(message));
  return Array.from(new Uint8Array(sig), (b) => b.toString(16).padStart(2, '0')).join('');
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function extractBearer(req: Request): string {
  const auth = req.headers.get('authorization') || '';
  if (auth.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim();
  const alt = req.headers.get('x-api-key') || req.headers.get('x-relay-key') || '';
  return alt.trim();
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function validateWebhookUrl(raw: unknown): { ok: true; url: string | null } | { ok: false; error: string } {
  if (raw === null || raw === undefined || String(raw).trim() === '') {
    return { ok: true, url: null };
  }
  const str = String(raw).trim();
  let parsed: URL;
  try {
    parsed = new URL(str);
  } catch {
    return { ok: false, error: 'Invalid webhook URL.' };
  }
  if (parsed.protocol !== 'https:') {
    return { ok: false, error: 'Webhook URL must use https://.' };
  }
  const host = parsed.hostname.toLowerCase();
  if (
    host === 'localhost' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === '127.0.0.1' ||
    host === '0.0.0.0' ||
    host.startsWith('10.') ||
    host.startsWith('192.168.') ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    host.startsWith('169.254.') ||
    host === '::1' ||
    host.startsWith('[fc') ||
    host.startsWith('[fd') ||
    host.startsWith('[fe80')
  ) {
    return { ok: false, error: 'Webhook URL cannot point to localhost or private network addresses.' };
  }
  return { ok: true, url: parsed.toString() };
}

function serializeRequest(row: RequestRow) {
  return {
    id: row.id,
    agency_id: row.agency_id,
    external_ref: row.external_ref,
    idempotency_key: row.idempotency_key,
    kind: row.kind,
    task_type: row.task_type,
    title: row.title,
    client: row.client,
    direction: row.direction,
    inputs: safeJsonParse<Record<string, unknown>>(row.inputs_json, {}),
    callback_url: row.callback_url,
    status: row.status,
    relay_project_id: row.relay_project_id,
    relay_stage_id: row.relay_stage_id,
    progress_text: row.progress_text,
    hace_links: safeJsonParse<unknown[]>(row.hace_links_json, []),
    deliverables: safeJsonParse<unknown[]>(row.deliverables_json, []),
    stages: safeJsonParse<unknown[]>(row.stages_json, []),
    error_message: row.error_message,
    claimed_at: row.claimed_at,
    completed_at: row.completed_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function serializeEvent(row: EventRow) {
  return {
    id: row.id,
    request_id: row.request_id,
    agency_id: row.agency_id,
    direction: row.direction,
    event_type: row.event_type,
    payload: safeJsonParse<Record<string, unknown>>(row.payload_json, {}),
    relay_acked_at: row.relay_acked_at,
    webhook_status: row.webhook_status,
    webhook_attempts: row.webhook_attempts,
    webhook_next_retry_at: row.webhook_next_retry_at,
    webhook_last_status: row.webhook_last_status,
    webhook_last_error: row.webhook_last_error,
    created_at: row.created_at,
  };
}

async function authenticateAgency(req: Request, env: Env): Promise<AgencyRow | null> {
  const token = extractBearer(req);
  if (!token) return null;
  const hash = await sha256Hex(token);
  const row = await env.DB.prepare(
    'SELECT * FROM agencies WHERE api_key_hash = ? AND active = 1 LIMIT 1'
  )
    .bind(hash)
    .first<AgencyRow>();
  return row || null;
}

function authenticateHub(req: Request, env: Env): boolean {
  const secret = (env.RELAY_HUB_SECRET || '').trim();
  if (!secret) return false;
  const token = extractBearer(req);
  if (!token) return false;
  return timingSafeEqual(token, secret);
}

async function readJsonBody(req: Request): Promise<Record<string, unknown> | null> {
  try {
    const parsed = await req.json();
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

async function deliverWebhookEvent(env: Env, eventId: string): Promise<void> {
  const ev = await env.DB.prepare('SELECT * FROM request_events WHERE id = ? LIMIT 1')
    .bind(eventId)
    .first<EventRow>();
  if (!ev || ev.webhook_status === 'delivered' || ev.webhook_status === 'none') return;

  const reqRow = await env.DB.prepare('SELECT * FROM requests WHERE id = ? LIMIT 1')
    .bind(ev.request_id)
    .first<RequestRow>();
  const agency = await env.DB.prepare('SELECT * FROM agencies WHERE id = ? LIMIT 1')
    .bind(ev.agency_id)
    .first<AgencyRow>();
  if (!reqRow || !agency) return;

  const targetUrl = (reqRow.callback_url || agency.webhook_url || '').trim();
  if (!targetUrl) {
    await env.DB.prepare("UPDATE request_events SET webhook_status = 'none' WHERE id = ?")
      .bind(ev.id)
      .run();
    return;
  }

  const ts = Math.floor(Date.now() / 1000);
  const bodyObj = {
    id: ev.id,
    event: ev.event_type,
    created_at: ev.created_at,
    agency_id: ev.agency_id,
    request: serializeRequest(reqRow),
    data: safeJsonParse<Record<string, unknown>>(ev.payload_json, {}),
  };
  const rawBody = JSON.stringify(bodyObj);
  const sig = await hmacSha256Hex(agency.webhook_secret, `${ts}.${rawBody}`);

  const nextAttempt = (ev.webhook_attempts || 0) + 1;
  let httpStatus: number | null = null;
  let errText: string | null = null;
  let delivered = false;

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);
    try {
      const resp = await fetch(targetUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'User-Agent': 'Relay-Cloud-Gateway/1.0',
          'X-Relay-Event': ev.event_type,
          'X-Relay-Delivery': ev.id,
          'X-Relay-Timestamp': String(ts),
          'X-Relay-Signature': `t=${ts},v1=${sig}`,
        },
        body: rawBody,
        signal: controller.signal,
      });
      httpStatus = resp.status;
      if (resp.status >= 200 && resp.status < 300) {
        delivered = true;
      } else {
        const snippet = (await resp.text()).slice(0, 300);
        errText = `HTTP ${resp.status}${snippet ? `: ${snippet}` : ''}`;
      }
    } finally {
      clearTimeout(timer);
    }
  } catch (err) {
    errText = (err as Error).message || 'Webhook delivery failed';
  }

  if (delivered) {
    await env.DB.prepare(
      `UPDATE request_events
       SET webhook_status = 'delivered',
           webhook_attempts = ?,
           webhook_next_retry_at = NULL,
           webhook_last_status = ?,
           webhook_last_error = NULL
       WHERE id = ?`
    )
      .bind(nextAttempt, httpStatus, ev.id)
      .run();
    return;
  }

  const delayIdx = nextAttempt - 1;
  if (delayIdx < RETRY_DELAYS_SEC.length) {
    const nextRetryIso = new Date(Date.now() + RETRY_DELAYS_SEC[delayIdx] * 1000).toISOString();
    await env.DB.prepare(
      `UPDATE request_events
       SET webhook_status = 'pending',
           webhook_attempts = ?,
           webhook_next_retry_at = ?,
           webhook_last_status = ?,
           webhook_last_error = ?
       WHERE id = ?`
    )
      .bind(nextAttempt, nextRetryIso, httpStatus, errText, ev.id)
      .run();
  } else {
    await env.DB.prepare(
      `UPDATE request_events
       SET webhook_status = 'failed',
           webhook_attempts = ?,
           webhook_next_retry_at = NULL,
           webhook_last_status = ?,
           webhook_last_error = ?
       WHERE id = ?`
    )
      .bind(nextAttempt, httpStatus, errText, ev.id)
      .run();
  }
}

async function processDueWebhookRetries(env: Env): Promise<number> {
  const now = nowIso();
  const rows = await env.DB.prepare(
    `SELECT id FROM request_events
     WHERE webhook_status = 'pending'
       AND (webhook_next_retry_at IS NULL OR webhook_next_retry_at <= ?)
     ORDER BY created_at ASC
     LIMIT 25`
  )
    .bind(now)
    .all<{ id: string }>();
  const list = rows.results || [];
  for (const r of list) {
    await deliverWebhookEvent(env, r.id);
  }
  return list.length;
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    const pathname = url.pathname.replace(/\/+$/, '') || '/';
    const method = req.method.toUpperCase();

    // Public health check
    if (method === 'GET' && (pathname === '/' || pathname === '/health')) {
      return json({ ok: true, service: 'relay-cloud-gateway', version: '1.0.0' });
    }

    // =========================================================================
    // AGENCY OS PUBLIC API (/v1/*)
    // =========================================================================
    if (pathname.startsWith('/v1/')) {
      const agency = await authenticateAgency(req, env);
      if (!agency) {
        return json(
          { error: 'Unauthorized. Send Authorization: Bearer <agency_api_key>.' },
          401
        );
      }

      // GET /v1/me — verify key + see agency metadata
      if (method === 'GET' && pathname === '/v1/me') {
        return json({
          agency: {
            id: agency.id,
            name: agency.name,
            webhook_url: agency.webhook_url,
            active: Boolean(agency.active),
          },
        });
      }

      // POST /v1/requests — submit a new task or project
      if (method === 'POST' && pathname === '/v1/requests') {
        const body = await readJsonBody(req);
        if (!body) return json({ error: 'Invalid JSON body.' }, 400);

        const title = String(body.title || body.name || '').trim().slice(0, 180);
        if (!title) return json({ error: 'Missing required field: title.' }, 400);

        const rawKind = String(body.kind || 'task').trim().toLowerCase();
        const kind = VALID_KINDS.has(rawKind) ? rawKind : 'task';
        const taskType = String(body.task_type || 'general')
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9_-]/g, '_')
          .slice(0, 64) || 'general';
        const client = String(body.client || body.company || '').trim().slice(0, 120);
        const direction = String(body.direction || body.description || '').trim().slice(0, 8000);
        const externalRef =
          typeof body.external_ref === 'string' && body.external_ref.trim()
            ? body.external_ref.trim().slice(0, 160)
            : null;
        const headerIdem = req.headers.get('idempotency-key');
        const idempotencyKey =
          (headerIdem && headerIdem.trim()) ||
          (typeof body.idempotency_key === 'string' && body.idempotency_key.trim()) ||
          null;

        const cbCheck = validateWebhookUrl(body.callback_url);
        if (!cbCheck.ok) return json({ error: cbCheck.error }, 400);

        const inputs =
          body.inputs && typeof body.inputs === 'object' && !Array.isArray(body.inputs)
            ? (body.inputs as Record<string, unknown>)
            : {};

        if (taskType === 'website_launch_video') {
          const siteUrl = String(inputs.url || body.url || '').trim();
          if (!siteUrl || !/^https?:\/\//i.test(siteUrl)) {
            return json(
              {
                error:
                  'website_launch_video requests require inputs.url (a live http:// or https:// website URL).',
              },
              400
            );
          }
          inputs.url = siteUrl;
        }

        // Idempotency check
        if (idempotencyKey) {
          const existing = await env.DB.prepare(
            'SELECT * FROM requests WHERE agency_id = ? AND idempotency_key = ? LIMIT 1'
          )
            .bind(agency.id, idempotencyKey)
            .first<RequestRow>();
          if (existing) {
            return json({ deduplicated: true, request: serializeRequest(existing) }, 200);
          }
        }

        const id = `req_${randomHex(8)}`;
        const ts = nowIso();
        await env.DB.prepare(
          `INSERT INTO requests (
             id, agency_id, external_ref, idempotency_key, kind, task_type,
             title, client, direction, inputs_json, callback_url,
             status, progress_text, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', 'Queued for Relay', ?, ?)`
        )
          .bind(
            id,
            agency.id,
            externalRef,
            idempotencyKey,
            kind,
            taskType,
            title,
            client,
            direction,
            JSON.stringify(inputs),
            cbCheck.url,
            ts,
            ts
          )
          .run();

        const created = await env.DB.prepare('SELECT * FROM requests WHERE id = ? LIMIT 1')
          .bind(id)
          .first<RequestRow>();

        return json({ deduplicated: false, request: serializeRequest(created!) }, 201);
      }

      // GET /v1/requests — list agency's requests
      if (method === 'GET' && pathname === '/v1/requests') {
        const statusFilter = url.searchParams.get('status')?.trim() || null;
        const externalRef = url.searchParams.get('external_ref')?.trim() || null;
        const limit = Math.min(Math.max(Number(url.searchParams.get('limit') || 50), 1), 200);

        let sql = 'SELECT * FROM requests WHERE agency_id = ?';
        const binds: unknown[] = [agency.id];
        if (statusFilter) {
          sql += ' AND status = ?';
          binds.push(statusFilter);
        }
        if (externalRef) {
          sql += ' AND external_ref = ?';
          binds.push(externalRef);
        }
        sql += ' ORDER BY created_at DESC LIMIT ?';
        binds.push(limit);

        const rows = await env.DB.prepare(sql).bind(...binds).all<RequestRow>();
        return json({ requests: (rows.results || []).map(serializeRequest) });
      }

      // /v1/requests/:id[/feedback|/cancel]
      const reqMatch = pathname.match(/^\/v1\/requests\/(req_[a-f0-9]+)(?:\/(feedback|cancel))?$/);
      if (reqMatch) {
        const reqId = reqMatch[1];
        const subAction = reqMatch[2] || null;
        const row = await env.DB.prepare(
          'SELECT * FROM requests WHERE id = ? AND agency_id = ? LIMIT 1'
        )
          .bind(reqId, agency.id)
          .first<RequestRow>();
        if (!row) return json({ error: 'Request not found.' }, 404);

        if (method === 'GET' && !subAction) {
          const evRows = await env.DB.prepare(
            'SELECT * FROM request_events WHERE request_id = ? ORDER BY created_at ASC LIMIT 100'
          )
            .bind(reqId)
            .all<EventRow>();
          return json({
            request: serializeRequest(row),
            events: (evRows.results || []).map(serializeEvent),
          });
        }

        if (method === 'POST' && subAction === 'feedback') {
          const body = await readJsonBody(req);
          const message = String(body?.message || body?.feedback || body?.notes || '').trim();
          if (!message) return json({ error: 'Missing required field: message.' }, 400);

          const evId = `evt_${randomHex(8)}`;
          const ts = nowIso();
          await env.DB.prepare(
            `INSERT INTO request_events (
               id, request_id, agency_id, direction, event_type, payload_json, webhook_status, created_at
             ) VALUES (?, ?, ?, 'os_to_relay', 'os.feedback', ?, 'none', ?)`
          )
            .bind(
              evId,
              row.id,
              agency.id,
              JSON.stringify({
                message: message.slice(0, 6000),
                author: typeof body?.author === 'string' ? body.author.trim().slice(0, 120) : null,
              }),
              ts
            )
            .run();

          return json({ ok: true, event_id: evId, request_id: row.id }, 202);
        }

        if (method === 'POST' && subAction === 'cancel') {
          const body = await readJsonBody(req);
          const reason = String(body?.reason || '').trim().slice(0, 500) || null;
          const ts = nowIso();
          if (row.status === 'queued') {
            await env.DB.prepare(
              `UPDATE requests
               SET status = 'canceled', progress_text = 'Canceled before Relay claimed', updated_at = ?, completed_at = ?
               WHERE id = ?`
            )
              .bind(ts, ts, row.id)
              .run();
            const updated = await env.DB.prepare('SELECT * FROM requests WHERE id = ? LIMIT 1')
              .bind(row.id)
              .first<RequestRow>();
            return json({ ok: true, request: serializeRequest(updated!) });
          }

          const evId = `evt_${randomHex(8)}`;
          await env.DB.prepare(
            `INSERT INTO request_events (
               id, request_id, agency_id, direction, event_type, payload_json, webhook_status, created_at
             ) VALUES (?, ?, ?, 'os_to_relay', 'os.cancel', ?, 'none', ?)`
          )
            .bind(evId, row.id, agency.id, JSON.stringify({ reason }), ts)
            .run();
          return json({ ok: true, event_id: evId, status: 'cancel_requested' }, 202);
        }
      }

      return json({ error: 'Not found.' }, 404);
    }

    // =========================================================================
    // RELAY HUB INTERNAL API (/hub/*) — Outbound only from Luke's M2 Pro
    // =========================================================================
    if (pathname.startsWith('/hub/')) {
      if (!authenticateHub(req, env)) {
        return json({ error: 'Unauthorized hub token.' }, 401);
      }

      // GET /hub/poll — Relay pulls queued requests + unacked OS feedback/cancel events
      if (method === 'GET' && pathname === '/hub/poll') {
        const queuedRows = await env.DB.prepare(
          `SELECT * FROM requests WHERE status = 'queued' ORDER BY created_at ASC LIMIT 20`
        ).all<RequestRow>();
        const inboundEvents = await env.DB.prepare(
          `SELECT * FROM request_events
           WHERE direction = 'os_to_relay' AND relay_acked_at IS NULL
           ORDER BY created_at ASC LIMIT 50`
        ).all<EventRow>();

        return json({
          ok: true,
          queued_requests: (queuedRows.results || []).map(serializeRequest),
          inbound_events: (inboundEvents.results || []).map(serializeEvent),
        });
      }

      // GET /hub/requests — list recent requests across all agencies for Relay Studio UI
      if (method === 'GET' && pathname === '/hub/requests') {
        const limit = Math.min(Math.max(Number(url.searchParams.get('limit') || 50), 1), 200);
        const rows = await env.DB.prepare(
          `SELECT * FROM requests ORDER BY created_at DESC LIMIT ?`
        )
          .bind(limit)
          .all<RequestRow>();
        return json({ requests: (rows.results || []).map(serializeRequest) });
      }

      // POST /hub/requests/:id/claim — Relay claims a queued request and attaches its project_id
      const claimMatch = pathname.match(/^\/hub\/requests\/(req_[a-f0-9]+)\/claim$/);
      if (method === 'POST' && claimMatch) {
        const reqId = claimMatch[1];
        const body = (await readJsonBody(req)) || {};
        const ts = nowIso();
        const status =
          typeof body.status === 'string' && VALID_STATUSES.has(body.status)
            ? body.status
            : 'accepted';
        const relayProjectId =
          typeof body.relay_project_id === 'string' ? body.relay_project_id.trim() : null;
        const relayStageId =
          typeof body.relay_stage_id === 'string' ? body.relay_stage_id.trim() : null;
        const progressText =
          typeof body.progress_text === 'string'
            ? body.progress_text.trim().slice(0, 500)
            : 'Accepted by Relay';

        const res = await env.DB.prepare(
          `UPDATE requests
           SET status = ?,
               relay_project_id = COALESCE(?, relay_project_id),
               relay_stage_id = COALESCE(?, relay_stage_id),
               progress_text = ?,
               claimed_at = COALESCE(claimed_at, ?),
               updated_at = ?
           WHERE id = ? AND status = 'queued'`
        )
          .bind(status, relayProjectId, relayStageId, progressText, ts, ts, reqId)
          .run();

        const row = await env.DB.prepare('SELECT * FROM requests WHERE id = ? LIMIT 1')
          .bind(reqId)
          .first<RequestRow>();
        if (!row) return json({ error: 'Request not found.' }, 404);

        const claimed = (res.meta?.changes || 0) > 0;
        if (claimed) {
          const agency = await env.DB.prepare('SELECT webhook_url FROM agencies WHERE id = ? LIMIT 1')
            .bind(row.agency_id)
            .first<{ webhook_url: string | null }>();
          const hasWebhook = Boolean((row.callback_url || agency?.webhook_url || '').trim());
          const evId = `evt_${randomHex(8)}`;
          const eventType = status === 'waiting_approval' ? 'request.waiting_approval' : 'request.accepted';
          await env.DB.prepare(
            `INSERT INTO request_events (
               id, request_id, agency_id, direction, event_type, payload_json, webhook_status, created_at
             ) VALUES (?, ?, ?, 'relay_to_os', ?, ?, ?, ?)`
          )
            .bind(
              evId,
              row.id,
              row.agency_id,
              eventType,
              JSON.stringify({ status, progress_text: progressText, relay_project_id: relayProjectId }),
              hasWebhook ? 'pending' : 'none',
              ts
            )
            .run();
          if (hasWebhook) {
            ctx.waitUntil(deliverWebhookEvent(env, evId));
          }
        }

        return json({ ok: true, claimed, request: serializeRequest(row) });
      }

      // POST /hub/requests/:id/update — Relay publishes status, Hace links, or deliverables + fires signed webhook
      const updMatch = pathname.match(/^\/hub\/requests\/(req_[a-f0-9]+)\/update$/);
      if (method === 'POST' && updMatch) {
        const reqId = updMatch[1];
        const body = await readJsonBody(req);
        if (!body) return json({ error: 'Invalid JSON body.' }, 400);

        const existing = await env.DB.prepare('SELECT * FROM requests WHERE id = ? LIMIT 1')
          .bind(reqId)
          .first<RequestRow>();
        if (!existing) return json({ error: 'Request not found.' }, 404);

        const ts = nowIso();
        const nextStatus =
          typeof body.status === 'string' && VALID_STATUSES.has(body.status)
            ? body.status
            : existing.status;
        const relayProjectId =
          typeof body.relay_project_id === 'string'
            ? body.relay_project_id.trim()
            : existing.relay_project_id;
        const relayStageId =
          typeof body.relay_stage_id === 'string'
            ? body.relay_stage_id.trim()
            : existing.relay_stage_id;
        const progressText =
          typeof body.progress_text === 'string'
            ? body.progress_text.trim().slice(0, 1000)
            : existing.progress_text;
        const errorMessage =
          body.error_message === null
            ? null
            : typeof body.error_message === 'string'
              ? body.error_message.trim().slice(0, 1000)
              : existing.error_message;
        const haceLinksJson = Array.isArray(body.hace_links)
          ? JSON.stringify(body.hace_links)
          : existing.hace_links_json;
        const deliverablesJson = Array.isArray(body.deliverables)
          ? JSON.stringify(body.deliverables)
          : existing.deliverables_json;
        const stagesJson = Array.isArray(body.stages)
          ? JSON.stringify(body.stages)
          : existing.stages_json || '[]';
        const completedAt =
          nextStatus === 'completed' || nextStatus === 'failed' || nextStatus === 'canceled'
            ? existing.completed_at || ts
            : existing.completed_at;

        await env.DB.prepare(
          `UPDATE requests
           SET status = ?,
               relay_project_id = ?,
               relay_stage_id = ?,
               progress_text = ?,
               hace_links_json = ?,
               deliverables_json = ?,
               stages_json = ?,
               error_message = ?,
               completed_at = ?,
               updated_at = ?
           WHERE id = ?`
        )
          .bind(
            nextStatus,
            relayProjectId,
            relayStageId,
            progressText,
            haceLinksJson,
            deliverablesJson,
            stagesJson,
            errorMessage,
            completedAt,
            ts,
            reqId
          )
          .run();

        const updated = await env.DB.prepare('SELECT * FROM requests WHERE id = ? LIMIT 1')
          .bind(reqId)
          .first<RequestRow>();

        const eventType =
          typeof body.event_type === 'string' && body.event_type.trim()
            ? body.event_type.trim()
            : `request.${nextStatus}`;
        const agency = await env.DB.prepare('SELECT webhook_url FROM agencies WHERE id = ? LIMIT 1')
          .bind(existing.agency_id)
          .first<{ webhook_url: string | null }>();
        const hasWebhook = Boolean((existing.callback_url || agency?.webhook_url || '').trim());
        const evId = `evt_${randomHex(8)}`;
        const extraData =
          body.data && typeof body.data === 'object' && !Array.isArray(body.data)
            ? body.data
            : { status: nextStatus, progress_text: progressText };

        await env.DB.prepare(
          `INSERT INTO request_events (
             id, request_id, agency_id, direction, event_type, payload_json, webhook_status, created_at
           ) VALUES (?, ?, ?, 'relay_to_os', ?, ?, ?, ?)`
        )
          .bind(
            evId,
            reqId,
            existing.agency_id,
            eventType,
            JSON.stringify(extraData),
            hasWebhook ? 'pending' : 'none',
            ts
          )
          .run();

        if (hasWebhook) {
          ctx.waitUntil(deliverWebhookEvent(env, evId));
        }

        return json({ ok: true, event_id: evId, request: serializeRequest(updated!) });
      }

      // POST /hub/events/:id/ack — Relay acknowledges an inbound OS feedback/cancel event
      const ackMatch = pathname.match(/^\/hub\/events\/(evt_[a-f0-9]+)\/ack$/);
      if (method === 'POST' && ackMatch) {
        const evId = ackMatch[1];
        const ts = nowIso();
        await env.DB.prepare('UPDATE request_events SET relay_acked_at = ? WHERE id = ?')
          .bind(ts, evId)
          .run();
        return json({ ok: true, id: evId, acked_at: ts });
      }

      // GET /hub/agencies — list configured agency OS keys
      if (method === 'GET' && pathname === '/hub/agencies') {
        const rows = await env.DB.prepare(
          `SELECT id, name, api_key_prefix, webhook_url, active, created_at, updated_at
           FROM agencies ORDER BY created_at ASC`
        ).all();
        return json({ agencies: rows.results || [] });
      }

      // POST /hub/agencies — create or rotate an agency OS API key + webhook secret
      if (method === 'POST' && pathname === '/hub/agencies') {
        const body = await readJsonBody(req);
        if (!body) return json({ error: 'Invalid JSON body.' }, 400);
        const id = String(body.id || '')
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9_-]/g, '');
        const name = String(body.name || id).trim().slice(0, 120);
        if (!id || id.length < 2 || id.length > 40) {
          return json({ error: 'Agency id must be 2 to 40 lowercase letters/numbers.' }, 400);
        }
        const whCheck = validateWebhookUrl(body.webhook_url);
        if (!whCheck.ok) return json({ error: whCheck.error }, 400);

        const existing = await env.DB.prepare('SELECT * FROM agencies WHERE id = ? LIMIT 1')
          .bind(id)
          .first<AgencyRow>();

        const rotate = Boolean(body.rotate_key) || !existing;
        const ts = nowIso();

        if (!existing) {
          const apiKey = `rgw_${id}_${randomHex(24)}`;
          const apiKeyHash = await sha256Hex(apiKey);
          const apiKeyPrefix = apiKey.slice(0, 16);
          const webhookSecret = `whsec_${randomHex(24)}`;
          await env.DB.prepare(
            `INSERT INTO agencies (
               id, name, api_key_hash, api_key_prefix, webhook_url, webhook_secret, active, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`
          )
            .bind(id, name, apiKeyHash, apiKeyPrefix, whCheck.url, webhookSecret, ts, ts)
            .run();
          return json(
            {
              ok: true,
              created: true,
              agency: {
                id,
                name,
                api_key_prefix: apiKeyPrefix,
                webhook_url: whCheck.url,
                active: true,
              },
              api_key: apiKey,
              webhook_secret: webhookSecret,
            },
            201
          );
        }

        const nextApiKey = rotate ? `rgw_${id}_${randomHex(24)}` : null;
        const nextHash = nextApiKey ? await sha256Hex(nextApiKey) : existing.api_key_hash;
        const nextPrefix = nextApiKey ? nextApiKey.slice(0, 16) : existing.api_key_prefix;
        const nextWebhookSecret = body.rotate_webhook_secret
          ? `whsec_${randomHex(24)}`
          : existing.webhook_secret;
        const nextWebhookUrl =
          body.webhook_url !== undefined ? whCheck.url : existing.webhook_url;
        const nextActive =
          body.active !== undefined ? (body.active ? 1 : 0) : existing.active;

        await env.DB.prepare(
          `UPDATE agencies
           SET name = ?, api_key_hash = ?, api_key_prefix = ?, webhook_url = ?,
               webhook_secret = ?, active = ?, updated_at = ?
           WHERE id = ?`
        )
          .bind(name, nextHash, nextPrefix, nextWebhookUrl, nextWebhookSecret, nextActive, ts, id)
          .run();

        return json({
          ok: true,
          created: false,
          agency: {
            id,
            name,
            api_key_prefix: nextPrefix,
            webhook_url: nextWebhookUrl,
            active: Boolean(nextActive),
          },
          ...(nextApiKey ? { api_key: nextApiKey } : {}),
          ...(body.rotate_webhook_secret ? { webhook_secret: nextWebhookSecret } : {}),
        });
      }

      // POST /hub/retries/run — trigger due webhook retries manually
      if (method === 'POST' && pathname === '/hub/retries/run') {
        const processed = await processDueWebhookRetries(env);
        return json({ ok: true, processed });
      }

      return json({ error: 'Not found.' }, 404);
    }

    return json({ error: 'Not found.' }, 404);
  },

  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(processDueWebhookRetries(env));
  },
};
