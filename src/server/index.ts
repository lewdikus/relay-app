import crypto from 'node:crypto';
import express, { type Request, type Response, type NextFunction } from 'express';
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { WebSocketServer } from 'ws';
import { initDb, listAgents, UPLOADS_DIR, verifyApiKey, verifyYuehV2Token } from './db/index.js';
import { apiRouter } from './routes/api.js';
import { yuehRouter } from './routes/yueh.js';
import { yuehV2Router } from './routes/yueh-v2.js';
import { initYuehV2PushListener } from './services/yueh-v2-push.js';
import { integrationsRouter } from './routes/integrations.js';
import { workerInstallRouter } from './routes/worker-install.js';
import { workerHub } from './services/worker-hub.js';
import { helperHubService } from './services/helper-hub-service.js';
import { startDailyHubBackupScheduler } from './services/studio-backups.js';
import { startStudioMaintenanceScheduler } from './services/studio-maintenance.js';
import {
  startCloudGatewayBridge,
  startHacePoller,
  startMetaReviewScheduler,
  startScheduleRunner,
  startStageWatchdog,
} from './services/orchestrator.js';

// Load .env if present (zero-dependency)
const envFile = path.resolve(process.cwd(), '.env');
if (fs.existsSync(envFile)) {
  const lines = fs.readFileSync(envFile, 'utf8').split('\n');
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq > 0) {
      const k = line.slice(0, eq).trim();
      const v = line.slice(eq + 1).trim();
      if (!process.env[k]) process.env[k] = v;
    }
  }
}

initDb();
await helperHubService.init();
workerHub.startSocketLivenessSweep(30_000);
startHacePoller(20_000);
startCloudGatewayBridge(10_000);
startStageWatchdog(120_000);
startScheduleRunner(60_000);
startMetaReviewScheduler(6 * 3600_000);

const PORT = Number(process.env.PORT || 4181);
const HOST = process.env.HOST || '0.0.0.0';

function isLoopbackAddress(addr: string | undefined): boolean {
  if (!addr) return false;
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function isProxiedRequest(req: Request): boolean {
  return Boolean(
    req.headers['tailscale-user-login'] ||
      req.headers['x-forwarded-for'] ||
      req.headers['x-forwarded-host']
  );
}

function isTrueLoopback(req: Request): boolean {
  return isLoopbackAddress(req.socket.remoteAddress) && !isProxiedRequest(req);
}

function getTailscalePeerIp(req: Request): string {
  const xff = String(req.headers['x-forwarded-for'] || '').trim();
  if (!xff) return '';
  // Tailscale Serve appends/sets the real peer IP last, so spoofed client headers cannot override it.
  const parts = xff
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : '';
}

const UI_SESSION_COOKIE = 'relay_ui_session';
const DATA_DIR = process.env.RELAY_DATA_DIR || path.resolve(process.cwd(), 'data');
const UI_SESSION_SECRET: string = (() => {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const keyPath = path.join(DATA_DIR, 'ui-session.key');
    if (fs.existsSync(keyPath)) {
      const existing = fs.readFileSync(keyPath, 'utf8').trim();
      if (existing.length >= 32) return existing;
    }
    const fresh = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(keyPath, fresh, { mode: 0o600 });
    return fresh;
  } catch {
    return crypto.randomBytes(32).toString('hex');
  }
})();

function signUiSessionToken(userLogin: string): string {
  const payload = Buffer.from(
    JSON.stringify({ u: userLogin, exp: Date.now() + 30 * 86400_000 })
  ).toString('base64url');
  const sig = crypto.createHmac('sha256', UI_SESSION_SECRET).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifyUiSessionCookie(req: Request): boolean {
  const raw = String(req.headers.cookie || '');
  if (!raw) return false;
  const match = raw.match(new RegExp(`(?:^|;\\s*)${UI_SESSION_COOKIE}=([^;]+)`));
  if (!match) return false;
  const parts = match[1].split('.');
  if (parts.length !== 2) return false;
  const [payload, sig] = parts;
  const expected = crypto
    .createHmac('sha256', UI_SESSION_SECRET)
    .update(payload)
    .digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
      exp?: number;
    };
    return typeof parsed.exp === 'number' && parsed.exp > Date.now();
  } catch {
    return false;
  }
}

function setUiSessionCookie(req: Request, res: Response): void {
  const login = String(req.headers['tailscale-user-login'] || 'owner').trim();
  const tok = signUiSessionToken(login);
  const isHttps =
    String(req.headers['x-forwarded-proto'] || '').toLowerCase() === 'https' ||
    Boolean(req.headers['tailscale-user-login']);
  res.setHeader(
    'Set-Cookie',
    `${UI_SESSION_COOKIE}=${tok}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${30 * 86400}${
      isHttps ? '; Secure' : ''
    }`
  );
}

let cachedAgentIps = new Set<string>();
let cachedAgentIpsAt = 0;

function getAgentTailscaleIps(): Set<string> {
  const now = Date.now();
  if (now - cachedAgentIpsAt < 60_000 && cachedAgentIpsAt > 0) {
    return cachedAgentIps;
  }
  const next = new Set<string>();
  const extraBlocked = (process.env.RELAY_BLOCKED_AGENT_IPS || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  for (const ip of extraBlocked) next.add(ip);

  try {
    const agents = listAgents();
    const agentTokens = new Set<string>();
    for (const a of agents) {
      if (a.id) agentTokens.add(a.id.toLowerCase());
      if (a.name) agentTokens.add(a.name.toLowerCase());
      if (a.machine_name) agentTokens.add(a.machine_name.toLowerCase());
    }
    const candidates = ['/Applications/Tailscale.app/Contents/MacOS/Tailscale', 'tailscale'];
    for (const bin of candidates) {
      try {
        const out = execFileSync(bin, ['status', '--json'], {
          encoding: 'utf8',
          timeout: 2000,
          stdio: ['ignore', 'pipe', 'ignore'],
        });
        const parsed = JSON.parse(out) as {
          Peer?: Record<string, { HostName?: string; TailscaleIPs?: string[] }>;
        };
        for (const peer of Object.values(parsed.Peer || {})) {
          const host = String(peer.HostName || '').trim().toLowerCase();
          if (!host) continue;
          const firstWord = host.split(/[^a-z0-9]+/)[0] || '';
          if (agentTokens.has(host) || (firstWord && agentTokens.has(firstWord))) {
            for (const ip of peer.TailscaleIPs || []) {
              if (ip) next.add(ip.toLowerCase());
            }
          }
        }
        break;
      } catch {
        // try next candidate
      }
    }
  } catch {
    // non-fatal
  }

  cachedAgentIps = next;
  cachedAgentIpsAt = now;
  return next;
}

function isAgentMacTailscaleRequest(req: Request): boolean {
  const peerIp = getTailscalePeerIp(req);
  if (!peerIp) return false;
  return getAgentTailscaleIps().has(peerIp);
}

/** Strictly allows only true local 127.0.0.1 processes (never Tailscale Serve proxies). */
function requireTrueLoopback(req: Request, res: Response, next: NextFunction): void {
  if (!isTrueLoopback(req)) {
    res.status(403).json({ error: 'Local Hub access only (127.0.0.1).' });
    return;
  }
  next();
}

/** Allows true local Hub access, or Luke's personal non-agent devices over Tailscale Serve. */
function requireOwnerAccess(req: Request, res: Response, next: NextFunction): void {
  if (isTrueLoopback(req)) {
    next();
    return;
  }
  if (!isLoopbackAddress(req.socket.remoteAddress) || !req.headers['tailscale-user-login']) {
    res.status(403).json({ error: 'Local or authorized Tailscale access only.' });
    return;
  }
  if (isAgentMacTailscaleRequest(req)) {
    res.status(403).json({ error: 'Agent Macs cannot access Relay admin routes.' });
    return;
  }
  next();
}

/**
 * Locks down /uploads/*:
 * - True local 127.0.0.1 (no proxy headers): allowed for Hub browser & local services.
 * - Agent Macs over Tailscale Serve: always 403 (workers use authenticated GET /worker/files/:id).
 * - Any other Tailscale Serve request: requires either a valid Bearer token (Yueh v2 or Relay API key)
 *   or a signed Relay Web UI session cookie (401 otherwise).
 */
function requireUploadsAuth(req: Request, res: Response, next: NextFunction): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, no-store');

  if (isTrueLoopback(req)) {
    next();
    return;
  }
  if (!isLoopbackAddress(req.socket.remoteAddress)) {
    res.status(403).json({ error: 'Forbidden.' });
    return;
  }
  if (isAgentMacTailscaleRequest(req)) {
    res.status(403).json({
      error: 'Agent Macs must use authenticated GET /worker/files/:fileId.',
    });
    return;
  }

  const authHeader = String(req.headers.authorization || '');
  const bearer = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
  if (bearer && (verifyYuehV2Token(bearer) || verifyApiKey(bearer))) {
    next();
    return;
  }
  if (verifyUiSessionCookie(req)) {
    next();
    return;
  }

  res.status(401).json({
    error: 'Authentication required for /uploads over Tailscale.',
  });
}

const EXTRA_ORIGINS = (process.env.RELAY_ALLOWED_ORIGINS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

const ALLOWED_ORIGINS = new Set([
  `http://127.0.0.1:${PORT}`,
  `http://localhost:${PORT}`,
  `http://[::1]:${PORT}`,
  'http://127.0.0.1:5173',
  'http://localhost:5173',
  ...EXTRA_ORIGINS,
]);

function detectSelfTailscaleHostname(): string | null {
  const candidates = ['/Applications/Tailscale.app/Contents/MacOS/Tailscale', 'tailscale'];
  for (const bin of candidates) {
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
      // try next candidate
    }
  }
  return null;
}

const SELF_TAILSCALE_HOSTNAME = detectSelfTailscaleHostname();

function isTailscaleServeSameOrigin(req: Request, origin: string): boolean {
  if (!isLoopbackAddress(req.socket.remoteAddress)) return false;
  if (!req.headers['tailscale-user-login']) return false;
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;

  const forwardedHost = String(req.headers['x-forwarded-host'] || '')
    .split(',')[0]
    ?.trim()
    .toLowerCase();
  const host = String(req.headers.host || '').trim().toLowerCase();
  const originHost = parsed.host.toLowerCase();
  const originHostname = parsed.hostname.toLowerCase();

  if (forwardedHost && (originHost === forwardedHost || originHostname === forwardedHost.split(':')[0])) {
    return true;
  }
  if (host && (originHost === host || originHostname === host.split(':')[0])) {
    return true;
  }
  if (SELF_TAILSCALE_HOSTNAME && originHostname === SELF_TAILSCALE_HOSTNAME) {
    return true;
  }
  return false;
}

// Block cross-origin browser requests while allowing local loopback and Tailscale Serve same-origin HTTPS
function strictOriginCheck(req: Request, res: Response, next: NextFunction): void {
  const origin = req.headers.origin;
  if (!origin) {
    next();
    return;
  }

  if (!ALLOWED_ORIGINS.has(origin) && !isTailscaleServeSameOrigin(req, origin)) {
    res.status(403).json({ error: 'Cross-origin requests are not allowed.' });
    return;
  }
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-API-Key, Idempotency-Key');
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }
  next();
}

const app = express();
app.use(strictOriginCheck);

// HelperHub signed update downloads (/releases/<file>, verified by helper via manifest SHA-256)
app.use((req, res, next) => {
  if (req.method === 'GET' && req.path.startsWith('/releases/')) {
    if (helperHubService.handleReleaseDownload(req, res)) return;
  }
  next();
});

// HelperHub /v0 API routes (computers, revocations, keys, usage, messages, threads, dialogs, versions, releases)
app.use((req, res, next) => {
  if (!helperHubService.isHelperV0Path(req.path)) {
    next();
    return;
  }
  if (!isTrueLoopback(req)) {
    res.status(403).json({ error: 'Local Hub access only (127.0.0.1).' });
    return;
  }
  void helperHubService
    .handleV0Api(req, res)
    .then((handled) => {
      if (!handled && !res.headersSent) next();
    })
    .catch((err) => {
      console.error('[helper-hub] /v0 error:', err);
      if (!res.headersSent) res.status(500).json({ error: 'internal' });
    });
});

app.use(express.json({ limit: '30mb' }));
app.use(express.urlencoded({ extended: true }));
app.use('/yueh/api/brain/inbox', express.raw({ type: '*/*', limit: '2048mb' }));
app.use('/yueh/api/shortcut/inbox', express.raw({ type: '*/*', limit: '2048mb' }));

app.get('/health', (_req, res) => {
  res.json({ ok: true, service: 'relay-orchestrator', timestamp: new Date().toISOString() });
});

// Yueh v2 thin-client API (Bearer device-token auth; reachable over Tailscale Serve HTTPS)
app.use('/yueh/api', yuehV2Router);

// Serve built Yueh v2 PWA static bundle when present (dist/yueh-v2)
const yuehV2Dist = path.resolve(process.cwd(), 'dist/yueh-v2');
if (fs.existsSync(yuehV2Dist)) {
  app.use('/yueh', express.static(yuehV2Dist));
  app.get('/yueh/{*splat}', (_req, res) => {
    res.sendFile(path.join(yuehV2Dist, 'index.html'));
  });
}

// Yueh Kynes v0 API (true loopback-only; Yueh v1 gateway runs on this Mac and calls 127.0.0.1)
app.use('/v0', requireTrueLoopback, yuehRouter);

// Relay web UI API: owner-only (true loopback or Luke's personal non-agent Tailscale devices),
// except one-time remote Mac connect-code redemption
app.use('/api', (req, res, next) => {
  if (req.method === 'POST' && req.path === '/workers/redeem-code') {
    next();
    return;
  }
  requireOwnerAccess(req, res, next);
}, apiRouter);

// External CRM / webhook API (Bearer-authenticated; reachable over LAN/Tailscale)
app.use('/integrations', integrationsRouter);

// Zero-dependency remote Mac worker installer & script (public code only, zero secrets)
app.use('/worker', workerInstallRouter);

// Uploaded files: true loopback or authenticated Tailscale session/Bearer only (never unauthenticated)
app.use('/uploads', requireUploadsAuth, express.static(UPLOADS_DIR));

const webDist = path.resolve(process.cwd(), 'dist/web');
if (fs.existsSync(webDist)) {
  app.use(
    requireOwnerAccess,
    (req, res, next) => {
      if (
        req.method === 'GET' &&
        (req.path === '/' || req.path === '/index.html') &&
        req.headers['tailscale-user-login'] &&
        !isAgentMacTailscaleRequest(req)
      ) {
        setUiSessionCookie(req, res);
      }
      next();
    },
    express.static(webDist)
  );
  app.get('/{*splat}', requireOwnerAccess, (req, res, next) => {
    if (
      req.path.startsWith('/api') ||
      req.path.startsWith('/v0') ||
      req.path.startsWith('/yueh') ||
      req.path.startsWith('/releases') ||
      req.path.startsWith('/integrations') ||
      req.path.startsWith('/worker') ||
      req.path.startsWith('/ws') ||
      req.path.startsWith('/uploads')
    ) {
      return next();
    }
    if (req.headers['tailscale-user-login'] && !isAgentMacTailscaleRequest(req)) {
      setUiSessionCookie(req, res);
    }
    res.sendFile(path.join(webDist, 'index.html'));
  });
}

const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true });

wss.on('connection', (ws) => {
  workerHub.handleSocket(ws);
});

server.on('upgrade', (req, socket, head) => {
  let pathname = '/';
  try {
    pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
  } catch {
    socket.destroy();
    return;
  }
  if (pathname === '/ws/worker') {
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  } else if (pathname === '/ws/helper') {
    helperHubService.handleUpgrade(req, socket, head);
  } else {
    socket.destroy();
  }
});

server.listen(PORT, HOST, () => {
  startDailyHubBackupScheduler();
  startStudioMaintenanceScheduler();
  initYuehV2PushListener();
  console.log(`\n  Relay Studio Orchestrator running at http://${HOST}:${PORT}`);
  console.log(`  - Web UI / API:       http://127.0.0.1:${PORT} (loopback only)`);
  console.log(`  - Yueh v0 API:        http://127.0.0.1:${PORT}/v0 (loopback only)`);
  console.log(`  - Yueh v2 API:        http://${HOST}:${PORT}/yueh/api (Bearer device auth)`);
  console.log(`  - External CRM API:   http://${HOST}:${PORT}/integrations/v1/projects (Bearer auth)`);
  console.log(`  - Worker WebSocket:   ws://${HOST}:${PORT}/ws/worker (token auth)`);
  console.log(`  - Helper WebSocket:   ${helperHubService.getWsUrl(PORT)} (HelperHub)\n`);
});
