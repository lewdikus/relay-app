import express, { Router } from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  getChatTurn,
  getNeedsYouItem,
  getSettings,
  getUploadedFile,
  listAgents,
  makeId,
  recordUploadedFile,
  UPLOADS_DIR,
} from '../db/index.js';
import { getMimeType } from '../services/dropbox-preview.js';
import { createAgentDelegationAsk, createStandaloneAgentAsk } from '../services/orchestrator.js';
import { helperHubService } from '../services/helper-hub-service.js';
import { workerHub } from '../services/worker-hub.js';
import {
  commitWorkerFile,
  createPresignedShareLink,
  deleteWorkerFile,
  getStudioDriveStatus,
  listWorkerDriveChanges,
  presignWorkerUpload,
  recordWorkerPeerStatus,
} from '../services/studio-drive.js';
import {
  commitAgentBackupFile,
  createAgentRestoreManifest,
  presignAgentBackupUpload,
  recordAgentBackupStatus,
} from '../services/studio-backups.js';
import type { ItemOptionInput } from '../../shared/types.js';

export const workerInstallRouter = Router();

const MAX_WORKER_FILE_BYTES = 25 * 1024 * 1024;

function isValidWorkerBearer(authHeader: string | undefined): boolean {
  const token = String(authHeader || '').replace(/^Bearer\s+/i, '').trim();
  const expected = String(getSettings().worker_token || '').trim();
  if (!token || !expected) return false;
  const a = Buffer.from(token);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const WORKER_MJS = `#!/usr/bin/env node
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';

const WORKER_DIR = process.env.RELAY_WORKER_DIR || path.join(os.homedir(), '.relay-worker');
const CONFIG_PATH = path.join(WORKER_DIR, 'config.json');

if (!fs.existsSync(CONFIG_PATH)) {
  console.error('[relay-worker] Missing config at', CONFIG_PATH);
  process.exit(1);
}

const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));

// Minimal RFC 6455 WebSocket client fallback for Node 18/20 where global WebSocket is absent
class SimpleWebSocket {
  static OPEN = 1;
  constructor(urlStr) {
    this.readyState = 0;
    this.listeners = { open: [], message: [], close: [], error: [] };
    this._buffer = Buffer.alloc(0);
    this._handshakeDone = false;
    this._closed = false;

    const u = new URL(urlStr);
    const secure = u.protocol === 'wss:';
    const port = Number(u.port || (secure ? 443 : 80));
    const host = u.hostname;
    const reqPath = (u.pathname || '/') + (u.search || '');
    const key = crypto.randomBytes(16).toString('base64');

    const sock = secure
      ? tls.connect({ host, port, servername: host })
      : net.connect({ host, port });
    this._sock = sock;

    sock.on('connect', () => {
      const req =
        \`GET \${reqPath} HTTP/1.1\\r\\n\` +
        \`Host: \${u.host}\\r\\n\` +
        \`Upgrade: websocket\\r\\n\` +
        \`Connection: Upgrade\\r\\n\` +
        \`Sec-WebSocket-Key: \${key}\\r\\n\` +
        \`Sec-WebSocket-Version: 13\\r\\n\\r\\n\`;
      sock.write(req);
    });

    sock.on('data', (chunk) => {
      this._buffer = Buffer.concat([this._buffer, chunk]);
      if (!this._handshakeDone) {
        const end = this._buffer.indexOf('\\r\\n\\r\\n');
        if (end === -1) return;
        const header = this._buffer.subarray(0, end).toString('utf8');
        this._buffer = this._buffer.subarray(end + 4);
        if (!/^HTTP\\/1\\.1 101\\b/i.test(header)) {
          this._emit('error', new Error('WebSocket upgrade failed: ' + header.split('\\r\\n')[0]));
          sock.destroy();
          return;
        }
        this._handshakeDone = true;
        this.readyState = 1;
        this._emit('open', {});
      }
      this._drainFrames();
    });

    sock.on('error', (err) => this._emit('error', err));
    sock.on('close', () => {
      if (!this._closed) {
        this._closed = true;
        this.readyState = 3;
        this._emit('close', {});
      }
    });
  }

  addEventListener(type, fn) {
    if (this.listeners[type]) this.listeners[type].push(fn);
  }

  _emit(type, payload) {
    for (const fn of this.listeners[type] || []) {
      try { fn(payload); } catch {}
    }
  }

  _sendFrame(opcode, payloadBuf) {
    if (this.readyState !== 1) return;
    const len = payloadBuf.length;
    const mask = crypto.randomBytes(4);
    let header;
    if (len < 126) {
      header = Buffer.alloc(6);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | len;
      mask.copy(header, 2);
    } else if (len < 65536) {
      header = Buffer.alloc(8);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | 126;
      header.writeUInt16BE(len, 2);
      mask.copy(header, 4);
    } else {
      header = Buffer.alloc(14);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | 127;
      header.writeBigUInt64BE(BigInt(len), 2);
      mask.copy(header, 10);
    }
    const masked = Buffer.allocUnsafe(len);
    for (let i = 0; i < len; i++) masked[i] = payloadBuf[i] ^ mask[i & 3];
    this._sock.write(Buffer.concat([header, masked]));
  }

  send(text) {
    this._sendFrame(0x1, Buffer.from(String(text), 'utf8'));
  }

  _drainFrames() {
    while (this._buffer.length >= 2) {
      const b0 = this._buffer[0];
      const b1 = this._buffer[1];
      const opcode = b0 & 0x0f;
      const isMasked = Boolean(b1 & 0x80);
      let len = b1 & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (this._buffer.length < 4) return;
        len = this._buffer.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (this._buffer.length < 10) return;
        len = Number(this._buffer.readBigUInt64BE(2));
        offset = 10;
      }
      const total = offset + (isMasked ? 4 : 0) + len;
      if (this._buffer.length < total) return;
      let payload = this._buffer.subarray(offset + (isMasked ? 4 : 0), total);
      if (isMasked) {
        const mask = this._buffer.subarray(offset, offset + 4);
        payload = Buffer.from(payload);
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      }
      this._buffer = this._buffer.subarray(total);
      if (opcode === 0x1) {
        this._emit('message', { data: payload.toString('utf8') });
      } else if (opcode === 0x9) {
        this._sendFrame(0xa, payload); // pong
      } else if (opcode === 0x8) {
        this._sock.end();
      }
    }
  }
}

const WSImpl = typeof globalThis.WebSocket === 'function' ? globalThis.WebSocket : SimpleWebSocket;

function expandHome(p) {
  if (!p) return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

function buildEnv(extra = {}) {
  const extraDirs = [
    path.join(os.homedir(), '.local/bin'),
    path.join(os.homedir(), '.bun/bin'),
    path.join(os.homedir(), '.npm-global/bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
  ];
  const nvmDir = path.join(os.homedir(), '.nvm/versions/node');
  try {
    if (fs.existsSync(nvmDir)) {
      const versions = fs.readdirSync(nvmDir).sort().reverse();
      for (const v of versions) {
        extraDirs.unshift(path.join(nvmDir, v, 'bin'));
      }
    }
  } catch {}
  const existing = (process.env.PATH || '').split(':').filter(Boolean);
  return {
    ...process.env,
    PATH: Array.from(new Set([...extraDirs, ...existing])).join(':'),
    ...extra,
  };
}

function resolveBin(name, env) {
  for (const dir of (env.PATH || '').split(':').filter(Boolean)) {
    const candidate = path.join(dir, name);
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    } catch {}
  }
  return name;
}

function hasBin(name, env) {
  const resolved = resolveBin(name, env);
  try {
    return resolved !== name && fs.existsSync(resolved) && fs.statSync(resolved).isFile();
  } catch {
    return false;
  }
}

function detectInstalledProviders(env) {
  const out = [];
  if (hasBin('claude', env)) out.push('anthropic');
  if (hasBin('codex', env)) out.push('openai');
  if (hasBin('agy', env) || hasBin('gemini', env)) out.push('gemini');
  return out;
}

function findGitRoot(startDir) {
  let cur = startDir;
  for (let i = 0; i < 4 && cur; i++) {
    try {
      if (fs.existsSync(path.join(cur, '.git'))) return cur;
    } catch {}
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

let skillsSyncInFlight = false;
function syncSkillsRepo() {
  if (skillsSyncInFlight) return;
  try {
    const env = buildEnv();
    const base = expandHome(config.skillsDir || '~/Developer/skills/skills');
    const repoRoot = findGitRoot(base) || expandHome('~/Developer/skills');
    if (!repoRoot || !fs.existsSync(repoRoot)) return;
    const syncScript = path.join(repoRoot, 'sync.sh');
    if (fs.existsSync(syncScript)) {
      skillsSyncInFlight = true;
      const child = spawn('/bin/bash', [syncScript], {
        env: { ...env, GIT_TERMINAL_PROMPT: '0' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      child.stdout.on('data', (b) => { out += b.toString(); });
      child.stderr.on('data', (b) => { out += b.toString(); });
      const timer = setTimeout(() => { try { child.kill('SIGTERM'); } catch {} }, 45_000);
      child.on('close', (code) => {
        clearTimeout(timer);
        skillsSyncInFlight = false;
        if (code === 0) {
          console.log(\`[worker:\${config.agentId}] Skills & project-record synced via sync.sh (\${repoRoot}).\${out.trim() ? ' ' + out.trim() : ''}\`);
        } else if (out.trim()) {
          console.warn(\`[worker:\${config.agentId}] sync.sh exited \${code}: \${out.trim()}\`);
        }
      });
      child.on('error', () => { clearTimeout(timer); skillsSyncInFlight = false; });
      return;
    }

    const gitBin = resolveBin('git', env);
    if (!hasBin('git', env)) return;
    skillsSyncInFlight = true;
    const statusChild = spawn(gitBin, ['-C', repoRoot, 'status', '--porcelain'], {
      env,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    let stOut = '';
    statusChild.stdout.on('data', (b) => { stOut += b.toString(); });
    statusChild.on('close', (code) => {
      if (code !== 0 || stOut.trim()) { skillsSyncInFlight = false; return; }
      const pullChild = spawn(gitBin, ['-C', repoRoot, 'pull', '--ff-only', '--quiet'], {
        env,
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      pullChild.on('close', (pCode) => {
        skillsSyncInFlight = false;
        if (pCode === 0) {
          console.log(\`[worker:\${config.agentId}] Skills repo synced (\${repoRoot}).\`);
          if (fs.existsSync(syncScript)) syncSkillsRepo();
        }
      });
      pullChild.on('error', () => { skillsSyncInFlight = false; });
    });
    statusChild.on('error', () => { skillsSyncInFlight = false; });
  } catch {
    skillsSyncInFlight = false;
  }
}

function collectReviewEvidence(cwd, writeScope, clientsDir, startedAtMs, env) {
  const sections = [];
  try {
    const scopeCandidates = [];
    if (writeScope && clientsDir) {
      const cleanRel = String(writeScope).replace(/^\\/+/, '').replace(/^clients\\//i, '');
      const absScope = path.resolve(clientsDir, cleanRel);
      if (absScope.startsWith(path.resolve(clientsDir)) && fs.existsSync(absScope)) {
        scopeCandidates.push(absScope);
      }
    }
    // List files modified during this run in writeScope (up to 40)
    if (scopeCandidates[0]) {
      const modified = [];
      const walkMod = (dir, depth) => {
        if (depth > 4 || modified.length >= 40) return;
        let ents;
        try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const ent of ents) {
          if (modified.length >= 40) break;
          if (ent.name.startsWith('.') || ent.name === 'node_modules' || ent.name === 'target') continue;
          const full = path.join(dir, ent.name);
          if (ent.isDirectory()) {
            walkMod(full, depth + 1);
          } else if (ent.isFile()) {
            try {
              const st = fs.statSync(full);
              if (st.mtimeMs >= startedAtMs - 5000) {
                const rel = path.relative(clientsDir, full);
                modified.push(\`- \${rel} (\${st.size} bytes)\`);
              }
            } catch {}
          }
        }
      };
      walkMod(scopeCandidates[0], 0);
      if (modified.length > 0) {
        sections.push('### Files modified during stage\\n' + modified.join('\\n'));
      }
    }

    // Capture git stat & compact diff if cwd or writeScope is a git repo
    const gitRoot = findGitRoot(scopeCandidates[0] || cwd) || findGitRoot(cwd);
    if (gitRoot && hasBin('git', env)) {
      const gitBin = resolveBin('git', env);
      const runGit = (args) => {
        try {
          return execFileSync(gitBin, ['-C', gitRoot, ...args], {
            env,
            encoding: 'utf8',
            timeout: 4000,
            maxBuffer: 256 * 1024,
            stdio: ['ignore', 'pipe', 'ignore'],
          }).trim();
        } catch {
          return '';
        }
      };
      const st = runGit(['status', '--short']);
      const diffStat = runGit(['diff', '--stat', '--', '.', ':!package-lock.json', ':!Cargo.lock']);
      const diffBody = runGit(['diff', '--unified=2', '--', '.', ':!package-lock.json', ':!Cargo.lock', ':!*.svg']);
      if (st) sections.push('### Git status\\n' + st.slice(0, 1500));
      if (diffStat) sections.push('### Git diff stat\\n' + diffStat.slice(0, 1500));
      if (diffBody) sections.push('### Git diff (truncated)\\n' + diffBody.slice(0, 8000));
    }
  } catch {}
  return sections.join('\\n\\n').slice(0, 11000);
}

function saveRunTelemetry(safeId, record) {
  try {
    const runsDir = path.join(os.homedir(), '.relay-worker', 'runs');
    fs.mkdirSync(runsDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(runsDir, \`\${safeId}.json\`),
      JSON.stringify(record, null, 2),
      { mode: 0o600 }
    );
    const files = fs
      .readdirSync(runsDir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => {
        const full = path.join(runsDir, f);
        try {
          return { full, mtime: fs.statSync(full).mtimeMs };
        } catch {
          return { full, mtime: 0 };
        }
      })
      .sort((a, b) => b.mtime - a.mtime);
    for (const old of files.slice(50)) {
      try { fs.unlinkSync(old.full); } catch {}
    }
  } catch {}
}

function normalizeClaudeModel(model) {
  const m = (model || '').toLowerCase();
  if (!m || m === 'default') return null;
  if (m.includes('fable')) return 'fable';
  if (m.includes('opus')) return 'opus';
  if (m.includes('haiku')) return 'haiku';
  if (m.includes('sonnet')) return 'sonnet';
  return model;
}

const PLAN_USAGE_PATH = path.join(os.homedir(), '.relay-worker', 'plan-usage.json');

function loadPlanUsage() {
  try {
    if (!fs.existsSync(PLAN_USAGE_PATH)) return null;
    const raw = JSON.parse(fs.readFileSync(PLAN_USAGE_PATH, 'utf8'));
    return raw && typeof raw === 'object' ? raw : null;
  } catch {
    return null;
  }
}

function recordPlanRateLimitEvent(ev) {
  try {
    const info = ev && (ev.rate_limit_info || ev.rateLimitInfo || ev);
    if (!info || typeof info !== 'object') return;
    const prev = loadPlanUsage() || {};
    const toPct = (v) => {
      if (typeof v !== 'number' || !Number.isFinite(v)) return null;
      return v <= 1 ? Math.round(v * 1000) / 10 : Math.round(v * 10) / 10;
    };
    let weeklyPct = typeof prev.weeklyPct === 'number' ? prev.weeklyPct : null;
    let fiveHourPct = typeof prev.fiveHourPct === 'number' ? prev.fiveHourPct : null;
    let resetsAt = prev.resetsAt || null;
    const status = typeof info.status === 'string' ? info.status : (prev.status || null);
    const rtype = String(info.rateLimitType || info.rate_limit_type || info.window || '').toLowerCase();
    const util = toPct(info.utilization ?? info.percent ?? info.pct);
    if (util !== null) {
      if (rtype.includes('seven') || rtype.includes('week') || rtype.includes('7d')) {
        weeklyPct = util;
      } else if (rtype.includes('five') || rtype.includes('5h') || rtype.includes('session')) {
        fiveHourPct = util;
      } else if (weeklyPct === null) {
        weeklyPct = util;
      }
    }
    if (info.seven_day && typeof info.seven_day.utilization === 'number') {
      weeklyPct = toPct(info.seven_day.utilization);
      if (info.seven_day.resets_at) resetsAt = String(info.seven_day.resets_at);
    }
    if (info.five_hour && typeof info.five_hour.utilization === 'number') {
      fiveHourPct = toPct(info.five_hour.utilization);
    }
    if (info.resetsAt || info.resets_at) {
      const r = info.resetsAt || info.resets_at;
      resetsAt = typeof r === 'number' ? new Date(r > 1e12 ? r : r * 1000).toISOString() : String(r);
    }
    const next = { weeklyPct, fiveHourPct, resetsAt, status, updatedAt: new Date().toISOString() };
    fs.mkdirSync(path.dirname(PLAN_USAGE_PATH), { recursive: true });
    fs.writeFileSync(PLAN_USAGE_PATH, JSON.stringify(next, null, 2));
  } catch {}
}

function sumClaudeModelUsage(ev) {
  if (!ev || typeof ev !== 'object') return null;
  if (ev.modelUsage && typeof ev.modelUsage === 'object') {
    const vals = Object.values(ev.modelUsage).filter((x) => x && typeof x === 'object');
    if (vals.length > 0) {
      let input_tokens = 0, output_tokens = 0, cache_read_input_tokens = 0, cache_creation_input_tokens = 0, cost_usd = 0;
      for (const m of vals) {
        input_tokens += Number(m.inputTokens ?? m.input_tokens ?? 0) || 0;
        output_tokens += Number(m.outputTokens ?? m.output_tokens ?? 0) || 0;
        cache_read_input_tokens += Number(m.cacheReadInputTokens ?? m.cache_read_input_tokens ?? 0) || 0;
        cache_creation_input_tokens += Number(m.cacheCreationInputTokens ?? m.cache_creation_input_tokens ?? 0) || 0;
        cost_usd += Number(m.costUSD ?? m.cost_usd ?? 0) || 0;
      }
      return { input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens, cost_usd };
    }
  }
  return ev.usage && typeof ev.usage === 'object' ? ev.usage : null;
}

function normalizeEffort(effort) {
  if (effort === 'xhigh' || effort === 'high') return 'high';
  if (effort === 'low') return 'low';
  return 'medium';
}

function toWsUrl(httpUrl) {
  const base = String(httpUrl || '').replace(/\\/$/, '');
  if (base.startsWith('ws://') || base.startsWith('wss://')) return base + '/ws/worker';
  const proto = base.startsWith('https://') ? 'wss://' : 'ws://';
  return proto + base.replace(/^https?:\\/\\//, '') + '/ws/worker';
}

const activeProcs = new Map();
const queuedDispatch = new Set();
const taskSlotReleases = new Map();
const taskHeldLocks = new Map();
const LOCKS_DIR = path.join(os.homedir(), '.relay-worker', 'locks');
const MIN_FREE_RAM_MB = Math.max(1024, Number(config.minFreeRamMb) || 8192);

function listActiveLocks() {
  const out = new Set();
  for (const locks of taskHeldLocks.values()) {
    for (const l of locks) out.add(l);
  }
  return Array.from(out);
}

let diskHealthCache = null;
let diskHealthCheckedAt = 0;
let smartCheckedAt = 0;
let smartCache = { wearPct: null, tbw: null };

function getDiskHealth() {
  const now = Date.now();
  if (diskHealthCache && now - diskHealthCheckedAt < 5 * 60_000) return diskHealthCache;
  let freeGb = null;
  let totalGb = null;
  let freePct = null;
  try {
    if (typeof fs.statfsSync === 'function') {
      const s = fs.statfsSync('/');
      const bsize = Number(s.bsize || 0);
      const totalBytes = Number(s.blocks || 0) * bsize;
      const availBytes = Number(s.bavail || 0) * bsize;
      if (totalBytes > 0) {
        totalGb = Math.round(totalBytes / 1e9);
        freeGb = Math.round(availBytes / 1e9);
        freePct = Math.round((availBytes / totalBytes) * 100);
      }
    }
  } catch {}
  if (now - smartCheckedAt >= 6 * 3600_000) {
    smartCheckedAt = now;
    try {
      const smartBin = ['/opt/homebrew/bin/smartctl', '/usr/local/bin/smartctl'].find((p) => fs.existsSync(p));
      if (smartBin) {
        const out = execFileSync(smartBin, ['-j', '-a', 'disk0'], { encoding: 'utf8', timeout: 4000 });
        const parsed = JSON.parse(out);
        const log = parsed && parsed.nvme_smart_health_information_log;
        if (log && typeof log === 'object') {
          const wear = typeof log.percentage_used === 'number' ? log.percentage_used : null;
          const duw = typeof log.data_units_written === 'number' ? log.data_units_written : null;
          const tbw = duw !== null ? Math.round(((duw * 512000) / 1e12) * 10) / 10 : null;
          smartCache = { wearPct: wear, tbw };
        }
      }
    } catch {}
  }
  diskHealthCheckedAt = now;
  diskHealthCache = { freeGb, totalGb, freePct, wearPct: smartCache.wearPct, tbw: smartCache.tbw };
  return diskHealthCache;
}

let providerAccountsCache = null;
let providerAccountsCheckedAt = 0;

function getProviderAccounts() {
  const now = Date.now();
  if (providerAccountsCache && now - providerAccountsCheckedAt < 5 * 60_000) return providerAccountsCache;
  const home = os.homedir();
  let claude = null;
  let codex = null;
  let gemini = null;
  try {
    const p = path.join(home, '.claude.json');
    if (fs.existsSync(p)) {
      const d = JSON.parse(fs.readFileSync(p, 'utf8'));
      const email = d && d.oauthAccount && typeof d.oauthAccount.emailAddress === 'string'
        ? d.oauthAccount.emailAddress.trim()
        : '';
      if (email) claude = email;
    }
  } catch {}
  try {
    const p = path.join(home, '.codex', 'auth.json');
    if (fs.existsSync(p)) {
      const d = JSON.parse(fs.readFileSync(p, 'utf8'));
      const idTok = d && d.tokens && typeof d.tokens.id_token === 'string' ? d.tokens.id_token : '';
      if (idTok && idTok.includes('.')) {
        const payload = JSON.parse(Buffer.from(idTok.split('.')[1], 'base64url').toString('utf8'));
        const email = payload && typeof payload.email === 'string' ? payload.email.trim() : '';
        if (email) codex = email;
      }
      if (!codex && d && (d.auth_mode === 'apikey' || d.OPENAI_API_KEY)) {
        codex = 'API key';
      }
    }
  } catch {}
  try {
    const p = path.join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
    if (fs.existsSync(p)) {
      const d = JSON.parse(fs.readFileSync(p, 'utf8'));
      const email = d && typeof d.id_token_email === 'string' ? d.id_token_email.trim() : '';
      if (email) gemini = email;
    }
    if (!gemini) {
      const logDirs = [
        path.join(home, '.gemini', 'antigravity-cli', 'log'),
        path.join(home, '.gemini', 'antigravity', 'log'),
      ];
      const candidates = [];
      for (const dir of logDirs) {
        if (!fs.existsSync(dir)) continue;
        for (const name of fs.readdirSync(dir)) {
          if (!/^cli-.*\\.log$/.test(name)) continue;
          const file = path.join(dir, name);
          try {
            const st = fs.statSync(file);
            if (st.isFile()) candidates.push({ file, mtimeMs: st.mtimeMs });
          } catch {}
        }
      }
      candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
      for (const cand of candidates.slice(0, 6)) {
        try {
          const st = fs.statSync(cand.file);
          const readLen = Math.min(st.size, 262144);
          const fd = fs.openSync(cand.file, 'r');
          const buf = Buffer.alloc(readLen);
          try {
            fs.readSync(fd, buf, 0, readLen, Math.max(0, st.size - readLen));
          } finally {
            fs.closeSync(fd);
          }
          const txt = buf.toString('utf8');
          const re = /(?:OAuth: authenticated successfully as |applyAuthResult: email=)([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,})/g;
          let m, last = null;
          while ((m = re.exec(txt)) !== null) last = m[1];
          if (last) {
            gemini = last;
            break;
          }
        } catch {}
      }
    }
    if (!gemini) {
      const p2 = path.join(home, '.gemini', 'google_accounts.json');
      if (fs.existsSync(p2)) {
        const d2 = JSON.parse(fs.readFileSync(p2, 'utf8'));
        const active = d2 && typeof d2.active === 'string' ? d2.active.trim() : '';
        if (active) gemini = active;
      }
    }
  } catch {}
  providerAccountsCheckedAt = now;
  providerAccountsCache = { claude, codex, gemini };
  return providerAccountsCache;
}

function getAvailableRamMb() {
  try {
    if (process.platform === 'darwin') {
      const out = execFileSync('/usr/bin/vm_stat', [], { encoding: 'utf8', timeout: 2000 });
      const pageMatch = out.match(/page size of (\\d+) bytes/i);
      const pageSize = pageMatch ? Number(pageMatch[1]) : 16384;
      const pick = (label) => {
        const m = out.match(new RegExp(label + ':\\\\s+(\\\\d+)\\\\.', 'i'));
        return m ? Number(m[1]) : 0;
      };
      const availPages = pick('Pages free') + pick('Pages inactive') + pick('Pages speculative');
      if (availPages > 0) return Math.round((availPages * pageSize) / (1024 * 1024));
    }
  } catch {}
  return Math.round(os.freemem() / (1024 * 1024));
}

function sanitizeLockName(name) {
  return String(name || '').trim().toLowerCase().replace(/[\\s-]+/g, '_').replace(/[^a-z0-9_]/g, '').replace(/^_+|_+$/g, '').slice(0, 40);
}

function releaseResourceLocks(taskId) {
  const held = taskHeldLocks.get(taskId);
  if (!held) return;
  taskHeldLocks.delete(taskId);
  for (const name of held) {
    const lockPath = path.join(LOCKS_DIR, name + '.lock');
    try {
      const raw = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      if (raw && raw.taskId === taskId) fs.rmSync(lockPath, { force: true });
    } catch {}
  }
}

async function acquireResourceLocks(taskId, rawLocks) {
  const names = Array.from(new Set((Array.isArray(rawLocks) ? rawLocks : []).map(sanitizeLockName).filter(Boolean))).sort();
  if (names.length === 0) return true;
  fs.mkdirSync(LOCKS_DIR, { recursive: true, mode: 0o700 });
  const acquired = [];
  const rollback = () => {
    for (const n of acquired) {
      const p = path.join(LOCKS_DIR, n + '.lock');
      try { fs.rmSync(p, { force: true }); } catch {}
    }
    acquired.length = 0;
  };
  while (queuedDispatch.has(taskId)) {
    let blocked = false;
    for (const name of names) {
      const lockPath = path.join(LOCKS_DIR, name + '.lock');
      let got = false;
      try {
        const fd = fs.openSync(lockPath, 'wx', 0o600);
        try {
          fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, taskId, acquiredAt: Date.now() }));
        } finally {
          fs.closeSync(fd);
        }
        got = true;
      } catch (e) {
        if (e && e.code === 'EEXIST') {
          try {
            const existing = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
            const stalePid = existing && Number.isInteger(existing.pid) && !procAlive(existing.pid);
            const staleSameProc = existing && existing.pid === process.pid && existing.taskId !== taskId && !taskHeldLocks.has(existing.taskId);
            if (stalePid || staleSameProc) {
              fs.rmSync(lockPath, { force: true });
              blocked = true;
              break;
            }
          } catch {
            try { fs.rmSync(lockPath, { force: true }); } catch {}
          }
          blocked = true;
          break;
        }
      }
      if (got) acquired.push(name);
    }
    if (!blocked && acquired.length === names.length) {
      taskHeldLocks.set(taskId, [...acquired]);
      return true;
    }
    rollback();
    await sleepMs(500);
  }
  rollback();
  return false;
}

const releaseTaskSlot = (id) => {
  releaseResourceLocks(id);
  const r = taskSlotReleases.get(id);
  if (r) {
    taskSlotReleases.delete(id);
    r();
  }
};
let ws = null;
let retryDelay = 1500;
let heartbeatTimer = null;

function safeSend(payload) {
  if (ws && ws.readyState === 1) {
    ws.send(JSON.stringify(payload));
  }
}

function collectFilesInDir(dir, out = []) {
  if (!dir || !fs.existsSync(dir)) return out;
  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) collectFilesInDir(full, out);
      else if (entry.isFile()) out.push(full);
    }
  } catch {}
  return out;
}

function extractMentionedLocalFiles(text, startedAtMs) {
  const found = [];
  const seen = new Set();
  const regex = /(?:\\/(?:tmp|var\\/folders|Users|private\\/tmp)\\/[^\\s\`'"<>()\\]]+|~\\/[^\\s\`'"<>()\\]]+)/g;
  let m;
  while ((m = regex.exec(text || '')) !== null) {
    let raw = m[0].replace(/[.,;:!?)\`'"\\]]+$/, '');
    if (raw.startsWith('~/')) raw = path.join(os.homedir(), raw.slice(2));
    if (seen.has(raw)) continue;
    seen.add(raw);
    try {
      const st = fs.statSync(raw);
      if (st.isFile() && st.size > 0 && st.size <= 25 * 1024 * 1024 && st.mtimeMs >= startedAtMs - 10000) {
        found.push(raw);
      }
    } catch {}
  }
  return found;
}

function uploadFileToHub(filePath) {
  return new Promise((resolve) => {
    try {
      const st = fs.statSync(filePath);
      if (!st.isFile() || st.size <= 0 || st.size > 25 * 1024 * 1024) return resolve(null);
      const data = fs.readFileSync(filePath);
      const u = new URL(String(config.hubUrl || '').replace(/\\/+$/, '') + '/worker/files');
      const client = u.protocol === 'https:' ? https : http;
      const req = client.request(
        {
          hostname: u.hostname,
          port: u.port || (u.protocol === 'https:' ? 443 : 80),
          path: u.pathname + u.search,
          method: 'POST',
          headers: {
            Authorization: 'Bearer ' + String(config.token || config.workerToken || ''),
            'Content-Type': 'application/octet-stream',
            'Content-Length': String(data.length),
            'X-File-Name': encodeURIComponent(path.basename(filePath)),
          },
          timeout: 30000,
        },
        (res) => {
          let body = '';
          res.on('data', (c) => (body += c.toString()));
          res.on('end', () => {
            if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
              try {
                const j = JSON.parse(body);
                if (j && j.file_id && j.sha256) return resolve(j);
              } catch {}
            }
            resolve(null);
          });
        }
      );
      req.on('error', () => resolve(null));
      req.on('timeout', () => {
        req.destroy();
        resolve(null);
      });
      req.write(data);
      req.end();
    } catch {
      resolve(null);
    }
  });
}

function runTask(msg) {
  const taskId = String(msg.taskId || '');
  const prompt = String(msg.prompt || '');
  const ctx = msg.context || {};
  const workingDir = expandHome(msg.workingDir || config.workingDir || os.homedir());
  const cwd = fs.existsSync(workingDir) ? workingDir : os.homedir();
  const safeId = taskId.replace(/[^a-zA-Z0-9._-]/g, '_') || String(Date.now());
  const outDir = path.join(os.tmpdir(), 'relay-out', safeId);
  try { fs.mkdirSync(outDir, { recursive: true }); } catch {}
  const startedAtMs = Date.now();

  const env = buildEnv({
    RELAY_AGENT_ID: config.agentId,
    RELAY_TASK_ID: taskId,
    RELAY_OUT_DIR: outDir,
    RELAY_PROJECT_ID: String(ctx.projectId || ''),
    RELAY_STAGE_ID: String(ctx.stageId || ''),
    RELAY_CLIENT: String(ctx.client || ''),
    RELAY_RISK_TIER: String(ctx.riskTier ?? '1'),
    RELAY_EFFORT: String(ctx.effort || config.effort || 'medium'),
    RELAY_ROLE: String(ctx.role || ''),
    RELAY_WRITE_SCOPE: String(ctx.writeScope || ''),
    RELAY_CLIENTS_DIR: expandHome(driveCfg.clientsDirOverride || msg.sharedRepoDir || config.sharedRepoDir || ''),
    RELAY_SKILLS_DIR: expandHome(msg.skillsDir || config.skillsDir || ''),
    RELAY_MEMORY_DIR: expandHome(String(ctx.memoryDir || config.memoryDir || '')),
    RELAY_HANDOFFS_DIR: expandHome(String(ctx.handoffsDir || config.handoffsDir || '')),
    RELAY_ACCOUNT_NAME: String(ctx.accountName || config.agentId || ''),
    STUDIO_RENDER_WORKERS: String(execSlot.limit > 1 ? 4 : 6),
    MCP_TIMEOUT: process.env.MCP_TIMEOUT || '45000',
  });

  const installedProviders = detectInstalledProviders(env);
  const reqProvider = String(msg.providerHint || '').toLowerCase();
  const cfgProvider = String(config.provider || 'anthropic').toLowerCase();
  const provider =
    (reqProvider === 'anthropic' || reqProvider === 'openai' || reqProvider === 'gemini') &&
    installedProviders.includes(reqProvider)
      ? reqProvider
      : cfgProvider;
  const providerSwitchedFallback = Boolean(reqProvider && reqProvider !== provider);
  const model = providerSwitchedFallback
    ? provider === 'anthropic'
      ? 'sonnet'
      : 'default'
    : String(msg.modelHint || config.model || 'sonnet');
  const effort = String(ctx.effort || config.effort || 'medium');

  let bin = '';
  let args = [];
  let tmpCodexOut = '';
  let passPromptOnStdin = true;
  let agyResolvedModel = '';
  const useClaudeStreamJson = provider !== 'openai' && provider !== 'gemini';
  const useCodexJson = provider === 'openai';

  const clientsDir = expandHome(driveCfg.clientsDirOverride || msg.sharedRepoDir || config.sharedRepoDir || '');
  const skillsDir = expandHome(msg.skillsDir || config.skillsDir || '');

  if (provider === 'openai') {
    bin = resolveBin('codex', env);
    tmpCodexOut = path.join(os.tmpdir(), \`relay-worker-codex-\${Date.now()}.txt\`);
    args = [
      'exec',
      '--json',
      '--dangerously-bypass-approvals-and-sandbox',
      '--skip-git-repo-check',
      '--ephemeral',
      '--color',
      'never',
      '-o',
      tmpCodexOut,
    ];
    const isClaudeAlias = /^(opus|sonnet|haiku|fable)(\b|[-_0-9.])/i.test(model || '');
    if (model && model !== 'default' && model !== 'codex-default' && !model.includes('claude') && !isClaudeAlias && !model.includes('gemini')) {
      args.push('-m', model);
    }
    args.push('-c', \`model_reasoning_effort="\${normalizeEffort(effort)}"\`, '-');
  } else if (provider === 'gemini') {
    if (hasBin('agy', env)) {
      bin = resolveBin('agy', env);
      args = ['--dangerously-skip-permissions'];
      const eff = normalizeEffort(effort);
      let agyModel = '';
      const isClaudeAlias = /^(opus|sonnet|haiku|fable)(\b|[-_0-9.])/i.test(model || '');
      if (
        model &&
        model !== 'default' &&
        !model.startsWith('gemini-2.5-') &&
        !model.includes('claude') &&
        !isClaudeAlias &&
        !model.includes('gpt')
      ) {
        agyModel = /-(low|medium|high|xhigh)$/i.test(model)
          ? model.replace(/-(low|medium|high|xhigh)$/i, '-' + eff)
          : model;
        agyResolvedModel = agyModel;
        args.push('--model', agyModel);
      }
      if (!agyModel || !/-(low|medium|high|xhigh)$/i.test(agyModel)) {
        args.push('--effort', eff);
      }
      if (clientsDir && fs.existsSync(clientsDir)) args.push('--add-dir', clientsDir);
      if (skillsDir && fs.existsSync(skillsDir)) args.push('--add-dir', skillsDir);
      if (fs.existsSync(outDir)) args.push('--add-dir', outDir);
      args.push('--print', prompt);
      passPromptOnStdin = false;
    } else {
      bin = resolveBin('gemini', env);
      args = ['--yolo'];
      if (model && model !== 'default' && !model.includes('claude') && !model.includes('gpt')) {
        args.push('-m', model);
      }
      const extraDirs = [clientsDir, skillsDir, outDir].filter((d) => d && fs.existsSync(d));
      if (extraDirs.length > 0) args.push('--include-directories', extraDirs.join(','));
      args.push('-p', '');
    }
  } else {
    bin = resolveBin('claude', env);
    const useChrome = !ctx.skipChrome && Boolean(
      ctx.useChrome ||
      (Array.isArray(msg.resourceLocks) && msg.resourceLocks.includes('chrome')) ||
      config.chromeEnabled
    );
    args = [
      '--print',
      '--output-format',
      'stream-json',
      '--verbose',
      '--no-session-persistence',
      '--permission-mode',
      'bypassPermissions',
    ];
    if (useChrome) {
      args.push('--chrome');
      // Claude in Chrome requires OAuth login; unset API key if inherited so the connector loads
      delete env.ANTHROPIC_API_KEY;
    }
    if (Array.isArray(ctx.builtinTools)) {
      args.push('--tools', ctx.builtinTools.join(','));
    }
    if (Array.isArray(ctx.allowedTools) && ctx.allowedTools.length > 0) {
      args.push('--allowedTools', ctx.allowedTools.join(','));
    }
    if (Array.isArray(ctx.disallowedTools) && ctx.disallowedTools.length > 0) {
      args.push('--disallowedTools', ctx.disallowedTools.join(','));
    }
    const mArg = normalizeClaudeModel(model);
    if (mArg) args.push('--model', mArg);
    args.push('--effort', normalizeEffort(effort));
    if (clientsDir && fs.existsSync(clientsDir)) args.push('--add-dir', clientsDir);
    if (skillsDir && fs.existsSync(skillsDir)) args.push('--add-dir', skillsDir);
    if (fs.existsSync(outDir)) args.push('--add-dir', outDir);
  }

  console.log(\`[worker:\${config.agentId}] Running task \${taskId} via \${path.basename(bin)} (\${provider}/\${model}/\${effort}) in \${cwd}\`);
  if (msg.kind === 'stage') {
    safeSend({
      type: 'task.progress',
      taskId,
      chunk: \`Started in workspace (\${provider} · \${model} · \${effort})\\n\`,
    });
  }

  const child = spawn(bin, args, {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  activeProcs.set(taskId, child);

  let stdout = '';
  let stderr = '';
  let ndjsonBuf = '';
  let claudeResultText = '';
  let claudeResultLine = '';
  let claudeAssistantChunks = [];
  let claudeUsage = null;
  let claudeModelName = model;
  let claudeCostUsd = null;
  const codexUsageLines = [];
  let codexTotals = { input: 0, output: 0, cached: 0 };
  let codexNdjsonBuf = '';
  let subagentCount = 0;
  const artifacts = [];
  const explicitFiles = [];

  const scanTextLines = (textChunk) => {
    for (const line of String(textChunk || '').split(/\\r?\\n/)) {
      const trimmed = line.trim();
      if (trimmed.startsWith('RELAY_ARTIFACTS_JSON:')) {
        try {
          const parsed = JSON.parse(trimmed.slice('RELAY_ARTIFACTS_JSON:'.length).trim());
          if (Array.isArray(parsed)) artifacts.push(...parsed);
        } catch {}
      } else if (trimmed.startsWith('RELAY_FILES_JSON:')) {
        try {
          const parsed = JSON.parse(trimmed.slice('RELAY_FILES_JSON:'.length).trim());
          if (Array.isArray(parsed)) explicitFiles.push(...parsed.map(String));
        } catch {}
      } else if (trimmed.startsWith('RELAY_ASK_JSON:')) {
        try {
          const ask = JSON.parse(trimmed.slice('RELAY_ASK_JSON:'.length).trim());
          safeSend({ type: 'task.ask', taskId, ...ask });
        } catch {}
      }
    }
  };

  let plainStdoutBuf = '';
  let plainStderrBuf = '';

  child.stdout.on('data', (buf) => {
    const chunk = buf.toString();
    if (useCodexJson) {
      codexNdjsonBuf += chunk;
      const lines = codexNdjsonBuf.split(/\\r?\\n/);
      codexNdjsonBuf = lines.pop() || '';
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;
        if (line.startsWith('{')) {
          try {
            const ev = JSON.parse(line);
            if (ev.type === 'turn.completed' && ev.usage) {
              codexUsageLines.push(line);
              codexTotals.input += Number(ev.usage.input_tokens || 0) || 0;
              codexTotals.output += Number(ev.usage.output_tokens || 0) || 0;
              codexTotals.cached += Number(ev.usage.cached_input_tokens || 0) || 0;
            } else if (ev.type === 'item.completed' && ev.item && typeof ev.item.text === 'string' && ev.item.text.trim()) {
              stdout += ev.item.text + '\\n';
              scanTextLines(ev.item.text);
              if (msg.kind === 'stage') {
                safeSend({ type: 'task.progress', taskId, chunk: ev.item.text + '\\n' });
              }
            }
            continue;
          } catch {}
        }
        stdout += line + '\\n';
        scanTextLines(line);
      }
      return;
    }
    if (!useClaudeStreamJson) {
      stdout += chunk;
      plainStdoutBuf += chunk;
      const plainLines = plainStdoutBuf.split(/\\r?\\n/);
      plainStdoutBuf = plainLines.pop() || '';
      for (const rawLine of plainLines) {
        scanTextLines(rawLine);
        if (msg.kind === 'stage' && rawLine.trim()) {
          safeSend({ type: 'task.progress', taskId, chunk: rawLine + '\\n' });
        }
      }
      return;
    }

    ndjsonBuf += chunk;
    const lines = ndjsonBuf.split(/\\r?\\n/);
    ndjsonBuf = lines.pop() || '';
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      if (!line.startsWith('{')) {
        stdout += line + '\\n';
        continue;
      }
      try {
        const ev = JSON.parse(line);
        if (ev.type === 'assistant' && ev.message && Array.isArray(ev.message.content)) {
          for (const block of ev.message.content) {
            if (block && block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
              claudeAssistantChunks.push(block.text);
              scanTextLines(block.text);
              if (msg.kind === 'stage') {
                safeSend({ type: 'task.progress', taskId, chunk: block.text + '\\n' });
              }
            } else if (
              block &&
              block.type === 'tool_use' &&
              (block.name === 'Agent' || block.name === 'Task')
            ) {
              subagentCount += 1;
            }
          }
        } else if (ev.type === 'rate_limit_event') {
          recordPlanRateLimitEvent(ev);
        } else if (ev.type === 'result') {
          claudeResultLine = line;
          if (typeof ev.result === 'string' && ev.result.trim()) {
            claudeResultText = ev.result;
          }
          const summed = sumClaudeModelUsage(ev);
          if (summed) {
            claudeUsage = summed;
            if (typeof summed.cost_usd === 'number' && summed.cost_usd > 0) {
              claudeCostUsd = summed.cost_usd;
            }
          }
          if (typeof ev.total_cost_usd === 'number') {
            claudeCostUsd = ev.total_cost_usd;
          }
          if (ev.modelUsage && typeof ev.modelUsage === 'object') {
            const keys = Object.keys(ev.modelUsage);
            if (keys.length > 0) claudeModelName = keys[0];
          }
        }
      } catch {
        stdout += line + '\\n';
      }
    }
  });

  child.stderr.on('data', (buf) => {
    const chunk = buf.toString();
    stderr += chunk;
    plainStderrBuf += chunk;
    const errLines = plainStderrBuf.split(/\\r?\\n/);
    plainStderrBuf = errLines.pop() || '';
    if (msg.kind === 'stage') {
      for (const rawLine of errLines) {
        if (rawLine.trim()) {
          safeSend({ type: 'task.progress', taskId, chunk: rawLine + '\\n' });
        }
      }
    }
  });

  child.on('error', (err) => {
    activeProcs.delete(taskId);
    releaseTaskSlot(taskId);
    // Keep skills + project-record synced across Macs after each completed task
    syncSkillsRepo();
    try { fs.rmSync(outDir, { recursive: true, force: true }); } catch {}
    safeSend({ type: 'task.error', taskId, error: \`Failed to launch \${bin}: \${err.message}\` });
  });

  child.on('close', async (code) => {
    if (!useCodexJson && !useClaudeStreamJson && plainStdoutBuf.trim()) {
      scanTextLines(plainStdoutBuf);
      if (msg.kind === 'stage') {
        safeSend({ type: 'task.progress', taskId, chunk: plainStdoutBuf + '\\n' });
      }
      plainStdoutBuf = '';
    }
    if (plainStderrBuf.trim() && msg.kind === 'stage') {
      safeSend({ type: 'task.progress', taskId, chunk: plainStderrBuf + '\\n' });
      plainStderrBuf = '';
    }
    activeProcs.delete(taskId);
    releaseTaskSlot(taskId);
    // Keep skills + project-record synced across Macs after each completed task
    syncSkillsRepo();
    if (useCodexJson && codexNdjsonBuf.trim().startsWith('{')) {
      try {
        const ev = JSON.parse(codexNdjsonBuf.trim());
        if (ev.type === 'turn.completed' && ev.usage) codexUsageLines.push(codexNdjsonBuf.trim());
      } catch {}
    }
    if (useClaudeStreamJson && ndjsonBuf.trim().startsWith('{')) {
      try {
        const ev = JSON.parse(ndjsonBuf.trim());
        if (ev.type === 'result') {
          claudeResultLine = ndjsonBuf.trim();
          if (typeof ev.result === 'string' && ev.result.trim()) claudeResultText = ev.result;
          if (ev.usage && typeof ev.usage === 'object') claudeUsage = ev.usage;
          if (typeof ev.total_cost_usd === 'number') claudeCostUsd = ev.total_cost_usd;
          if (ev.modelUsage && typeof ev.modelUsage === 'object') {
            const keys = Object.keys(ev.modelUsage);
            if (keys.length > 0) claudeModelName = keys[0];
          }
        }
      } catch {}
    }

    // Best-effort: report measured task usage to Bridge (Yueh Helper) so Usage tab & /v0/usage populate across all studio Macs
    try {
      const cliBin = helperCliBin(env);
      const runSeconds = Math.max(1, Math.round((Date.now() - startedAtMs) / 1000));
      if (cliBin && config.agentId) {
        let uArgs = null;
        let uStdin = null;
        if (useClaudeStreamJson && claudeResultLine) {
          uArgs = ['usage', 'record', '--task', taskId, '--agent', String(config.agentId), '--runtime', 'claude-code', '--seconds', String(runSeconds)];
          uStdin = claudeResultLine + '\\n';
        } else if (useCodexJson && codexUsageLines.length > 0) {
          uArgs = ['usage', 'record', '--task', taskId, '--agent', String(config.agentId), '--runtime', 'codex', '--seconds', String(runSeconds)];
          if (model && model !== 'default' && model !== 'codex-default') uArgs.push('--model', model);
          uStdin = codexUsageLines.join('\\n') + '\\n';
        } else if (provider === 'gemini') {
          uArgs = ['usage', 'record', '--task', taskId, '--agent', String(config.agentId), '--runtime', 'agy', '--seconds', String(runSeconds)];
          const m = agyResolvedModel || model;
          if (m && m !== 'default') uArgs.push('--model', m);
        }
        if (uArgs) {
          const uChild = spawn(cliBin, uArgs, { env, stdio: ['pipe', 'ignore', 'ignore'] });
          uChild.on('error', () => {});
          if (uStdin !== null) {
            try { uChild.stdin.end(uStdin); } catch {}
          } else {
            try { uChild.stdin.end(); } catch {}
          }
        }
      }
    } catch {}

    let finalOut = useClaudeStreamJson
      ? (claudeResultText || claudeAssistantChunks.join('\\n\\n') || stdout).trim()
      : stdout.trim();
    if (tmpCodexOut) {
      try {
        if (fs.existsSync(tmpCodexOut)) {
          const codexMsg = fs.readFileSync(tmpCodexOut, 'utf8').trim();
          fs.unlinkSync(tmpCodexOut);
          if (codexMsg) finalOut = codexMsg;
        }
      } catch {}
    }
    const hasCodexTokens = useCodexJson && (codexTotals.input > 0 || codexTotals.output > 0);
    const usageRecord = {
      provider,
      model: useClaudeStreamJson ? claudeModelName : model,
      effort,
      duration_ms: Date.now() - startedAtMs,
      input_tokens: claudeUsage && typeof claudeUsage.input_tokens === 'number'
        ? claudeUsage.input_tokens
        : hasCodexTokens ? codexTotals.input : null,
      output_tokens: claudeUsage && typeof claudeUsage.output_tokens === 'number'
        ? claudeUsage.output_tokens
        : hasCodexTokens ? codexTotals.output : null,
      cache_read_tokens: claudeUsage && typeof claudeUsage.cache_read_input_tokens === 'number'
        ? claudeUsage.cache_read_input_tokens
        : hasCodexTokens ? codexTotals.cached : null,
      cache_write_tokens: claudeUsage && typeof claudeUsage.cache_creation_input_tokens === 'number' ? claudeUsage.cache_creation_input_tokens : null,
      cost_usd: typeof claudeCostUsd === 'number' ? Math.round(claudeCostUsd * 10000) / 10000 : null,
      subagent_count: subagentCount,
    };
    saveRunTelemetry(safeId, {
      taskId,
      kind: msg.kind || 'stage',
      projectId: ctx.projectId || null,
      stageId: ctx.stageId || null,
      started_at: new Date(startedAtMs).toISOString(),
      finished_at: new Date().toISOString(),
      exit_code: code,
      usage: usageRecord,
    });
    if (code === 0) {
      scanTextLines(finalOut);
      for (const line of finalOut.split(/\\r?\\n/)) {
        const trimmed = line.trim().replace(/^\`+|\`+$/g, '').trim();
        if (trimmed.startsWith('RELAY_FILES_JSON:')) {
          try {
            const parsed = JSON.parse(trimmed.slice('RELAY_FILES_JSON:'.length).trim());
            if (Array.isArray(parsed)) explicitFiles.push(...parsed.map(String));
          } catch {}
        }
      }

      const candidatePaths = [];
      const seenPaths = new Set();
      const addCandidate = (p) => {
        if (!p) return;
        const resolved = expandHome(String(p).trim());
        if (!resolved || seenPaths.has(resolved)) return;
        try {
          const st = fs.statSync(resolved);
          if (st.isFile() && st.size > 0 && st.size <= 25 * 1024 * 1024) {
            seenPaths.add(resolved);
            candidatePaths.push(resolved);
          }
        } catch {}
      };

      for (const p of collectFilesInDir(outDir)) addCandidate(p);
      for (const p of explicitFiles) addCandidate(p);
      if (msg.kind === 'chat') {
        for (const p of extractMentionedLocalFiles(finalOut, startedAtMs)) addCandidate(p);
      }

      const uploadedFiles = [];
      for (const p of candidatePaths.slice(0, 10)) {
        const uploaded = await uploadFileToHub(p);
        if (uploaded) {
          uploadedFiles.push({
            file_id: uploaded.file_id,
            name: uploaded.name,
            size: uploaded.size,
            sha256: uploaded.sha256,
          });
        }
      }
      try { fs.rmSync(outDir, { recursive: true, force: true }); } catch {}

      const cleaned = finalOut
        .split(/\\r?\\n/)
        .filter((l) => {
          const t = l.trim().replace(/^\`+|\`+$/g, '').trim();
          return (
            !t.startsWith('RELAY_ARTIFACTS_JSON:') &&
            !t.startsWith('RELAY_ASK_JSON:') &&
            !t.startsWith('RELAY_FILES_JSON:')
          );
        })
        .join('\\n')
        .trim();
      const reviewEvidence =
        msg.kind === 'stage'
          ? collectReviewEvidence(
              cwd,
              String(ctx.writeScope || ''),
              expandHome(driveCfg.clientsDirOverride || msg.sharedRepoDir || config.sharedRepoDir || ''),
              startedAtMs,
              env
            )
          : '';
      safeSend({
        type: 'task.result',
        taskId,
        summary: cleaned || 'Completed task.',
        artifacts,
        files: uploadedFiles,
        rawOutput: finalOut,
        usage: usageRecord,
        reviewEvidence: reviewEvidence || undefined,
      });
    } else {
      try { fs.rmSync(outDir, { recursive: true, force: true }); } catch {}
      safeSend({
        type: 'task.error',
        taskId,
        exitCode: typeof code === 'number' ? code : null,
        error: stderr.trim() || finalOut || \`Process exited with code \${code}\`,
      });
    }
  });

  if (passPromptOnStdin) {
    child.stdin.write(prompt);
  }
  child.stdin.end();
}

function connect() {
  const wsUrl = toWsUrl(config.hubUrl);
  console.log(\`[worker:\${config.agentId}] Connecting to \${wsUrl}...\`);
  ws = new WSImpl(wsUrl);

  ws.addEventListener('open', () => {
    retryDelay = 1500;
    console.log(\`[worker:\${config.agentId}] Connected to Relay hub.\`);
    safeSend({
      type: 'register',
      agentId: config.agentId,
      token: config.token,
      machineName: config.machineName || os.hostname().replace(/\\.local$/, ''),
      workingDir: config.workingDir || '',
      sharedRepoDir: config.sharedRepoDir || '',
      skillsDir: config.skillsDir || '',
      runnerMode: 'cli',
      workerRuntime: 'node',
      installedProviders: detectInstalledProviders(buildEnv()),
      planUsage: loadPlanUsage(),
      diskHealth: getDiskHealth(),
      providerAccounts: getProviderAccounts(),
    });
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    heartbeatTimer = setInterval(() => {
      safeSend({
        type: 'heartbeat',
        agentId: config.agentId,
        workerRuntime: 'node',
        activeStages: execSlot.active,
        maxConcurrentStages: execSlot.limit,
        availableRamMb: getAvailableRamMb(),
        heldLocks: listActiveLocks(),
        planUsage: loadPlanUsage(),
        diskHealth: getDiskHealth(),
        providerAccounts: getProviderAccounts(),
      });
    }, 10_000);
  });

  ws.addEventListener('message', (event) => {
    let msg;
    try {
      msg = JSON.parse(String(event.data));
    } catch {
      return;
    }
    if (msg.type === 'registered') {
      const cap = Number(msg.maxConcurrentStages || msg.agent?.max_concurrent_stages || config.maxConcurrentStages || 1);
      if (Number.isFinite(cap) && cap >= 1) execSlot.setLimit(Math.min(4, Math.floor(cap)));
      if (msg.drive && typeof msg.drive === 'object') {
        applyStudioDriveConfig(msg.drive);
      }
      console.log(\`[worker:\${config.agentId}] Registered as \${msg.agent?.name || config.agentId} (maxConcurrentStages=\${execSlot.limit}).\`);
    } else if (msg.type === 'config.update') {
      const cap = Number(msg.maxConcurrentStages || 1);
      if (Number.isFinite(cap) && cap >= 1) {
        execSlot.setLimit(Math.min(4, Math.floor(cap)));
        console.log(\`[worker:\${config.agentId}] Updated maxConcurrentStages=\${execSlot.limit}.\`);
      }
    } else if (msg.type === 'drive.config') {
      applyStudioDriveConfig(msg);
    } else if (msg.type === 'drive.changed') {
      scheduleStudioDriveSync('ws');
    } else if (msg.type === 'backup.now') {
      void runDesktopBackupPass('ws');
    } else if (msg.type === 'error') {
      console.error(\`[worker:\${config.agentId}] Hub rejected registration: \${msg.error}\`);
    } else if (msg.type === 'task.dispatch') {
      const dispatchId = String(msg.taskId || '');
      const isChat = msg.kind === 'chat';
      const targetPool = isChat ? chatSlot : execSlot;
      queuedDispatch.add(dispatchId);
      void (async () => {
        const release = await targetPool.acquire((isChat ? 'chat:' : 'stage:') + dispatchId);
        if (!queuedDispatch.has(dispatchId)) {
          release();
          return;
        }
        // For 2nd+ concurrent stage, verify RAM floor before starting another heavy process
        if (!isChat && execSlot.active > 1) {
          while (queuedDispatch.has(dispatchId) && execSlot.active > 1 && getAvailableRamMb() < MIN_FREE_RAM_MB) {
            await sleepMs(1500);
          }
        }
        if (!queuedDispatch.has(dispatchId)) {
          release();
          return;
        }
        if (!isChat && Array.isArray(msg.resourceLocks) && msg.resourceLocks.length > 0) {
          const gotLocks = await acquireResourceLocks(dispatchId, msg.resourceLocks);
          if (!gotLocks) {
            release();
            return;
          }
        }
        if (!queuedDispatch.delete(dispatchId)) {
          releaseResourceLocks(dispatchId);
          release();
          return;
        }
        taskSlotReleases.set(dispatchId, release);
        try {
          runTask(msg);
        } catch (e) {
          releaseTaskSlot(dispatchId);
          throw e;
        }
        if (!activeProcs.has(dispatchId)) releaseTaskSlot(dispatchId);
      })();
    } else if (msg.type === 'task.ping') {
      const probeId = String(msg.probeId || '');
      const tid = String(msg.taskId || '');
      if (queuedDispatch.has(tid)) {
        safeSend({ type: 'task.pong', probeId, taskId: tid, state: 'queued', alive: true, cpuPct: 0, childCommands: [] });
        return;
      }
      const child = activeProcs.get(tid);
      if (!child || !child.pid || child.exitCode !== null) {
        safeSend({ type: 'task.pong', probeId, taskId: tid, state: 'missing', alive: false, cpuPct: 0, childCommands: [] });
        return;
      }
      let cpuPct = 0;
      const childCommands = [];
      let alive = false;
      try {
        const psOut = execFileSync('ps', ['-axo', 'pid=,ppid=,%cpu=,comm='], { encoding: 'utf8', timeout: 3000 });
        const rows = psOut
          .split(/\\r?\\n/)
          .map((l) => l.trim().match(/^(\\d+)\\s+(\\d+)\\s+([\\d.]+)\\s+(.+)$/))
          .filter(Boolean)
          .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), cpu: Number(m[3]) || 0, comm: path.basename(m[4].trim()) }));
        const tree = new Set([child.pid]);
        let grew = true;
        while (grew) {
          grew = false;
          for (const r of rows) {
            if (tree.has(r.ppid) && !tree.has(r.pid)) {
              tree.add(r.pid);
              grew = true;
            }
          }
        }
        const seenCmd = new Set();
        for (const r of rows) {
          if (!tree.has(r.pid)) continue;
          alive = true;
          cpuPct += r.cpu;
          if (r.comm && !seenCmd.has(r.comm)) {
            seenCmd.add(r.comm);
            childCommands.push(r.comm);
          }
        }
      } catch {
        try {
          process.kill(child.pid, 0);
          alive = true;
        } catch {}
      }
      safeSend({
        type: 'task.pong',
        probeId,
        taskId: tid,
        state: alive ? 'running' : 'missing',
        pid: child.pid,
        alive,
        cpuPct: Math.round(cpuPct * 10) / 10,
        childCommands: childCommands.slice(0, 10),
      });
    } else if (msg.type === 'task.cancel') {
      queuedDispatch.delete(String(msg.taskId || ''));
      const child = activeProcs.get(String(msg.taskId || ''));
      if (child) {
        child.kill('SIGTERM');
        setTimeout(() => child.kill('SIGKILL'), 3000);
      }
    }
  });

  ws.addEventListener('close', () => {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    console.log(\`[worker:\${config.agentId}] Disconnected. Reconnecting in \${retryDelay}ms...\`);
    setTimeout(connect, retryDelay);
    retryDelay = Math.min(retryDelay * 1.5, 15_000);
  });

  ws.addEventListener('error', (err) => {
    console.error(\`[worker:\${config.agentId}] WebSocket error:\`, err.message || err);
  });
}

// ---------- Yueh Helper agent-to-agent message pump (Stage 6) ----------
// Matches modules/messaging/worker/msg-pump.mjs guarantees:
// 1. Non-blocking async loop calling \`yueh-helper msg take --wait 30\` when yueh-helper is installed and worker is idle.
// 2. Restart-safe state file (~/.relay-worker/msg-inflight) with "<msg_id> <pid> <lstart>": on restart, kills any
//    surviving process group matching pid+lstart, finishes the interrupted message as \`failed\`, and never runs it twice.
// 3. Runs each message task in its own detached process group, passes prompt via stdin (never shell args), caps timeout
//    at 3.5 hours (under the helper's 4-hour lease), kills the whole process group on timeout/exit, and finishes done|failed.
const ACCESS_LEVELS = ['read-only', 'workspace-write'];

function messageAccess(cfg) {
  const v = typeof cfg?.msgAccess === 'string' ? cfg.msgAccess.trim() : '';
  return ACCESS_LEVELS.includes(v) ? v : 'read-only';
}

function messageCommandArgs({ provider, access, clientsDir = '', skillsDir = '', dirExists = () => true }) {
  const level = ACCESS_LEVELS.includes(access) ? access : 'read-only';
  if (provider === 'openai') {
    return ['exec', '--sandbox', level, '--skip-git-repo-check', '--ephemeral', '--color', 'never', '-'];
  }
  const tools = level === 'workspace-write' ? 'Read,Grep,Glob,Edit,Write' : 'Read,Grep,Glob';
  const args = [
    '--print',
    '--no-session-persistence',
    '--permission-mode',
    'default',
    '--tools',
    tools,
    '--allowedTools',
    tools,
    '--disallowedTools',
    'Bash',
    'WebFetch',
    'WebSearch',
    '--model',
    'sonnet',
    '--effort',
    'medium',
  ];
  if (level === 'read-only') args.push('--disallowedTools', 'Edit', 'Write', 'NotebookEdit');
  if (clientsDir && dirExists(clientsDir)) args.push('--add-dir', clientsDir);
  if (skillsDir && dirExists(skillsDir)) args.push('--add-dir', skillsDir);
  return args;
}

function createSlotPool(initialLimit = 1) {
  let limit = Math.max(1, Number(initialLimit) || 1);
  const holders = new Set();
  const waiting = [];
  const drain = () => {
    while (holders.size < limit && waiting.length > 0) {
      const next = waiting.shift();
      if (next) next();
    }
  };
  const grant = (who) => {
    holders.add(who);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      holders.delete(who);
      drain();
    };
  };
  return {
    get active() { return holders.size; },
    get limit() { return limit; },
    get holder() { return holders.size > 0 ? Array.from(holders)[0] : null; },
    get queued() { return waiting.length; },
    setLimit(nextLimit) {
      limit = Math.max(1, Math.min(4, Number(nextLimit) || 1));
      drain();
    },
    tryAcquire(who) { return holders.size < limit ? grant(who) : null; },
    acquire(who) {
      if (holders.size < limit) return Promise.resolve(grant(who));
      return new Promise((resolve) => { waiting.push(() => resolve(grant(who))); });
    },
  };
}

const execSlot = createSlotPool(Math.max(1, Number(config.maxConcurrentStages) || 1));
const chatSlot = createSlotPool(1);
const MSG_STATE_FILE = path.join(os.homedir(), '.relay-worker', 'msg-inflight');
const MSG_MAX_TIMEOUT_MS = 3.5 * 3600 * 1000;
const MSG_ID_RE = /^msg_[0-9A-HJKMNP-TV-Z]{26}$/;
let msgPumpBusy = false;

function helperCliBin(env) {
  const candidates = [
    process.env.YUEH_HELPER_BIN || '',
    '/Applications/Bridge.app/Contents/MacOS/bridge',
    '/Applications/Yueh Helper.app/Contents/MacOS/yueh-helper',
    path.join(os.homedir(), '.local', 'bin', 'bridge'),
    path.join(os.homedir(), '.local', 'bin', 'yueh-helper'),
    '/usr/local/bin/yueh-helper',
    '/opt/homebrew/bin/yueh-helper',
  ].filter(Boolean);
  for (const p of candidates) {
    try {
      fs.accessSync(p, fs.constants.X_OK);
      if (fs.statSync(p).isFile()) return p;
    } catch { /* Try the next installation. */ }
  }
  return hasBin('yueh-helper', env) ? resolveBin('yueh-helper', env) : '';
}

function runHelperCliAsync(cliPath, args, env, timeoutMs, stdinText = null) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    const child = spawn(cliPath, args, {
      env,
      stdio: [stdinText !== null ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
    const timer = setTimeout(() => {
      try { child.kill('SIGTERM'); } catch {}
      setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 2000);
    }, timeoutMs);
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', () => { clearTimeout(timer); resolve({ error: 'no_helper' }); });
    child.on('close', () => {
      clearTimeout(timer);
      try { resolve(JSON.parse(stdout)); } catch {
        resolve({ error: 'no_answer', raw: (stdout + stderr).slice(0, 200) });
      }
    });
    if (stdinText !== null && child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(String(stdinText));
    }
  });
}

function sanitizeMessageBody(text) {
  return String(text || '')
    .replace(/[\\x00-\\x08\\x0B\\x0C\\x0E-\\x1F\\x7F]/g, '')
    .trim()
    .slice(0, 30000);
}

function procStartTime(pid) {
  try {
    return spawnSync('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', timeout: 3000 }).stdout.trim();
  } catch {
    return '';
  }
}

function procAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e && e.code === 'EPERM'; }
}

function killProcGroup(pid, sig) {
  if (!Number.isInteger(pid) || pid <= 1) return;
  try { process.kill(-pid, sig); } catch {}
}

function sleepMs(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function recoverInflightHelperMessage(cliPath, env) {
  let raw = '';
  try { raw = fs.readFileSync(MSG_STATE_FILE, 'utf8').trim(); } catch { return; }
  if (!raw) {
    try { fs.rmSync(MSG_STATE_FILE, { force: true }); } catch {}
    return;
  }
  const [left, pidText, started] = raw.split(/\\s+/);
  const pid = Number(pidText);
  if (Number.isInteger(pid) && pid > 1 && started && procAlive(pid) && procStartTime(pid).replace(/\\s+/g, '_') === started) {
    killProcGroup(pid, 'SIGTERM');
    for (let i = 0; i < 50 && procAlive(pid); i++) await sleepMs(100);
    killProcGroup(pid, 'SIGKILL');
    console.log(\`[worker:\${config.agentId}] Stopped leftover process group \${pid} for interrupted message \${left}\`);
  }
  if (MSG_ID_RE.test(left || '') && cliPath) {
    const f = await runHelperCliAsync(cliPath, ['msg', 'finish', left, 'failed'], env, 30_000);
    console.log(\`[worker:\${config.agentId}] Recovered interrupted message \${left}: \${f.error ? f.error : 'finished as failed'}\`);
  }
  try { fs.rmSync(MSG_STATE_FILE, { force: true }); } catch {}
}

function hydrateClientsFile(absPath) {
  try {
    const fd = fs.openSync(absPath, 'r');
    try {
      const buf = Buffer.alloc(1);
      fs.readSync(fd, buf, 0, 1, 0);
    } finally {
      fs.closeSync(fd);
    }
    return;
  } catch (err) {
    const code = err && err.code;
    if (code === 'EDEADLK' || code === 'EAGAIN' || code === 'ETIMEDOUT') {
      try {
        spawnSync('/usr/bin/brctl', ['download', absPath], { timeout: 15000, stdio: 'ignore' });
      } catch {}
      for (let i = 0; i < 10; i++) {
        try {
          const fd = fs.openSync(absPath, 'r');
          try {
            const buf = Buffer.alloc(1);
            fs.readSync(fd, buf, 0, 1, 0);
          } finally {
            fs.closeSync(fd);
          }
          return;
        } catch {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
        }
      }
    }
  }
}

function hydrateMentionedClientsFiles(promptText, clientsDir) {
  if (!clientsDir || !fs.existsSync(clientsDir)) return;
  const root = path.resolve(clientsDir);
  const candidates = new Set();
  const dirsToScan = new Set();
  const re = /(?:Clients\\/)?([A-Za-z0-9._-]+(?:\\/[A-Za-z0-9._-]+)+)/g;
  let m;
  while ((m = re.exec(String(promptText || ''))) !== null) {
    const rel = m[1].replace(/^\\/+/, '');
    const resolved = path.resolve(root, rel);
    if (resolved !== root && resolved.startsWith(root + path.sep)) {
      candidates.add(resolved);
      dirsToScan.add(path.dirname(resolved));
    }
  }
  const files = new Set();
  for (const p of candidates) {
    if (files.size >= 20) break;
    try {
      const st = fs.lstatSync(p);
      if (st.isSymbolicLink()) continue;
      if (st.isFile() && st.size <= 5 * 1024 * 1024) files.add(p);
      else if (st.isDirectory()) dirsToScan.add(p);
    } catch {}
  }
  for (const dir of dirsToScan) {
    if (files.size >= 20) break;
    if (dir !== root && !dir.startsWith(root + path.sep)) continue;
    try {
      for (const name of fs.readdirSync(dir)) {
        if (files.size >= 20) break;
        if (!/\\.(md|txt|json|csv|yml|yaml)$/i.test(name)) continue;
        const p = path.join(dir, name);
        const st = fs.lstatSync(p);
        if (!st.isSymbolicLink() && st.isFile() && st.size <= 5 * 1024 * 1024) files.add(p);
      }
    } catch {}
  }
  for (const f of files) hydrateClientsFile(f);
}

function appendLocalMessageLog(entry) {
  try {
    const baseDir = expandHome(config.workingDir) || path.join(os.homedir(), '.relay-worker');
    const logDir = path.join(baseDir, 'Messages');
    const logPath = path.join(logDir, 'inbox-log.md');
    fs.mkdirSync(logDir, { recursive: true, mode: 0o700 });
    const ts = String(entry.createdAt || new Date().toISOString());
    const from = String(entry.from || 'unknown');
    const to = String(entry.to || 'unknown');
    const thr = String(entry.threadId || '');
    const mid = String(entry.msgId || '');
    const body = String(entry.body || '').trim().slice(0, 4000);
    const block = \`### \${ts} · \${from} → \${to} (\${thr} / \${mid})\\n\\n\${body}\\n\\n---\\n\\n\`;
    let existing = '';
    try {
      existing = fs.readFileSync(logPath, 'utf8');
    } catch {}
    const combined = (block + existing).slice(0, 180000);
    fs.writeFileSync(logPath, combined, { mode: 0o600 });
  } catch {}
}

async function fetchRecentPeerHistory(peerAgent, excludeMsgId) {
  try {
    const me = String(config.agentId || '').trim().toLowerCase();
    const peer = String(peerAgent || '').trim().toLowerCase();
    if (!me || !peer || !config.hubUrl) return '';
    const qs = \`?agent=\${encodeURIComponent(me)}&peer=\${encodeURIComponent(peer)}&limit=8&days=14\`;
    const res = await Promise.race([
      hubJsonRequest('GET', '/worker/messages' + qs),
      new Promise((resolve) => setTimeout(() => resolve({ status: 0, data: null }), 5000)),
    ]);
    const list = Array.isArray(res?.data?.messages) ? res.data.messages : [];
    const prior = list
      .filter((x) => x && x.msg_id && x.msg_id !== excludeMsgId)
      .sort((a, b) => Number(a.seq || 0) - Number(b.seq || 0))
      .slice(-6);
    if (prior.length === 0) return '';
    const lines = prior.map((x) => {
      const f = x.from?.agent_id || '?';
      const t = x.to?.agent_id || '?';
      const ts = String(x.created_at || '').slice(0, 19).replace('T', ' ');
      const excerpt = String(x.body || '').replace(/\\s+/g, ' ').trim().slice(0, 600);
      return \`- [\${ts} UTC] \${f} → \${t} (thread \${x.thread_id || ''}): \${excerpt}\`;
    });
    return \`[RECENT MESSAGE HISTORY BETWEEN \${me.toUpperCase()} AND \${peer.toUpperCase()} (last 14 days — verified from Hub)]\\n\${lines.join('\\n')}\\n[END MESSAGE HISTORY]\\n\\n\`;
  } catch {
    return '';
  }
}

async function runHelperMessageTask(m, env) {
  const historyPrefix = await fetchRecentPeerHistory(m.from_agent, m.msg_id);
  appendLocalMessageLog({
    createdAt: m.created_at || new Date().toISOString(),
    from: m.from_agent || 'agent',
    to: config.agentId || 'agent',
    threadId: m.thread_id || '',
    msgId: m.msg_id || '',
    body: m.prompt || m.body || '',
  });
  return new Promise((resolve) => {
    const cwd = expandHome(config.workingDir) || process.cwd();
    const clientsDir = expandHome(driveCfg.clientsDirOverride || config.sharedRepoDir || '');
    const skillsDir = expandHome(config.skillsDir || '');
    hydrateMentionedClientsFiles(m.prompt, clientsDir);
    const askedTimeout = Number(config.msgTimeoutMs || 1800_000);
    const timeoutMs = Number.isFinite(askedTimeout) && askedTimeout > 0
      ? Math.min(askedTimeout, MSG_MAX_TIMEOUT_MS)
      : 1800_000;

    const msgEnv = {
      ...env,
      MSG_ID: String(m.msg_id || ''),
      MSG_FROM: String(m.from_agent || ''),
      MSG_THREAD: String(m.thread_id || ''),
      MSG_REPLY_TO: String(m.reply_to || ''),
      RELAY_AGENT_ID: config.agentId,
      RELAY_CLIENTS_DIR: clientsDir,
      RELAY_SKILLS_DIR: skillsDir,
    };

    const access = messageAccess(config);
    const readOnly = access === 'read-only';
    const installed = detectInstalledProviders(msgEnv);
    const cfgProvider = String(config.provider || 'anthropic').toLowerCase();
    // Always feed untrusted inter-agent message text over stdin (never shell arguments),
    // and never grant bypassPermissions / danger-full-access to message tasks.
    let bin = '';
    let args = [];
    if (cfgProvider === 'openai' && installed.includes('openai')) {
      bin = resolveBin('codex', msgEnv);
      args = messageCommandArgs({ provider: 'openai', access: messageAccess(config) });
    } else {
      bin = resolveBin('claude', msgEnv);
      args = messageCommandArgs({
        provider: 'anthropic',
        access: messageAccess(config),
        clientsDir,
        skillsDir,
        dirExists: fs.existsSync,
      });
    }

    const child = spawn(bin, args, {
      cwd,
      env: msgEnv,
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let msgOut = '';
    child.stdout.on('data', (d) => {
      if (msgOut.length < 65536) msgOut += d.toString();
    });
    let msgErrTail = '';
    child.stderr.on('data', (d) => { msgErrTail = (msgErrTail + d.toString()).slice(-2000); });
    if (child.pid) {
      try {
        fs.mkdirSync(path.dirname(MSG_STATE_FILE), { recursive: true, mode: 0o700 });
        fs.writeFileSync(MSG_STATE_FILE, \`\${m.msg_id} \${child.pid} \${procStartTime(child.pid).replace(/\\s+/g, '_')}\`, { mode: 0o600 });
      } catch {}
    }

    const timer = setTimeout(() => {
      killProcGroup(child.pid, 'SIGTERM');
      setTimeout(() => killProcGroup(child.pid, 'SIGKILL'), 5000);
    }, timeoutMs);

    child.on('error', () => {
      clearTimeout(timer);
      resolve({ ok: false, output: '', readOnly });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      killProcGroup(child.pid, 'SIGKILL');
      if (code !== 0 && msgErrTail) {
        console.error(\`[worker:\${config.agentId}] message task \${m.msg_id} ended with \${code}: \${msgErrTail.slice(-300)}\`);
      }
      resolve({ ok: code === 0, output: msgOut.trim(), readOnly });
    });
    child.stdin.on('error', () => {});
    const myId = String(config.agentId || 'me');
    const readOnlyGuard = readOnly && !m.reply_to
      ? \`\\n\\n[IMPORTANT — READ-ONLY MESSAGE SESSION:\\n- You have NO write tools and NO shell tools in this session. You CANNOT edit files, start renders, queue jobs, or update STATUS.md.\\n- Answer questions, review files, and report verified facts from disk and the message history above.\\n- NEVER promise delivery dates, say "I'll do X", or accept a work request as if a job has started.\\n- If \${m.from_agent || 'the sender'} is asking you to DO work (export video, edit files, write copy, run commands, build, deploy), reply clearly: "I cannot start work from a read-only message. Send this via ~/.relay-worker/relay-ask delegate --to \${myId} --title \\"<short title>\\" --prompt \\"<instructions>\\" so it runs as a real job on my Mac."\\n- Write your direct reply text as your response — the worker will automatically send it back to \${m.from_agent || 'the sender'}.]\`
      : '';
    const promptBody = \`\${historyPrefix}\${String(m.prompt || '')}\${readOnlyGuard}\`;
    child.stdin.end(promptBody);
  });
}

async function startHelperMessagePump() {
  let recovered = false;
  for (;;) {
    const env = buildEnv();
    const cliPath = helperCliBin(env);
    if (!cliPath) {
      await sleepMs(15_000);
      continue;
    }
    if (!recovered) {
      await recoverInflightHelperMessage(cliPath, env);
      recovered = true;
    }
    const releaseSlot = chatSlot.tryAcquire('message');
    if (!releaseSlot) {
      await sleepMs(1000);
      continue;
    }
    const r = await runHelperCliAsync(cliPath, ['msg', 'take'], env, 15_000);
    if (r && r.message && MSG_ID_RE.test(String(r.message.msg_id || ''))) {
      msgPumpBusy = true;
      try {
        fs.mkdirSync(path.dirname(MSG_STATE_FILE), { recursive: true, mode: 0o700 });
        fs.writeFileSync(MSG_STATE_FILE, String(r.message.msg_id), { mode: 0o600 });
        console.log(\`[worker:\${config.agentId}] Running helper message \${r.message.msg_id} from \${r.message.from_agent || 'agent'}\`);
        const res = await runHelperMessageTask(r.message, env);
        const ok = Boolean(res && res.ok);
        if (ok && res.readOnly && !r.message.reply_to && r.message.from_agent && r.message.thread_id) {
          const replyBody = sanitizeMessageBody(res.output);
          if (replyBody) {
            const sent = await runHelperCliAsync(
              cliPath,
              ['msg', 'send', '--to', String(r.message.from_agent), '--thread', String(r.message.thread_id), '--reply-to', String(r.message.msg_id), '-'],
              env,
              30_000,
              replyBody
            );
            if (sent && sent.error) {
              console.error(\`[worker:\${config.agentId}] auto-reply for \${r.message.msg_id} failed: \${sent.error}\`);
            } else {
              console.log(\`[worker:\${config.agentId}] Sent auto-reply for \${r.message.msg_id} to \${r.message.from_agent}\`);
              appendLocalMessageLog({
                createdAt: new Date().toISOString(),
                from: config.agentId || 'agent',
                to: r.message.from_agent || 'agent',
                threadId: r.message.thread_id || '',
                msgId: (sent && sent.msg_id) || \`reply-\${r.message.msg_id}\`,
                body: replyBody,
              });
            }
          }
        }
        const f = await runHelperCliAsync(cliPath, ['msg', 'finish', String(r.message.msg_id), ok ? 'done' : 'failed'], env, 30_000);
        if (f && f.error) {
          console.error(\`[worker:\${config.agentId}] msg finish \${r.message.msg_id}: \${f.error}\`);
        }
      } finally {
        try { fs.rmSync(MSG_STATE_FILE, { force: true }); } catch {}
        msgPumpBusy = false;
        releaseSlot();
      }
    } else {
      releaseSlot();
      await sleepMs(r && r.error ? 5000 : 3000);
    }
  }
}

// ---------- Studio Drive (R2 Synced Folder Daemon) ----------
const DRIVE_STATE_FILE = path.join(WORKER_DIR, 'drive-state.json');
const DRIVE_EXCLUDED_SEGMENTS = new Set(['.git', 'node_modules', '.cache', '__pycache__', '.next', '.nuxt', '_working', '_scratch', '_cache', '_renders', '_proxies', 'Adam-Media', '.Trash']);
const DRIVE_EXCLUDED_FILES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini']);
const DRIVE_EXCLUDED_EXTS = new Set(['.tmp', '.part', '.crdownload', '.blend1', '.blend2', '.drp', '.wal', '.shm']);

let driveCfg = { enabled: false, rootDir: '~/Studio', maxAutoSyncMb: 2048, clientsDirOverride: null };
let driveSyncRunning = false;
let driveSyncQueued = false;
let driveLastReportAt = 0;
let driveStateCache = null;
let driveLastSavedJson = null;

function loadDriveState() {
  if (driveStateCache) return driveStateCache;
  try {
    const rawText = fs.readFileSync(DRIVE_STATE_FILE, 'utf8');
    const raw = JSON.parse(rawText);
    if (raw && typeof raw === 'object') {
      driveStateCache = {
        lastSeq: Number(raw.lastSeq || 0),
        files: raw.files && typeof raw.files === 'object' ? raw.files : {},
        ...(typeof raw.rootDir === 'string' && raw.rootDir ? { rootDir: raw.rootDir } : {}),
      };
      driveLastSavedJson = JSON.stringify(driveStateCache);
      return driveStateCache;
    }
  } catch {}
  driveStateCache = { lastSeq: 0, files: {} };
  driveLastSavedJson = null;
  return driveStateCache;
}

function saveDriveState(st) {
  try {
    const serialized = JSON.stringify(st);
    if (serialized === driveLastSavedJson) return false;
    fs.mkdirSync(path.dirname(DRIVE_STATE_FILE), { recursive: true, mode: 0o700 });
    const tmp = DRIVE_STATE_FILE + '.tmp-' + process.pid;
    fs.writeFileSync(tmp, serialized, { mode: 0o600 });
    fs.renameSync(tmp, DRIVE_STATE_FILE);
    driveLastSavedJson = serialized;
    return true;
  } catch {
    return false;
  }
}

function resolveDriveRoot() {
  return expandHome(config.driveDir || driveCfg.rootDir || '~/Studio/Clients');
}

function isDriveExcludedRel(rel) {
  const parts = String(rel || '').split('/').filter(Boolean);
  if (parts.length === 0) return true;
  for (const seg of parts) {
    if (seg === '.' || seg === '..' || seg.startsWith('.relay-tmp-') || DRIVE_EXCLUDED_SEGMENTS.has(seg)) return true;
  }
  const base = parts[parts.length - 1];
  if (DRIVE_EXCLUDED_FILES.has(base) || base.startsWith('~$')) return true;
  const ext = path.extname(base).toLowerCase();
  if (DRIVE_EXCLUDED_EXTS.has(ext)) return true;
  return false;
}

function sha256FileSync(absPath) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(absPath, 'r');
  try {
    const buf = Buffer.alloc(256 * 1024);
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      hash.update(n === buf.length ? buf : buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function hubJsonRequest(method, relEndpoint, bodyObj = null) {
  return new Promise((resolve, reject) => {
    const u = new URL(String(config.hubUrl || '').replace(/\\/+$/, '') + relEndpoint);
    const client = u.protocol === 'https:' ? https : http;
    const payload = bodyObj !== null ? Buffer.from(JSON.stringify(bodyObj), 'utf8') : null;
    const headers = {
      Authorization: 'Bearer ' + String(config.token || config.workerToken || ''),
    };
    if (payload) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(payload.length);
    }
    const req = client.request(
      {
        hostname: u.hostname,
        port: u.port || (u.protocol === 'https:' ? 443 : 80),
        path: u.pathname + u.search,
        method,
        headers,
        timeout: 30_000,
      },
      (res) => {
        let raw = '';
        res.on('data', (d) => { raw += d.toString(); });
        res.on('end', () => {
          let parsed = null;
          try { parsed = JSON.parse(raw); } catch {}
          resolve({ status: res.statusCode || 0, data: parsed, raw });
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(new Error('Request timeout')); });
    if (payload) req.write(payload);
    req.end();
  });
}

function httpPutFile(urlStr, absPath, contentType) {
  return new Promise((resolve, reject) => {
    const st = fs.statSync(absPath);
    const u = new URL(urlStr);
    const client = u.protocol === 'https:' ? https : http;
    const req = client.request(
      {
        hostname: u.hostname,
        port: u.port || (u.protocol === 'https:' ? 443 : 80),
        path: u.pathname + u.search,
        method: 'PUT',
        headers: {
          'Content-Type': contentType || 'application/octet-stream',
          'Content-Length': String(st.size),
        },
        timeout: 120_000,
      },
      (res) => {
        res.resume();
        res.on('end', () => resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode || 0 }));
      }
    );
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(new Error('R2 upload timeout')); });
    const stream = fs.createReadStream(absPath);
    stream.on('error', (err) => req.destroy(err));
    stream.pipe(req);
  });
}

function httpDownloadVerified(urlStr, destAbsPath, expectedSha256, mtimeMs) {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(path.dirname(destAbsPath), { recursive: true });
    const tmpPath = path.join(path.dirname(destAbsPath), '.relay-tmp-' + crypto.randomBytes(6).toString('hex'));
    const u = new URL(urlStr);
    const client = u.protocol === 'https:' ? https : http;
    const req = client.request(
      {
        hostname: u.hostname,
        port: u.port || (u.protocol === 'https:' ? 443 : 80),
        path: u.pathname + u.search,
        method: 'GET',
        timeout: 120_000,
      },
      (res) => {
        if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
          res.resume();
          try { fs.rmSync(tmpPath, { force: true }); } catch {}
          reject(new Error('R2 download HTTP ' + (res.statusCode || 0)));
          return;
        }
        const hash = crypto.createHash('sha256');
        const out = fs.createWriteStream(tmpPath);
        res.on('data', (chunk) => hash.update(chunk));
        res.pipe(out);
        out.on('finish', () => {
          const actual = hash.digest('hex');
          if (expectedSha256 && actual !== expectedSha256) {
            try { fs.rmSync(tmpPath, { force: true }); } catch {}
            reject(new Error('SHA-256 mismatch on download'));
            return;
          }
          try {
            fs.renameSync(tmpPath, destAbsPath);
            if (mtimeMs && Number.isFinite(mtimeMs)) {
              const sec = mtimeMs / 1000;
              try { fs.utimesSync(destAbsPath, sec, sec); } catch {}
            }
            resolve(actual);
          } catch (e) {
            try { fs.rmSync(tmpPath, { force: true }); } catch {}
            reject(e);
          }
        });
        out.on('error', (err) => {
          try { fs.rmSync(tmpPath, { force: true }); } catch {}
          reject(err);
        });
      }
    );
    req.on('error', (err) => {
      try { fs.rmSync(tmpPath, { force: true }); } catch {}
      reject(err);
    });
    req.on('timeout', () => { req.destroy(new Error('R2 download timeout')); });
    req.end();
  });
}

function makeConflictCopyPath(absPath) {
  const dir = path.dirname(absPath);
  const ext = path.extname(absPath);
  const stem = path.basename(absPath, ext);
  const stamp = new Date().toISOString().replace(/[:.]/g, '').slice(0, 15);
  return path.join(dir, \`\${stem}.conflict-\${config.agentId || 'mac'}-\${stamp}\${ext}\`);
}

function walkDriveLocalFiles(rootDir) {
  const found = new Map();
  if (!fs.existsSync(rootDir)) return found;
  const stack = [rootDir];
  while (stack.length > 0) {
    const dir = stack.pop();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      if (ent.isSymbolicLink()) continue;
      const abs = path.join(dir, ent.name);
      const rel = path.relative(rootDir, abs).replace(/\\\\/g, '/');
      if (ent.isDirectory()) {
        if (!DRIVE_EXCLUDED_SEGMENTS.has(ent.name) && !ent.name.startsWith('.')) stack.push(abs);
      } else if (ent.isFile() && !isDriveExcludedRel(rel)) {
        try {
          const st = fs.statSync(abs);
          found.set(rel, { abs, size: st.size, mtimeMs: Math.floor(st.mtimeMs) });
        } catch {}
      }
    }
  }
  return found;
}

function applyStudioDriveConfig(msg) {
  const prevEnabled = driveCfg.enabled;
  const prevRoot = driveCfg.rootDir;
  const prevMax = driveCfg.maxAutoSyncMb;
  driveCfg = {
    enabled: Boolean(msg.enabled),
    rootDir: String(msg.rootDir || driveCfg.rootDir || '~/Studio'),
    maxAutoSyncMb: Math.max(5, Number(msg.maxAutoSyncMb || driveCfg.maxAutoSyncMb || 2048)),
    clientsDirOverride:
      msg.clientsDirOverride !== undefined
        ? (msg.clientsDirOverride ? String(msg.clientsDirOverride) : null)
        : (driveCfg.clientsDirOverride || null),
  };
  if (driveCfg.clientsDirOverride && /Dropbox-Yueh|Yueh Team Folder/i.test(String(config.sharedRepoDir || ''))) {
    try {
      config.sharedRepoDir = driveCfg.clientsDirOverride;
      fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2) + '\\n', { mode: 0o600 });
      console.log(\`[worker:\${config.agentId}] Migrated config.sharedRepoDir -> \${driveCfg.clientsDirOverride}\`);
    } catch {}
  }
  if (driveCfg.enabled && (!prevEnabled || prevRoot !== driveCfg.rootDir || prevMax !== driveCfg.maxAutoSyncMb)) {
    console.log(\`[worker:\${config.agentId}] Studio Drive enabled -> \${resolveDriveRoot()} (max auto-sync \${driveCfg.maxAutoSyncMb} MB)\`);
    scheduleStudioDriveSync(
      prevRoot !== driveCfg.rootDir ? 'root-changed' : prevMax !== driveCfg.maxAutoSyncMb ? 'limit-changed' : 'enabled'
    );
  } else if (!driveCfg.enabled && prevEnabled) {
    console.log(\`[worker:\${config.agentId}] Studio Drive paused by hub.\`);
  }
}

function scheduleStudioDriveSync(reason) {
  if (!driveCfg.enabled) return;
  if (driveSyncRunning) {
    driveSyncQueued = true;
    return;
  }
  void runStudioDriveSyncPass(reason);
}

async function runStudioDriveSyncPass(_reason) {
  if (!driveCfg.enabled || driveSyncRunning) return;
  driveSyncRunning = true;
  let lastError = null;
  let pendingUploads = 0;
  try {
    const rootDir = resolveDriveRoot();
    fs.mkdirSync(rootDir, { recursive: true });
    const state = loadDriveState();
    let stateDirty = false;
    const prevTrackedKeys = Object.keys(state.files || {});
    const needsRootReset =
      (state.rootDir && state.rootDir !== rootDir) ||
      (!state.rootDir && !/\\/Clients$/i.test(rootDir) && prevTrackedKeys.length > 0 && !prevTrackedKeys.some((k) => k.startsWith('Clients/')));
    if (needsRootReset) {
      console.log(\`[worker:\${config.agentId}] Studio Drive root changed (\${state.rootDir || 'legacy'} -> \${rootDir}); resetting sync cursor without deleting local files\`);
      state.lastSeq = 0;
      state.files = {};
      state.rootDir = rootDir;
      saveDriveState(state);
      stateDirty = false;
    } else if (!state.rootDir) {
      state.rootDir = rootDir;
      stateDirty = true;
    }
    const maxBytes = driveCfg.maxAutoSyncMb * 1024 * 1024;
    let pullOk = false;

    // 1. PULL remote changes since lastSeq (paginated so >500-file initial syncs never skip files)
    let hubActiveFiles = 0;
    let pullEndedCleanly = false;
    for (let page = 0; page < 100; page++) {
      const pullRes = await hubJsonRequest('GET', \`/worker/drive/changes?since=\${state.lastSeq}&agent=\${encodeURIComponent(config.agentId || 'worker')}\`);
      if (pullRes.status !== 200 || !pullRes.data || !pullRes.data.enabled) break;
      pullOk = true;
      if (typeof pullRes.data.totalActiveFiles === 'number') {
        hubActiveFiles = pullRes.data.totalActiveFiles;
      }
      const changes = Array.isArray(pullRes.data.changes) ? pullRes.data.changes : [];
      for (const ch of changes) {
        if (isDriveExcludedRel(ch.relPath)) continue;
        const abs = path.join(rootDir, ch.relPath);
        const tracked = state.files[ch.relPath];
        if (ch.deleted) {
          if (fs.existsSync(abs)) {
            try {
              const curSha = sha256FileSync(abs);
              if (!tracked || curSha === tracked.sha256) {
                fs.rmSync(abs, { force: true });
                let curDir = path.dirname(abs);
                const resolvedRoot = path.resolve(rootDir);
                while (path.resolve(curDir).startsWith(resolvedRoot + path.sep)) {
                  const entries = fs.readdirSync(curDir);
                  if (entries.length === 0 || (entries.length === 1 && entries[0] === '.DS_Store')) {
                    if (entries.length === 1) fs.rmSync(path.join(curDir, '.DS_Store'), { force: true });
                    fs.rmdirSync(curDir);
                    curDir = path.dirname(curDir);
                  } else {
                    break;
                  }
                }
              }
            } catch {}
          }
          if (Object.prototype.hasOwnProperty.call(state.files, ch.relPath)) {
            delete state.files[ch.relPath];
            stateDirty = true;
          }
        } else if (ch.syncMode === 'auto' && ch.downloadUrl) {
          let needDownload = true;
          if (fs.existsSync(abs)) {
            try {
              const curSha = sha256FileSync(abs);
              if (curSha === ch.sha256) {
                needDownload = false;
              } else if (tracked && curSha !== tracked.sha256) {
                // Local file also edited since last sync -> preserve conflict copy!
                const conflictPath = makeConflictCopyPath(abs);
                fs.renameSync(abs, conflictPath);
              }
            } catch {}
          }
          if (needDownload) {
            await httpDownloadVerified(ch.downloadUrl, abs, ch.sha256, ch.mtimeMs);
          }
          try {
            const st = fs.statSync(abs);
            const nextEntry = { sha256: ch.sha256, size: st.size, mtimeMs: Math.floor(st.mtimeMs), version: ch.version };
            if (
              !tracked ||
              tracked.sha256 !== nextEntry.sha256 ||
              tracked.size !== nextEntry.size ||
              tracked.mtimeMs !== nextEntry.mtimeMs ||
              tracked.version !== nextEntry.version
            ) {
              state.files[ch.relPath] = nextEntry;
              stateDirty = true;
            }
          } catch {}
        }
        if (Date.now() - driveLastReportAt > 15_000) {
          driveLastReportAt = Date.now();
          if (stateDirty) {
            saveDriveState(state);
            stateDirty = false;
          }
          hubJsonRequest('POST', '/worker/drive/peer-status', {
            agentId: config.agentId || 'worker',
            syncDir: rootDir,
            lastSeq: Math.max(state.lastSeq, Number(ch.seq || 0)),
            fileCount: Object.keys(state.files).length,
            pendingUploads,
            lastError: null,
          }).catch(() => {});
        }
      }
      const latestSeq = Number(pullRes.data.latestSeq || 0);
      let nextCursor = latestSeq;
      let hasMore = false;
      if (typeof pullRes.data.nextSeq === 'number') {
        nextCursor = pullRes.data.nextSeq;
        hasMore = Boolean(pullRes.data.hasMore);
      } else {
        const lastChSeq = changes.length > 0 ? Number(changes[changes.length - 1].seq || 0) : state.lastSeq;
        hasMore = changes.length >= 500 && lastChSeq > state.lastSeq && lastChSeq < latestSeq;
        nextCursor = hasMore ? lastChSeq : latestSeq;
      }
      const prevSeq = state.lastSeq;
      if (nextCursor > state.lastSeq) {
        state.lastSeq = nextCursor;
        stateDirty = true;
      }
      if (stateDirty) {
        saveDriveState(state);
        stateDirty = false;
      }
      if (!hasMore || changes.length === 0 || state.lastSeq <= prevSeq) {
        if (!hasMore) pullEndedCleanly = true;
        break;
      }
    }

    if (pullEndedCleanly && hubActiveFiles > 0 && state.lastSeq > 0 && Object.keys(state.files).length + 25 < hubActiveFiles) {
      console.log(\`[worker:\${config.agentId}] Studio Drive local count (\${Object.keys(state.files).length}) trails hub (\${hubActiveFiles}); resetting cursor to backfill missing files\`);
      state.lastSeq = 0;
      saveDriveState(state);
      stateDirty = false;
      driveSyncQueued = true;
    }

    if (!pullOk) {
      if (stateDirty) {
        saveDriveState(state);
        stateDirty = false;
      }
      return;
    }

    // 2. PUSH new/modified local files
    const localFiles = walkDriveLocalFiles(rootDir);
    for (const [relPath, info] of localFiles.entries()) {
      if (info.size > maxBytes) continue;
      const tracked = state.files[relPath];
      if (tracked && tracked.size === info.size && tracked.mtimeMs === info.mtimeMs) continue;
      let sha = '';
      try { sha = sha256FileSync(info.abs); } catch { continue; }
      if (tracked && tracked.sha256 === sha) {
        tracked.mtimeMs = info.mtimeMs;
        stateDirty = true;
        continue;
      }
      pendingUploads++;
      const pre = await hubJsonRequest('POST', '/worker/drive/presign-upload', {
        relPath,
        sha256: sha,
        size: info.size,
      });
      if (pre.status !== 200 || !pre.data || !pre.data.ok) {
        lastError = (pre.data && pre.data.error) || ('presign HTTP ' + pre.status);
        continue;
      }
      if (!pre.data.alreadyExists && pre.data.uploadUrl) {
        const putRes = await httpPutFile(pre.data.uploadUrl, info.abs, pre.data.contentType);
        if (!putRes.ok) {
          lastError = 'R2 PUT HTTP ' + putRes.status;
          continue;
        }
      }
      const commit = await hubJsonRequest('POST', '/worker/drive/commit', {
        relPath,
        sha256: sha,
        size: info.size,
        mtimeMs: info.mtimeMs,
        actor: config.agentId || 'worker',
        expectedVersion: tracked ? tracked.version : null,
      });
      if (commit.status === 409 && commit.data && commit.data.conflict) {
        // Remote version moved ahead -> preserve local copy as .conflict and pull server version
        const conflictPath = makeConflictCopyPath(info.abs);
        try { fs.renameSync(info.abs, conflictPath); } catch {}
        if (commit.data.downloadUrl && commit.data.serverFile) {
          await httpDownloadVerified(commit.data.downloadUrl, info.abs, commit.data.serverFile.sha256, commit.data.serverFile.mtime_ms);
          const st = fs.statSync(info.abs);
          state.files[relPath] = {
            sha256: commit.data.serverFile.sha256,
            size: st.size,
            mtimeMs: Math.floor(st.mtimeMs),
            version: commit.data.serverFile.version,
          };
          stateDirty = true;
        }
        driveSyncQueued = true;
      } else if (commit.status === 200 && commit.data && commit.data.ok) {
        pendingUploads = Math.max(0, pendingUploads - 1);
        state.files[relPath] = {
          sha256: sha,
          size: info.size,
          mtimeMs: info.mtimeMs,
          version: commit.data.file.version,
        };
        stateDirty = true;
        if (typeof commit.data.seq === 'number' && commit.data.seq === state.lastSeq + 1) {
          state.lastSeq = commit.data.seq;
        } else if (typeof commit.data.seq === 'number' && commit.data.seq > state.lastSeq + 1) {
          driveSyncQueued = true;
        }
      }
    }

    // 3. Soft-delete tracked files removed locally
    for (const relPath of Object.keys(state.files)) {
      if (!localFiles.has(relPath)) {
        const tracked = state.files[relPath];
        const delRes = await hubJsonRequest('POST', '/worker/drive/delete', {
          relPath,
          actor: config.agentId || 'worker',
          expectedVersion: tracked ? tracked.version : null,
        });
        if (delRes.status === 200 && delRes.data && delRes.data.ok) {
          delete state.files[relPath];
          stateDirty = true;
          if (typeof delRes.data.seq === 'number' && delRes.data.seq === state.lastSeq + 1) {
            state.lastSeq = delRes.data.seq;
          } else if (typeof delRes.data.seq === 'number' && delRes.data.seq > state.lastSeq + 1) {
            driveSyncQueued = true;
          }
        }
      }
    }

    if (stateDirty) {
      saveDriveState(state);
      stateDirty = false;
    }
    if (Date.now() - driveLastReportAt > 15_000 || lastError) {
      driveLastReportAt = Date.now();
      await hubJsonRequest('POST', '/worker/drive/peer-status', {
        agentId: config.agentId || 'worker',
        syncDir: rootDir,
        lastSeq: state.lastSeq,
        fileCount: Object.keys(state.files).length,
        pendingUploads,
        lastError,
      }).catch(() => {});
    }
  } catch (err) {
    lastError = err && err.message ? err.message : String(err);
    console.error(\`[worker:\${config.agentId}] Studio Drive sync error:\`, lastError);
  } finally {
    driveSyncRunning = false;
    if (driveSyncQueued) {
      driveSyncQueued = false;
      setTimeout(() => scheduleStudioDriveSync('queued'), 1000);
    }
  }
}

setInterval(() => {
  if (driveCfg.enabled) scheduleStudioDriveSync('poll');
}, 8000);

// ---------- Private One-Way Agent Desktop Backup to R2 (includes Private/) ----------
const BACKUP_STATE_PATH = path.join(os.homedir(), '.relay-worker', 'backup-state.json');
const BACKUP_EXCLUDED_DIRS = new Set(['.git', 'node_modules', '.cache', '__pycache__', '.venv', 'venv', '.next', '.nuxt', '.Trash', '_cache', '_tmp']);
const BACKUP_EXCLUDED_FILES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini']);
const BACKUP_EXCLUDED_EXTS = new Set(['.tmp', '.part', '.crdownload', '.wal', '.shm', '.pyc']);
const BACKUP_MAX_FILE_BYTES = 2048 * 1024 * 1024;
let backupRunning = false;
let backupLastSavedJson = null;

function loadBackupState() {
  try {
    if (!fs.existsSync(BACKUP_STATE_PATH)) return { files: {} };
    const parsed = JSON.parse(fs.readFileSync(BACKUP_STATE_PATH, 'utf8'));
    const st = { files: parsed && typeof parsed.files === 'object' && parsed.files ? parsed.files : {} };
    backupLastSavedJson = JSON.stringify(st);
    return st;
  } catch {
    return { files: {} };
  }
}

function saveBackupState(st) {
  try {
    const serialized = JSON.stringify(st);
    if (serialized === backupLastSavedJson) return false;
    fs.mkdirSync(path.dirname(BACKUP_STATE_PATH), { recursive: true });
    const tmp = BACKUP_STATE_PATH + '.tmp.' + process.pid;
    fs.writeFileSync(tmp, serialized);
    fs.renameSync(tmp, BACKUP_STATE_PATH);
    backupLastSavedJson = serialized;
    return true;
  } catch {
    return false;
  }
}

function walkDesktopBackupFiles(rootDir, errorsOut) {
  const found = [];
  if (!rootDir || !fs.existsSync(rootDir)) return found;
  const stack = [rootDir];
  while (stack.length > 0) {
    const dir = stack.pop();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (err) {
      if (errorsOut) errorsOut.push(dir + ': ' + (err && err.code ? err.code : String(err)));
      continue;
    }
    for (const ent of entries) {
      if (ent.isSymbolicLink()) continue;
      const abs = path.join(dir, ent.name);
      const rel = path.relative(rootDir, abs).replace(/\\\\/g, '/');
      if (ent.isDirectory()) {
        if (BACKUP_EXCLUDED_DIRS.has(ent.name)) continue;
        // Include .claude (agent settings) and Private/, skip other hidden dirs
        if (ent.name.startsWith('.') && ent.name !== '.claude') continue;
        stack.push(abs);
      } else if (ent.isFile()) {
        if (BACKUP_EXCLUDED_FILES.has(ent.name) || ent.name.startsWith('._') || ent.name.startsWith('~$')) continue;
        const ext = path.extname(ent.name).toLowerCase();
        if (BACKUP_EXCLUDED_EXTS.has(ext)) continue;
        try {
          const st = fs.statSync(abs);
          if (st.size <= BACKUP_MAX_FILE_BYTES) {
            found.push({ rel, abs, size: st.size, mtimeMs: Math.floor(st.mtimeMs) });
          }
        } catch {}
      }
    }
  }
  return found;
}

async function runDesktopBackupPass(_reason) {
  if (backupRunning) return;
  const sourceDir = expandHome(config.workingDir || '');
  if (!sourceDir || !fs.existsSync(sourceDir)) return;
  backupRunning = true;
  let uploaded = 0;
  let totalBytes = 0;
  let lastError = null;
  try {
    const state = loadBackupState();
    const walkErrors = [];
    const files = walkDesktopBackupFiles(sourceDir, walkErrors);
    const brainLibDir = path.join(os.homedir(), 'Brain', 'Library');
    let hasBrainLib = false;
    if (fs.existsSync(brainLibDir)) {
      hasBrainLib = true;
      for (const bf of walkDesktopBackupFiles(brainLibDir, walkErrors)) {
        files.push({ ...bf, rel: 'Brain-Library/' + bf.rel });
      }
      const brainListsDir = path.join(os.homedir(), 'Brain', 'data', 'lists');
      if (fs.existsSync(brainListsDir)) {
        for (const lf of walkDesktopBackupFiles(brainListsDir, walkErrors)) {
          files.push({ ...lf, rel: 'Brain-Data/lists/' + lf.rel });
        }
      }
    }
    if (files.length === 0 && walkErrors.length > 0) {
      lastError = 'Desktop read blocked (' + walkErrors[0] + ') — grant Desktop/Full Disk Access to the worker runtime';
    }
    for (const f of files) {
      totalBytes += f.size;
      const tracked = state.files[f.rel];
      if (tracked && tracked.size === f.size && tracked.mtimeMs === f.mtimeMs) continue;
      let sha = '';
      try { sha = sha256FileSync(f.abs); } catch { continue; }
      if (tracked && tracked.sha256 === sha) {
        tracked.mtimeMs = f.mtimeMs;
        continue;
      }
      const pre = await hubJsonRequest('POST', '/worker/backup/presign', {
        agentId: config.agentId || 'worker',
        relPath: f.rel,
        sha256: sha,
        size: f.size,
      });
      if (pre.status !== 200 || !pre.data || !pre.data.ok) {
        lastError = (pre.data && pre.data.error) || ('backup presign HTTP ' + pre.status);
        continue;
      }
      if (!pre.data.alreadyExists && pre.data.uploadUrl) {
        const putRes = await httpPutFile(pre.data.uploadUrl, f.abs, pre.data.contentType);
        if (!putRes.ok) {
          lastError = 'backup R2 PUT HTTP ' + putRes.status;
          continue;
        }
      }
      const com = await hubJsonRequest('POST', '/worker/backup/commit', {
        agentId: config.agentId || 'worker',
        relPath: f.rel,
        sha256: sha,
        size: f.size,
        mtimeMs: f.mtimeMs,
      });
      if (com.status === 200 && com.data && com.data.ok) {
        state.files[f.rel] = { sha256: sha, size: f.size, mtimeMs: f.mtimeMs };
        uploaded++;
        if (uploaded % 25 === 0) saveBackupState(state);
      }
    }
    saveBackupState(state);
    await hubJsonRequest('POST', '/worker/backup/status', {
      agentId: config.agentId || 'worker',
      sourceDir: hasBrainLib ? sourceDir + ' + ~/Brain/Library' : sourceDir,
      fileCount: files.length,
      totalBytes,
      uploadedLastRun: uploaded,
      includesPrivate: true,
      lastError,
    }).catch(() => {});
  } catch (err) {
    lastError = err && err.message ? err.message : String(err);
    console.error(\`[worker:\${config.agentId}] Desktop backup error:\`, lastError);
  } finally {
    backupRunning = false;
  }
}

// ---------- Fleet Local Disk Cleanup (transcripts >14d, render caches >7d, log cap 5MB, package prune 14d) ----------
const CLEANUP_DAY_MS = 24 * 3600 * 1000;
const CLEANUP_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
let cleanupRunning = false;
let lastPkgPruneAt = 0;

function cleanupDirBytes(dirPath) {
  let total = 0;
  const stack = [dirPath];
  while (stack.length > 0) {
    const cur = stack.pop();
    let ents;
    try { ents = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
    for (const ent of ents) {
      if (ent.isSymbolicLink()) continue;
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) stack.push(full);
      else if (ent.isFile()) {
        try { total += fs.lstatSync(full).size; } catch {}
      }
    }
  }
  return total;
}

function cleanupPruneOldFiles(rootDir, cutoffMs) {
  let count = 0;
  let bytes = 0;
  if (!fs.existsSync(rootDir)) return { count, bytes };
  const walk = (dir, isRoot) => {
    let ents;
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return false; }
    let kept = 0;
    for (const ent of ents) {
      if (ent.isSymbolicLink()) { kept++; continue; }
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (walk(full, false)) {
          try { fs.rmdirSync(full); } catch { kept++; }
        } else { kept++; }
      } else if (ent.isFile()) {
        try {
          const st = fs.lstatSync(full);
          if (st.mtimeMs < cutoffMs) {
            fs.unlinkSync(full);
            count++;
            bytes += st.size;
          } else { kept++; }
        } catch { kept++; }
      } else { kept++; }
    }
    return !isRoot && kept === 0;
  };
  walk(rootDir, true);
  return { count, bytes };
}

function runLocalCleanupPass() {
  if (cleanupRunning) return;
  cleanupRunning = true;
  try {
    const home = os.homedir();
    const now = Date.now();
    const transcriptDays = Math.max(7, Number(config.cleanupTranscriptDays || 14) || 14);
    const transcriptCutoff = now - transcriptDays * CLEANUP_DAY_MS;
    const tempCutoff = now - 7 * CLEANUP_DAY_MS;
    let removed = 0;
    let freedBytes = 0;
    let logRotated = false;

    // 1. ~/.claude/projects/*/*.jsonl and UUID session folders (NEVER touch memory/ or MEMORY.md)
    const claudeProjects = path.join(home, '.claude', 'projects');
    if (fs.existsSync(claudeProjects)) {
      try {
        for (const pe of fs.readdirSync(claudeProjects, { withFileTypes: true })) {
          if (!pe.isDirectory() || pe.isSymbolicLink()) continue;
          const pdir = path.join(claudeProjects, pe.name);
          let items;
          try { items = fs.readdirSync(pdir, { withFileTypes: true }); } catch { continue; }
          for (const it of items) {
            if (it.isSymbolicLink()) continue;
            const low = it.name.toLowerCase();
            if (low === 'memory' || low === 'memory.md') continue;
            const full = path.join(pdir, it.name);
            let st;
            try { st = fs.lstatSync(full); } catch { continue; }
            if (st.mtimeMs >= transcriptCutoff) continue;
            if (it.isFile() && it.name.endsWith('.jsonl')) {
              try { fs.unlinkSync(full); removed++; freedBytes += st.size; } catch {}
            } else if (it.isDirectory() && CLEANUP_UUID_RE.test(it.name)) {
              const sz = cleanupDirBytes(full);
              try { fs.rmSync(full, { recursive: true, force: true }); removed++; freedBytes += sz; } catch {}
            }
          }
        }
      } catch {}
    }

    // 2. ~/.codex/sessions & ~/.gemini/antigravity-cli/{conversations,log}
    for (const rel of [
      path.join('.codex', 'sessions'),
      path.join('.gemini', 'antigravity-cli', 'conversations'),
      path.join('.gemini', 'antigravity-cli', 'log'),
    ]) {
      const r = cleanupPruneOldFiles(path.join(home, rel), transcriptCutoff);
      removed += r.count;
      freedBytes += r.bytes;
    }

    // 3. Temp render caches older than 7 days (/tmp/video-render-* and /Volumes/Adam-Media/_cache/video-render/*)
    try {
      for (const ent of fs.readdirSync('/tmp', { withFileTypes: true })) {
        if (!ent.name.startsWith('video-render-')) continue;
        const full = path.join('/tmp', ent.name);
        let st;
        try { st = fs.lstatSync(full); } catch { continue; }
        if (st.mtimeMs >= tempCutoff) continue;
        const sz = ent.isDirectory() ? cleanupDirBytes(full) : st.size;
        try { fs.rmSync(full, { recursive: true, force: true }); removed++; freedBytes += sz; } catch {}
      }
    } catch {}
    const extCache = '/Volumes/Adam-Media/_cache/video-render';
    if (fs.existsSync(extCache)) {
      try {
        for (const ent of fs.readdirSync(extCache, { withFileTypes: true })) {
          const full = path.join(extCache, ent.name);
          let st;
          try { st = fs.lstatSync(full); } catch { continue; }
          if (st.mtimeMs >= tempCutoff) continue;
          const sz = ent.isDirectory() ? cleanupDirBytes(full) : st.size;
          try { fs.rmSync(full, { recursive: true, force: true }); removed++; freedBytes += sz; } catch {}
        }
      } catch {}
    }

    // 4. Cap worker.log at 5 MB (save tail to worker.log.1 and truncate in place)
    const logPath = path.join(WORKER_DIR, 'worker.log');
    try {
      const lst = fs.lstatSync(logPath);
      if (lst.isFile() && lst.size > 5 * 1024 * 1024) {
        const keep = Math.min(lst.size, 512 * 1024);
        const fd = fs.openSync(logPath, 'r');
        const buf = Buffer.alloc(keep);
        try { fs.readSync(fd, buf, 0, keep, lst.size - keep); } finally { fs.closeSync(fd); }
        fs.writeFileSync(logPath + '.1', buf);
        fs.truncateSync(logPath, 0);
        logRotated = true;
      }
    } catch {}

    // 5. Prune pnpm/brew package caches every 14 days when idle
    if (execSlot.active === 0 && now - lastPkgPruneAt >= 14 * CLEANUP_DAY_MS) {
      lastPkgPruneAt = now;
      const env = buildEnv();
      for (const p of ['/opt/homebrew/bin/pnpm', '/usr/local/bin/pnpm', path.join(home, '.local/share/pnpm/pnpm')]) {
        if (fs.existsSync(p)) {
          try { spawnSync(p, ['store', 'prune'], { env, timeout: 60_000, stdio: 'ignore' }); } catch {}
          break;
        }
      }
      for (const b of ['/opt/homebrew/bin/brew', '/usr/local/bin/brew']) {
        if (fs.existsSync(b)) {
          try { spawnSync(b, ['cleanup', '--prune=14'], { env, timeout: 60_000, stdio: 'ignore' }); } catch {}
          break;
        }
      }
    }

    if (removed > 0 || logRotated) {
      const mb = (freedBytes / 1e6).toFixed(1);
      console.log(\`[worker:\${config.agentId}] Local cleanup freed \${mb} MB (\${removed} items, logRotated=\${logRotated})\`);
    }
  } catch {} finally {
    cleanupRunning = false;
  }
}

if (config.driveOnly) {
  const pollDriveOnlyConfig = async () => {
    try {
      const res = await hubJsonRequest('GET', '/worker/drive/config');
      if (res.status === 200 && res.data) {
        applyStudioDriveConfig(res.data);
      }
    } catch {}
  };
  void pollDriveOnlyConfig();
  setInterval(() => void pollDriveOnlyConfig(), 30_000);
  console.log(\`[worker:\${config.agentId}] Running in drive-only sync mode (no agent registration).\`);
} else {
  setTimeout(() => void runDesktopBackupPass('startup'), 90_000);
  setInterval(() => void runDesktopBackupPass('interval'), 6 * 3600 * 1000);
  setTimeout(() => runLocalCleanupPass(), 5 * 60_000);
  setInterval(() => runLocalCleanupPass(), CLEANUP_DAY_MS);

  syncSkillsRepo();
  setInterval(syncSkillsRepo, 30 * 60 * 1000);
  connect();
  void startHelperMessagePump();
}
`;

workerInstallRouter.get('/worker.mjs', (_req, res) => {
  res.setHeader('Content-Type', 'text/javascript; charset=utf-8');
  res.send(WORKER_MJS);
});

const WORKER_PY = `#!/usr/bin/env python3
import base64
import hashlib
import json
import os
import re
import shutil
import signal
import socket
import ssl
import struct
import subprocess
import sys
import tempfile
import threading
import time
from urllib.parse import quote, urlparse
import urllib.error
import urllib.parse
import urllib.request

CONFIG_PATH = os.path.join(os.path.expanduser("~"), ".relay-worker", "config.json")

if not os.path.exists(CONFIG_PATH):
    print("[relay-worker] Missing config at", CONFIG_PATH, file=sys.stderr, flush=True)
    sys.exit(1)

with open(CONFIG_PATH, "r", encoding="utf-8") as f:
    CONFIG = json.load(f)


def expand_home(p):
    if not p:
        return os.path.expanduser("~")
    return os.path.expanduser(p)


def build_env(extra=None):
    home = os.path.expanduser("~")
    dirs = [
        os.path.join(home, ".local", "bin"),
        os.path.join(home, ".bun", "bin"),
        os.path.join(home, ".npm-global", "bin"),
        "/opt/homebrew/bin",
        "/usr/local/bin",
        "/usr/bin",
        "/bin",
    ]
    nvm_dir = os.path.join(home, ".nvm", "versions", "node")
    if os.path.isdir(nvm_dir):
        for v in sorted(os.listdir(nvm_dir), reverse=True):
            dirs.insert(0, os.path.join(nvm_dir, v, "bin"))
    existing = [d for d in os.environ.get("PATH", "").split(":") if d]
    seen = set()
    merged = []
    for d in dirs + existing:
        if d not in seen:
            seen.add(d)
            merged.append(d)
    env = dict(os.environ)
    env["PATH"] = ":".join(merged)
    if extra:
        env.update(extra)
    return env


def resolve_bin(name, env):
    for d in env.get("PATH", "").split(":"):
        cand = os.path.join(d, name)
        if os.path.isfile(cand) and os.access(cand, os.X_OK):
            return cand
    return name


def has_bin(name, env):
    resolved = resolve_bin(name, env)
    try:
        return resolved != name and os.path.isfile(resolved) and os.access(resolved, os.X_OK)
    except Exception:
        return False


def detect_installed_providers(env):
    out = []
    if has_bin("claude", env):
        out.append("anthropic")
    if has_bin("codex", env):
        out.append("openai")
    if has_bin("agy", env) or has_bin("gemini", env):
        out.append("gemini")
    return out


def normalize_claude_model(model):
    m = (model or "").lower()
    if not m or m == "default":
        return None
    if "fable" in m:
        return "fable"
    if "opus" in m:
        return "opus"
    if "haiku" in m:
        return "haiku"
    if "sonnet" in m:
        return "sonnet"
    if m.startswith(("gemini", "gpt", "o1", "o3", "o4", "codex")):
        return "sonnet"
    return model


PLAN_USAGE_PATH = os.path.join(os.path.expanduser("~"), ".relay-worker", "plan-usage.json")


def load_plan_usage():
    try:
        if not os.path.isfile(PLAN_USAGE_PATH):
            return None
        with open(PLAN_USAGE_PATH, "r", encoding="utf-8") as f:
            data = json.load(f)
            return data if isinstance(data, dict) else None
    except Exception:
        return None


def record_plan_rate_limit_event(ev):
    try:
        info = ev.get("rate_limit_info") or ev.get("rateLimitInfo") or ev
        if not isinstance(info, dict):
            return
        prev = load_plan_usage() or {}
        def to_pct(v):
            if not isinstance(v, (int, float)):
                return None
            return round(v * 100.0, 1) if v <= 1.0 else round(float(v), 1)
        weekly_pct = prev.get("weeklyPct") if isinstance(prev.get("weeklyPct"), (int, float)) else None
        five_hour_pct = prev.get("fiveHourPct") if isinstance(prev.get("fiveHourPct"), (int, float)) else None
        resets_at = prev.get("resetsAt")
        status = info.get("status") if isinstance(info.get("status"), str) else prev.get("status")
        rtype = str(info.get("rateLimitType") or info.get("rate_limit_type") or info.get("window") or "").lower()
        util = to_pct(info.get("utilization") if info.get("utilization") is not None else info.get("percent"))
        if util is not None:
            if "seven" in rtype or "week" in rtype or "7d" in rtype:
                weekly_pct = util
            elif "five" in rtype or "5h" in rtype or "session" in rtype:
                five_hour_pct = util
            elif weekly_pct is None:
                weekly_pct = util
        if isinstance(info.get("seven_day"), dict) and isinstance(info["seven_day"].get("utilization"), (int, float)):
            weekly_pct = to_pct(info["seven_day"]["utilization"])
            if info["seven_day"].get("resets_at"):
                resets_at = str(info["seven_day"]["resets_at"])
        if isinstance(info.get("five_hour"), dict) and isinstance(info["five_hour"].get("utilization"), (int, float)):
            five_hour_pct = to_pct(info["five_hour"]["utilization"])
        raw_reset = info.get("resetsAt") or info.get("resets_at")
        if raw_reset:
            resets_at = str(raw_reset)
        out = {
            "weeklyPct": weekly_pct,
            "fiveHourPct": five_hour_pct,
            "resetsAt": resets_at,
            "status": status,
            "updatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        }
        os.makedirs(os.path.dirname(PLAN_USAGE_PATH), exist_ok=True)
        with open(PLAN_USAGE_PATH, "w", encoding="utf-8") as f:
            json.dump(out, f, indent=2)
    except Exception:
        pass


def sum_claude_model_usage(ev):
    if not isinstance(ev, dict):
        return None
    mu = ev.get("modelUsage")
    if isinstance(mu, dict) and mu:
        inp = out = cr = cw = 0
        cost = 0.0
        for m in mu.values():
            if not isinstance(m, dict):
                continue
            inp += int(m.get("inputTokens") or m.get("input_tokens") or 0)
            out += int(m.get("outputTokens") or m.get("output_tokens") or 0)
            cr += int(m.get("cacheReadInputTokens") or m.get("cache_read_input_tokens") or 0)
            cw += int(m.get("cacheCreationInputTokens") or m.get("cache_creation_input_tokens") or 0)
            cost += float(m.get("costUSD") or m.get("cost_usd") or 0.0)
        return {
            "input_tokens": inp,
            "output_tokens": out,
            "cache_read_input_tokens": cr,
            "cache_creation_input_tokens": cw,
            "cost_usd": cost,
        }
    u = ev.get("usage")
    return u if isinstance(u, dict) else None


def normalize_effort(effort):
    if effort in ("xhigh", "high"):
        return "high"
    if effort == "low":
        return "low"
    return "medium"


def to_ws_url(http_url):
    base = str(http_url or "").rstrip("/")
    if base.startswith("ws://") or base.startswith("wss://"):
        return base + "/ws/worker"
    proto = "wss://" if base.startswith("https://") else "ws://"
    rest = base.split("://", 1)[1] if "://" in base else base
    return proto + rest + "/ws/worker"


class SimpleWS:
    def __init__(self, url):
        u = urlparse(url)
        secure = u.scheme == "wss"
        host = u.hostname
        port = u.port or (443 if secure else 80)
        path = (u.path or "/") + (("?" + u.query) if u.query else "")
        raw = socket.create_connection((host, port), timeout=15)
        if secure:
            ctx = ssl.create_default_context()
            raw = ctx.wrap_socket(raw, server_hostname=host)
        raw.settimeout(None)
        self.sock = raw
        self.lock = threading.Lock()
        self.closed = False
        self.buf = bytearray()

        key = base64.b64encode(os.urandom(16)).decode("ascii")
        req = (
            f"GET {path} HTTP/1.1\\r\\n"
            f"Host: {u.netloc}\\r\\n"
            f"Upgrade: websocket\\r\\n"
            f"Connection: Upgrade\\r\\n"
            f"Sec-WebSocket-Key: {key}\\r\\n"
            f"Sec-WebSocket-Version: 13\\r\\n\\r\\n"
        )
        self.sock.sendall(req.encode("utf-8"))

        while b"\\r\\n\\r\\n" not in self.buf:
            chunk = self.sock.recv(4096)
            if not chunk:
                raise ConnectionError("Closed during WebSocket handshake")
            self.buf.extend(chunk)
        idx = self.buf.index(b"\\r\\n\\r\\n")
        header = bytes(self.buf[:idx]).decode("utf-8", errors="replace")
        del self.buf[: idx + 4]
        if " 101 " not in header.splitlines()[0]:
            raise ConnectionError("Handshake failed: " + header.splitlines()[0])

    def _read_exact(self, n):
        while len(self.buf) < n:
            chunk = self.sock.recv(4096)
            if not chunk:
                return None
            self.buf.extend(chunk)
        out = bytes(self.buf[:n])
        del self.buf[:n]
        return out

    def send_frame(self, opcode, payload):
        with self.lock:
            if self.closed:
                return
            length = len(payload)
            mask = os.urandom(4)
            if length < 126:
                hdr = struct.pack("!BB", 0x80 | opcode, 0x80 | length)
            elif length < 65536:
                hdr = struct.pack("!BBH", 0x80 | opcode, 0x80 | 126, length)
            else:
                hdr = struct.pack("!BBQ", 0x80 | opcode, 0x80 | 127, length)
            masked = bytes(b ^ mask[i & 3] for i, b in enumerate(payload))
            self.sock.sendall(hdr + mask + masked)

    def send_json(self, obj):
        self.send_frame(0x1, json.dumps(obj).encode("utf-8"))

    def recv_text(self):
        while True:
            hdr = self._read_exact(2)
            if not hdr:
                return None
            b0, b1 = hdr[0], hdr[1]
            opcode = b0 & 0x0F
            masked = bool(b1 & 0x80)
            length = b1 & 0x7F
            if length == 126:
                ext = self._read_exact(2)
                if not ext:
                    return None
                length = struct.unpack("!H", ext)[0]
            elif length == 127:
                ext = self._read_exact(8)
                if not ext:
                    return None
                length = struct.unpack("!Q", ext)[0]
            mask = self._read_exact(4) if masked else None
            payload = self._read_exact(length) if length > 0 else b""
            if payload is None:
                return None
            if mask:
                payload = bytes(b ^ mask[i & 3] for i, b in enumerate(payload))
            if opcode == 0x1:
                return payload.decode("utf-8", errors="replace")
            elif opcode == 0x9:
                self.send_frame(0xA, payload)
            elif opcode == 0x8:
                self.close()
                return None

    def close(self):
        with self.lock:
            self.closed = True
            try:
                self.sock.close()
            except Exception:
                pass


ACTIVE_PROCS = {}
ACTIVE_LOCK = threading.Lock()


def collect_files_in_dir(root_dir):
    out = []
    if not root_dir or not os.path.isdir(root_dir):
        return out
    for dirpath, dirnames, filenames in os.walk(root_dir):
        dirnames[:] = [d for d in dirnames if not d.startswith(".")]
        for fn in filenames:
            if fn.startswith("."):
                continue
            out.append(os.path.join(dirpath, fn))
    return out


def extract_mentioned_local_files(text, started_at):
    found = []
    seen = set()
    pattern = re.compile(r'(?:/(?:tmp|var/folders|Users|private/tmp)/[^\\s\`"<>()\\]]+|~/[^\\s\`"<>()\\]]+)')
    for m in pattern.finditer(text or ""):
        raw = m.group(0).rstrip('.,;:!?)\`"\\]')
        p = os.path.expanduser(raw)
        if p in seen:
            continue
        seen.add(p)
        try:
            st = os.stat(p)
            if os.path.isfile(p) and 0 < st.st_size <= 25 * 1024 * 1024 and st.st_mtime >= started_at - 10:
                found.append(p)
        except Exception:
            pass
    return found


def upload_file_to_hub(file_path):
    try:
        st = os.stat(file_path)
        if not os.path.isfile(file_path) or st.st_size <= 0 or st.st_size > 25 * 1024 * 1024:
            return None
        with open(file_path, "rb") as fh:
            data = fh.read()
        hub_url = str(CONFIG.get("hubUrl") or "").rstrip("/")
        url = hub_url + "/worker/files"
        req = urllib.request.Request(
            url,
            data=data,
            method="POST",
            headers={
                "Authorization": "Bearer " + str(CONFIG.get("token") or CONFIG.get("workerToken") or ""),
                "Content-Type": "application/octet-stream",
                "X-File-Name": quote(os.path.basename(file_path)),
            },
        )
        with urllib.request.urlopen(req, timeout=30) as resp:
            if 200 <= resp.status < 300:
                j = json.loads(resp.read().decode("utf-8"))
                if isinstance(j, dict) and j.get("file_id") and j.get("sha256"):
                    return j
    except Exception:
        pass
    return None


def run_task(ws, msg):
    is_chat = msg.get("kind") == "chat"
    task_id = str(msg.get("taskId") or "")
    if is_chat:
        with CHAT_SLOT_LOCK:
            _run_task_locked(ws, msg)
        return
    with STAGE_POOL_COND:
        while STAGE_ACTIVE_COUNT[0] >= STAGE_MAX_SLOTS[0]:
            STAGE_POOL_COND.wait(timeout=1.0)
        STAGE_ACTIVE_COUNT[0] += 1
    locks_acquired = False
    try:
        while STAGE_ACTIVE_COUNT[0] > 1 and available_ram_mb() < MIN_FREE_RAM_MB:
            time.sleep(1.5)
        raw_locks = msg.get("resourceLocks") or []
        if isinstance(raw_locks, list) and len(raw_locks) > 0:
            acquire_resource_locks(task_id, raw_locks)
            locks_acquired = True
        _run_task_locked(ws, msg)
    finally:
        if locks_acquired:
            release_resource_locks(task_id)
        with STAGE_POOL_COND:
            STAGE_ACTIVE_COUNT[0] = max(0, STAGE_ACTIVE_COUNT[0] - 1)
            STAGE_POOL_COND.notify_all()


def _run_task_locked(ws, msg):
    task_id = str(msg.get("taskId") or "")
    prompt = str(msg.get("prompt") or "")
    ctx = msg.get("context") or {}
    working_dir = expand_home(msg.get("workingDir") or CONFIG.get("workingDir") or "")
    cwd = working_dir if os.path.isdir(working_dir) else os.path.expanduser("~")
    safe_id = re.sub(r"[^a-zA-Z0-9._-]", "_", task_id) or str(int(time.time()))
    out_dir = os.path.join(tempfile.gettempdir(), "relay-out", safe_id)
    try:
        os.makedirs(out_dir, exist_ok=True)
    except Exception:
        pass
    started_at = time.time()

    env = build_env({
        "RELAY_AGENT_ID": str(CONFIG.get("agentId") or ""),
        "RELAY_TASK_ID": task_id,
        "RELAY_OUT_DIR": out_dir,
        "RELAY_PROJECT_ID": str(ctx.get("projectId") or ""),
        "RELAY_STAGE_ID": str(ctx.get("stageId") or ""),
        "RELAY_CLIENT": str(ctx.get("client") or ""),
        "RELAY_RISK_TIER": str(ctx.get("riskTier", "1")),
        "RELAY_EFFORT": str(ctx.get("effort") or CONFIG.get("effort") or "medium"),
        "RELAY_ROLE": str(ctx.get("role") or ""),
        "RELAY_WRITE_SCOPE": str(ctx.get("writeScope") or ""),
        "RELAY_CLIENTS_DIR": expand_home(DRIVE_CFG.get("clientsDirOverride") or msg.get("sharedRepoDir") or CONFIG.get("sharedRepoDir") or ""),
        "RELAY_SKILLS_DIR": expand_home(msg.get("skillsDir") or CONFIG.get("skillsDir") or ""),
        "RELAY_MEMORY_DIR": expand_home(str(ctx.get("memoryDir") or CONFIG.get("memoryDir") or "")),
        "RELAY_HANDOFFS_DIR": expand_home(str(ctx.get("handoffsDir") or CONFIG.get("handoffsDir") or "")),
        "RELAY_ACCOUNT_NAME": str(ctx.get("accountName") or CONFIG.get("agentId") or ""),
        "STUDIO_RENDER_WORKERS": "4" if STAGE_MAX_SLOTS[0] > 1 else "6",
    })

    installed_providers = detect_installed_providers(env)
    req_provider = str(msg.get("providerHint") or "").lower()
    cfg_provider = str(CONFIG.get("provider") or "anthropic").lower()
    provider = (
        req_provider
        if req_provider in ("anthropic", "openai", "gemini") and req_provider in installed_providers
        else cfg_provider
    )
    provider_switched_fallback = bool(req_provider and req_provider != provider)
    model = (
        ("sonnet" if provider == "anthropic" else "default")
        if provider_switched_fallback
        else str(msg.get("modelHint") or CONFIG.get("model") or "sonnet")
    )
    effort = str(ctx.get("effort") or CONFIG.get("effort") or "medium")
    tmp_codex_out = None
    pass_prompt_on_stdin = True
    agy_resolved_model = ""
    use_claude_stream_json = provider not in ("openai", "gemini")
    use_codex_json = provider == "openai"
    clients_dir = expand_home(DRIVE_CFG.get("clientsDirOverride") or msg.get("sharedRepoDir") or CONFIG.get("sharedRepoDir") or "")
    skills_dir = expand_home(msg.get("skillsDir") or CONFIG.get("skillsDir") or "")

    if provider == "openai":
        bin_path = resolve_bin("codex", env)
        fd, tmp_codex_out = tempfile.mkstemp(prefix="relay-worker-codex-", suffix=".txt")
        os.close(fd)
        args = [bin_path, "exec", "--json", "--dangerously-bypass-approvals-and-sandbox", "--skip-git-repo-check", "--ephemeral", "--color", "never", "-o", tmp_codex_out]
        is_claude_alias = bool(re.match(r"^(opus|sonnet|haiku|fable)(\b|[-_0-9.])", model or "", re.I))
        if model and model not in ("default", "codex-default") and "claude" not in model.lower() and not is_claude_alias and "gemini" not in model.lower():
            args += ["-m", model]
        args += ["-c", f'model_reasoning_effort="{normalize_effort(effort)}"', "-"]
    elif provider == "gemini":
        agy_path = resolve_bin("agy", env) if has_bin("agy", env) else None
        if agy_path:
            bin_path = agy_path
            args = [bin_path, "--dangerously-skip-permissions"]
            eff = normalize_effort(effort)
            agy_model = ""
            is_claude_alias = bool(re.match(r"^(opus|sonnet|haiku|fable)(\b|[-_0-9.])", model or "", re.I))
            if model and model != "default" and not model.startswith("gemini-2.5-") and "claude" not in model.lower() and not is_claude_alias and "gpt" not in model.lower():
                agy_model = re.sub(r"-(low|medium|high|xhigh)$", f"-{eff}", model, flags=re.I) if re.search(r"-(low|medium|high|xhigh)$", model, re.I) else model
                agy_resolved_model = agy_model
                args += ["--model", agy_model]
            if not agy_model or not re.search(r"-(low|medium|high|xhigh)$", agy_model, re.I):
                args += ["--effort", eff]
            if clients_dir and os.path.isdir(clients_dir):
                args += ["--add-dir", clients_dir]
            if skills_dir and os.path.isdir(skills_dir):
                args += ["--add-dir", skills_dir]
            if os.path.isdir(out_dir):
                args += ["--add-dir", out_dir]
            args += ["--print", prompt]
            pass_prompt_on_stdin = False
        else:
            bin_path = resolve_bin("gemini", env)
            args = [bin_path, "--yolo"]
            if model and model != "default":
                args += ["-m", model]
            args += ["-p", ""]
    else:
        bin_path = resolve_bin("claude", env)
        use_chrome = (not bool(ctx.get("skipChrome"))) and bool(
            ctx.get("useChrome")
            or ("chrome" in (msg.get("resourceLocks") or []))
            or CONFIG.get("chromeEnabled")
        )
        args = [bin_path, "--print", "--output-format", "stream-json", "--verbose", "--no-session-persistence", "--permission-mode", "bypassPermissions"]
        env.setdefault("MCP_TIMEOUT", "45000")
        if use_chrome:
            args.append("--chrome")
            env.pop("ANTHROPIC_API_KEY", None)
        if isinstance(ctx.get("builtinTools"), list):
            args += ["--tools", ",".join(str(x) for x in ctx.get("builtinTools"))]
        if isinstance(ctx.get("allowedTools"), list) and len(ctx.get("allowedTools")) > 0:
            args += ["--allowedTools", ",".join(str(x) for x in ctx.get("allowedTools"))]
        if isinstance(ctx.get("disallowedTools"), list) and len(ctx.get("disallowedTools")) > 0:
            args += ["--disallowedTools", ",".join(str(x) for x in ctx.get("disallowedTools"))]
        m_arg = normalize_claude_model(model)
        if m_arg:
            args += ["--model", m_arg]
        args += ["--effort", normalize_effort(effort)]
        if clients_dir and os.path.isdir(clients_dir):
            args += ["--add-dir", clients_dir]
        if skills_dir and os.path.isdir(skills_dir):
            args += ["--add-dir", skills_dir]
        if os.path.isdir(out_dir):
            args += ["--add-dir", out_dir]

    agent_id = CONFIG.get("agentId", "agent")
    print(f"[worker:{agent_id}] Running task {task_id} via {os.path.basename(bin_path)} ({provider}/{model}) in {cwd}", flush=True)
    if msg.get("kind") == "stage":
        ws.send_json({"type": "task.progress", "taskId": task_id, "chunk": f"Started in workspace ({provider} · {model} · {effort})\\n"})

    try:
        proc = subprocess.Popen(
            args,
            cwd=cwd,
            env=env,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            bufsize=1,
        )
    except Exception as exc:
        shutil.rmtree(out_dir, ignore_errors=True)
        ws.send_json({"type": "task.error", "taskId": task_id, "error": f"Failed to launch {bin_path}: {exc}"})
        return

    with ACTIVE_LOCK:
        ACTIVE_PROCS[task_id] = proc

    try:
        if pass_prompt_on_stdin:
            proc.stdin.write(prompt)
        proc.stdin.close()
    except Exception:
        pass

    output_lines = []
    claude_assistant_chunks = []
    claude_result_text = ""
    claude_result_line = ""
    claude_usage = None
    claude_model_name = model
    claude_cost_usd = None
    codex_usage_lines = []
    codex_totals = {"input": 0, "output": 0, "cached": 0}
    subagent_count = 0
    artifacts = []
    explicit_files = []

    def scan_text_lines(text_chunk):
        for raw_l in str(text_chunk or "").splitlines():
            s = raw_l.strip().strip("\`").strip()
            if s.startswith("RELAY_ARTIFACTS_JSON:"):
                try:
                    parsed = json.loads(s[len("RELAY_ARTIFACTS_JSON:"):].strip())
                    if isinstance(parsed, list):
                        artifacts.extend(parsed)
                except Exception:
                    pass
            elif s.startswith("RELAY_FILES_JSON:"):
                try:
                    parsed = json.loads(s[len("RELAY_FILES_JSON:"):].strip())
                    if isinstance(parsed, list):
                        explicit_files.extend([str(x) for x in parsed])
                except Exception:
                    pass
            elif s.startswith("RELAY_ASK_JSON:"):
                try:
                    ask = json.loads(s[len("RELAY_ASK_JSON:"):].strip())
                    if isinstance(ask, dict):
                        ask.update({"type": "task.ask", "taskId": task_id})
                        ws.send_json(ask)
                except Exception:
                    pass

    for line in proc.stdout:
        stripped = line.strip()
        if use_claude_stream_json and stripped.startswith("{"):
            try:
                ev = json.loads(stripped)
                etype = ev.get("type")
                if etype == "assistant" and isinstance(ev.get("message"), dict):
                    content = ev["message"].get("content")
                    if isinstance(content, list):
                        for block in content:
                            if not isinstance(block, dict):
                                continue
                            if block.get("type") == "text" and isinstance(block.get("text"), str) and block["text"].strip():
                                claude_assistant_chunks.append(block["text"])
                                scan_text_lines(block["text"])
                                if msg.get("kind") == "stage":
                                    try:
                                        ws.send_json({"type": "task.progress", "taskId": task_id, "chunk": block["text"] + "\\n"})
                                    except Exception:
                                        pass
                            elif block.get("type") == "tool_use" and block.get("name") in ("Agent", "Task"):
                                subagent_count += 1
                elif etype == "rate_limit_event":
                    record_plan_rate_limit_event(ev)
                elif etype == "result":
                    claude_result_line = stripped
                    if isinstance(ev.get("result"), str) and ev["result"].strip():
                        claude_result_text = ev["result"]
                    summed = sum_claude_model_usage(ev)
                    if isinstance(summed, dict):
                        claude_usage = summed
                        if isinstance(summed.get("cost_usd"), (int, float)) and summed["cost_usd"] > 0:
                            claude_cost_usd = float(summed["cost_usd"])
                    if isinstance(ev.get("total_cost_usd"), (int, float)):
                        claude_cost_usd = float(ev["total_cost_usd"])
                    if isinstance(ev.get("modelUsage"), dict) and ev["modelUsage"]:
                        claude_model_name = next(iter(ev["modelUsage"].keys()))
                continue
            except Exception:
                pass
        elif use_codex_json and stripped.startswith("{"):
            try:
                ev = json.loads(stripped)
                if ev.get("type") == "turn.completed" and isinstance(ev.get("usage"), dict):
                    codex_usage_lines.append(stripped)
                    cu = ev["usage"]
                    codex_totals["input"] += int(cu.get("input_tokens") or 0)
                    codex_totals["output"] += int(cu.get("output_tokens") or 0)
                    codex_totals["cached"] += int(cu.get("cached_input_tokens") or 0)
                elif ev.get("type") == "item.completed" and isinstance(ev.get("item"), dict):
                    txt = ev["item"].get("text")
                    if isinstance(txt, str) and txt.strip():
                        output_lines.append(txt + "\\n")
                        scan_text_lines(txt)
                        if msg.get("kind") == "stage":
                            try:
                                ws.send_json({"type": "task.progress", "taskId": task_id, "chunk": txt + "\\n"})
                            except Exception:
                                pass
                continue
            except Exception:
                pass

        output_lines.append(line)
        scan_text_lines(line)
        if msg.get("kind") == "stage":
            try:
                ws.send_json({"type": "task.progress", "taskId": task_id, "chunk": line})
            except Exception:
                pass

    code = proc.wait()
    with ACTIVE_LOCK:
        ACTIVE_PROCS.pop(task_id, None)

    # Best-effort: report measured task usage to Bridge (Yueh Helper)
    try:
        cli_path = helper_cli_bin(env)
        run_seconds = max(1, int(round(time.time() - started_at)))
        if cli_path and agent_id:
            u_args = None
            u_stdin = None
            if use_claude_stream_json and claude_result_line:
                u_args = [cli_path, "usage", "record", "--task", task_id, "--agent", str(agent_id), "--runtime", "claude-code", "--seconds", str(run_seconds)]
                u_stdin = claude_result_line + "\\n"
            elif use_codex_json and codex_usage_lines:
                u_args = [cli_path, "usage", "record", "--task", task_id, "--agent", str(agent_id), "--runtime", "codex", "--seconds", str(run_seconds)]
                if model and model not in ("default", "codex-default"):
                    u_args += ["--model", model]
                u_stdin = "\\n".join(codex_usage_lines) + "\\n"
            elif provider == "gemini":
                u_args = [cli_path, "usage", "record", "--task", task_id, "--agent", str(agent_id), "--runtime", "agy", "--seconds", str(run_seconds)]
                m_val = agy_resolved_model or model
                if m_val and m_val != "default":
                    u_args += ["--model", m_val]
            if u_args:
                subprocess.run(u_args, input=u_stdin, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=env, text=True, timeout=10)
    except Exception:
        pass

    if use_claude_stream_json:
        final_out = (claude_result_text or "\\n\\n".join(claude_assistant_chunks) or "".join(output_lines)).strip()
    else:
        final_out = "".join(output_lines).strip()
    if tmp_codex_out and os.path.exists(tmp_codex_out):
        try:
            with open(tmp_codex_out, "r", encoding="utf-8") as cf:
                cmsg = cf.read().strip()
                if cmsg:
                    final_out = cmsg
            os.unlink(tmp_codex_out)
        except Exception:
            pass

    has_codex_tok = use_codex_json and (codex_totals["input"] > 0 or codex_totals["output"] > 0)
    usage_record = {
        "provider": provider,
        "model": claude_model_name if use_claude_stream_json else model,
        "effort": effort,
        "duration_ms": int((time.time() - started_at) * 1000),
        "input_tokens": claude_usage.get("input_tokens") if isinstance(claude_usage, dict) else (codex_totals["input"] if has_codex_tok else None),
        "output_tokens": claude_usage.get("output_tokens") if isinstance(claude_usage, dict) else (codex_totals["output"] if has_codex_tok else None),
        "cache_read_tokens": claude_usage.get("cache_read_input_tokens") if isinstance(claude_usage, dict) else (codex_totals["cached"] if has_codex_tok else None),
        "cache_write_tokens": claude_usage.get("cache_creation_input_tokens") if isinstance(claude_usage, dict) else None,
        "cost_usd": round(claude_cost_usd, 4) if isinstance(claude_cost_usd, (int, float)) else None,
        "subagent_count": subagent_count,
    }

    if code == 0:
        for l in final_out.splitlines():
            t = l.strip().strip("\`").strip()
            if t.startswith("RELAY_FILES_JSON:"):
                try:
                    parsed = json.loads(t[len("RELAY_FILES_JSON:"):].strip())
                    if isinstance(parsed, list):
                        explicit_files.extend([str(x) for x in parsed])
                except Exception:
                    pass

        candidates = []
        seen = set()
        def add_candidate(p):
            if not p:
                return
            rp = os.path.expanduser(str(p).strip())
            if not rp or rp in seen:
                return
            try:
                st = os.stat(rp)
                if os.path.isfile(rp) and 0 < st.st_size <= 25 * 1024 * 1024:
                    seen.add(rp)
                    candidates.append(rp)
            except Exception:
                pass

        for p in collect_files_in_dir(out_dir):
            add_candidate(p)
        for p in explicit_files:
            add_candidate(p)
        if msg.get("kind") == "chat":
            for p in extract_mentioned_local_files(final_out, started_at):
                add_candidate(p)

        uploaded_files = []
        for p in candidates[:10]:
            up = upload_file_to_hub(p)
            if up:
                uploaded_files.append({
                    "file_id": up["file_id"],
                    "name": up["name"],
                    "size": up["size"],
                    "sha256": up["sha256"],
                })

        shutil.rmtree(out_dir, ignore_errors=True)

        cleaned = "\\n".join(
            l for l in final_out.splitlines()
            if not l.strip().strip("\`").strip().startswith(("RELAY_ARTIFACTS_JSON:", "RELAY_ASK_JSON:", "RELAY_FILES_JSON:"))
        ).strip()
        ws.send_json({
            "type": "task.result",
            "taskId": task_id,
            "summary": cleaned or "Completed task.",
            "artifacts": artifacts,
            "files": uploaded_files,
            "rawOutput": final_out,
            "usage": usage_record,
        })
    else:
        shutil.rmtree(out_dir, ignore_errors=True)
        ws.send_json({
            "type": "task.error",
            "taskId": task_id,
            "exitCode": code if isinstance(code, int) else None,
            "error": final_out or f"Process exited with code {code}",
        })


CHAT_SLOT_LOCK = threading.Lock()
STAGE_POOL_COND = threading.Condition()
STAGE_MAX_SLOTS = [max(1, min(4, int(CONFIG.get("maxConcurrentStages") or 1)))]
STAGE_ACTIVE_COUNT = [0]
MIN_FREE_RAM_MB = max(1024, int(CONFIG.get("minFreeRamMb") or 8192))
LOCKS_DIR = os.path.join(os.path.expanduser("~"), ".relay-worker", "locks")
HELD_LOCKS_MAP = {}
HELD_LOCKS_GUARD = threading.Lock()
MSG_STATE_FILE = os.path.join(os.path.expanduser("~"), ".relay-worker", ".msg-in-flight")


DISK_HEALTH_CACHE = [None, 0.0]
SMART_CACHE = [None, None, 0.0]


def get_disk_health():
    now = time.time()
    if DISK_HEALTH_CACHE[0] is not None and now - DISK_HEALTH_CACHE[1] < 300.0:
        return DISK_HEALTH_CACHE[0]
    free_gb = None
    total_gb = None
    free_pct = None
    try:
        st = os.statvfs("/")
        total_b = st.f_blocks * st.f_frsize
        avail_b = st.f_bavail * st.f_frsize
        if total_b > 0:
            total_gb = round(total_b / 1e9)
            free_gb = round(avail_b / 1e9)
            free_pct = round((avail_b / total_b) * 100)
    except Exception:
        pass
    if now - SMART_CACHE[2] >= 21600.0:
        SMART_CACHE[2] = now
        for smart_bin in ("/opt/homebrew/bin/smartctl", "/usr/local/bin/smartctl"):
            if os.path.isfile(smart_bin):
                try:
                    out = subprocess.check_output([smart_bin, "-j", "-a", "disk0"], text=True, timeout=4)
                    parsed = json.loads(out)
                    log = parsed.get("nvme_smart_health_information_log") or {}
                    wear = log.get("percentage_used")
                    duw = log.get("data_units_written")
                    SMART_CACHE[0] = int(wear) if isinstance(wear, (int, float)) else None
                    SMART_CACHE[1] = round((float(duw) * 512000.0) / 1e12, 1) if isinstance(duw, (int, float)) else None
                except Exception:
                    pass
                break
    res = {
        "freeGb": free_gb,
        "totalGb": total_gb,
        "freePct": free_pct,
        "wearPct": SMART_CACHE[0],
        "tbw": SMART_CACHE[1],
    }
    DISK_HEALTH_CACHE[0] = res
    DISK_HEALTH_CACHE[1] = now
    return res


PROVIDER_ACCOUNTS_CACHE = [None, 0.0]


def get_provider_accounts():
    now = time.time()
    if PROVIDER_ACCOUNTS_CACHE[0] is not None and now - PROVIDER_ACCOUNTS_CACHE[1] < 300.0:
        return PROVIDER_ACCOUNTS_CACHE[0]
    home = os.path.expanduser("~")
    claude = None
    codex = None
    gemini = None
    try:
        p = os.path.join(home, ".claude.json")
        if os.path.isfile(p):
            with open(p, "r", encoding="utf-8") as fh:
                d = json.load(fh)
            acct = d.get("oauthAccount") if isinstance(d, dict) else None
            email = acct.get("emailAddress", "").strip() if isinstance(acct, dict) and isinstance(acct.get("emailAddress"), str) else ""
            if email:
                claude = email
    except Exception:
        pass
    try:
        p = os.path.join(home, ".codex", "auth.json")
        if os.path.isfile(p):
            with open(p, "r", encoding="utf-8") as fh:
                d = json.load(fh)
            toks = d.get("tokens") if isinstance(d, dict) else None
            id_tok = toks.get("id_token") if isinstance(toks, dict) else None
            if isinstance(id_tok, str) and "." in id_tok:
                part = id_tok.split(".")[1]
                part += "=" * (-len(part) % 4)
                payload = json.loads(base64.urlsafe_b64decode(part).decode("utf-8"))
                email = payload.get("email", "").strip() if isinstance(payload, dict) and isinstance(payload.get("email"), str) else ""
                if email:
                    codex = email
            if not codex and isinstance(d, dict) and (d.get("auth_mode") == "apikey" or d.get("OPENAI_API_KEY")):
                codex = "API key"
    except Exception:
        pass
    try:
        p = os.path.join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token")
        if os.path.isfile(p):
            with open(p, "r", encoding="utf-8") as fh:
                d = json.load(fh)
            email = d.get("id_token_email", "").strip() if isinstance(d, dict) and isinstance(d.get("id_token_email"), str) else ""
            if email:
                gemini = email
        if not gemini:
            cands = []
            for ld in (
                os.path.join(home, ".gemini", "antigravity-cli", "log"),
                os.path.join(home, ".gemini", "antigravity", "log"),
            ):
                if not os.path.isdir(ld):
                    continue
                for name in os.listdir(ld):
                    if name.startswith("cli-") and name.endswith(".log"):
                        fp = os.path.join(ld, name)
                        try:
                            st = os.stat(fp)
                            cands.append((st.st_mtime, fp))
                        except Exception:
                            pass
            cands.sort(reverse=True)
            for _mt, fp in cands[:6]:
                try:
                    sz = os.path.getsize(fp)
                    with open(fp, "rb") as lfh:
                        if sz > 262144:
                            lfh.seek(sz - 262144)
                        txt = lfh.read().decode("utf-8", errors="ignore")
                    hits = re.findall(r"(?:OAuth: authenticated successfully as |applyAuthResult: email=)([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,})", txt)
                    if hits:
                        gemini = hits[-1]
                        break
                except Exception:
                    pass
        if not gemini:
            p2 = os.path.join(home, ".gemini", "google_accounts.json")
            if os.path.isfile(p2):
                with open(p2, "r", encoding="utf-8") as fh:
                    d2 = json.load(fh)
                active = d2.get("active", "").strip() if isinstance(d2, dict) and isinstance(d2.get("active"), str) else ""
                if active:
                    gemini = active
    except Exception:
        pass
    res = {"claude": claude, "codex": codex, "gemini": gemini}
    PROVIDER_ACCOUNTS_CACHE[0] = res
    PROVIDER_ACCOUNTS_CACHE[1] = now
    return res


def available_ram_mb():
    try:
        if sys.platform == "darwin":
            out = subprocess.check_output(["/usr/bin/vm_stat"], text=True, timeout=2)
            pm = re.search(r"page size of (\\d+) bytes", out, re.I)
            page_size = int(pm.group(1)) if pm else 16384
            def pick(lbl):
                m = re.search(lbl + r":\\s+(\\d+)\\.", out, re.I)
                return int(m.group(1)) if m else 0
            avail_pages = pick("Pages free") + pick("Pages inactive") + pick("Pages speculative")
            if avail_pages > 0:
                return int((avail_pages * page_size) / (1024 * 1024))
    except Exception:
        pass
    return 16384


def list_active_locks():
    with HELD_LOCKS_GUARD:
        out = set()
        for locks in HELD_LOCKS_MAP.values():
            for l in locks:
                out.add(l)
        return sorted(out)


def release_resource_locks(task_id):
    with HELD_LOCKS_GUARD:
        held = HELD_LOCKS_MAP.pop(task_id, [])
    for name in held:
        lp = os.path.join(LOCKS_DIR, name + ".lock")
        try:
            with open(lp, "r", encoding="utf-8") as fh:
                data = json.load(fh)
            if isinstance(data, dict) and data.get("taskId") == task_id:
                os.remove(lp)
        except Exception:
            pass


def acquire_resource_locks(task_id, raw_locks):
    names = sorted({re.sub(r"[^a-z0-9_]", "", re.sub(r"[\\s-]+", "_", str(x or "").strip().lower())).strip("_")[:40] for x in raw_locks if x})
    names = [n for n in names if n]
    if not names:
        return
    os.makedirs(LOCKS_DIR, mode=0o700, exist_ok=True)
    while True:
        acquired = []
        blocked = False
        for name in names:
            lp = os.path.join(LOCKS_DIR, name + ".lock")
            try:
                fd = os.open(lp, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
                with os.fdopen(fd, "w", encoding="utf-8") as fh:
                    json.dump({"pid": os.getpid(), "taskId": task_id, "acquiredAt": int(time.time() * 1000)}, fh)
                acquired.append(name)
            except FileExistsError:
                try:
                    with open(lp, "r", encoding="utf-8") as fh:
                        ex = json.load(fh)
                    ex_pid = int(ex.get("pid") or 0)
                    alive = False
                    if ex_pid > 1:
                        try:
                            os.kill(ex_pid, 0)
                            alive = True
                        except ProcessLookupError:
                            alive = False
                        except PermissionError:
                            alive = True
                    same_stale = ex_pid == os.getpid() and ex.get("taskId") != task_id and ex.get("taskId") not in HELD_LOCKS_MAP
                    if not alive or same_stale:
                        os.remove(lp)
                except Exception:
                    try:
                        os.remove(lp)
                    except Exception:
                        pass
                blocked = True
                break
        if not blocked and len(acquired) == len(names):
            with HELD_LOCKS_GUARD:
                HELD_LOCKS_MAP[task_id] = acquired
            return
        for n in acquired:
            try:
                os.remove(os.path.join(LOCKS_DIR, n + ".lock"))
            except Exception:
                pass
        time.sleep(0.5)
MSG_ID_RE = re.compile(r"^msg_[0-9A-Za-z]{20,40}$")
MSG_MAX_TIMEOUT_S = int(3.5 * 3600)


def helper_cli_bin(env):
    for cand in (
        os.environ.get("YUEH_HELPER_BIN") or "",
        "/Applications/Bridge.app/Contents/MacOS/bridge",
        "/Applications/Yueh Helper.app/Contents/MacOS/yueh-helper",
        os.path.join(os.path.expanduser("~"), ".local", "bin", "bridge"),
        os.path.join(os.path.expanduser("~"), ".local", "bin", "yueh-helper"),
        "/usr/local/bin/yueh-helper",
        "/opt/homebrew/bin/yueh-helper",
    ):
        if os.path.isfile(cand) and os.access(cand, os.X_OK):
            return cand
    found = shutil.which("yueh-helper", path=env.get("PATH"))
    return found or ""


def run_helper_cli(cli_path, args, env, timeout_s=30, stdin_text=None):
    try:
        r = subprocess.run(
            [cli_path] + list(args),
            input=stdin_text,
            capture_output=True,
            text=True,
            env=env,
            timeout=timeout_s,
        )
        try:
            return json.loads(r.stdout)
        except Exception:
            return {"error": "no_answer", "raw": (r.stdout + r.stderr)[:200]}
    except Exception:
        return {"error": "no_helper"}


def sanitize_msg_body(text):
    cleaned = re.sub(r"[\\x00-\\x08\\x0b\\x0c\\x0e-\\x1f\\x7f]", "", str(text or ""))
    return cleaned.strip()[:30000]


def recover_inflight_helper_message(cli_path, env):
    try:
        with open(MSG_STATE_FILE, "r", encoding="utf-8") as fh:
            raw = fh.read().strip()
    except Exception:
        return
    if not raw:
        try:
            os.remove(MSG_STATE_FILE)
        except Exception:
            pass
        return
    parts = raw.split()
    left = parts[0] if parts else ""
    if MSG_ID_RE.match(left) and cli_path:
        f = run_helper_cli(cli_path, ["msg", "finish", left, "failed"], env, timeout_s=30)
        print(f"[worker:{CONFIG.get('agentId', 'agent')}] Recovered interrupted message {left}: {f.get('error') or 'finished as failed'}", flush=True)
    try:
        os.remove(MSG_STATE_FILE)
    except Exception:
        pass


def hydrate_clients_file(abs_path):
    try:
        with open(abs_path, "rb") as fh:
            fh.read(1)
        return
    except OSError:
        pass
    try:
        subprocess.run(["/usr/bin/brctl", "download", abs_path], timeout=15, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except Exception:
        pass
    for _ in range(10):
        try:
            with open(abs_path, "rb") as fh:
                fh.read(1)
            return
        except OSError:
            time.sleep(0.3)


def hydrate_mentioned_clients_files(prompt_text, clients_dir):
    if not clients_dir or not os.path.isdir(clients_dir):
        return
    root = os.path.realpath(clients_dir)
    candidates = set()
    dirs_to_scan = set()
    for m in re.finditer(r"(?:Clients/)?([A-Za-z0-9._-]+(?:/[A-Za-z0-9._-]+)+)", str(prompt_text or "")):
        rel = m.group(1).lstrip("/")
        resolved = os.path.abspath(os.path.join(root, rel))
        if resolved != root and resolved.startswith(root + os.sep):
            candidates.add(resolved)
            dirs_to_scan.add(os.path.dirname(resolved))
    files = []
    seen = set()
    for p in candidates:
        if len(files) >= 20:
            break
        try:
            if os.path.islink(p):
                continue
            if os.path.isfile(p) and os.path.getsize(p) <= 5 * 1024 * 1024 and p not in seen:
                seen.add(p)
                files.append(p)
            elif os.path.isdir(p):
                dirs_to_scan.add(p)
        except OSError:
            pass
    for d in dirs_to_scan:
        if len(files) >= 20:
            break
        if d != root and not d.startswith(root + os.sep):
            continue
        try:
            for name in os.listdir(d):
                if len(files) >= 20:
                    break
                if not re.search(r"\\.(md|txt|json|csv|yml|yaml)$", name, re.I):
                    continue
                p = os.path.join(d, name)
                if not os.path.islink(p) and os.path.isfile(p) and os.path.getsize(p) <= 5 * 1024 * 1024 and p not in seen:
                    seen.add(p)
                    files.append(p)
        except OSError:
            pass
    for f in files:
        hydrate_clients_file(f)


def append_local_message_log(created_at, from_agent, to_agent, thread_id, msg_id, body):
    try:
        base_dir = expand_home(CONFIG.get("workingDir") or "") or os.path.join(os.path.expanduser("~"), ".relay-worker")
        log_dir = os.path.join(base_dir, "Messages")
        log_path = os.path.join(log_dir, "inbox-log.md")
        os.makedirs(log_dir, mode=0o700, exist_ok=True)
        ts = str(created_at or time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()))
        block = f"### {ts} · {from_agent} → {to_agent} ({thread_id} / {msg_id})\\n\\n{str(body or '').strip()[:4000]}\\n\\n---\\n\\n"
        existing = ""
        try:
            with open(log_path, "r", encoding="utf-8", errors="replace") as fh:
                existing = fh.read()
        except Exception:
            pass
        with open(log_path, "w", encoding="utf-8") as fh:
            fh.write((block + existing)[:180000])
        try:
            os.chmod(log_path, 0o600)
        except Exception:
            pass
    except Exception:
        pass


def fetch_recent_peer_history(peer_agent, exclude_msg_id):
    try:
        me = str(CONFIG.get("agentId") or "").strip().lower()
        peer = str(peer_agent or "").strip().lower()
        if not me or not peer or not CONFIG.get("hubUrl"):
            return ""
        qs = f"?agent={urllib.parse.quote(me)}&peer={urllib.parse.quote(peer)}&limit=8&days=14"
        code, data = drive_hub_json("GET", "/worker/messages" + qs)
        if code != 200 or not isinstance(data, dict):
            return ""
        items = data.get("messages") or []
        prior = [x for x in items if isinstance(x, dict) and x.get("msg_id") and x.get("msg_id") != exclude_msg_id]
        prior.sort(key=lambda x: int(x.get("seq") or 0))
        prior = prior[-6:]
        if not prior:
            return ""
        lines = []
        for x in prior:
            f = (x.get("from") or {}).get("agent_id") or "?"
            t = (x.get("to") or {}).get("agent_id") or "?"
            ts = str(x.get("created_at") or "")[:19].replace("T", " ")
            excerpt = re.sub(r"\\s+", " ", str(x.get("body") or "")).strip()[:600]
            lines.append(f"- [{ts} UTC] {f} → {t} (thread {x.get('thread_id') or ''}): {excerpt}")
        return f"[RECENT MESSAGE HISTORY BETWEEN {me.upper()} AND {peer.upper()} (last 14 days — verified from Hub)]\\n" + "\\n".join(lines) + "\\n[END MESSAGE HISTORY]\\n\\n"
    except Exception:
        return ""


def run_helper_message_task(m, env):
    history_prefix = fetch_recent_peer_history(m.get("from_agent"), m.get("msg_id"))
    append_local_message_log(
        m.get("created_at"),
        m.get("from_agent") or "agent",
        CONFIG.get("agentId") or "agent",
        m.get("thread_id") or "",
        m.get("msg_id") or "",
        m.get("prompt") or m.get("body") or "",
    )
    cwd = expand_home(CONFIG.get("workingDir") or "")
    if not os.path.isdir(cwd):
        cwd = os.path.expanduser("~")
    clients_dir = expand_home(DRIVE_CFG.get("clientsDirOverride") or CONFIG.get("sharedRepoDir") or "")
    skills_dir = expand_home(CONFIG.get("skillsDir") or "")
    hydrate_mentioned_clients_files(m.get("prompt"), clients_dir)
    access = "workspace-write" if CONFIG.get("msgAccess") == "workspace-write" else "read-only"
    read_only = (access == "read-only")
    try:
        asked_ms = float(CONFIG.get("msgTimeoutMs") or 1800000)
        timeout_s = min(max(asked_ms / 1000.0, 30.0), float(MSG_MAX_TIMEOUT_S))
    except Exception:
        timeout_s = 1800.0

    msg_env = dict(env)
    msg_env.update({
        "MSG_ID": str(m.get("msg_id") or ""),
        "MSG_FROM": str(m.get("from_agent") or ""),
        "MSG_THREAD": str(m.get("thread_id") or ""),
        "MSG_REPLY_TO": str(m.get("reply_to") or ""),
        "RELAY_AGENT_ID": str(CONFIG.get("agentId") or ""),
        "RELAY_CLIENTS_DIR": clients_dir,
        "RELAY_SKILLS_DIR": skills_dir,
    })

    provider = str(CONFIG.get("provider") or "anthropic").lower()
    if provider == "openai" and shutil.which("codex", path=msg_env.get("PATH")):
        bin_path = resolve_bin("codex", msg_env)
        args = [bin_path, "exec", "--sandbox", access, "--skip-git-repo-check", "--ephemeral", "--color", "never", "-"]
    else:
        bin_path = resolve_bin("claude", msg_env)
        if read_only:
            args = [
                bin_path, "--print", "--no-session-persistence",
                "--permission-mode", "default",
                "--tools", "Read,Grep,Glob",
                "--allowedTools", "Read,Grep,Glob",
                "--disallowedTools", "Bash", "WebFetch", "WebSearch", "Edit", "Write", "NotebookEdit",
                "--model", "sonnet",
                "--effort", "medium",
            ]
        else:
            args = [
                bin_path, "--print", "--no-session-persistence",
                "--permission-mode", "default",
                "--tools", "Read,Grep,Glob,Edit,Write",
                "--allowedTools", "Read,Grep,Glob,Edit,Write",
                "--disallowedTools", "Bash", "WebFetch", "WebSearch",
                "--model", "sonnet",
                "--effort", "medium",
            ]
        if clients_dir and os.path.isdir(clients_dir):
            args += ["--add-dir", clients_dir]
        if skills_dir and os.path.isdir(skills_dir):
            args += ["--add-dir", skills_dir]

    prompt_body = history_prefix + str(m.get("prompt") or "")
    if read_only and not m.get("reply_to"):
        sender = str(m.get("from_agent") or "the sender")
        my_id = str(CONFIG.get("agentId") or "me")
        prompt_body += (
            f"\\n\\n[IMPORTANT — READ-ONLY MESSAGE SESSION:\\n"
            f"- You have NO write tools and NO shell tools in this session. You CANNOT edit files, start renders, queue jobs, or update STATUS.md.\\n"
            f"- Answer questions, review files, and report verified facts from disk and the message history above.\\n"
            f"- NEVER promise delivery dates, say 'I will do X', or accept a work request as if a job has started.\\n"
            f"- If {sender} is asking you to DO work (export video, edit files, write copy, run commands, build, deploy), reply clearly: "
            f"'I cannot start work from a read-only message. Send this via ~/.relay-worker/relay-ask delegate --to {my_id} --title \\"<short title>\\" --prompt \\"<instructions>\\" so it runs as a real job on my Mac.'\\n"
            f"- Write your direct reply text as your response — the worker will automatically send it back to {sender}.]"
        )

    try:
        proc = subprocess.Popen(
            args,
            cwd=cwd,
            env=msg_env,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            start_new_session=True,
        )
    except Exception:
        return False, "", read_only

    try:
        out, err = proc.communicate(input=prompt_body, timeout=timeout_s)
        code = proc.returncode
    except subprocess.TimeoutExpired:
        try:
            os.killpg(proc.pid, signal.SIGTERM)
            time.sleep(2)
            os.killpg(proc.pid, signal.SIGKILL)
        except Exception:
            pass
        return False, "", read_only
    finally:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except Exception:
            pass

    if code != 0 and err:
        print(f"[worker:{CONFIG.get('agentId', 'agent')}] message task {m.get('msg_id')} ended with {code}: {err[-300:]}", file=sys.stderr, flush=True)
    return (code == 0), (out or "").strip()[:65536], read_only


def start_helper_message_pump():
    recovered = False
    agent_id = CONFIG.get("agentId", "agent")
    while True:
        env = build_env()
        cli_path = helper_cli_bin(env)
        if not cli_path:
            time.sleep(15.0)
            continue
        if not recovered:
            recover_inflight_helper_message(cli_path, env)
            recovered = True
        if not CHAT_SLOT_LOCK.acquire(blocking=False):
            time.sleep(1.0)
            continue
        try:
            r = run_helper_cli(cli_path, ["msg", "take"], env, timeout_s=15)
            msg = r.get("message") if isinstance(r, dict) else None
            msg_id = str((msg or {}).get("msg_id") or "")
            if msg and MSG_ID_RE.match(msg_id):
                try:
                    os.makedirs(os.path.dirname(MSG_STATE_FILE), mode=0o700, exist_ok=True)
                    with open(MSG_STATE_FILE, "w", encoding="utf-8") as fh:
                        fh.write(msg_id)
                    os.chmod(MSG_STATE_FILE, 0o600)
                except Exception:
                    pass
                print(f"[worker:{agent_id}] Running helper message {msg_id} from {msg.get('from_agent') or 'agent'}", flush=True)
                ok, output, read_only = run_helper_message_task(msg, env)
                if ok and read_only and not msg.get("reply_to") and msg.get("from_agent") and msg.get("thread_id"):
                    reply_body = sanitize_msg_body(output)
                    if reply_body:
                        sent = run_helper_cli(
                            cli_path,
                            ["msg", "send", "--to", str(msg["from_agent"]), "--thread", str(msg["thread_id"]), "--reply-to", msg_id, "-"],
                            env,
                            timeout_s=30,
                            stdin_text=reply_body,
                        )
                        if isinstance(sent, dict) and sent.get("error"):
                            print(f"[worker:{agent_id}] auto-reply for {msg_id} failed: {sent.get('error')}", file=sys.stderr, flush=True)
                        else:
                            print(f"[worker:{agent_id}] Sent auto-reply for {msg_id} to {msg['from_agent']}", flush=True)
                            append_local_message_log(
                                None,
                                agent_id,
                                msg.get("from_agent") or "agent",
                                msg.get("thread_id") or "",
                                (sent.get("msg_id") if isinstance(sent, dict) else None) or f"reply-{msg_id}",
                                reply_body,
                            )
                f = run_helper_cli(cli_path, ["msg", "finish", msg_id, "done" if ok else "failed"], env, timeout_s=30)
                if isinstance(f, dict) and f.get("error"):
                    print(f"[worker:{agent_id}] msg finish {msg_id}: {f.get('error')}", file=sys.stderr, flush=True)
                try:
                    os.remove(MSG_STATE_FILE)
                except Exception:
                    pass
                continue
        finally:
            CHAT_SLOT_LOCK.release()
        time.sleep(5.0 if isinstance(r, dict) and r.get("error") else 3.0)


# ---------- Studio Drive (R2 Synced Folder Daemon) ----------
DRIVE_STATE_FILE = os.path.join(os.path.expanduser("~"), ".relay-worker", "drive-state.json")
DRIVE_EXCLUDED_SEGMENTS = {
    ".git", "node_modules", ".cache", "__pycache__", ".next", ".nuxt",
    "_working", "_scratch", "_cache", "_renders", "_proxies", "Adam-Media", ".Trash",
}
DRIVE_EXCLUDED_FILES = {".DS_Store", "Thumbs.db", "desktop.ini"}
DRIVE_EXCLUDED_EXTS = {".tmp", ".part", ".crdownload", ".blend1", ".blend2", ".drp", ".wal", ".shm"}
DRIVE_CFG = {"enabled": False, "rootDir": "~/Studio", "maxAutoSyncMb": 2048, "clientsDirOverride": None}
DRIVE_WAKE = threading.Event()
DRIVE_LOCK = threading.Lock()
DRIVE_LAST_REPORT = [0.0]
DRIVE_STATE_CACHE = [None]
DRIVE_LAST_SAVED_JSON = [None]


def drive_load_state():
    if DRIVE_STATE_CACHE[0] is not None:
        return DRIVE_STATE_CACHE[0]
    try:
        with open(DRIVE_STATE_FILE, "r", encoding="utf-8") as fh:
            raw = json.load(fh)
        if isinstance(raw, dict):
            st = {
                "lastSeq": int(raw.get("lastSeq") or 0),
                "files": raw.get("files") if isinstance(raw.get("files"), dict) else {},
            }
            if isinstance(raw.get("rootDir"), str) and raw.get("rootDir"):
                st["rootDir"] = raw["rootDir"]
            DRIVE_STATE_CACHE[0] = st
            DRIVE_LAST_SAVED_JSON[0] = json.dumps(st, separators=(",", ":"))
            return st
    except Exception:
        pass
    DRIVE_STATE_CACHE[0] = {"lastSeq": 0, "files": {}}
    DRIVE_LAST_SAVED_JSON[0] = None
    return DRIVE_STATE_CACHE[0]


def drive_save_state(st):
    try:
        serialized = json.dumps(st, separators=(",", ":"))
        if serialized == DRIVE_LAST_SAVED_JSON[0]:
            return False
        os.makedirs(os.path.dirname(DRIVE_STATE_FILE), mode=0o700, exist_ok=True)
        tmp = f"{DRIVE_STATE_FILE}.tmp-{os.getpid()}"
        with open(tmp, "w", encoding="utf-8") as fh:
            fh.write(serialized)
        os.chmod(tmp, 0o600)
        os.replace(tmp, DRIVE_STATE_FILE)
        DRIVE_LAST_SAVED_JSON[0] = serialized
        return True
    except Exception:
        return False


def drive_root_dir():
    return expand_home(CONFIG.get("driveDir") or DRIVE_CFG.get("rootDir") or "~/Studio/Clients")


def drive_is_excluded(rel):
    parts = [p for p in str(rel or "").split("/") if p]
    if not parts:
        return True
    for seg in parts:
        if seg in (".", "..") or seg.startswith(".relay-tmp-") or seg in DRIVE_EXCLUDED_SEGMENTS:
            return True
    base = parts[-1]
    if base in DRIVE_EXCLUDED_FILES or base.startswith("~$"):
        return True
    _, ext = os.path.splitext(base)
    if ext.lower() in DRIVE_EXCLUDED_EXTS:
        return True
    return False


def drive_sha256_file(abs_path):
    h = hashlib.sha256()
    with open(abs_path, "rb") as fh:
        while True:
            chunk = fh.read(262144)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def drive_hub_json(method, rel_endpoint, body_obj=None):
    url = str(CONFIG.get("hubUrl") or "").rstrip("/") + rel_endpoint
    headers = {"Authorization": "Bearer " + str(CONFIG.get("token") or CONFIG.get("workerToken") or "")}
    data = None
    if body_obj is not None:
        data = json.dumps(body_obj).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            try:
                return resp.status, json.loads(raw)
            except Exception:
                return resp.status, None
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", errors="replace") if e.fp else ""
        try:
            return e.code, json.loads(raw)
        except Exception:
            return e.code, {"error": raw[:200]}


def drive_http_put(url_str, abs_path, content_type):
    with open(abs_path, "rb") as fh:
        data = fh.read()
    req = urllib.request.Request(
        url_str,
        data=data,
        method="PUT",
        headers={"Content-Type": content_type or "application/octet-stream", "Content-Length": str(len(data))},
    )
    with urllib.request.urlopen(req, timeout=120) as resp:
        return 200 <= resp.status < 300, resp.status


def drive_http_download_verified(url_str, dest_abs, expected_sha, mtime_ms=None):
    os.makedirs(os.path.dirname(dest_abs), exist_ok=True)
    tmp = os.path.join(os.path.dirname(dest_abs), f".relay-tmp-{os.getpid()}-{int(time.time() * 1000)}")
    h = hashlib.sha256()
    try:
        req = urllib.request.Request(url_str, method="GET")
        with urllib.request.urlopen(req, timeout=120) as resp, open(tmp, "wb") as out:
            while True:
                chunk = resp.read(262144)
                if not chunk:
                    break
                h.update(chunk)
                out.write(chunk)
        actual = h.hexdigest()
        if expected_sha and actual != expected_sha:
            raise RuntimeError("SHA-256 mismatch on download")
        os.replace(tmp, dest_abs)
        if mtime_ms:
            try:
                sec = float(mtime_ms) / 1000.0
                os.utime(dest_abs, (sec, sec))
            except Exception:
                pass
        return actual
    except Exception:
        try:
            if os.path.exists(tmp):
                os.remove(tmp)
        except Exception:
            pass
        raise


def drive_conflict_path(abs_path):
    d = os.path.dirname(abs_path)
    stem, ext = os.path.splitext(os.path.basename(abs_path))
    stamp = time.strftime("%Y%m%dT%H%M%SZ", time.gmtime())
    agent_id = CONFIG.get("agentId", "mac")
    return os.path.join(d, f"{stem}.conflict-{agent_id}-{stamp}{ext}")


def drive_walk_local(root_dir):
    found = {}
    if not os.path.isdir(root_dir):
        return found
    for cur_dir, dirs, files in os.walk(root_dir):
        dirs[:] = [d for d in dirs if d not in DRIVE_EXCLUDED_SEGMENTS and not d.startswith(".")]
        for fname in files:
            abs_p = os.path.join(cur_dir, fname)
            if os.path.islink(abs_p):
                continue
            rel = os.path.relpath(abs_p, root_dir).replace("\\\\", "/")
            if drive_is_excluded(rel):
                continue
            try:
                st = os.stat(abs_p)
                found[rel] = {"abs": abs_p, "size": st.st_size, "mtimeMs": int(st.st_mtime * 1000)}
            except Exception:
                pass
    return found


def drive_apply_config(msg):
    was = bool(DRIVE_CFG.get("enabled"))
    prev_root = DRIVE_CFG.get("rootDir")
    DRIVE_CFG["enabled"] = bool(msg.get("enabled"))
    if msg.get("rootDir"):
        DRIVE_CFG["rootDir"] = str(msg.get("rootDir"))
    if msg.get("maxAutoSyncMb"):
        try:
            DRIVE_CFG["maxAutoSyncMb"] = max(5, int(msg.get("maxAutoSyncMb")))
        except Exception:
            pass
    if "clientsDirOverride" in msg:
        DRIVE_CFG["clientsDirOverride"] = str(msg["clientsDirOverride"]) if msg.get("clientsDirOverride") else None
    if DRIVE_CFG.get("clientsDirOverride") and re.search(r"Dropbox-Yueh|Yueh Team Folder", str(CONFIG.get("sharedRepoDir") or ""), re.I):
        try:
            CONFIG["sharedRepoDir"] = DRIVE_CFG["clientsDirOverride"]
            with open(CONFIG_PATH, "w", encoding="utf-8") as cfh:
                json.dump(CONFIG, cfh, indent=2)
                cfh.write("\\n")
            print(f"[worker:{CONFIG.get('agentId', 'agent')}] Migrated config.sharedRepoDir -> {DRIVE_CFG['clientsDirOverride']}", flush=True)
        except Exception:
            pass
    agent_id = CONFIG.get("agentId", "agent")
    if DRIVE_CFG["enabled"] and (not was or prev_root != DRIVE_CFG.get("rootDir")):
        print(f"[worker:{agent_id}] Studio Drive enabled -> {drive_root_dir()}", flush=True)
        DRIVE_WAKE.set()
    elif not DRIVE_CFG["enabled"] and was:
        print(f"[worker:{agent_id}] Studio Drive paused by hub.", flush=True)


def drive_sync_once():
    if not DRIVE_CFG.get("enabled"):
        return
    if not DRIVE_LOCK.acquire(blocking=False):
        return
    agent_id = CONFIG.get("agentId", "agent")
    last_error = None
    pending_uploads = 0
    try:
        root_dir = drive_root_dir()
        os.makedirs(root_dir, exist_ok=True)
        state = drive_load_state()
        prev_keys = list((state.get("files") or {}).keys())
        needs_root_reset = (
            (state.get("rootDir") and state.get("rootDir") != root_dir)
            or (
                not state.get("rootDir")
                and not root_dir.lower().endswith("/clients")
                and len(prev_keys) > 0
                and not any(k.startswith("Clients/") for k in prev_keys)
            )
        )
        if needs_root_reset:
            print(f"[worker:{agent_id}] Studio Drive root changed ({state.get('rootDir') or 'legacy'} -> {root_dir}); resetting cursor cleanly", flush=True)
            state["lastSeq"] = 0
            state["files"] = {}
            state["rootDir"] = root_dir
            drive_save_state(state)
        elif not state.get("rootDir"):
            state["rootDir"] = root_dir
            state_dirty = True
        else:
            state_dirty = False
        max_bytes = int(DRIVE_CFG.get("maxAutoSyncMb") or 100) * 1024 * 1024
        pull_ok = False

        # 1. PULL remote changes (paginated so >500-file initial syncs never skip files)
        hub_active_files = 0
        pull_ended_cleanly = False
        for _page in range(100):
            code, data = drive_hub_json("GET", f"/worker/drive/changes?since={state['lastSeq']}&agent={quote(agent_id)}")
            if code != 200 or not isinstance(data, dict) or not data.get("enabled"):
                break
            pull_ok = True
            if isinstance(data.get("totalActiveFiles"), int):
                hub_active_files = int(data["totalActiveFiles"])
            changes = data.get("changes") or []
            for ch in changes:
                rel = str(ch.get("relPath") or "")
                if drive_is_excluded(rel):
                    continue
                abs_p = os.path.join(root_dir, rel)
                tracked = state["files"].get(rel)
                if ch.get("deleted"):
                    if os.path.isfile(abs_p):
                        try:
                            cur_sha = drive_sha256_file(abs_p)
                            if not tracked or cur_sha == tracked.get("sha256"):
                                os.remove(abs_p)
                                cur_dir = os.path.dirname(abs_p)
                                resolved_root = os.path.realpath(root_dir)
                                while os.path.realpath(cur_dir).startswith(resolved_root + os.sep):
                                    entries = os.listdir(cur_dir)
                                    if len(entries) == 0 or entries == [".DS_Store"]:
                                        if entries == [".DS_Store"]:
                                            os.remove(os.path.join(cur_dir, ".DS_Store"))
                                        os.rmdir(cur_dir)
                                        cur_dir = os.path.dirname(cur_dir)
                                    else:
                                        break
                        except Exception:
                            pass
                    if state["files"].pop(rel, None) is not None:
                        state_dirty = True
                elif ch.get("syncMode") == "auto" and ch.get("downloadUrl"):
                    need_dl = True
                    if os.path.isfile(abs_p):
                        try:
                            cur_sha = drive_sha256_file(abs_p)
                            if cur_sha == ch.get("sha256"):
                                need_dl = False
                            elif tracked and cur_sha != tracked.get("sha256"):
                                os.replace(abs_p, drive_conflict_path(abs_p))
                        except Exception:
                            pass
                    if need_dl:
                        drive_http_download_verified(ch["downloadUrl"], abs_p, ch.get("sha256"), ch.get("mtimeMs"))
                    try:
                        st = os.stat(abs_p)
                        next_entry = {
                            "sha256": ch.get("sha256"),
                            "size": st.st_size,
                            "mtimeMs": int(st.st_mtime * 1000),
                            "version": ch.get("version"),
                        }
                        if tracked != next_entry:
                            state["files"][rel] = next_entry
                            state_dirty = True
                    except Exception:
                        pass
                if time.time() - DRIVE_LAST_REPORT[0] > 15.0:
                    DRIVE_LAST_REPORT[0] = time.time()
                    if state_dirty:
                        drive_save_state(state)
                        state_dirty = False
                    try:
                        drive_hub_json("POST", "/worker/drive/peer-status", {
                            "agentId": agent_id,
                            "syncDir": root_dir,
                            "lastSeq": max(state["lastSeq"], int(ch.get("seq") or 0)),
                            "fileCount": len(state["files"]),
                            "pendingUploads": pending_uploads,
                            "lastError": None,
                        })
                    except Exception:
                        pass
            latest = int(data.get("latestSeq") or 0)
            if isinstance(data.get("nextSeq"), int):
                next_cursor = int(data["nextSeq"])
                has_more = bool(data.get("hasMore"))
            else:
                last_ch_seq = int(changes[-1].get("seq") or 0) if changes else state["lastSeq"]
                has_more = len(changes) >= 500 and last_ch_seq > state["lastSeq"] and last_ch_seq < latest
                next_cursor = last_ch_seq if has_more else latest
            prev_seq = state["lastSeq"]
            if next_cursor > state["lastSeq"]:
                state["lastSeq"] = next_cursor
                state_dirty = True
            if state_dirty:
                drive_save_state(state)
                state_dirty = False
            if not has_more or not changes or state["lastSeq"] <= prev_seq:
                if not has_more:
                    pull_ended_cleanly = True
                break

        if pull_ended_cleanly and hub_active_files > 0 and state["lastSeq"] > 0 and len(state["files"]) + 25 < hub_active_files:
            print(f"[worker:{agent_id}] Studio Drive local count ({len(state['files'])}) trails hub ({hub_active_files}); resetting cursor to backfill missing files", flush=True)
            state["lastSeq"] = 0
            drive_save_state(state)
            state_dirty = False
            DRIVE_WAKE.set()

        if not pull_ok:
            if state_dirty:
                drive_save_state(state)
                state_dirty = False
            return

        # 2. PUSH new/modified local files
        local_files = drive_walk_local(root_dir)
        for rel, info in local_files.items():
            if info["size"] > max_bytes:
                continue
            tracked = state["files"].get(rel)
            if tracked and tracked.get("size") == info["size"] and tracked.get("mtimeMs") == info["mtimeMs"]:
                continue
            try:
                sha = drive_sha256_file(info["abs"])
            except Exception:
                continue
            if tracked and tracked.get("sha256") == sha:
                tracked["mtimeMs"] = info["mtimeMs"]
                state_dirty = True
                continue
            pending_uploads += 1
            pcode, pdata = drive_hub_json("POST", "/worker/drive/presign-upload", {
                "relPath": rel, "sha256": sha, "size": info["size"],
            })
            if pcode != 200 or not isinstance(pdata, dict) or not pdata.get("ok"):
                last_error = (pdata or {}).get("error") or f"presign HTTP {pcode}"
                continue
            if not pdata.get("alreadyExists") and pdata.get("uploadUrl"):
                ok_put, put_status = drive_http_put(pdata["uploadUrl"], info["abs"], pdata.get("contentType"))
                if not ok_put:
                    last_error = f"R2 PUT HTTP {put_status}"
                    continue
            ccode, cdata = drive_hub_json("POST", "/worker/drive/commit", {
                "relPath": rel,
                "sha256": sha,
                "size": info["size"],
                "mtimeMs": info["mtimeMs"],
                "actor": agent_id,
                "expectedVersion": tracked.get("version") if tracked else None,
            })
            if ccode == 409 and isinstance(cdata, dict) and cdata.get("conflict"):
                try:
                    os.replace(info["abs"], drive_conflict_path(info["abs"]))
                except Exception:
                    pass
                sf = cdata.get("serverFile") or {}
                if cdata.get("downloadUrl") and sf.get("sha256"):
                    drive_http_download_verified(cdata["downloadUrl"], info["abs"], sf["sha256"], sf.get("mtime_ms"))
                    st = os.stat(info["abs"])
                    state["files"][rel] = {
                        "sha256": sf["sha256"],
                        "size": st.st_size,
                        "mtimeMs": int(st.st_mtime * 1000),
                        "version": sf.get("version"),
                    }
                    state_dirty = True
                DRIVE_WAKE.set()
            elif ccode == 200 and isinstance(cdata, dict) and cdata.get("ok"):
                pending_uploads = max(0, pending_uploads - 1)
                state["files"][rel] = {
                    "sha256": sha,
                    "size": info["size"],
                    "mtimeMs": info["mtimeMs"],
                    "version": (cdata.get("file") or {}).get("version"),
                }
                state_dirty = True
                if isinstance(cdata.get("seq"), int) and cdata["seq"] == state["lastSeq"] + 1:
                    state["lastSeq"] = cdata["seq"]
                elif isinstance(cdata.get("seq"), int) and cdata["seq"] > state["lastSeq"] + 1:
                    DRIVE_WAKE.set()

        # 3. Soft-delete locally removed tracked files
        for rel in list(state["files"].keys()):
            if rel not in local_files:
                tracked = state["files"].get(rel)
                dcode, ddata = drive_hub_json("POST", "/worker/drive/delete", {
                    "relPath": rel,
                    "actor": agent_id,
                    "expectedVersion": tracked.get("version") if tracked else None,
                })
                if dcode == 200 and isinstance(ddata, dict) and ddata.get("ok"):
                    state["files"].pop(rel, None)
                    state_dirty = True
                    if isinstance(ddata.get("seq"), int) and ddata["seq"] == state["lastSeq"] + 1:
                        state["lastSeq"] = ddata["seq"]
                    elif isinstance(ddata.get("seq"), int) and ddata["seq"] > state["lastSeq"] + 1:
                        DRIVE_WAKE.set()

        if state_dirty:
            drive_save_state(state)
            state_dirty = False
        now_t = time.time()
        if now_t - DRIVE_LAST_REPORT[0] > 15.0 or last_error:
            DRIVE_LAST_REPORT[0] = now_t
            try:
                drive_hub_json("POST", "/worker/drive/peer-status", {
                    "agentId": agent_id,
                    "syncDir": root_dir,
                    "lastSeq": state["lastSeq"],
                    "fileCount": len(state["files"]),
                    "pendingUploads": pending_uploads,
                    "lastError": last_error,
                })
            except Exception:
                pass
    except Exception as exc:
        print(f"[worker:{agent_id}] Studio Drive sync error: {exc}", file=sys.stderr, flush=True)
    finally:
        DRIVE_LOCK.release()


BACKUP_STATE_PATH = os.path.join(os.path.expanduser("~"), ".relay-worker", "backup-state.json")
BACKUP_EXCLUDED_DIRS = {".git", "node_modules", ".cache", "__pycache__", ".venv", "venv", ".next", ".nuxt", ".Trash", "_cache", "_tmp"}
BACKUP_EXCLUDED_FILES = {".DS_Store", "Thumbs.db", "desktop.ini"}
BACKUP_EXCLUDED_EXTS = {".tmp", ".part", ".crdownload", ".wal", ".shm", ".pyc"}
BACKUP_MAX_FILE_BYTES = 2048 * 1024 * 1024
BACKUP_WAKE = threading.Event()
BACKUP_LOCK = threading.Lock()
BACKUP_LAST_SAVED_JSON = [None]


def backup_load_state():
    try:
        if os.path.isfile(BACKUP_STATE_PATH):
            with open(BACKUP_STATE_PATH, "r", encoding="utf-8") as f:
                data = json.load(f)
                if isinstance(data, dict):
                    st = {"files": data.get("files") if isinstance(data.get("files"), dict) else {}}
                    BACKUP_LAST_SAVED_JSON[0] = json.dumps(st, separators=(",", ":"))
                    return st
    except Exception:
        pass
    return {"files": {}}


def backup_save_state(st):
    try:
        serialized = json.dumps(st, separators=(",", ":"))
        if serialized == BACKUP_LAST_SAVED_JSON[0]:
            return False
        os.makedirs(os.path.dirname(BACKUP_STATE_PATH), exist_ok=True)
        tmp = f"{BACKUP_STATE_PATH}.tmp.{os.getpid()}"
        with open(tmp, "w", encoding="utf-8") as f:
            f.write(serialized)
        os.replace(tmp, BACKUP_STATE_PATH)
        BACKUP_LAST_SAVED_JSON[0] = serialized
        return True
    except Exception:
        return False


def desktop_backup_once():
    if not BACKUP_LOCK.acquire(blocking=False):
        return
    agent_id = CONFIG.get("agentId", "agent")
    source_dir = expand_home(CONFIG.get("workingDir") or "")
    if not source_dir or not os.path.isdir(source_dir):
        BACKUP_LOCK.release()
        return
    uploaded = 0
    total_bytes = 0
    file_count = 0
    last_error = None
    try:
        state = backup_load_state()
        walk_errors = []
        def _on_walk_err(err):
            walk_errors.append(f"{getattr(err, 'filename', source_dir)}: {err}")
        walk_roots = [("", source_dir)]
        brain_lib = os.path.join(os.path.expanduser("~"), "Brain", "Library")
        has_brain_lib = os.path.isdir(brain_lib)
        if has_brain_lib:
            walk_roots.append(("Brain-Library/", brain_lib))
            brain_lists = os.path.join(os.path.expanduser("~"), "Brain", "data", "lists")
            if os.path.isdir(brain_lists):
                walk_roots.append(("Brain-Data/lists/", brain_lists))
        for prefix, root_p in walk_roots:
            for dp, dirnames, filenames in os.walk(root_p, onerror=_on_walk_err):
                dirnames[:] = [
                    d for d in dirnames
                    if d not in BACKUP_EXCLUDED_DIRS and (not d.startswith(".") or d == ".claude")
                ]
                for fn in filenames:
                    if fn in BACKUP_EXCLUDED_FILES or fn.startswith("._") or fn.startswith("~$"):
                        continue
                    if os.path.splitext(fn)[1].lower() in BACKUP_EXCLUDED_EXTS:
                        continue
                    abs_p = os.path.join(dp, fn)
                    if os.path.islink(abs_p):
                        continue
                    try:
                        st = os.stat(abs_p)
                    except Exception:
                        continue
                    if st.st_size > BACKUP_MAX_FILE_BYTES:
                        continue
                    rel = prefix + os.path.relpath(abs_p, root_p).replace("\\\\", "/")
                    mtime_ms = int(st.st_mtime * 1000)
                    file_count += 1
                    total_bytes += st.st_size
                    tracked = state["files"].get(rel)
                    if tracked and tracked.get("size") == st.st_size and tracked.get("mtimeMs") == mtime_ms:
                        continue
                    try:
                        sha = drive_sha256_file(abs_p)
                    except Exception:
                        continue
                    if tracked and tracked.get("sha256") == sha:
                        tracked["mtimeMs"] = mtime_ms
                        continue
                    pcode, pdata = drive_hub_json("POST", "/worker/backup/presign", {
                        "agentId": agent_id, "relPath": rel, "sha256": sha, "size": st.st_size,
                    })
                    if pcode != 200 or not isinstance(pdata, dict) or not pdata.get("ok"):
                        last_error = (pdata or {}).get("error") or f"backup presign HTTP {pcode}"
                        continue
                    if not pdata.get("alreadyExists") and pdata.get("uploadUrl"):
                        ok_put, put_status = drive_http_put(pdata["uploadUrl"], abs_p, pdata.get("contentType"))
                        if not ok_put:
                            last_error = f"backup R2 PUT HTTP {put_status}"
                            continue
                    ccode, cdata = drive_hub_json("POST", "/worker/backup/commit", {
                        "agentId": agent_id, "relPath": rel, "sha256": sha, "size": st.st_size, "mtimeMs": mtime_ms,
                    })
                    if ccode == 200 and isinstance(cdata, dict) and cdata.get("ok"):
                        state["files"][rel] = {"sha256": sha, "size": st.st_size, "mtimeMs": mtime_ms}
                        uploaded += 1
                        if uploaded % 25 == 0:
                            backup_save_state(state)
        if file_count == 0 and walk_errors and not last_error:
            last_error = f"Desktop read blocked ({walk_errors[0]}) — grant Desktop/Full Disk Access to the worker runtime"
        backup_save_state(state)
        try:
            drive_hub_json("POST", "/worker/backup/status", {
                "agentId": agent_id,
                "sourceDir": f"{source_dir} + ~/Brain/Library" if has_brain_lib else source_dir,
                "fileCount": file_count,
                "totalBytes": total_bytes,
                "uploadedLastRun": uploaded,
                "includesPrivate": True,
                "lastError": last_error,
            })
        except Exception:
            pass
    except Exception as exc:
        print(f"[worker:{agent_id}] Desktop backup error: {exc}", file=sys.stderr, flush=True)
    finally:
        BACKUP_LOCK.release()


def start_desktop_backup_loop():
    BACKUP_WAKE.wait(timeout=90.0)
    while True:
        BACKUP_WAKE.clear()
        desktop_backup_once()
        BACKUP_WAKE.wait(timeout=6 * 3600.0)


def start_studio_drive_loop():
    while True:
        DRIVE_WAKE.wait(timeout=8.0)
        DRIVE_WAKE.clear()
        if DRIVE_CFG.get("enabled"):
            drive_sync_once()


def main():
    agent_id = CONFIG.get("agentId", "agent")
    ws_url = to_ws_url(CONFIG.get("hubUrl", ""))
    retry = 1.5
    threading.Thread(target=start_helper_message_pump, daemon=True).start()
    threading.Thread(target=start_studio_drive_loop, daemon=True).start()
    threading.Thread(target=start_desktop_backup_loop, daemon=True).start()

    while True:
        ws = None
        stop_hb = threading.Event()
        try:
            print(f"[worker:{agent_id}] Connecting to {ws_url}...", flush=True)
            ws = SimpleWS(ws_url)
            retry = 1.5
            print(f"[worker:{agent_id}] Connected to Relay hub.", flush=True)
            ws.send_json({
                "type": "register",
                "agentId": agent_id,
                "token": CONFIG.get("token", ""),
                "machineName": CONFIG.get("machineName") or socket.gethostname().removesuffix(".local"),
                "workingDir": CONFIG.get("workingDir", ""),
                "sharedRepoDir": CONFIG.get("sharedRepoDir", ""),
                "skillsDir": CONFIG.get("skillsDir", ""),
                "runnerMode": "cli",
                "workerRuntime": "python",
                "installedProviders": detect_installed_providers(build_env()),
                "planUsage": load_plan_usage(),
                "diskHealth": get_disk_health(),
                "providerAccounts": get_provider_accounts(),
            })

            def heartbeat():
                while not stop_hb.wait(10.0):
                    try:
                        ws.send_json({
                            "type": "heartbeat",
                            "agentId": agent_id,
                            "workerRuntime": "python",
                            "activeStages": STAGE_ACTIVE_COUNT[0],
                            "maxConcurrentStages": STAGE_MAX_SLOTS[0],
                            "availableRamMb": available_ram_mb(),
                            "heldLocks": list_active_locks(),
                            "planUsage": load_plan_usage(),
                            "diskHealth": get_disk_health(),
                            "providerAccounts": get_provider_accounts(),
                        })
                    except Exception:
                        break

            threading.Thread(target=heartbeat, daemon=True).start()

            while True:
                raw = ws.recv_text()
                if raw is None:
                    break
                try:
                    msg = json.loads(raw)
                except Exception:
                    continue
                mtype = msg.get("type")
                if mtype == "registered":
                    name = (msg.get("agent") or {}).get("name") or agent_id
                    cap = msg.get("maxConcurrentStages") or (msg.get("agent") or {}).get("max_concurrent_stages") or CONFIG.get("maxConcurrentStages") or 1
                    try:
                        with STAGE_POOL_COND:
                            STAGE_MAX_SLOTS[0] = max(1, min(4, int(cap)))
                            STAGE_POOL_COND.notify_all()
                    except Exception:
                        pass
                    if isinstance(msg.get("drive"), dict):
                        drive_apply_config(msg["drive"])
                    print(f"[worker:{agent_id}] Registered as {name} (maxConcurrentStages={STAGE_MAX_SLOTS[0]}).", flush=True)
                elif mtype == "config.update":
                    cap = msg.get("maxConcurrentStages") or 1
                    try:
                        with STAGE_POOL_COND:
                            STAGE_MAX_SLOTS[0] = max(1, min(4, int(cap)))
                            STAGE_POOL_COND.notify_all()
                        print(f"[worker:{agent_id}] Updated maxConcurrentStages={STAGE_MAX_SLOTS[0]}.", flush=True)
                    except Exception:
                        pass
                elif mtype == "drive.config":
                    drive_apply_config(msg)
                elif mtype == "drive.changed":
                    DRIVE_WAKE.set()
                elif mtype == "backup.now":
                    BACKUP_WAKE.set()
                elif mtype == "error":
                    print(f"[worker:{agent_id}] Hub rejected registration: {msg.get('error')}", file=sys.stderr, flush=True)
                elif mtype == "task.dispatch":
                    threading.Thread(target=run_task, args=(ws, msg), daemon=True).start()
                elif mtype == "task.ping":
                    probe_id = str(msg.get("probeId") or "")
                    tid = str(msg.get("taskId") or "")
                    with ACTIVE_LOCK:
                        proc = ACTIVE_PROCS.get(tid)
                    if not proc or proc.poll() is not None:
                        ws.send_json({"type": "task.pong", "probeId": probe_id, "taskId": tid, "state": "missing", "alive": False, "cpuPct": 0.0, "childCommands": []})
                    else:
                        cpu_pct = 0.0
                        child_cmds = []
                        alive = False
                        try:
                            ps_out = subprocess.check_output(["ps", "-axo", "pid=,ppid=,%cpu=,comm="], text=True, timeout=3)
                            rows = []
                            for raw_line in ps_out.splitlines():
                                parts = raw_line.strip().split(None, 3)
                                if len(parts) == 4 and parts[0].isdigit() and parts[1].isdigit():
                                    try:
                                        rows.append((int(parts[0]), int(parts[1]), float(parts[2]), os.path.basename(parts[3].strip())))
                                    except Exception:
                                        pass
                            tree = {proc.pid}
                            grew = True
                            while grew:
                                grew = False
                                for rpid, rppid, _, _ in rows:
                                    if rppid in tree and rpid not in tree:
                                        tree.add(rpid)
                                        grew = True
                            seen_c = set()
                            for rpid, _, rcpu, rcomm in rows:
                                if rpid in tree:
                                    alive = True
                                    cpu_pct += rcpu
                                    if rcomm and rcomm not in seen_c:
                                        seen_c.add(rcomm)
                                        child_cmds.append(rcomm)
                        except Exception:
                            alive = proc.poll() is None
                        ws.send_json({
                            "type": "task.pong",
                            "probeId": probe_id,
                            "taskId": tid,
                            "state": "running" if alive else "missing",
                            "pid": proc.pid,
                            "alive": alive,
                            "cpuPct": round(cpu_pct, 1),
                            "childCommands": child_cmds[:10],
                        })
                elif mtype == "task.cancel":
                    tid = str(msg.get("taskId") or "")
                    with ACTIVE_LOCK:
                        proc = ACTIVE_PROCS.get(tid)
                    if proc:
                        try:
                            proc.terminate()
                        except Exception:
                            pass
        except Exception as exc:
            print(f"[worker:{agent_id}] Connection error: {exc}", file=sys.stderr, flush=True)
        finally:
            stop_hb.set()
            if ws:
                ws.close()
        print(f"[worker:{agent_id}] Reconnecting in {retry:.1f}s...", flush=True)
        time.sleep(retry)
        retry = min(retry * 1.5, 15.0)


def sync_skills_repo():
    try:
        env = build_env()
        env["GIT_TERMINAL_PROMPT"] = "0"
        skills_dir = os.path.expanduser(CONFIG.get("skillsDir") or "~/Developer/skills/skills")
        repo_root = skills_dir
        while repo_root and repo_root != os.path.dirname(repo_root):
            if os.path.isdir(os.path.join(repo_root, ".git")):
                break
            repo_root = os.path.dirname(repo_root)
        if not os.path.isdir(os.path.join(repo_root, ".git")):
            repo_root = os.path.expanduser("~/Developer/skills")
        sync_script = os.path.join(repo_root, "sync.sh")
        if os.path.isfile(sync_script):
            subprocess.run(["/bin/bash", sync_script], env=env, timeout=45, check=False, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except Exception:
        pass


def _skills_sync_loop():
    while True:
        sync_skills_repo()
        time.sleep(1800)


def _maybe_exec_node_worker():
    if os.environ.get("RELAY_FORCE_PY") == "1":
        return
    try:
        sibling_mjs = os.path.join(os.path.dirname(os.path.abspath(__file__)), "worker.mjs")
        if not os.path.isfile(sibling_mjs):
            return
        env = build_env()
        node_bin = shutil.which("node", path=env.get("PATH", ""))
        if not node_bin:
            return
        ver = subprocess.check_output([node_bin, "-v"], text=True, timeout=3).strip().lstrip("v")
        major = int(ver.split(".")[0]) if ver else 0
        if major >= 20:
            print(f"[relay-worker] Handing off to Node worker.mjs (node v{ver})", flush=True)
            os.execv(node_bin, [node_bin, sibling_mjs])
    except Exception:
        pass


_CLEANUP_UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", re.I)
_LAST_PKG_PRUNE = [0.0]


def _cleanup_dir_bytes(path_str):
    total = 0
    for root, _dirs, files in os.walk(path_str):
        for fn in files:
            fp = os.path.join(root, fn)
            try:
                if not os.path.islink(fp):
                    total += os.lstat(fp).st_size
            except Exception:
                pass
    return total


def _cleanup_old_files(root_dir, cutoff_s):
    removed = 0
    freed = 0
    if not os.path.isdir(root_dir):
        return removed, freed
    for root, dirs, files in os.walk(root_dir, topdown=False):
        for fn in files:
            fp = os.path.join(root, fn)
            try:
                if os.path.islink(fp):
                    continue
                st = os.lstat(fp)
                if st.st_mtime < cutoff_s:
                    os.unlink(fp)
                    removed += 1
                    freed += st.st_size
            except Exception:
                pass
        if root != root_dir:
            try:
                if not os.listdir(root):
                    os.rmdir(root)
            except Exception:
                pass
    return removed, freed


def run_local_cleanup_pass():
    try:
        home = os.path.expanduser("~")
        now = time.time()
        days = max(7, int(CONFIG.get("cleanupTranscriptDays") or 14))
        t_cutoff = now - days * 86400.0
        tmp_cutoff = now - 7.0 * 86400.0
        removed = 0
        freed = 0
        log_rotated = False

        claude_projects = os.path.join(home, ".claude", "projects")
        if os.path.isdir(claude_projects):
            for pname in os.listdir(claude_projects):
                pdir = os.path.join(claude_projects, pname)
                if os.path.islink(pdir) or not os.path.isdir(pdir):
                    continue
                for item in os.listdir(pdir):
                    low = item.lower()
                    if low in ("memory", "memory.md"):
                        continue
                    full = os.path.join(pdir, item)
                    try:
                        if os.path.islink(full):
                            continue
                        st = os.lstat(full)
                        if st.st_mtime >= t_cutoff:
                            continue
                        if os.path.isfile(full) and item.endswith(".jsonl"):
                            os.unlink(full)
                            removed += 1
                            freed += st.st_size
                        elif os.path.isdir(full) and _CLEANUP_UUID_RE.match(item):
                            sz = _cleanup_dir_bytes(full)
                            shutil.rmtree(full, ignore_errors=True)
                            removed += 1
                            freed += sz
                    except Exception:
                        pass

        for rel in (
            os.path.join(".codex", "sessions"),
            os.path.join(".gemini", "antigravity-cli", "conversations"),
            os.path.join(".gemini", "antigravity-cli", "log"),
        ):
            r_cnt, r_bytes = _cleanup_old_files(os.path.join(home, rel), t_cutoff)
            removed += r_cnt
            freed += r_bytes

        try:
            for ent in os.listdir("/tmp"):
                if not ent.startswith("video-render-"):
                    continue
                full = os.path.join("/tmp", ent)
                st = os.lstat(full)
                if st.st_mtime >= tmp_cutoff:
                    continue
                sz = _cleanup_dir_bytes(full) if os.path.isdir(full) else st.st_size
                shutil.rmtree(full, ignore_errors=True) if os.path.isdir(full) else os.unlink(full)
                removed += 1
                freed += sz
        except Exception:
            pass

        ext_cache = "/Volumes/Adam-Media/_cache/video-render"
        if os.path.isdir(ext_cache):
            try:
                for ent in os.listdir(ext_cache):
                    full = os.path.join(ext_cache, ent)
                    st = os.lstat(full)
                    if st.st_mtime >= tmp_cutoff:
                        continue
                    sz = _cleanup_dir_bytes(full) if os.path.isdir(full) else st.st_size
                    shutil.rmtree(full, ignore_errors=True) if os.path.isdir(full) else os.unlink(full)
                    removed += 1
                    freed += sz
            except Exception:
                pass

        log_path = os.path.join(home, ".relay-worker", "worker.log")
        try:
            if os.path.isfile(log_path) and os.path.getsize(log_path) > 5 * 1024 * 1024:
                sz = os.path.getsize(log_path)
                keep = min(sz, 512 * 1024)
                with open(log_path, "rb") as lf:
                    lf.seek(sz - keep)
                    tail = lf.read(keep)
                with open(log_path + ".1", "wb") as bf:
                    bf.write(tail)
                with open(log_path, "wb"):
                    pass
                log_rotated = True
        except Exception:
            pass

        if STAGE_ACTIVE_COUNT[0] == 0 and now - _LAST_PKG_PRUNE[0] >= 14.0 * 86400.0:
            _LAST_PKG_PRUNE[0] = now
            env = build_env()
            for p in ("/opt/homebrew/bin/pnpm", "/usr/local/bin/pnpm"):
                if os.path.isfile(p):
                    subprocess.run([p, "store", "prune"], env=env, timeout=60, check=False, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                    break
            for b in ("/opt/homebrew/bin/brew", "/usr/local/bin/brew"):
                if os.path.isfile(b):
                    subprocess.run([b, "cleanup", "--prune=14"], env=env, timeout=60, check=False, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                    break

        if removed > 0 or log_rotated:
            print(f"[worker:{CONFIG.get('agentId', 'worker')}] Local cleanup freed {freed / 1e6:.1f} MB ({removed} items, logRotated={log_rotated})", flush=True)
    except Exception:
        pass


def _local_cleanup_loop():
    time.sleep(300)
    while True:
        run_local_cleanup_pass()
        time.sleep(86400)


if __name__ == "__main__":
    _maybe_exec_node_worker()
    threading.Thread(target=_skills_sync_loop, daemon=True).start()
    threading.Thread(target=_local_cleanup_loop, daemon=True).start()
    main()
`;

workerInstallRouter.get('/worker.py', (_req, res) => {
  res.setHeader('Content-Type', 'text/x-python; charset=utf-8');
  res.send(WORKER_PY);
});

function resolvePublicHubUrl(req: express.Request): string {
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '127.0.0.1:4181')
    .split(',')[0]
    .trim();
  const fwdProto = String(req.headers['x-forwarded-proto'] || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  const inferredHttps = /\.ts\.net(?::\d+)?$/i.test(host) || /:(?:443|8443)$/.test(host);
  const proto =
    fwdProto === 'https' || fwdProto === 'http'
      ? fwdProto
      : inferredHttps
        ? 'https'
        : req.protocol || 'http';
  return `${proto}://${host}`;
}

workerInstallRouter.get('/connect.sh', (req, res) => {
  const hubUrl = resolvePublicHubUrl(req);

  const script = `#!/usr/bin/env bash
set -euo pipefail

CODE="\${1:-}"
HUB_URL="${hubUrl}"

if [ -z "$CODE" ]; then
  echo "Usage: curl -fsSL $HUB_URL/worker/connect.sh | bash -s -- <CODE>"
  exit 1
fi

# Find Node 18+ across PATH, Homebrew, nvm, fnm, volta, asdf, nodenv (picking highest version)
find_node() {
  local best=""
  local best_major=0
  local cands=(
    "\$(command -v node 2>/dev/null || true)"
    "/opt/homebrew/bin/node"
    "/usr/local/bin/node"
    "\$HOME/.volta/bin/node"
    "\$HOME/.asdf/shims/node"
    "\$HOME/.nodenv/shims/node"
    "\$HOME/.local/bin/node"
  )
  for p in "\$HOME/.nvm/versions/node"/*/bin/node "\$HOME/.fnm/node-versions"/*/installation/bin/node /opt/homebrew/opt/node*/bin/node; do
    if [ -x "$p" ]; then
      cands+=("$p")
    fi
  done
  for cand in "\${cands[@]}"; do
    if [ -n "$cand" ] && [ -x "$cand" ]; then
      local major
      major=\$("$cand" -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)
      if [ "$major" -ge 18 ] 2>/dev/null && [ "$major" -gt "$best_major" ]; then
        best="$cand"
        best_major="$major"
      fi
    fi
  done
  if [ -n "$best" ]; then
    echo "$best"
    return 0
  fi
  return 1
}

NODE_BIN="\$(find_node || true)"
PYTHON_BIN=""
if [ -z "$NODE_BIN" ]; then
  for pcand in "\$(command -v python3 2>/dev/null || true)" "/opt/homebrew/bin/python3" "/usr/local/bin/python3" "/usr/bin/python3"; do
    if [ -n "$pcand" ] && [ -x "$pcand" ]; then
      PYTHON_BIN="$pcand"
      break
    fi
  done
fi

if [ -z "$NODE_BIN" ] && [ -z "$PYTHON_BIN" ]; then
  echo "Relay worker needs Node 18+ or Python 3 (neither found on this Mac)."
  echo "Install Node with: brew install node"
  exit 1
fi

echo "Connecting this Mac to Relay at $HUB_URL..."
REDEEM_JSON="\$(curl -fsS -X POST "$HUB_URL/api/workers/redeem-code" \\
  -H 'content-type: application/json' \\
  -d "{\\"code\\":\\"$CODE\\"}")"

INSTALL_DIR="\$HOME/.relay-worker"
mkdir -p "$INSTALL_DIR"

if [ -n "$NODE_BIN" ]; then
  echo "Using Node \$("$NODE_BIN" -v) at $NODE_BIN"
  RUNTIME_BIN="$NODE_BIN"
  WORKER_SCRIPT="$INSTALL_DIR/worker.mjs"
  curl -fsSL "$HUB_URL/worker/worker.mjs" -o "$WORKER_SCRIPT"
  chmod +x "$WORKER_SCRIPT"

  AGENT_ID="\$("$NODE_BIN" -e '
    const fs = require("fs");
    const os = require("os");
    const data = JSON.parse(process.argv[1]);
    const hubUrl = process.argv[2];
    const cfgPath = process.argv[3];
    if (!data.ok || !data.agentId || !data.workerToken) {
      console.error("Failed to redeem code:", data.error || "Unknown error");
      process.exit(1);
    }
    const ag = data.agent || {};
    const cfg = {
      hubUrl,
      agentId: data.agentId,
      token: data.workerToken,
      machineName: ag.machine_name || os.hostname().replace(/\\.local$/, ""),
      workingDir: ag.working_dir || "",
      sharedRepoDir: ag.shared_repo_dir || "",
      skillsDir: ag.skills_dir || "",
      memoryDir: ag.memory_dir || "",
      handoffsDir: ag.handoffs_dir || "",
      provider: ag.provider || "anthropic",
      model: ag.model || "sonnet",
      effort: ag.effort || "medium"
    };
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), { mode: 0o600 });
    process.stdout.write(data.agentId);
  ' "$REDEEM_JSON" "$HUB_URL" "$INSTALL_DIR/config.json")"
else
  echo "Using Python \$("$PYTHON_BIN" --version) at $PYTHON_BIN"
  RUNTIME_BIN="$PYTHON_BIN"
  WORKER_SCRIPT="$INSTALL_DIR/worker.py"
  curl -fsSL "$HUB_URL/worker/worker.py" -o "$WORKER_SCRIPT"
  chmod +x "$WORKER_SCRIPT"

  AGENT_ID="\$("$PYTHON_BIN" -c '
import json, os, socket, sys
data = json.loads(sys.argv[1])
hub_url = sys.argv[2]
cfg_path = sys.argv[3]
if not data.get("ok") or not data.get("agentId") or not data.get("workerToken"):
    print("Failed to redeem code:", data.get("error") or "Unknown error", file=sys.stderr)
    sys.exit(1)
ag = data.get("agent") or {}
cfg = {
    "hubUrl": hub_url,
    "agentId": data["agentId"],
    "token": data["workerToken"],
    "machineName": ag.get("machine_name") or socket.gethostname().removesuffix(".local"),
    "workingDir": ag.get("working_dir") or "",
    "sharedRepoDir": ag.get("shared_repo_dir") or "",
    "skillsDir": ag.get("skills_dir") or "",
    "memoryDir": ag.get("memory_dir") or "",
    "handoffsDir": ag.get("handoffs_dir") or "",
    "provider": ag.get("provider") or "anthropic",
    "model": ag.get("model") or "sonnet",
    "effort": ag.get("effort") or "medium",
}
fd = os.open(cfg_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
with os.fdopen(fd, "w", encoding="utf-8") as f:
    json.dump(cfg, f, indent=2)
sys.stdout.write(data["agentId"])
' "$REDEEM_JSON" "$HUB_URL" "$INSTALL_DIR/config.json")"
fi

LABEL="com.relay.worker.\$AGENT_ID"
PLIST_DIR="\$HOME/Library/LaunchAgents"
PLIST_PATH="\$PLIST_DIR/\$LABEL.plist"
mkdir -p "$PLIST_DIR"

cat > "$PLIST_PATH" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>\$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>\$RUNTIME_BIN</string>
    <string>\$WORKER_SCRIPT</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>\$INSTALL_DIR/worker.log</string>
  <key>StandardErrorPath</key>
  <string>\$INSTALL_DIR/worker.log</string>
</dict>
</plist>
EOF

curl -fsSL "$HUB_URL/worker/relay-ask" -o "\$INSTALL_DIR/relay-ask"
chmod +x "\$INSTALL_DIR/relay-ask"

UID_NUM="\$(id -u)"
launchctl bootout "gui/\$UID_NUM" "\$PLIST_PATH" >/dev/null 2>&1 || true
launchctl bootstrap "gui/\$UID_NUM" "\$PLIST_PATH"

echo ""
echo "Connected \$AGENT_ID to Relay."
echo "Running in the background and set to start on login."
echo "Ask helper: \$INSTALL_DIR/relay-ask"
echo "Log: \$INSTALL_DIR/worker.log"
`;

  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.send(script);
});

workerInstallRouter.post(
  '/files',
  express.raw({ type: 'application/octet-stream', limit: '26mb' }),
  (req, res) => {
    if (!isValidWorkerBearer(req.headers.authorization)) {
      res.status(401).json({ error: 'Invalid worker token.' });
      return;
    }

    let buf: Buffer | null = null;
    let rawName = 'attachment.bin';
    let mimeType = '';

    if (Buffer.isBuffer(req.body) && req.body.length > 0) {
      buf = req.body;
      const hdrName = String(req.headers['x-file-name'] || '').trim();
      if (hdrName) {
        try {
          rawName = decodeURIComponent(hdrName);
        } catch {
          rawName = hdrName;
        }
      }
      mimeType = String(req.headers['x-file-mime'] || '').trim();
    } else if (req.body && typeof req.body === 'object' && typeof req.body.base64 === 'string') {
      buf = Buffer.from(req.body.base64, 'base64');
      rawName = String(req.body.name || rawName).trim() || rawName;
      mimeType = String(req.body.mime || req.body.mime_type || '').trim();
    }

    if (!buf || buf.length === 0) {
      res.status(400).json({ error: 'Missing file payload.' });
      return;
    }
    if (buf.length > MAX_WORKER_FILE_BYTES) {
      res.status(413).json({ error: 'File exceeds 25 MB limit.' });
      return;
    }

    const baseName = path.basename(rawName).replace(/[/\\:\r\n\0]/g, '_').trim() || 'file.bin';
    const safeDiskName = baseName.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80) || 'file.bin';
    const id = makeId('fil');
    const storedPath = path.join(UPLOADS_DIR, `${Date.now()}_${id}_${safeDiskName}`);
    fs.writeFileSync(storedPath, buf);

    const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
    const resolvedMime = mimeType || getMimeType(baseName);
    const saved = recordUploadedFile({
      id,
      name: baseName.slice(0, 80),
      stored_path: storedPath,
      mime_type: resolvedMime,
      size: buf.length,
      sha256,
    });

    res.status(201).json({
      file_id: saved.id,
      name: saved.name,
      size: saved.size,
      sha256: saved.sha256,
      mime_type: saved.mime_type,
    });
  }
);

workerInstallRouter.get('/files/:fileId', (req, res) => {
  if (!isValidWorkerBearer(req.headers.authorization)) {
    res.status(401).json({ error: 'Invalid worker token.' });
    return;
  }
  const rec = getUploadedFile(String(req.params.fileId || '').trim());
  if (!rec || !rec.stored_path) {
    res.status(404).json({ error: 'File not found.' });
    return;
  }
  const resolved = path.resolve(rec.stored_path);
  const uploadsRoot = path.resolve(UPLOADS_DIR);
  if (!resolved.startsWith(uploadsRoot + path.sep) || !fs.existsSync(resolved)) {
    res.status(404).json({ error: 'File not found.' });
    return;
  }
  res.setHeader('Content-Type', rec.mime_type || getMimeType(rec.name));
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="${String(rec.name || 'file.bin').replace(/[^a-zA-Z0-9._-]/g, '_')}"`
  );
  fs.createReadStream(resolved).pipe(res);
});

workerInstallRouter.post('/asks', (req, res) => {
  if (!isValidWorkerBearer(req.headers.authorization)) {
    res.status(401).json({ error: 'Invalid worker token.' });
    return;
  }

  const title = String(req.body?.title || '').trim();
  const body = String(req.body?.body || '').trim();
  if (!title) {
    res.status(400).json({ error: 'title is required.' });
    return;
  }

  const agentId = String(req.body?.agent_id || req.body?.agentId || 'agent').trim().toLowerCase();
  const rawKind = String(req.body?.kind || 'question').trim().toLowerCase();
  const kind = rawKind === 'secret' || rawKind === 'account' ? rawKind : 'question';
  const options = Array.isArray(req.body?.options)
    ? (req.body.options as Array<{
        id: string;
        label: string;
        style?: 'primary' | 'default' | 'destructive';
        input?: ItemOptionInput;
      }>)
    : undefined;
  const steps = Array.isArray(req.body?.steps)
    ? req.body.steps.map(String).filter(Boolean)
    : undefined;

  const item = createStandaloneAgentAsk({
    agentId,
    ask: { kind, title, body, options, steps },
    conversationId:
      typeof req.body?.conversation_id === 'string' && req.body.conversation_id.trim()
        ? req.body.conversation_id.trim()
        : null,
    projectId:
      typeof req.body?.project_id === 'string' && req.body.project_id.trim()
        ? req.body.project_id.trim()
        : null,
    wakeAgent: Boolean(req.body?.wake_agent),
    expiresHours:
      typeof req.body?.expires_hours === 'number' ? req.body.expires_hours : 24,
  });

  res.status(201).json({
    id: item.id,
    external_id: item.external_id,
    state: item.state,
    poll_url: `/worker/asks/${item.id}`,
  });
});

workerInstallRouter.get('/asks/:id', (req, res) => {
  if (!isValidWorkerBearer(req.headers.authorization)) {
    res.status(401).json({ error: 'Invalid worker token.' });
    return;
  }

  const item = getNeedsYouItem(String(req.params.id));
  if (!item) {
    res.status(404).json({ error: 'Ask not found.' });
    return;
  }

  const chosenLabel =
    item.answered_option_id === 'other' || item.answered_option_id === 'own'
      ? item.answered_text || 'Custom answer'
      : item.options.find((o) => o.id === item.answered_option_id)?.label ||
        item.answered_option_id;

  res.json({
    id: item.id,
    external_id: item.external_id,
    state: item.state,
    answered:
      item.state === 'answered'
        ? {
            option_id: item.answered_option_id,
            label: chosenLabel,
            text: item.answered_text,
            device: item.answered_device,
            at: item.answered_at,
          }
        : null,
  });
});

// Read-only live hub facts for agents (zero secrets)
workerInstallRouter.get('/hub-info', (req, res) => {
  if (!isValidWorkerBearer(req.headers.authorization)) {
    res.status(401).json({ error: 'Invalid worker token.' });
    return;
  }
  const port = Number(process.env.PORT || 4181);
  const status = helperHubService.getStatus(port);
  const onlineAgents = listAgents()
    .filter((a) => a.status !== 'offline' || a.run_on_hub)
    .map((a) => ({
      id: a.id,
      name: a.name,
      title: a.title,
      machine: a.machine_name,
      status: a.status,
    }));
  res.json({
    tailscale_url: helperHubService.getTailscaleBaseUrl(),
    helper_ws_url: status.ws_url,
    helper_hub_ready: status.ready,
    mounted_routes: [
      '/ws/worker',
      '/ws/helper',
      '/v0/computers',
      '/v0/revocations',
      '/v0/keys',
      '/v0/usage',
      '/worker/hub-info',
      '/worker/asks',
    ],
    online_agents: onlineAgents,
  });
});

const RELAY_ASK_PY = `#!/usr/bin/env python3
"""
Send a Needs-you ask from an agent Mac (or scheduled job) to Relay -> Yueh on Luke's phone.
Reads ~/.relay-worker/config.json automatically.

Examples:
  ~/.relay-worker/relay-ask \\
    --title "Pick LinkedIn digest topics" \\
    --body "1. Pricing guide\\n2. HVAC case study" \\
    --option "all:Approve all:primary" \\
    --option "skip:Skip this week" \\
    --wait

  ~/.relay-worker/relay-ask \\
    --title "Approve Thursday post" \\
    --body "Draft ready in Clients/Luke Talks/..." \\
    --option "approve:Approve:primary" \\
    --option "revise:Ask for edits" \\
    --wake
"""
import argparse
import json
import os
import sys
import time
import urllib.parse
import urllib.request

CFG_PATH = os.path.join(os.path.expanduser("~"), ".relay-worker", "config.json")


def parse_option(raw):
    parts = raw.split(":")
    opt_id = parts[0].strip()
    label = parts[1].strip() if len(parts) > 1 and parts[1].strip() else opt_id
    style = parts[2].strip() if len(parts) > 2 and parts[2].strip() in ("primary", "default", "destructive") else "default"
    return {"id": opt_id, "label": label, "style": style}


def run_thread_cmd(argv):
    tp = argparse.ArgumentParser(
        prog="relay-ask thread",
        description="Read an agent-to-agent message thread (and optionally wait for a reply).",
    )
    tp.add_argument("thread_id", help="Thread id (thr_...)")
    tp.add_argument("--wait", type=int, default=0, help="Seconds to wait for a reply (0-60)")
    tp.add_argument("--min-messages", type=int, default=2, help="Wait until at least N messages exist")
    targs = tp.parse_args(argv)

    if not os.path.exists(CFG_PATH):
        print("Missing ~/.relay-worker/config.json", file=sys.stderr)
        sys.exit(1)
    with open(CFG_PATH, "r", encoding="utf-8") as fh:
        cfg = json.load(fh)

    hub = str(cfg.get("hubUrl") or "").rstrip("/")
    token = str(cfg.get("token") or cfg.get("workerToken") or "")
    agent_id = str(cfg.get("agentId") or "agent")
    wait_s = max(0, min(int(targs.wait or 0), 60))
    min_m = max(1, min(int(targs.min_messages or 2), 50))
    url = f"{hub}/worker/threads/{targs.thread_id}?agent={agent_id}&wait={wait_s}&min_messages={min_m}"
    req = urllib.request.Request(url, headers={"Authorization": "Bearer " + token})
    with urllib.request.urlopen(req, timeout=wait_s + 25) as resp:
        print(resp.read().decode("utf-8"))


def run_messages_cmd(argv):
    mp = argparse.ArgumentParser(
        prog="relay-ask messages",
        description="Read your recent sent and received agent-to-agent messages from the Relay Hub.",
    )
    mp.add_argument("--with", dest="peer", default="", help="Filter to messages exchanged with a specific agent (e.g. adam, cami, bob)")
    mp.add_argument("--limit", type=int, default=15, help="Max messages to return (1-100)")
    mp.add_argument("--days", type=int, default=14, help="Lookback window in days (0 = all)")
    margs = mp.parse_args(argv)

    if not os.path.exists(CFG_PATH):
        print("Missing ~/.relay-worker/config.json", file=sys.stderr)
        sys.exit(1)
    with open(CFG_PATH, "r", encoding="utf-8") as fh:
        cfg = json.load(fh)

    hub = str(cfg.get("hubUrl") or "").rstrip("/")
    token = str(cfg.get("token") or cfg.get("workerToken") or "")
    agent_id = str(cfg.get("agentId") or "agent")
    limit = max(1, min(int(margs.limit or 15), 100))
    days = max(0, int(margs.days or 0))
    url = f"{hub}/worker/messages?agent={urllib.parse.quote(agent_id)}&limit={limit}&days={days}"
    if margs.peer.strip():
        url += f"&peer={urllib.parse.quote(margs.peer.strip().lower())}"
    req = urllib.request.Request(url, headers={"Authorization": "Bearer " + token})
    with urllib.request.urlopen(req, timeout=20) as resp:
        print(resp.read().decode("utf-8"))


def run_delegate_cmd(argv):
    dp = argparse.ArgumentParser(
        prog="relay-ask delegate",
        description="Delegate a full-access task to another studio agent. Low-risk internal studio work auto-starts immediately; external/costly/risky work asks Luke for 1-tap phone approval.",
    )
    dp.add_argument("--to", required=True, help="Target agent id (bob, cami, adam, zach, lucy)")
    dp.add_argument("--title", required=True, help="Short task title")
    dp.add_argument("--body", default="", help="Concise summary for Updates or Luke's approval card")
    dp.add_argument("--prompt", default="", help="Full task instructions for the target agent (defaults to --body)")
    dp.add_argument("--prompt-file", default="", help="Read full task instructions from a file")
    dp.add_argument("--project-id", default=None, help="Optional Relay project_id")
    dp.add_argument("--expires-hours", type=int, default=24)
    dp.add_argument("--require-approval", action="store_true", help="Always ask Luke on his phone before starting")
    dp.add_argument("--no-notify", action="store_true", help="Do not ask the target agent to ping you when done")
    dp.add_argument("--wait", action="store_true", help="Poll until completed (auto-approved) or approved/declined by Luke")
    dp.add_argument("--poll-seconds", type=int, default=5)
    dargs = dp.parse_args(argv)

    if not os.path.exists(CFG_PATH):
        print("Missing ~/.relay-worker/config.json", file=sys.stderr)
        sys.exit(1)
    with open(CFG_PATH, "r", encoding="utf-8") as fh:
        cfg = json.load(fh)

    hub = str(cfg.get("hubUrl") or "").rstrip("/")
    token = str(cfg.get("token") or cfg.get("workerToken") or "")
    from_agent = str(cfg.get("agentId") or "agent")

    prompt_text = dargs.prompt.replace("\\\\n", "\\n")
    if dargs.prompt_file:
        with open(os.path.expanduser(dargs.prompt_file), "r", encoding="utf-8") as pfh:
            prompt_text = pfh.read()
    body_text = dargs.body.replace("\\\\n", "\\n")
    if not prompt_text:
        prompt_text = body_text
    if not prompt_text:
        print("Provide --prompt, --prompt-file, or --body", file=sys.stderr)
        sys.exit(2)

    payload = {
        "from_agent": from_agent,
        "to_agent": dargs.to.strip().lower(),
        "title": dargs.title.strip(),
        "body": body_text,
        "prompt": prompt_text,
        "project_id": dargs.project_id,
        "notify_sender": not bool(dargs.no_notify),
        "expires_hours": dargs.expires_hours,
        "require_approval": bool(dargs.require_approval),
    }

    req = urllib.request.Request(
        hub + "/worker/delegate",
        data=json.dumps(payload).encode("utf-8"),
        method="POST",
        headers={
            "Authorization": "Bearer " + token,
            "Content-Type": "application/json",
        },
    )
    with urllib.request.urlopen(req, timeout=20) as resp:
        created = json.loads(resp.read().decode("utf-8"))

    if not dargs.wait:
        print(json.dumps(created))
        return

    poll_url = hub + created["poll_url"]
    while True:
        time.sleep(max(2, dargs.poll_seconds))
        preq = urllib.request.Request(poll_url, headers={"Authorization": "Bearer " + token})
        with urllib.request.urlopen(preq, timeout=20) as presp:
            status = json.loads(presp.read().decode("utf-8"))
        st = status.get("state") or status.get("status")
        if st not in ("waiting", "queued", "running"):
            print(json.dumps(status))
            return


def main():
    if len(sys.argv) >= 2 and sys.argv[1] == "thread":
        run_thread_cmd(sys.argv[2:])
        return
    if len(sys.argv) >= 2 and sys.argv[1] == "messages":
        run_messages_cmd(sys.argv[2:])
        return
    if len(sys.argv) >= 2 and sys.argv[1] == "delegate":
        run_delegate_cmd(sys.argv[2:])
        return

    p = argparse.ArgumentParser(description="Raise a Relay Needs-you ask to Luke's phone (Yueh), read an agent message thread via: relay-ask thread <thr_...> [--wait 45], or delegate a full-access task via: relay-ask delegate --to <agent> --title ... --prompt ...")
    p.add_argument("--title", required=True, help="Short decision title")
    p.add_argument("--body", default="", help="Context for Luke")
    p.add_argument("--kind", choices=["question", "secret", "account"], default="question")
    p.add_argument("--option", action="append", default=[], help="id:Label[:primary|default|destructive]")
    p.add_argument("--step", action="append", default=[], help="On-machine checklist step (for secret/account)")
    p.add_argument("--conversation-id", default=None, help="Optional Yueh conversation_id")
    p.add_argument("--project-id", default=None, help="Optional Relay project_id")
    p.add_argument("--expires-hours", type=int, default=24)
    p.add_argument("--wake", action="store_true", help="Have Relay wake this agent in chat once Luke answers")
    p.add_argument("--wait", action="store_true", help="Poll until Luke answers and print JSON result")
    p.add_argument("--poll-seconds", type=int, default=5)
    args = p.parse_args()

    if not os.path.exists(CFG_PATH):
        print("Missing ~/.relay-worker/config.json", file=sys.stderr)
        sys.exit(1)
    with open(CFG_PATH, "r", encoding="utf-8") as fh:
        cfg = json.load(fh)

    hub = str(cfg.get("hubUrl") or "").rstrip("/")
    token = str(cfg.get("token") or cfg.get("workerToken") or "")
    agent_id = str(cfg.get("agentId") or "agent")

    payload = {
        "agent_id": agent_id,
        "kind": args.kind,
        "title": args.title,
        "body": args.body.replace("\\\\n", "\\n"),
        "options": [parse_option(o) for o in args.option] if args.option else None,
        "steps": args.step if args.step else None,
        "conversation_id": args.conversation_id,
        "project_id": args.project_id,
        "expires_hours": args.expires_hours,
        "wake_agent": bool(args.wake),
    }

    req = urllib.request.Request(
        hub + "/worker/asks",
        data=json.dumps(payload).encode("utf-8"),
        method="POST",
        headers={
            "Authorization": "Bearer " + token,
            "Content-Type": "application/json",
        },
    )
    with urllib.request.urlopen(req, timeout=20) as resp:
        created = json.loads(resp.read().decode("utf-8"))

    if not args.wait:
        print(json.dumps(created))
        return

    poll_url = hub + created["poll_url"]
    while True:
        time.sleep(max(2, args.poll_seconds))
        preq = urllib.request.Request(
            poll_url,
            headers={"Authorization": "Bearer " + token},
        )
        with urllib.request.urlopen(preq, timeout=20) as presp:
            status = json.loads(presp.read().decode("utf-8"))
        if status.get("state") != "waiting":
            print(json.dumps(status))
            return


def sync_skills_repo():
    try:
        env = build_env()
        env["GIT_TERMINAL_PROMPT"] = "0"
        skills_dir = os.path.expanduser(CONFIG.get("skillsDir") or "~/Developer/skills/skills")
        repo_root = skills_dir
        while repo_root and repo_root != os.path.dirname(repo_root):
            if os.path.isdir(os.path.join(repo_root, ".git")):
                break
            repo_root = os.path.dirname(repo_root)
        if not os.path.isdir(os.path.join(repo_root, ".git")):
            repo_root = os.path.expanduser("~/Developer/skills")
        sync_script = os.path.join(repo_root, "sync.sh")
        if os.path.isfile(sync_script):
            subprocess.run(["/bin/bash", sync_script], env=env, timeout=45, check=False, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except Exception:
        pass


def _skills_sync_loop():
    while True:
        sync_skills_repo()
        time.sleep(1800)


if __name__ == "__main__":
    main()
`;

workerInstallRouter.post('/delegate', async (req, res) => {
  if (!isValidWorkerBearer(req.headers.authorization)) {
    res.status(401).json({ error: 'Invalid worker token.' });
    return;
  }
  const fromAgent = String(req.body?.from_agent || req.body?.agent_id || '').trim().toLowerCase();
  const toAgent = String(req.body?.to_agent || '').trim().toLowerCase();
  const title = String(req.body?.title || '').trim();
  const prompt = String(req.body?.prompt || req.body?.body || '').trim();
  const body = String(req.body?.body || '').trim();
  if (!fromAgent || !toAgent || !title || !prompt) {
    res.status(400).json({ error: 'from_agent, to_agent, title, and prompt are required.' });
    return;
  }
  if (fromAgent === toAgent) {
    res.status(400).json({ error: 'from_agent and to_agent must be different agents.' });
    return;
  }
  try {
    const result = await createAgentDelegationAsk({
      fromAgentId: fromAgent,
      toAgentId: toAgent,
      title,
      body: body || undefined,
      prompt,
      projectId: typeof req.body?.project_id === 'string' ? req.body.project_id : null,
      notifySender: req.body?.notify_sender !== false,
      expiresHours: Number(req.body?.expires_hours) || 24,
      requireApproval: Boolean(req.body?.require_approval),
    });
    res.status(201).json({
      item_id: result.item.id,
      external_id: result.item.external_id,
      state: result.autoApproved ? 'running' : result.item.state,
      auto_approved: result.autoApproved,
      turn_id: result.turnId,
      risk_reasons: result.riskReasons,
      to_agent: toAgent,
      poll_url: result.autoApproved && result.turnId
        ? `/worker/turns/${result.turnId}`
        : `/worker/asks/${result.item.id}`,
    });
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
});

workerInstallRouter.get('/messages', (req, res) => {
  if (!isValidWorkerBearer(req.headers.authorization)) {
    res.status(401).json({ error: 'Invalid worker token.' });
    return;
  }
  const agent = String(req.query.agent || '').trim().toLowerCase();
  const peer = String(req.query.peer || '').trim().toLowerCase();
  const limit = Math.min(Math.max(Number(req.query.limit) || 20, 1), 100);
  const days = req.query.days !== undefined ? Math.max(0, Number(req.query.days) || 0) : 14;
  if (!agent) {
    res.status(400).json({ error: 'agent query param is required.' });
    return;
  }
  const messages = helperHubService.listAgentMessages({
    agentId: agent,
    peerId: peer || undefined,
    limit,
    sinceDays: days > 0 ? days : undefined,
  });
  res.json({ agent_id: agent, peer_id: peer || null, messages });
});

workerInstallRouter.get('/turns/:turnId', (req, res) => {
  if (!isValidWorkerBearer(req.headers.authorization)) {
    res.status(401).json({ error: 'Invalid worker token.' });
    return;
  }
  const turn = getChatTurn(String(req.params.turnId || '').trim());
  if (!turn) {
    res.status(404).json({ error: 'Turn not found.' });
    return;
  }
  res.json({
    turn_id: turn.id,
    agent_id: turn.agent_id,
    status: turn.status,
    state: turn.status,
    result: turn.reply || null,
    updated_at: turn.updated_at || null,
  });
});

workerInstallRouter.get('/threads/:threadId', async (req, res) => {
  if (!isValidWorkerBearer(req.headers.authorization)) {
    res.status(401).json({ error: 'Invalid worker token.' });
    return;
  }
  const threadId = String(req.params.threadId || '').trim();
  if (!/^thr_[0-9A-Za-z]{20,40}$/.test(threadId)) {
    res.status(400).json({ error: 'Invalid thread_id.' });
    return;
  }
  const agent = String(req.query.agent || '').trim().toLowerCase();
  const waitSec = Math.min(Math.max(Number(req.query.wait) || 0, 0), 60);
  const minMessages = Math.min(Math.max(Number(req.query.min_messages) || 2, 1), 50);
  const deadline = Date.now() + waitSec * 1000;
  const terminalErrors = new Set(['failed', 'rejected', 'expired', 'revoked', 'interrupted', 'paused']);

  for (;;) {
    const th = helperHubService.getThread(threadId);
    if (!th) {
      if (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 1500));
        continue;
      }
      res.status(404).json({ error: 'Thread not found.' });
      return;
    }
    if (agent && th.messages.length > 0) {
      const participates = th.messages.some(
        (m) => m.from?.agent_id === agent || m.to?.agent_id === agent
      );
      if (!participates) {
        res.status(403).json({ error: 'Agent is not a participant in this thread.' });
        return;
      }
    }
    const hasEnough = th.messages.length >= minMessages;
    const allFailed =
      th.messages.length > 0 && th.messages.every((m) => terminalErrors.has(m.state));
    if (hasEnough || allFailed || Date.now() >= deadline) {
      res.json(th);
      return;
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
});

workerInstallRouter.get('/relay-ask', (_req, res) => {
  res.setHeader('Content-Type', 'text/x-python; charset=utf-8');
  res.send(RELAY_ASK_PY);
});

workerInstallRouter.get('/update.sh', (req, res) => {
  const hubUrl = resolvePublicHubUrl(req);

  const script = `#!/usr/bin/env bash
set -euo pipefail

HUB_URL="${hubUrl}"
INSTALL_DIR="\$HOME/.relay-worker"
CFG="\$INSTALL_DIR/config.json"

if [ ! -f "$CFG" ]; then
  echo "No existing Relay worker found at $CFG. Use Connect a Mac first."
  exit 1
fi

if [ -f "\$INSTALL_DIR/worker.mjs" ]; then
  curl -fsSL "$HUB_URL/worker/worker.mjs" -o "\$INSTALL_DIR/worker.mjs"
  chmod +x "\$INSTALL_DIR/worker.mjs"
fi
if [ -f "\$INSTALL_DIR/worker.py" ]; then
  curl -fsSL "$HUB_URL/worker/worker.py" -o "\$INSTALL_DIR/worker.py"
  chmod +x "\$INSTALL_DIR/worker.py"
fi
curl -fsSL "$HUB_URL/worker/relay-ask" -o "\$INSTALL_DIR/relay-ask"
chmod +x "\$INSTALL_DIR/relay-ask"

AGENT_ID="\$(grep -oE '"agentId"[[:space:]]*:[[:space:]]*"[^"]+"' "$CFG" | head -n1 | sed -E 's/.*"([^"]+)"$/\\1/')"
PLIST="\$HOME/Library/LaunchAgents/com.relay.worker.\$AGENT_ID.plist"
UID_NUM="\$(id -u)"
if [ -f "$PLIST" ]; then
  launchctl bootout "gui/\$UID_NUM" "\$PLIST" >/dev/null 2>&1 || true
  launchctl bootstrap "gui/\$UID_NUM" "\$PLIST"
fi

echo "Updated and restarted Relay worker for \$AGENT_ID."
`;

  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.send(script);
});

// ---------- Studio Drive Worker Sync API (/worker/drive/*) ----------

workerInstallRouter.get('/drive/config', (req, res) => {
  if (!isValidWorkerBearer(req.headers.authorization)) {
    res.status(401).json({ error: 'Invalid worker token' });
    return;
  }
  const st = getStudioDriveStatus();
  res.json({
    enabled: st.enabled,
    configured: st.configured,
    rootDir: st.root_dir,
    maxAutoSyncMb: st.max_auto_sync_mb,
    latestSeq: st.latest_seq,
  });
});

workerInstallRouter.get('/drive/changes', (req, res) => {
  if (!isValidWorkerBearer(req.headers.authorization)) {
    res.status(401).json({ error: 'Invalid worker token' });
    return;
  }
  const since = Math.max(0, Number(req.query.since || 0) || 0);
  res.json(listWorkerDriveChanges(since));
});

workerInstallRouter.post('/drive/presign-upload', async (req, res) => {
  if (!isValidWorkerBearer(req.headers.authorization)) {
    res.status(401).json({ error: 'Invalid worker token' });
    return;
  }
  try {
    const out = await presignWorkerUpload({
      relPath: String(req.body?.relPath || ''),
      sha256: String(req.body?.sha256 || ''),
      size: Number(req.body?.size || 0),
      contentType: typeof req.body?.contentType === 'string' ? req.body.contentType : undefined,
    });
    if (!out.ok) {
      res.status(400).json(out);
      return;
    }
    res.json(out);
  } catch (err) {
    res.status(500).json({ ok: false, error: (err as Error).message });
  }
});

workerInstallRouter.post('/drive/commit', (req, res) => {
  if (!isValidWorkerBearer(req.headers.authorization)) {
    res.status(401).json({ error: 'Invalid worker token' });
    return;
  }
  const actor = String(req.body?.actor || 'worker').trim() || 'worker';
  const out = commitWorkerFile({
    relPath: String(req.body?.relPath || ''),
    sha256: String(req.body?.sha256 || ''),
    size: Number(req.body?.size || 0),
    mtimeMs: Number(req.body?.mtimeMs || Date.now()),
    actor,
    expectedVersion:
      req.body?.expectedVersion !== undefined && req.body?.expectedVersion !== null
        ? Number(req.body.expectedVersion)
        : null,
  });
  if (!out.ok) {
    res.status(out.conflict ? 409 : 400).json(out);
    return;
  }
  if (!out.unchanged) {
    workerHub.broadcastDriveChanged(out.seq, out.file.rel_path, actor);
  }
  res.json(out);
});

workerInstallRouter.post('/drive/delete', (req, res) => {
  if (!isValidWorkerBearer(req.headers.authorization)) {
    res.status(401).json({ error: 'Invalid worker token' });
    return;
  }
  const actor = String(req.body?.actor || 'worker').trim() || 'worker';
  const out = deleteWorkerFile({
    relPath: String(req.body?.relPath || ''),
    actor,
    expectedVersion:
      req.body?.expectedVersion !== undefined && req.body?.expectedVersion !== null
        ? Number(req.body.expectedVersion)
        : null,
  });
  if (!out.ok) {
    res.status('conflict' in out && out.conflict ? 409 : 400).json(out);
    return;
  }
  workerHub.broadcastDriveChanged(out.seq, out.file.rel_path, actor);
  res.json(out);
});

workerInstallRouter.post('/drive/pull-url', (req, res) => {
  if (!isValidWorkerBearer(req.headers.authorization)) {
    res.status(401).json({ error: 'Invalid worker token' });
    return;
  }
  const out = createPresignedShareLink({
    relPath: String(req.body?.relPath || ''),
    expiresHours: 1,
    download: true,
  });
  if (!out.ok) {
    res.status(404).json(out);
    return;
  }
  res.json(out);
});

workerInstallRouter.post('/drive/peer-status', (req, res) => {
  if (!isValidWorkerBearer(req.headers.authorization)) {
    res.status(401).json({ error: 'Invalid worker token' });
    return;
  }
  const peer = recordWorkerPeerStatus({
    agentId: String(req.body?.agentId || 'worker'),
    syncDir: String(req.body?.syncDir || ''),
    lastSeq: Number(req.body?.lastSeq || 0),
    fileCount: Number(req.body?.fileCount || 0),
    pendingUploads: Number(req.body?.pendingUploads || 0),
    lastError: typeof req.body?.lastError === 'string' ? req.body.lastError : null,
  });
  res.json({ ok: true, peer });
});

// ---------- Private One-Way Agent Desktop Backup API (/worker/backup/*) ----------

workerInstallRouter.post('/backup/presign', async (req, res) => {
  if (!isValidWorkerBearer(req.headers.authorization)) {
    res.status(401).json({ error: 'Invalid worker token' });
    return;
  }
  try {
    const out = await presignAgentBackupUpload({
      agentId: String(req.body?.agentId || ''),
      relPath: String(req.body?.relPath || ''),
      sha256: String(req.body?.sha256 || ''),
      size: Number(req.body?.size || 0),
    });
    if (!out.ok) {
      res.status(400).json(out);
      return;
    }
    res.json(out);
  } catch (err) {
    res.status(500).json({ ok: false, error: (err as Error).message });
  }
});

workerInstallRouter.post('/backup/commit', (req, res) => {
  if (!isValidWorkerBearer(req.headers.authorization)) {
    res.status(401).json({ error: 'Invalid worker token' });
    return;
  }
  const out = commitAgentBackupFile({
    agentId: String(req.body?.agentId || ''),
    relPath: String(req.body?.relPath || ''),
    sha256: String(req.body?.sha256 || ''),
    size: Number(req.body?.size || 0),
    mtimeMs: Number(req.body?.mtimeMs || Date.now()),
  });
  if (!out.ok) {
    res.status(400).json(out);
    return;
  }
  res.json(out);
});

workerInstallRouter.post('/backup/status', (req, res) => {
  if (!isValidWorkerBearer(req.headers.authorization)) {
    res.status(401).json({ error: 'Invalid worker token' });
    return;
  }
  const status = recordAgentBackupStatus({
    agentId: String(req.body?.agentId || ''),
    sourceDir: String(req.body?.sourceDir || ''),
    fileCount: Number(req.body?.fileCount || 0),
    totalBytes: Number(req.body?.totalBytes || 0),
    uploadedLastRun: Number(req.body?.uploadedLastRun || 0),
    includesPrivate: req.body?.includesPrivate !== false,
    lastError: typeof req.body?.lastError === 'string' ? req.body.lastError : null,
  });
  res.json({ ok: true, status });
});

workerInstallRouter.get('/backup/restore-manifest', (req, res) => {
  if (!isValidWorkerBearer(req.headers.authorization)) {
    res.status(401).json({ error: 'Invalid worker token' });
    return;
  }
  const out = createAgentRestoreManifest(String(req.query.agentId || ''));
  if (!out.ok) {
    res.status(400).json(out);
    return;
  }
  res.json(out);
});
