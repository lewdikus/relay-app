import express, { type Request, type Response, type NextFunction } from 'express';
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { WebSocketServer } from 'ws';
import { initDb, UPLOADS_DIR } from './db/index.js';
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

function requireLoopback(req: Request, res: Response, next: NextFunction): void {
  if (!isLoopbackAddress(req.socket.remoteAddress)) {
    res.status(403).json({ error: 'Local access only (127.0.0.1).' });
    return;
  }
  next();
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
  if (!isLoopbackAddress(req.socket.remoteAddress)) {
    res.status(403).json({ error: 'Local access only (127.0.0.1).' });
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

// Yueh Kynes v0 API (loopback-only; Yueh gateway runs on this Mac and calls 127.0.0.1)
app.use('/v0', requireLoopback, yuehRouter);

// Relay web UI API: loopback-only except one-time remote Mac connect-code redemption
app.use('/api', (req, res, next) => {
  if (req.method === 'POST' && req.path === '/workers/redeem-code') {
    next();
    return;
  }
  requireLoopback(req, res, next);
}, apiRouter);

// External CRM / webhook API (Bearer-authenticated; reachable over LAN/Tailscale)
app.use('/integrations', integrationsRouter);

// Zero-dependency remote Mac worker installer & script (public code only, zero secrets)
app.use('/worker', workerInstallRouter);

// Uploaded files & built web UI (loopback-only)
app.use('/uploads', requireLoopback, express.static(UPLOADS_DIR));

const webDist = path.resolve(process.cwd(), 'dist/web');
if (fs.existsSync(webDist)) {
  app.use(requireLoopback, express.static(webDist));
  app.get('/{*splat}', requireLoopback, (req, res, next) => {
    if (
      req.path.startsWith('/api') ||
      req.path.startsWith('/v0') ||
      req.path.startsWith('/yueh') ||
      req.path.startsWith('/releases') ||
      req.path.startsWith('/integrations') ||
      req.path.startsWith('/worker') ||
      req.path.startsWith('/ws')
    ) {
      return next();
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
