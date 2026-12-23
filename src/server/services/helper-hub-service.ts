import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import type http from 'node:http';
import type { Duplex } from 'node:stream';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createNeedsYouItem, logActivity, verifyApiKey, withdrawItem } from '../db/index.js';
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

interface ReleaseStoreInstance {
  handleDownload(req: http.IncomingMessage, res: http.ServerResponse): boolean;
}

interface ApprovalScreenHandle {
  port: number;
  close(): Promise<void>;
}

const DATA_DIR = path.resolve(process.cwd(), 'data', 'helper-hub');
const API_TOKEN_FILE = path.join(DATA_DIR, 'api-token');
const HUB_STORE_FILE = path.join(DATA_DIR, 'hub.json');
const VAULT_TOKEN_FILE = path.join(DATA_DIR, 'vault-token');
const USAGE_STORE_FILE = path.join(DATA_DIR, 'usage.json');
const MESSAGES_STORE_FILE = path.join(DATA_DIR, 'messages.json');
const PEERS_STORE_FILE = path.join(DATA_DIR, 'peers.json');
const DIALOGS_STORE_FILE = path.join(DATA_DIR, 'dialogs.json');
const RELEASES_STORE_FILE = path.join(DATA_DIR, 'releases.json');
const RELEASES_FILES_DIR = path.join(DATA_DIR, 'releases');
const PRICES_FILE = path.join(DATA_DIR, 'prices.json');
const AUTHORITY_KEYS_FILE = path.join(DATA_DIR, 'authority-keys.json');
const RELEASE_KEYS_FILE = path.join(DATA_DIR, 'release-keys.json');
const APPROVAL_CODE_FILE = path.join(DATA_DIR, 'approval-code.json');
const PASSKEYS_FILE = path.join(DATA_DIR, 'passkeys.json');

const HELPER_V0_PREFIXES = [
  '/v0/computers',
  '/v0/revocations',
  '/v0/keys',
  '/v0/usage',
  '/v0/messages',
  '/v0/threads',
  '/v0/dialogs',
  '/v0/versions',
  '/v0/releases',
  '/v0/peers',
];

function resolveAuthorityBin(): string {
  if (process.env.HELPER_AUTHORITY_BIN) return process.env.HELPER_AUTHORITY_BIN;
  const candidates = [
    path.join(os.homedir(), '.local', 'bin', 'yueh-authority'),
    '/usr/local/bin/yueh-authority',
    '/opt/homebrew/bin/yueh-authority',
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return 'yueh-authority';
}

function loadJwkList(filePath: string): Array<Record<string, unknown>> {
  if (!fs.existsSync(filePath)) return [];
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const list = Array.isArray(raw) ? raw : [raw];
    return list.filter((k) => k && typeof k === 'object' && k.kty === 'EC' && k.crv === 'P-256');
  } catch (err) {
    console.warn(`[helper-hub] Failed to read JWK file ${filePath}:`, err);
    return [];
  }
}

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
  const envPath = process.env.HELPER_AUTHORITY_KEYS || process.env.HUB_AUTHORITY || AUTHORITY_KEYS_FILE;
  return loadJwkList(envPath);
}

function loadReleaseKeys(): Array<Record<string, unknown>> {
  const envPath = process.env.HELPER_RELEASE_KEYS || process.env.HUB_RELEASE_KEY || RELEASE_KEYS_FILE;
  return loadJwkList(envPath);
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
  private messageStore: {
    data: {
      messages: Record<string, Record<string, unknown> & { seq: number; thread_id: string }>;
      threads: Record<string, { thread_id: string; paused?: boolean; paused_reason?: string }>;
    };
    view(m: Record<string, unknown>): Record<string, unknown>;
  } | null = null;
  private releaseStore: ReleaseStoreInstance | null = null;
  private approvalScreen: ApprovalScreenHandle | null = null;
  private approvalOrigin: string | null = null;
  private dialogCardIds = new Map<string, string>();
  private isNonActionableDialog: ((d: Record<string, unknown>) => boolean) | null = null;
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
      const releaseKeys = loadReleaseKeys();
      this.authorityKeyCount = authorityKeys.length;
      this.tailscaleHost = detectTailscaleHost();

      const hubModPath = new URL('../helper-hub/helper-hub.mjs', import.meta.url).href;
      const usageModPath = new URL('../helper-hub/usage-store.mjs', import.meta.url).href;
      const messageModPath = new URL('../helper-hub/message-store.mjs', import.meta.url).href;
      const peerDirectoryModPath = new URL('../helper-hub/peer-directory.mjs', import.meta.url).href;
      const clipboardRelayModPath = new URL('../helper-hub/clipboard-relay.mjs', import.meta.url).href;
      const dialogModPath = new URL('../helper-hub/dialog-store.mjs', import.meta.url).href;
      const releaseModPath = new URL('../helper-hub/release-store.mjs', import.meta.url).href;
      const brokerModPath = new URL('../helper-hub/approval-broker.mjs', import.meta.url).href;
      const screenModPath = new URL('../helper-hub/approval-screen.mjs', import.meta.url).href;

      const [
        { HelperHub },
        { UsageStore, usagePlugin },
        { MessageStore, messagePlugin },
        { PeerDirectory, peerDirectoryPlugin },
        { ClipboardRelay, clipboardRelayPlugin },
        { DialogStore, dialogPlugin, isNonActionableDialog },
        { ReleaseStore, releasePlugin },
        { ApprovalBroker, authoritySigner },
        { listenApprovalScreen },
      ] = await Promise.all([
        import(hubModPath),
        import(usageModPath),
        import(messageModPath),
        import(peerDirectoryModPath),
        import(clipboardRelayModPath),
        import(dialogModPath),
        import(releaseModPath),
        import(brokerModPath),
        import(screenModPath),
      ]);

      const usageStore: UsageStoreInstance = new UsageStore({
        file: USAGE_STORE_FILE,
        pricesFile: PRICES_FILE,
      });
      this.usageStore = usageStore;

      const messageStore = new MessageStore({ file: MESSAGES_STORE_FILE });
      this.messageStore = messageStore;
      const peerDirectory = new PeerDirectory({ file: PEERS_STORE_FILE });
      const clipboardRelay = new ClipboardRelay({ peerDirectory });
      const dialogStore = new DialogStore({
        file: DIALOGS_STORE_FILE,
        // Never allow unsigned dev approvals on the production M2 hub
        allowDevApprovals: false,
      });
      this.isNonActionableDialog = isNonActionableDialog;
      const releaseStore: ReleaseStoreInstance = new ReleaseStore({
        releaseKeys,
        file: RELEASES_STORE_FILE,
        filesDir: RELEASES_FILES_DIR,
      });
      this.releaseStore = releaseStore;

      const hub: HelperHubInstance = new HelperHub({
        authorityKeys,
        apiToken: this.apiToken,
        storeFile: HUB_STORE_FILE,
        vaultTokenFile: VAULT_TOKEN_FILE,
        trustProxy: true,
        plugins: [
          usagePlugin(usageStore),
          messagePlugin(messageStore),
          peerDirectoryPlugin(peerDirectory),
          clipboardRelayPlugin(clipboardRelay),
          dialogPlugin(dialogStore),
          releasePlugin(releaseStore),
        ],
        onEvent: (kind: string, detail: Record<string, unknown>) => {
          this.handleHubEvent(kind, detail);
        },
      });
      this.hub = hub;

      // Start the separate-origin phone Face ID approval screen listener on 127.0.0.1:4183
      const approvalPortEnv = process.env.HELPER_APPROVAL_PORT ?? process.env.HUB_APPROVAL_PORT;
      const approvalPort = approvalPortEnv !== undefined ? Number(approvalPortEnv) : 4183;
      if (Number.isInteger(approvalPort) && approvalPort > 0 && approvalPort <= 65535) {
        const rpId =
          process.env.HELPER_APPROVAL_RP_ID ||
          process.env.HUB_APPROVAL_RP_ID ||
          this.tailscaleHost ||
          'localhost';
        const origin =
          process.env.HELPER_APPROVAL_ORIGIN ||
          process.env.HUB_APPROVAL_ORIGIN ||
          (this.tailscaleHost
            ? `https://${this.tailscaleHost}:8445`
            : `http://127.0.0.1:${approvalPort}`);
        const keyFile =
          process.env.HELPER_AUTHORITY_KEY ||
          process.env.HUB_AUTHORITY_KEY ||
          path.join(os.homedir(), '.yueh', 'authority.key');
        const passkeysFile =
          process.env.HELPER_PASSKEYS || process.env.HUB_PASSKEYS || PASSKEYS_FILE;

        const broker = new ApprovalBroker({
          store: dialogStore,
          hub: () => this.hub,
          rpId,
          origin,
          codeFile: APPROVAL_CODE_FILE,
          signer: authoritySigner({
            bin: resolveAuthorityBin(),
            keyFile,
            passkeysFile,
            rpId,
            origin,
          }),
        });
        try {
          const screen = await listenApprovalScreen({
            broker,
            origin,
            port: approvalPort,
            host: '127.0.0.1',
          });
          this.approvalScreen = screen;
          this.approvalOrigin = origin;
          console.log(
            `  - Approval screen:    http://127.0.0.1:${screen.port} (origin ${origin})`
          );
        } catch (err) {
          console.warn(
            `[helper-hub] Approval screen listener failed on 127.0.0.1:${approvalPort}:`,
            (err as Error).message
          );
        }
      }
    })();

    return this.initPromise;
  }

  private handleHubEvent(kind: string, detail: Record<string, unknown>): void {
    const computerId = typeof detail?.computer_id === 'string' ? detail.computer_id : undefined;

    if (kind === 'online' || kind === 'offline' || kind === 'enrolled' || kind === 'revoked') {
      const label = computerId ? this.getComputer(computerId)?.name || computerId : 'Computer';
      const verbs: Record<string, string> = {
        online: `${label} Bridge connected.`,
        offline: `${label} Bridge disconnected.`,
        enrolled: `${label} enrolled with Relay.`,
        revoked: `${label} Bridge revoked.`,
      };
      logActivity('orchestrator', `helper.${kind}`, verbs[kind] || `Bridge event: ${kind}`, null, detail);
    }

    if (kind === 'enroll_pending' && computerId) {
      const name = String(detail.name || computerId);
      const fp = String(detail.fingerprint || '');
      const item = createNeedsYouItem({
        project_id: null,
        stage_id: null,
        kind: 'agent_ask',
        title: `Approve computer: ${name}`,
        body: `Bridge on ${name} is requesting to enroll with Relay.\n\nCompare this fingerprint on ${name}'s screen before approving:\n${fp}`,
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

    if (kind === 'dialog_needs_you' && computerId) {
      const dialogId = String(detail.dialog_id || '');
      const dialogClass = String(detail.class || 'restricted');
      const appName = String(detail.app || 'App');
      const bundleId = String(detail.bundle_id || '').toLowerCase();
      const rawTitle = String(detail.title || '').trim();
      const title = rawTitle || 'Dialog on Mac';
      const texts = Array.isArray(detail.texts) ? detail.texts.map((s) => String(s).trim()).filter(Boolean) : [];
      const buttons = Array.isArray(detail.buttons) ? detail.buttons.map((s) => String(s).trim()).filter(Boolean) : [];

      const isSystemUiNoise = this.isNonActionableDialog
        ? this.isNonActionableDialog({
            class: dialogClass,
            title: rawTitle,
            texts,
            buttons,
            reason: String(detail.reason || ''),
            app: { name: appName, bundle_id: bundleId },
          })
        : dialogClass === 'restricted' && buttons.length === 0;
      if (isSystemUiNoise) {
        eventBus.publish({ type: 'computer.updated', computerId });
        return;
      }

      const compName = this.getComputer(computerId)?.name || computerId;
      // On Luke's personal Hub Mac, suppress routine interactive desktop app/browser prompts so browsing doesn't page Face ID.
      const isPersonalHubMac = /\(hub\)/i.test(compName);
      const isPersonalDesktopApp =
        /^(com\.google\.chrome|com\.apple\.safari|company\.thebrowser\.browser|org\.mozilla\.firefox|com\.brave\.browser|com\.microsoft\.edgemac|com\.tinyspeck\.slackmacgap|com\.figma\.desktop|com\.electron\.wispr-flow)/i.test(
          bundleId
        );
      if (isPersonalHubMac && isPersonalDesktopApp && dialogClass === 'restricted') {
        eventBus.publish({ type: 'computer.updated', computerId });
        return;
      }

      // Deduplicate rapid back-to-back dialog.seen events for the same computer + app + prompt
      const dedupeKey = `${computerId}:${bundleId || appName}:${rawTitle}:${texts.join('|')}`;
      if (dialogId && this.dialogCardIds.has(dialogId)) {
        return;
      }
      if (this.dialogCardIds.has(dedupeKey)) {
        if (dialogId) this.dialogCardIds.set(dialogId, this.dialogCardIds.get(dedupeKey)!);
        return;
      }
      const approvalUrl = this.approvalOrigin || (this.tailscaleHost ? `https://${this.tailscaleHost}:8445` : null);
      const isRestricted = dialogClass === 'restricted';

      const bodyParts = [
        `${appName} on ${compName} is showing a ${dialogClass} dialog: "${title}".`,
        texts.length ? texts.join('\n') : '',
        buttons.length ? `Buttons: ${buttons.join(' · ')}` : '',
        isRestricted && approvalUrl
          ? `Approve with Face ID on your phone: ${approvalUrl}/`
          : 'This dialog is blocked from remote clicks — handle it directly on the Mac or via Screen Sharing.',
      ].filter(Boolean);

      const item = createNeedsYouItem({
        project_id: null,
        stage_id: null,
        kind: 'agent_ask',
        title: isRestricted
          ? `Approve dialog on ${compName}: ${appName}`
          : `Blocked dialog on ${compName}: ${appName}`,
        body: bodyParts.join('\n\n'),
        risk: 'high',
        machine: compName,
        options: isRestricted
          ? [{ id: 'dismiss', label: 'Dismiss (approve via Face ID link above)', style: 'default' }]
          : [{ id: 'dismiss', label: 'Handled on Mac', style: 'primary' }],
        answer_mode: 'phone',
        require_face_id: isRestricted,
        expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
        meta: {
          helper_dialog_id: dialogId,
          computer_id: computerId,
          dialog_class: dialogClass,
          approval_url: approvalUrl,
          wake_agent: false,
        },
      });
      if (dialogId) this.dialogCardIds.set(dialogId, item.id);
      this.dialogCardIds.set(dedupeKey, item.id);
      eventBus.publish({ type: 'item.updated', itemId: item.id });
    }

    if (
      (kind === 'dialog_gone' || (kind === 'dialog_result' && detail.pressed === true)) &&
      typeof detail.dialog_id === 'string'
    ) {
      const cardId = this.dialogCardIds.get(detail.dialog_id);
      if (cardId) {
        for (const [k, v] of this.dialogCardIds.entries()) {
          if (v === cardId) this.dialogCardIds.delete(k);
        }
        const withdrawn = withdrawItem(cardId);
        if (withdrawn) eventBus.publish({ type: 'item.updated', itemId: withdrawn.id });
      }
    }

    if (kind === 'thread_paused') {
      const threadId = String(detail.thread_id || '');
      const reason = String(detail.reason || 'limit');
      const agents = Array.isArray(detail.agents) ? detail.agents.map(String).join(' ↔ ') : 'agents';
      logActivity(
        'orchestrator',
        'helper.thread_paused',
        `Paused agent message thread ${threadId} (${agents}) due to ${reason}.`,
        null,
        detail
      );
    }

    eventBus.publish({ type: 'computer.updated', computerId });
  }

  isHelperV0Path(pathname: string): boolean {
    return HELPER_V0_PREFIXES.some((p) => pathname === p || pathname.startsWith(`${p}/`));
  }

  handleReleaseDownload(req: http.IncomingMessage, res: http.ServerResponse): boolean {
    if (!this.releaseStore) return false;
    return this.releaseStore.handleDownload(req, res);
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

  getThread(threadId: string): {
    thread_id: string;
    paused: boolean;
    paused_reason: string | null;
    messages: Array<{
      msg_id: string;
      from: { agent_id: string; computer_id: string };
      to: { agent_id: string };
      thread_id: string;
      reply_to: string | null;
      body: string;
      created_at: string;
      state: string;
      state_at: string;
      reason: string | null;
    }>;
  } | null {
    if (!this.messageStore) return null;
    const th = this.messageStore.data.threads[threadId];
    const msgs = Object.values(this.messageStore.data.messages)
      .filter((m) => m.thread_id === threadId)
      .sort((a, b) => a.seq - b.seq)
      .map((m) => this.messageStore!.view(m)) as Array<{
      msg_id: string;
      from: { agent_id: string; computer_id: string };
      to: { agent_id: string };
      thread_id: string;
      reply_to: string | null;
      body: string;
      created_at: string;
      state: string;
      state_at: string;
      reason: string | null;
    }>;
    if (!th && msgs.length === 0) return null;
    return {
      thread_id: threadId,
      paused: Boolean(th?.paused),
      paused_reason: th?.paused_reason || null,
      messages: msgs,
    };
  }

  listAgentMessages(params: {
    agentId?: string;
    peerId?: string;
    limit?: number;
    sinceDays?: number;
  } = {}): Array<{
    seq: number;
    msg_id: string;
    from: { agent_id: string; computer_id: string };
    to: { agent_id: string };
    thread_id: string;
    reply_to: string | null;
    body: string;
    created_at: string;
    state: string;
    state_at: string;
    reason: string | null;
  }> {
    if (!this.messageStore) return [];
    const agent = params.agentId?.trim().toLowerCase() || '';
    const peer = params.peerId?.trim().toLowerCase() || '';
    const limit = Math.min(Math.max(Number(params.limit) || 30, 1), 200);
    const sinceMs =
      params.sinceDays && Number.isFinite(params.sinceDays) && params.sinceDays > 0
        ? Date.now() - params.sinceDays * 86400 * 1000
        : 0;

    const all = Object.values(this.messageStore.data.messages)
      .filter((raw) => {
        const m = raw as {
          created_at?: string;
          from?: { agent_id?: string };
          to?: { agent_id?: string };
          seq: number;
        };
        if (sinceMs > 0) {
          const ts = Date.parse(String(m.created_at || ''));
          if (Number.isFinite(ts) && ts < sinceMs) return false;
        }
        const fromId = String(m.from?.agent_id || '').toLowerCase();
        const toId = String(m.to?.agent_id || '').toLowerCase();
        if (agent && peer) {
          return (fromId === agent && toId === peer) || (fromId === peer && toId === agent);
        }
        if (agent) {
          return fromId === agent || toId === agent;
        }
        return true;
      })
      .sort((a, b) => b.seq - a.seq)
      .slice(0, limit);

    return all.map((m) => ({
      seq: m.seq,
      ...(this.messageStore!.view(m) as {
        msg_id: string;
        from: { agent_id: string; computer_id: string };
        to: { agent_id: string };
        thread_id: string;
        reply_to: string | null;
        body: string;
        created_at: string;
        state: string;
        state_at: string;
        reason: string | null;
      }),
    }));
  }

  listThreads(params: {
    agentId?: string;
    search?: string;
    limit?: number;
  } = {}): Array<{
    thread_id: string;
    participants: string[];
    message_count: number;
    last_message_at: string;
    first_message_at: string;
    latest_from: string;
    latest_to: string;
    latest_state: string;
    preview: string;
    paused: boolean;
    messages: Array<{
      seq: number;
      msg_id: string;
      from: { agent_id: string; computer_id: string };
      to: { agent_id: string };
      thread_id: string;
      reply_to: string | null;
      body: string;
      created_at: string;
      state: string;
      state_at: string;
      reason: string | null;
    }>;
  }> {
    if (!this.messageStore) return [];
    const agent = params.agentId?.trim().toLowerCase() || '';
    const q = params.search?.trim().toLowerCase() || '';
    const limit = Math.min(Math.max(Number(params.limit) || 60, 1), 200);

    const byThread = new Map<
      string,
      Array<{
        seq: number;
        msg_id: string;
        from: { agent_id: string; computer_id: string };
        to: { agent_id: string };
        thread_id: string;
        reply_to: string | null;
        body: string;
        created_at: string;
        state: string;
        state_at: string;
        reason: string | null;
      }>
    >();

    for (const raw of Object.values(this.messageStore.data.messages)) {
      const view = {
        seq: raw.seq,
        ...(this.messageStore.view(raw) as {
          msg_id: string;
          from: { agent_id: string; computer_id: string };
          to: { agent_id: string };
          thread_id: string;
          reply_to: string | null;
          body: string;
          created_at: string;
          state: string;
          state_at: string;
          reason: string | null;
        }),
      };
      const arr = byThread.get(view.thread_id) || [];
      arr.push(view);
      byThread.set(view.thread_id, arr);
    }

    const threads: Array<{
      thread_id: string;
      participants: string[];
      message_count: number;
      last_message_at: string;
      first_message_at: string;
      latest_from: string;
      latest_to: string;
      latest_state: string;
      preview: string;
      paused: boolean;
      messages: Array<{
        seq: number;
        msg_id: string;
        from: { agent_id: string; computer_id: string };
        to: { agent_id: string };
        thread_id: string;
        reply_to: string | null;
        body: string;
        created_at: string;
        state: string;
        state_at: string;
        reason: string | null;
      }>;
    }> = [];

    for (const [threadId, msgs] of byThread.entries()) {
      msgs.sort((a, b) => a.seq - b.seq);
      const participants = Array.from(
        new Set(
          msgs.flatMap((m) => [
            String(m.from?.agent_id || '').toLowerCase(),
            String(m.to?.agent_id || '').toLowerCase(),
          ]).filter(Boolean)
        )
      );
      if (agent && !participants.includes(agent)) continue;
      if (q) {
        const hay = `${threadId} ${participants.join(' ')} ${msgs.map((m) => m.body).join(' ')}`.toLowerCase();
        if (!hay.includes(q)) continue;
      }
      const first = msgs[0];
      const latest = msgs[msgs.length - 1];
      const th = this.messageStore.data.threads[threadId];
      threads.push({
        thread_id: threadId,
        participants,
        message_count: msgs.length,
        last_message_at: latest.created_at,
        first_message_at: first.created_at,
        latest_from: String(latest.from?.agent_id || ''),
        latest_to: String(latest.to?.agent_id || ''),
        latest_state: latest.state,
        preview: String(first.body || '').replace(/\s+/g, ' ').trim().slice(0, 180),
        paused: Boolean(th?.paused),
        messages: msgs,
      });
    }

    threads.sort((a, b) => {
      const ta = Date.parse(a.last_message_at || '') || 0;
      const tb = Date.parse(b.last_message_at || '') || 0;
      return tb - ta;
    });
    return threads.slice(0, limit);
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

  getApprovalOrigin(): string | null {
    return this.approvalOrigin;
  }

  close(): void {
    void this.approvalScreen?.close();
    this.hub?.close();
  }
}

export const helperHubService = new HelperHubService();
