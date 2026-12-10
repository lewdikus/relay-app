import crypto from 'node:crypto';
import fs from 'node:fs';
import type http from 'node:http';
import type { Duplex } from 'node:stream';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createNeedsYouItem, logActivity, verifyApiKey } from '../db/index.js';
import { eventBus } from './event-bus.js';
import type { HelperComputerView, HelperUsageSummary } from '../../shared/types.js';

interface HelperHubInstance {
  computers: Record<string, Record<string, unknown>>;
  handleUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): void;
  handleApi(req: http.IncomingMessage, res: http.ServerResponse): Promise<boolean>;
  view(c: Record<string, unknown>): HelperComputerView;
  newCode(): { code: string; expires_at: string };
  approve(c: Record<string, unknown>, body: { fingerprint?: string }): [number, Record<string, unknown>];
  approveAgent(
    c: Record<string, unknown>,
    body: { agent_id?: string; fingerprint?: string }
  ): [number, Record<string, unknown>];
  switchesOff(c: Record<string, unknown>, body: { switches?: string[] }): [number, Record<string, unknown>];
  store: { data: { audit: Record<string, Array<Record<string, unknown>>> } };
  close(): void;
}

interface UsageStoreInstance {
  summary(opts?: Record<string, unknown>): HelperUsageSummary;
  rows(opts?: Record<string, unknown>): Array<Record<string, unknown>>;
}

const DATA_DIR = path.resolve(process.cwd(), 'data', 'helper-hub');
const API_TOKEN_FILE = path.join(DATA_DIR, 'api-token');
const HUB_STORE_FILE = path.join(DATA_DIR, 'hub.json');
const USAGE_STORE_FILE = path.join(DATA_DIR, 'usage.json');
const PRICES_FILE = path.join(DATA_DIR, 'prices.json');
const AUTHORITY_KEYS_FILE = path.join(DATA_DIR, 'authority-keys.json');

const HELPER_V0_PREFIXES = ['/v0/computers', '/v0/revocations', '/v0/keys', '/v0/usage'];

function detectTailscaleHost(): string | null {
  for (const bin of ['/Applications/Tailscale.app/Contents/MacOS/Tailscale', 'tailscale']) {
    try {
      const out = execFileSync(bin, ['status', '--self', '--json'], {
        encoding: 'utf8',
        timeout: 2000,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const parsed = JSON.parse(out) as { Self?: { DNSName?: string } };
      const dns = parsed?.Self?.DNSName?.replace(/\.$/, '').trim().toLowerCase();
      if (dns) return dns;
    } catch {
      // try next
    }
  }
  return null;
}

function loadAuthorityKeys(): Array<Record<string, unknown>> {
  const envPath = process.env.HELPER_AUTHORITY_KEYS || AUTHORITY_KEYS_FILE;
  if (!fs.existsSync(envPath)) return [];
  try {
    const raw = JSON.parse(fs.readFileSync(envPath, 'utf8'));
    const list = Array.isArray(raw) ? raw : [raw];
    return list.filter((k) => k && typeof k === 'object' && k.kty === 'EC' && k.crv === 'P-256');
  } catch (err) {
    console.warn('[helper-hub] Failed to read authority keys:', err);
    return [];
  }
}

function ensureApiToken(): string {
  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  if (fs.existsSync(API_TOKEN_FILE)) {
    const existing = fs.readFileSync(API_TOKEN_FILE, 'utf8').trim();
    if (existing.length >= 24) return existing;
  }
  const token = crypto.randomBytes(32).toString('base64url');
  fs.writeFileSync(API_TOKEN_FILE, token, { mode: 0o600 });
  return token;
}

class HelperHubService {
  private hub: HelperHubInstance | null = null;
  private usageStore: UsageStoreInstance | null = null;
  private apiToken = '';
  private authorityKeyCount = 0;
  private tailscaleHost: string | null = null;
  private initPromise: Promise<void> | null = null;

  async init(): Promise<void> {
    if (this.hub) return;
    if (this.initPromise) return this.initPromise;

    this.initPromise = (async () => {
      fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
      this.apiToken = ensureApiToken();
      const authorityKeys = loadAuthorityKeys();
      this.authorityKeyCount = authorityKeys.length;
      this.tailscaleHost = detectTailscaleHost();

      const hubModPath = new URL('../helper-hub/helper-hub.mjs', import.meta.url).href;
      const usageModPath = new URL('../helper-hub/usage-store.mjs', import.meta.url).href;
      const [{ HelperHub }, { UsageStore, usagePlugin }] = await Promise.all([
        import(hubModPath),
        import(usageModPath),
      ]);

      const usageStore: UsageStoreInstance = new UsageStore({
        file: USAGE_STORE_FILE,
        pricesFile: PRICES_FILE,
      });
      this.usageStore = usageStore;

      const hub: HelperHubInstance = new HelperHub({
        authorityKeys,
        apiToken: this.apiToken,
        storeFile: HUB_STORE_FILE,
        trustProxy: true,
        plugins: [usagePlugin(usageStore)],
        onEvent: (kind: string, detail: Record<string, unknown>) => {
          this.handleHubEvent(kind, detail);
        },
      });
      this.hub = hub;
    })();

    return this.initPromise;
  }

  private handleHubEvent(kind: string, detail: Record<string, unknown>): void {
    const computerId = typeof detail?.computer_id === 'string' ? detail.computer_id : undefined;

    if (kind === 'online' || kind === 'offline' || kind === 'enrolled' || kind === 'revoked') {
      const label = computerId ? this.getComputer(computerId)?.name || computerId : 'Computer';
      const verbs: Record<string, string> = {
        online: `${label} helper connected.`,
        offline: `${label} helper disconnected.`,
        enrolled: `${label} enrolled with Relay.`,
        revoked: `${label} helper revoked.`,
      };
      logActivity('orchestrator', `helper.${kind}`, verbs[kind] || `Helper event: ${kind}`, null, detail);
    }

    if (kind === 'enroll_pending' && computerId) {
      const name = String(detail.name || computerId);
      const fp = String(detail.fingerprint || '');
      const item = createNeedsYouItem({
        project_id: null,
        stage_id: null,
        kind: 'agent_ask',
        title: `Approve computer: ${name}`,
        body: `A Mac helper is requesting to enroll with Relay.\n\nCompare this fingerprint on ${name}'s screen before approving:\n${fp}`,
        risk: 'medium',
        machine: name,
        options: [
          { id: 'approve', label: 'Fingerprint matches — approve', style: 'primary' },
          { id: 'dismiss', label: 'Ignore', style: 'destructive' },
        ],
        answer_mode: 'phone',
        require_face_id: true,
        expires_at: new Date(Date.now() + 10 * 60_000).toISOString(),
        meta: {
          helper_enroll_type: 'computer',
          computer_id: computerId,
          fingerprint: fp,
          wake_agent: false,
        },
      });
      eventBus.publish({ type: 'item.updated', itemId: item.id });
    }

    if (kind === 'enroll_agent_pending' && computerId) {
      const agentId = String(detail.agent_id || '');
      const fp = String(detail.fingerprint || '');
      const compName = this.getComputer(computerId)?.name || computerId;
      const item = createNeedsYouItem({
        project_id: null,
        stage_id: null,
        kind: 'agent_ask',
        title: `Approve agent key: ${agentId} on ${compName}`,
        body: `Agent "${agentId}" on ${compName} is requesting enrollment.\n\nFingerprint:\n${fp}`,
        risk: 'medium',
        machine: compName,
        options: [
          { id: 'approve', label: 'Fingerprint matches — approve', style: 'primary' },
          { id: 'dismiss', label: 'Ignore', style: 'destructive' },
        ],
        answer_mode: 'phone',
        require_face_id: true,
        expires_at: new Date(Date.now() + 10 * 60_000).toISOString(),
        meta: {
          helper_enroll_type: 'agent',
          computer_id: computerId,
          agent_id: agentId,
          fingerprint: fp,
          wake_agent: false,
        },
      });
      eventBus.publish({ type: 'item.updated', itemId: item.id });
    }

    eventBus.publish({ type: 'computer.updated', computerId });
  }

  isHelperV0Path(pathname: string): boolean {
    return HELPER_V0_PREFIXES.some((p) => pathname === p || pathname.startsWith(`${p}/`));
  }

  handleUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): void {
    if (!this.hub) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n');
      socket.destroy();
      return;
    }
    this.hub.handleUpgrade(req, socket, head);
  }

  async handleV0Api(req: http.IncomingMessage, res: http.ServerResponse): Promise<boolean> {
    if (!this.hub) return false;
    // Allow either the helper-hub api-token OR a paired Yueh Bearer token
    const rawAuth = String(req.headers.authorization || '');
    const bearer = rawAuth.replace(/^Bearer\s+/i, '').trim();
    if (bearer && bearer !== this.apiToken && verifyApiKey(bearer, ['yueh'])) {
      req.headers.authorization = `Bearer ${this.apiToken}`;
    }
    return this.hub.handleApi(req, res);
  }

  getTailscaleBaseUrl(): string | null {
    return this.tailscaleHost ? `https://${this.tailscaleHost}:8443` : null;
  }

  getWsUrl(port: number): string {
    if (this.tailscaleHost) {
      return `wss://${this.tailscaleHost}:8443/ws/helper`;
    }
    return `ws://127.0.0.1:${port}/ws/helper`;
  }

  listComputers(): HelperComputerView[] {
    if (!this.hub) return [];
    return Object.values(this.hub.computers).map((c) => this.hub!.view(c));
  }

  getComputer(id: string): (HelperComputerView & { audit: Array<Record<string, unknown>> }) | null {
    if (!this.hub) return null;
    const c = this.hub.computers[id];
    if (!c) return null;
    return {
      ...this.hub.view(c),
      audit: (this.hub.store.data.audit[id] || []).slice(-50),
    };
  }

  createEnrollmentCode(): { code: string; expires_at: string } {
    if (!this.hub) throw new Error('Helper hub not initialized');
    return this.hub.newCode();
  }

  approveComputer(id: string, fingerprint: string): [number, Record<string, unknown>] {
    if (!this.hub) return [503, { error: 'not_ready' }];
    const c = this.hub.computers[id];
    if (!c) return [404, { error: 'not_found' }];
    const res = this.hub.approve(c, { fingerprint });
    if (res[0] === 200) eventBus.publish({ type: 'computer.updated', computerId: id });
    return res;
  }

  approveAgent(
    id: string,
    agentId: string,
    fingerprint: string
  ): [number, Record<string, unknown>] {
    if (!this.hub) return [503, { error: 'not_ready' }];
    const c = this.hub.computers[id];
    if (!c) return [404, { error: 'not_found' }];
    const res = this.hub.approveAgent(c, { agent_id: agentId, fingerprint });
    if (res[0] === 200) eventBus.publish({ type: 'computer.updated', computerId: id });
    return res;
  }

  switchesOff(id: string, switches: string[]): [number, Record<string, unknown>] {
    if (!this.hub) return [503, { error: 'not_ready' }];
    const c = this.hub.computers[id];
    if (!c) return [404, { error: 'not_found' }];
    const res = this.hub.switchesOff(c, { switches });
    if (res[0] === 200) eventBus.publish({ type: 'computer.updated', computerId: id });
    return res;
  }

  getUsageSummary(): HelperUsageSummary | null {
    if (!this.usageStore) return null;
    return this.usageStore.summary({});
  }

  getStatus(port: number): {
    ready: boolean;
    ws_url: string;
    authority_keys_count: number;
    computer_count: number;
    online_count: number;
  } {
    const list = this.listComputers();
    return {
      ready: Boolean(this.hub),
      ws_url: this.getWsUrl(port),
      authority_keys_count: this.authorityKeyCount,
      computer_count: list.length,
      online_count: list.filter((c) => c.online).length,
    };
  }

  close(): void {
    this.hub?.close();
  }
}

export const helperHubService = new HelperHubService();
