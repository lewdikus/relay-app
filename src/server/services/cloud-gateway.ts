import fs from 'node:fs';
import path from 'node:path';

export interface CloudGatewayConfig {
  enabled: boolean;
  gateway_url: string;
  hub_secret: string;
  poll_interval_ms: number;
}

export interface GatewayStageSnapshot {
  id: string;
  position: number;
  title: string;
  owner: string;
  state: string;
  depends_on_positions: number[] | null;
  hace_reviews: Array<{
    id: string;
    round: number;
    status: string;
    links: Array<{ email: string; url: string }>;
  }>;
}

export interface GatewayRequestRecord {
  id: string;
  agency_id: string;
  agency_name?: string | null;
  external_ref: string | null;
  idempotency_key: string | null;
  kind: 'task' | 'project' | string;
  task_type: string;
  title: string;
  client: string;
  direction: string;
  inputs: Record<string, unknown>;
  callback_url: string | null;
  status: string;
  relay_project_id: string | null;
  relay_stage_id: string | null;
  progress_text: string | null;
  hace_links: Array<{ label?: string; email?: string; url: string; round?: number; status?: string }>;
  deliverables: Array<{
    label: string;
    kind?: string;
    url?: string;
    rel_path?: string;
    expires_at?: string;
  }>;
  error_message: string | null;
  claimed_at: string | null;
  completed_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface GatewayInboundEvent {
  id: string;
  request_id: string;
  agency_id: string;
  direction: string;
  event_type: string;
  payload: Record<string, unknown>;
  created_at: string;
}

export interface GatewayAgencySummary {
  id: string;
  name: string;
  api_key_prefix: string;
  webhook_url: string | null;
  active: number | boolean;
  created_at: string;
  updated_at: string;
}

export interface CloudGatewayHandlers {
  onClaimRequest: (
    req: GatewayRequestRecord
  ) => Promise<{
    relay_project_id: string;
    relay_stage_id?: string | null;
    status: 'accepted' | 'waiting_approval' | 'in_progress';
    progress_text: string;
  }>;
  onInboundFeedback: (
    reqId: string,
    payload: { message: string; author?: string | null }
  ) => Promise<boolean>;
  onInboundCancel: (reqId: string, reason?: string | null) => Promise<boolean>;
}

const DEFAULT_POLL_MS = 10_000;
const AGENCY_CACHE_TTL_MS = 10 * 60_000;

let pollTimer: NodeJS.Timeout | null = null;
let pollBusy = false;
let lastPollAt: string | null = null;
let lastPollError: string | null = null;
let claimedCount = 0;
let agencyNameCache = new Map<string, string>();
let agencyCacheFetchedAt = 0;

function formatFallbackAgencyFolderName(agencyId: string): string {
  const words = String(agencyId || '')
    .trim()
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((w) => (w.toLowerCase() === 'os' ? 'OS' : w.charAt(0).toUpperCase() + w.slice(1)));
  if (words.length === 0) return 'External OS';
  const joined = words.join(' ');
  return /\bOS$/i.test(joined) ? joined : `${joined} OS`;
}

export async function resolveGatewayAgencyFolderName(
  agencyId: string,
  agencyName?: string | null
): Promise<string> {
  const explicit = String(agencyName || '').trim();
  if (explicit) return explicit;

  const key = String(agencyId || '').trim().toLowerCase();
  if (!key) return 'External OS';

  const now = Date.now();
  const cached = agencyNameCache.get(key);
  if (cached && now - agencyCacheFetchedAt < AGENCY_CACHE_TTL_MS) {
    return cached;
  }

  try {
    const res = await listGatewayAgencies();
    if (res.ok) {
      const next = new Map<string, string>();
      for (const a of res.agencies) {
        const id = String(a.id || '').trim().toLowerCase();
        const name = String(a.name || '').trim();
        if (id && name) next.set(id, name);
      }
      agencyNameCache = next;
      agencyCacheFetchedAt = now;
      const fresh = agencyNameCache.get(key);
      if (fresh) return fresh;
    }
  } catch {
    // Fall back to formatted agency id below
  }

  return cached || formatFallbackAgencyFolderName(agencyId);
}

function getGatewayConfigPath(): string {
  const dataDir = process.env.RELAY_DATA_DIR || path.resolve(process.cwd(), 'data');
  return path.join(dataDir, 'relay-gateway.json');
}

export function loadCloudGatewayConfig(): CloudGatewayConfig | null {
  const cfgPath = getGatewayConfigPath();
  if (!fs.existsSync(cfgPath)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as Partial<CloudGatewayConfig>;
    const gatewayUrl = String(raw.gateway_url || '').trim().replace(/\/+$/, '');
    const hubSecret = String(raw.hub_secret || '').trim();
    if (!gatewayUrl || !hubSecret) return null;
    return {
      enabled: raw.enabled !== false,
      gateway_url: gatewayUrl,
      hub_secret: hubSecret,
      poll_interval_ms: Math.max(3000, Math.min(60_000, Number(raw.poll_interval_ms || DEFAULT_POLL_MS))),
    };
  } catch {
    return null;
  }
}

export function saveCloudGatewayConfig(input: Partial<CloudGatewayConfig>): CloudGatewayConfig {
  const existing = loadCloudGatewayConfig();
  const gatewayUrl = String(input.gateway_url ?? existing?.gateway_url ?? '')
    .trim()
    .replace(/\/+$/, '');
  const hubSecret = String(input.hub_secret ?? existing?.hub_secret ?? '').trim();
  if (!gatewayUrl || !/^https:\/\//i.test(gatewayUrl)) {
    throw new Error('Gateway URL must be a valid https:// URL.');
  }
  if (!hubSecret) {
    throw new Error('Hub secret is required.');
  }
  const saved: CloudGatewayConfig = {
    enabled: input.enabled !== undefined ? Boolean(input.enabled) : existing?.enabled ?? true,
    gateway_url: gatewayUrl,
    hub_secret: hubSecret,
    poll_interval_ms: Math.max(
      3000,
      Math.min(60_000, Number(input.poll_interval_ms ?? existing?.poll_interval_ms ?? DEFAULT_POLL_MS))
    ),
  };
  const cfgPath = getGatewayConfigPath();
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  fs.writeFileSync(cfgPath, JSON.stringify(saved, null, 2) + '\n', { mode: 0o600 });
  try {
    fs.chmodSync(cfgPath, 0o600);
  } catch {
    // ignore chmod failure on non-posix
  }
  return saved;
}

export function extractGatewayRequestId(sourceRef: string | null | undefined): string | null {
  if (!sourceRef) return null;
  const trimmed = sourceRef.trim();
  if (!trimmed.startsWith('gateway:')) return null;
  const id = trimmed.slice('gateway:'.length).trim();
  return /^req_[a-f0-9]+$/.test(id) ? id : null;
}

async function hubFetch<T>(
  cfg: CloudGatewayConfig,
  endpoint: string,
  init: { method?: string; body?: unknown; timeoutMs?: number } = {}
): Promise<{ ok: boolean; status: number; data: T | null; error?: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), init.timeoutMs || 15_000);
  try {
    const resp = await fetch(`${cfg.gateway_url}${endpoint}`, {
      method: init.method || 'GET',
      headers: {
        Authorization: `Bearer ${cfg.hub_secret}`,
        ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      signal: controller.signal,
    });
    const text = await resp.text();
    let parsed: T | null = null;
    try {
      parsed = text ? (JSON.parse(text) as T) : null;
    } catch {
      parsed = null;
    }
    if (!resp.ok) {
      const errMsg =
        (parsed as { error?: string } | null)?.error || `HTTP ${resp.status}: ${text.slice(0, 200)}`;
      return { ok: false, status: resp.status, data: parsed, error: errMsg };
    }
    return { ok: true, status: resp.status, data: parsed };
  } catch (err) {
    return { ok: false, status: 0, data: null, error: (err as Error).message || 'Network error' };
  } finally {
    clearTimeout(timer);
  }
}

export function getCloudGatewayLocalStatus() {
  const cfg = loadCloudGatewayConfig();
  return {
    configured: Boolean(cfg),
    enabled: Boolean(cfg?.enabled),
    gateway_url: cfg?.gateway_url || '',
    poll_interval_ms: cfg?.poll_interval_ms || DEFAULT_POLL_MS,
    last_poll_at: lastPollAt,
    last_poll_error: lastPollError,
    claimed_count: claimedCount,
  };
}

export async function testCloudGatewayHealth(): Promise<{
  ok: boolean;
  status: number;
  service?: string;
  version?: string;
  error?: string;
}> {
  const cfg = loadCloudGatewayConfig();
  if (!cfg) return { ok: false, status: 0, error: 'Cloud Gateway is not configured.' };
  const res = await hubFetch<{ ok: boolean; queued_requests?: unknown[] }>(cfg, '/hub/poll');
  if (!res.ok) return { ok: false, status: res.status, error: res.error };
  return { ok: true, status: res.status, service: 'relay-cloud-gateway', version: '1.0.0' };
}

export async function listGatewayAgencies(): Promise<{
  ok: boolean;
  agencies: GatewayAgencySummary[];
  error?: string;
}> {
  const cfg = loadCloudGatewayConfig();
  if (!cfg) return { ok: false, agencies: [], error: 'Cloud Gateway is not configured.' };
  const res = await hubFetch<{ agencies?: GatewayAgencySummary[] }>(cfg, '/hub/agencies');
  if (!res.ok) return { ok: false, agencies: [], error: res.error };
  return { ok: true, agencies: res.data?.agencies || [] };
}

export async function upsertGatewayAgency(params: {
  id: string;
  name: string;
  webhook_url?: string | null;
  rotate_key?: boolean;
  rotate_webhook_secret?: boolean;
  active?: boolean;
}): Promise<{
  ok: boolean;
  created?: boolean;
  agency?: GatewayAgencySummary;
  api_key?: string;
  webhook_secret?: string;
  error?: string;
}> {
  const cfg = loadCloudGatewayConfig();
  if (!cfg) return { ok: false, error: 'Cloud Gateway is not configured.' };
  const res = await hubFetch<{
    ok: boolean;
    created?: boolean;
    agency?: GatewayAgencySummary;
    api_key?: string;
    webhook_secret?: string;
  }>(cfg, '/hub/agencies', { method: 'POST', body: params });
  if (!res.ok || !res.data) return { ok: false, error: res.error || 'Failed to update agency.' };
  return res.data;
}

export async function listGatewayRequests(limit = 50): Promise<{
  ok: boolean;
  requests: GatewayRequestRecord[];
  error?: string;
}> {
  const cfg = loadCloudGatewayConfig();
  if (!cfg) return { ok: false, requests: [], error: 'Cloud Gateway is not configured.' };
  const res = await hubFetch<{ requests?: GatewayRequestRecord[] }>(
    cfg,
    `/hub/requests?limit=${Math.min(Math.max(limit, 1), 200)}`
  );
  if (!res.ok) return { ok: false, requests: [], error: res.error };
  return { ok: true, requests: res.data?.requests || [] };
}

export async function publishGatewayProjectUpdate(params: {
  requestId: string;
  status?:
    | 'accepted'
    | 'waiting_approval'
    | 'in_progress'
    | 'review_ready'
    | 'completed'
    | 'failed'
    | 'canceled';
  event_type?: string;
  relay_project_id?: string | null;
  relay_stage_id?: string | null;
  progress_text?: string;
  hace_links?: Array<{ label?: string; email?: string; url: string; round?: number; status?: string }>;
  deliverables?: Array<{
    label: string;
    kind?: string;
    url?: string;
    rel_path?: string;
    expires_at?: string;
  }>;
  stages?: GatewayStageSnapshot[];
  error_message?: string | null;
  data?: Record<string, unknown>;
}): Promise<boolean> {
  const cfg = loadCloudGatewayConfig();
  if (!cfg || !cfg.enabled) return false;
  const res = await hubFetch(cfg, `/hub/requests/${encodeURIComponent(params.requestId)}/update`, {
    method: 'POST',
    body: {
      status: params.status,
      event_type: params.event_type,
      relay_project_id: params.relay_project_id,
      relay_stage_id: params.relay_stage_id,
      progress_text: params.progress_text,
      hace_links: params.hace_links,
      deliverables: params.deliverables,
      stages: params.stages,
      error_message: params.error_message,
      data: params.data,
    },
  });
  if (!res.ok) {
    console.warn(`[cloud-gateway] update failed for ${params.requestId}: ${res.error}`);
    return false;
  }
  return true;
}

export async function pollCloudGatewayOnce(handlers: CloudGatewayHandlers): Promise<{
  polled: boolean;
  claimed: number;
  events: number;
  error?: string;
}> {
  const cfg = loadCloudGatewayConfig();
  if (!cfg || !cfg.enabled) return { polled: false, claimed: 0, events: 0 };
  if (pollBusy) return { polled: false, claimed: 0, events: 0 };
  pollBusy = true;
  let claimedThisPass = 0;
  let eventsThisPass = 0;
  try {
    const res = await hubFetch<{
      ok: boolean;
      queued_requests?: GatewayRequestRecord[];
      inbound_events?: GatewayInboundEvent[];
    }>(cfg, '/hub/poll');
    lastPollAt = new Date().toISOString();
    if (!res.ok || !res.data) {
      lastPollError = res.error || `HTTP ${res.status}`;
      return { polled: true, claimed: 0, events: 0, error: lastPollError };
    }
    lastPollError = null;

    for (const gwReq of res.data.queued_requests || []) {
      try {
        const result = await handlers.onClaimRequest(gwReq);
        const claimRes = await hubFetch<{ ok: boolean; claimed?: boolean }>(
          cfg,
          `/hub/requests/${encodeURIComponent(gwReq.id)}/claim`,
          {
            method: 'POST',
            body: {
              status: result.status,
              relay_project_id: result.relay_project_id,
              relay_stage_id: result.relay_stage_id || null,
              progress_text: result.progress_text,
            },
          }
        );
        if (claimRes.ok) {
          claimedThisPass += 1;
          claimedCount += 1;
        }
      } catch (err) {
        const msg = (err as Error).message || 'Failed to intake request';
        console.error(`[cloud-gateway] intake failed for ${gwReq.id}:`, err);
        await publishGatewayProjectUpdate({
          requestId: gwReq.id,
          status: 'failed',
          event_type: 'request.failed',
          progress_text: `Relay could not start request: ${msg}`,
          error_message: msg,
        });
      }
    }

    for (const ev of res.data.inbound_events || []) {
      try {
        let handled = false;
        if (ev.event_type === 'os.feedback') {
          const message = String(ev.payload?.message || '').trim();
          const author = typeof ev.payload?.author === 'string' ? ev.payload.author : null;
          if (message) {
            handled = await handlers.onInboundFeedback(ev.request_id, { message, author });
          } else {
            handled = true;
          }
        } else if (ev.event_type === 'os.cancel') {
          const reason = typeof ev.payload?.reason === 'string' ? ev.payload.reason : null;
          handled = await handlers.onInboundCancel(ev.request_id, reason);
        } else {
          handled = true;
        }
        if (handled) {
          await hubFetch(cfg, `/hub/events/${encodeURIComponent(ev.id)}/ack`, { method: 'POST' });
          eventsThisPass += 1;
        }
      } catch (err) {
        console.error(`[cloud-gateway] inbound event ${ev.id} failed:`, err);
      }
    }

    return { polled: true, claimed: claimedThisPass, events: eventsThisPass };
  } finally {
    pollBusy = false;
  }
}

export function startCloudGatewayPoller(handlers: CloudGatewayHandlers, intervalMs?: number): void {
  if (pollTimer) clearInterval(pollTimer);
  const cfg = loadCloudGatewayConfig();
  const ms = Math.max(3000, intervalMs || cfg?.poll_interval_ms || DEFAULT_POLL_MS);
  // First poll 2s after boot so DB and workers are ready
  setTimeout(() => {
    void pollCloudGatewayOnce(handlers);
  }, 2000);
  pollTimer = setInterval(() => {
    void pollCloudGatewayOnce(handlers);
  }, ms);
}
