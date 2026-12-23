// Relay's side of the computer channel (contract sections 4 and 8), as a module Relay can mount.
// Stage 2 scope: enrollment, challenge sign-in, revocation, health, inventory, switches, key list, audit.
// Relay's own code is not in Git yet, so this is a reference implementation with its own small store.
// Mount: hub.handleUpgrade(req, socket, head) for /ws/helper, and hub.handleApi(req, res) for /v0/computers*,
// /v0/revocations, /v0/keys, the plugins' routes and the vault routes (VAULT_ROUTE). Everything else stays in Relay.
// Two credentials: Relay's /v0 token opens every route except the vault routes; the vault credential
// (<data folder>/vault-token) opens the vault routes and nothing else.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { acceptUpgrade } from './ws.mjs';

export const CONTRACT = 1;
const CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const SWITCHES = ['remote_control', 'messaging', 'updates', 'secret_access'];
const MAX_FRAME = 256 * 1024;
const SKEW_MS = 60_000;

// ---------- encoding and signatures ----------

export const b64u = {
  enc: (buf) => Buffer.from(buf).toString('base64url'),
  dec: (s) => {
    if (typeof s !== 'string' || !/^[A-Za-z0-9_-]*$/.test(s)) throw new Error('base64url');
    return Buffer.from(s, 'base64url');
  },
};

export function ulid(prefix) {
  let t = Date.now(), time = '';
  for (let i = 0; i < 10; i++) { time = CODE_ALPHABET[t % 32] + time; t = Math.floor(t / 32); }
  const r = crypto.randomBytes(16);
  let rand = '';
  for (const b of r) rand += CODE_ALPHABET[b & 31];
  return `${prefix}_${time}${rand}`;
}

export function checkJwk(j) {
  if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Error('jwk');
  const keys = Object.keys(j).sort().join(',');
  if (keys !== 'crv,kty,x,y' || j.kty !== 'EC' || j.crv !== 'P-256') throw new Error('jwk');
  if (b64u.dec(j.x).length !== 32 || b64u.dec(j.y).length !== 32) throw new Error('jwk');
  crypto.createPublicKey({ key: j, format: 'jwk' }); // throws if not on the curve
  return { kty: 'EC', crv: 'P-256', x: j.x, y: j.y };
}

export function thumbprint(j) {
  return b64u.enc(crypto.createHash('sha256').update(`{"crv":"${j.crv}","kty":"${j.kty}","x":"${j.x}","y":"${j.y}"}`).digest());
}

export const fingerprint = (j) => thumbprint(j).slice(0, 16).match(/.{1,4}/g).join(' ');

export function verifyES256(jwk, data, sigB64u) {
  let sig;
  try { sig = b64u.dec(sigB64u); } catch { return false; }
  if (sig.length !== 64) return false;
  try {
    return crypto.verify('sha256', Buffer.from(data), { key: crypto.createPublicKey({ key: jwk, format: 'jwk' }), dsaEncoding: 'ieee-p1363' }, sig);
  } catch { return false; }
}

/** Verifies a compact JWS from the authority. Returns the payload object, or throws. */
export function verifyJws(token, typ, trusted) {
  if (typeof token !== 'string') throw new Error('jws');
  const parts = token.split('.');
  if (parts.length !== 3) throw new Error('jws');
  const header = strictParse(b64u.dec(parts[0]).toString('utf8'));
  if (Object.keys(header).sort().join(',') !== 'alg,kid,typ' || header.alg !== 'ES256' || header.typ !== typ) throw new Error('jws header');
  const key = trusted[header.kid];
  if (!key) throw new Error('jws kid');
  if (!verifyES256(key, `${parts[0]}.${parts[1]}`, parts[2])) throw new Error('jws signature');
  return strictParse(b64u.dec(parts[1]).toString('utf8'));
}

/** JSON.parse that refuses duplicate keys (contract section 2). */
export function strictParse(text) {
  const seenStack = [];
  // A reviver cannot see duplicates, so scan keys per object with a tokenizer.
  let i = 0;
  const s = text;
  const ws = () => { while (i < s.length && ' \t\n\r'.includes(s[i])) i++; };
  const str = () => {
    const start = i; i++;
    while (i < s.length) { if (s[i] === '\\') { i += 2; continue; } if (s[i] === '"') { i++; return JSON.parse(s.slice(start, i)); } i++; }
    throw new Error('json');
  };
  const val = (depth) => {
    if (depth > 64) throw new Error('json depth');
    ws();
    if (s[i] === '{') {
      i++; const seen = new Set(); seenStack.push(seen); ws();
      if (s[i] === '}') { i++; seenStack.pop(); return; }
      for (;;) {
        ws(); if (s[i] !== '"') throw new Error('json');
        const k = str(); if (seen.has(k)) throw new Error('duplicate key'); seen.add(k);
        ws(); if (s[i] !== ':') throw new Error('json'); i++;
        val(depth + 1); ws();
        if (s[i] === ',') { i++; continue; }
        if (s[i] === '}') { i++; seenStack.pop(); return; }
        throw new Error('json');
      }
    }
    if (s[i] === '[') {
      i++; ws(); if (s[i] === ']') { i++; return; }
      for (;;) { val(depth + 1); ws(); if (s[i] === ',') { i++; continue; } if (s[i] === ']') { i++; return; } throw new Error('json'); }
    }
    if (s[i] === '"') { str(); return; }
    while (i < s.length && !',}] \t\n\r'.includes(s[i])) i++;
  };
  val(0);
  const out = JSON.parse(text);
  if (!out || typeof out !== 'object' || Array.isArray(out)) throw new Error('not an object');
  return out;
}

const iso = (ms = Date.now()) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
const challengeText = (channel, subject, cn, sn, st) => `yueh-helper-auth-v1\n${channel}\n${subject}\n${cn}\n${sn}\n${st}`;

function safeEqual(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// ---------- store ----------

class Store {
  constructor(file) {
    this.file = file;
    this.data = { computers: {}, codes: {}, keys: null, audit: {} };
    if (file && fs.existsSync(file)) this.data = { ...this.data, ...JSON.parse(fs.readFileSync(file, 'utf8')) };
  }
  save() {
    if (this.broken) throw new Error('store cannot be recovered; restart Relay');
    if (!this.file) return;
    const tmp = `${this.file}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(this.data), { mode: 0o600 });
      fs.renameSync(tmp, this.file);
    } catch (e) {
      // Put memory back to what is on disk, so a change that was not saved does not take effect.
      this.reload();
      throw e;
    }
  }
  reload() {
    // Read into a new object first. If the file cannot be read, keep memory as it is and refuse further writes.
    let next = { computers: {}, codes: {}, keys: null, audit: {} };
    try {
      if (this.file && fs.existsSync(this.file)) next = { ...next, ...JSON.parse(fs.readFileSync(this.file, 'utf8')) };
    } catch (e) { this.broken = true; throw e; }
    this.data = next;
  }
}

const isStr = (v, max = 200) => typeof v === 'string' && v.length <= max;
const AUTH_DEADLINE_MS = 10_000;
const APPROVAL_LIFE_MS = 10 * 60_000;
const AUDIT_MAX_PER_COMPUTER = 100_000;
const AUDIT_MAX_PER_HOUR = 1_000;
const AUDIT_KINDS = new Set(['enroll', 'revoke', 'policy', 'dialog_press', 'action', 'secret_request', 'secret_use', 'message', 'update', 'check_fix', 'connection']);
const AUDIT_OUTCOMES = new Set(['ok', 'refused', 'failed']);
const FIXES = new Set(['restart_worker', 'reconnect', 'open_app', 'restart_helper']);
const RFC3339_Z = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const isThumb = (v) => typeof v === 'string' && /^[A-Za-z0-9_-]{43}$/.test(v);
const isStrList = (v, max = 200, len = 200) => Array.isArray(v) && v.length <= max && v.every((x) => isStr(x, len));
// Every field a helper event can carry. An event with any other field is not stored or acknowledged, so a field the
// helper sends must be listed here: secrets (`status`, `program`, `check`) and updates (`sequence`, `component`,
// `from`, `to`, `try`) included.
const AUDIT_FIELDS = new Set(['event_id', 'at', 'computer_id', 'agent_id', 'kind', 'ref', 'outcome', 'reason', 'decided_by',
  'fingerprint', 'switch', 'fix', 'dialog_id', 'app_bundle_id', 'app_team_id', 'button_index', 'button_title', 'approval_id',
  'rule_id', 'closed_after_ms', 'still_open', 'request_id', 'task_id', 'name', 'use', 'host', 'program', 'status', 'check',
  'action_id', 'target_sha256', 'sequence', 'component', 'from', 'to', 'try',
  'switch_remote_control', 'switch_messaging', 'switch_updates', 'switch_secret_access']);
/** The vault routes (contract 5.2): only Relay's vault credential opens them, and it opens nothing else. */
export const VAULT_ROUTE = /^\/v0\/(secret-requests(\/[^/]*)?|secret-commands\/[^/]*|secret-snapshot|computers\/[^/]*\/secret-keys)$/;
const VAULT_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

/**
 * Relay's vault credential: `file` holds 32 random bytes as base64url, mode 600. Made on first start (written in
 * full beside it, then linked into place, so it never exists half-written); read from the file afterwards. A file
 * that is not a regular mode-600 file holding such a token throws, and nothing is guessed or made again; the hub
 * then refuses every vault route.
 */
export function loadVaultToken(file) {
  if (!fs.existsSync(file)) {
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    try {
      fs.writeFileSync(tmp, crypto.randomBytes(32).toString('base64url'), { mode: 0o600, flag: 'wx' });
      try { fs.linkSync(tmp, file); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    } finally { fs.rmSync(tmp, { force: true }); }
  }
  const st = fs.lstatSync(file);
  if (!st.isFile() || (st.mode & 0o077) !== 0) throw new Error('vault-token must be a regular file with mode 600');
  const token = fs.readFileSync(file, 'utf8').trim();
  if (!VAULT_TOKEN_RE.test(token)) throw new Error('vault-token is damaged; remove it and restart to make a new one');
  return token;
}

/** Checks a signed policy or key list's times the same way the helper does, before Relay stores it. */
function checkLife(p, now) {
  if (!RFC3339_Z.test(p.issued_at || '') || !RFC3339_Z.test(p.expires_at || '')) return 'bad_life';
  if (!Number.isSafeInteger(p.version) || p.version < 0) return 'bad_version';
  const issued = Date.parse(p.issued_at), expires = Date.parse(p.expires_at);
  if (!Number.isFinite(issued) || !Number.isFinite(expires)) return 'bad_life';
  if (issued > now + SKEW_MS || expires <= issued || expires - issued > 86400_000) return 'bad_life';
  if (expires <= now) return 'expired';
  return null;
}

/** Behind Tailscale Serve every connection comes from 127.0.0.1; the proxy names the real client. */
function clientAddress(req, ws, trustProxy) {
  const remote = ws.remoteAddress || '';
  const local = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
  const fwd = req.headers['x-forwarded-for'];
  if (trustProxy && local && typeof fwd === 'string' && fwd.length < 100) {
    const last = fwd.split(',').pop().trim();
    if (/^[0-9a-fA-F.:]{2,45}$/.test(last)) return last;
  }
  return remote;
}

// ---------- hub ----------

/** Auto rules for dialogs (contract 7.2): at most 20, each with exactly the six fields. The helper checks each rule
 *  against its dialog classes and refuses the whole policy if one covers a blocked or restricted dialog. */
function validDialogRules(rules) {
  return Array.isArray(rules) && rules.length <= 20 && rules.every((r) => r && typeof r === 'object' && !Array.isArray(r)
    && Object.keys(r).sort().join() === 'action,bundle_id,button_title,id,team_id,title'
    && Object.values(r).every((v) => typeof v === 'string' && v.length > 0 && v.length <= 255) && r.action === 'press');
}

export class HelperHub {
  /**
   * @param {object} o
   * @param {object[]} o.authorityKeys  authority public JWKs (Relay checks signatures before storing or forwarding)
   * @param {string}   o.apiToken       bearer token for /v0 calls (Yueh, the dashboard)
   * @param {string}   [o.storeFile]    JSON store path; omit for memory only
   * @param {function} [o.onEvent]      (kind, detail) for Relay's own log and Needs-you items
   * @param {object[]} [o.plugins]      modules that handle further frames and /v0 routes (see the constructor)
   * @param {string}   [o.vaultTokenFile] Relay's vault credential (see loadVaultToken); default `vault-token` beside
   *                                    `storeFile`. With neither, a random credential for this process only (tests).
   *                                    If it cannot be made or read, every vault route is refused (event
   *                                    `vault_token_error`) and everything else is served.
   */
  constructor({ authorityKeys, apiToken, storeFile, vaultTokenFile, onEvent = () => {}, now = () => Date.now(), pingMs = 30_000, deadMs = 90_000, authMs = AUTH_DEADLINE_MS, trustProxy = false, plugins = [] }) {
    if (!apiToken || apiToken.length < 24) throw new Error('apiToken must be at least 24 characters');
    this.trusted = Object.fromEntries(authorityKeys.map((k) => [thumbprint(checkJwk(k)), checkJwk(k)]));
    this.apiToken = apiToken;
    this.store = new Store(storeFile);
    this._migrate();
    this.onEvent = onEvent;
    const tokenFile = vaultTokenFile ?? (storeFile ? path.join(path.dirname(storeFile), 'vault-token') : null);
    this.vaultToken = null;
    try {
      const token = tokenFile ? loadVaultToken(tokenFile) : crypto.randomBytes(32).toString('base64url');
      if (token === apiToken) throw new Error('the vault credential must differ from the /v0 token');
      this.vaultToken = token;
    } catch (e) { this.onEvent('vault_token_error', { error: String(e?.message || e).slice(0, 200) }); }
    this.now = now;
    this.pingMs = pingMs;
    this.deadMs = deadMs;
    this.authMs = authMs;
    this.trustProxy = trustProxy;   // true only when Relay listens on 127.0.0.1 behind Tailscale Serve
    // Later modules (usage, updates, secrets): { frame(hub, session, computer, frame) -> handled,
    // api(req, url, body, send, hub) -> handled (the /v0 token), vaultApi(...) -> handled (the vault credential, on
    // VAULT_ROUTE paths only), welcome(hub, session, computer) after each sign-in }.
    this.plugins = plugins;
    this.sessions = new Map();   // computer_id -> session (authenticated)
    this.enrolling = new Map();  // computer_id -> session waiting for approval
    this.failures = new Map();   // remote address -> [timestamps] of wrong codes
    this.live = new Set();       // every open connection, for shutdown
  }

  get computers() { return this.store.data.computers; }

  // Records written before key thumbprints and Relay off ids existed: fill in the thumbprints from the stored
  // public keys, and give each pending off (then a bare switch name) its own id.
  // A record that is not a usable enrollment (null, wrong type, bad key) is kept as `damaged`, so it can be
  // inspected, and is refused at sign-in. Every other computer is still served.
  _migrate() {
    let changed = false;
    const okKey = (j) => { try { checkJwk(j); return true; } catch { return false; } };
    for (const [id, c] of Object.entries(this.computers)) {
      if (!c || typeof c !== 'object' || Array.isArray(c) || c.id !== id || !okKey(c.signing_key)) {
        // Signed revocations in the damaged record (the computer's and its agents') are still sent at every hello,
        // so an offline Mac that was revoked still learns it. The helper checks each signature and its own keys;
        // Relay only forwards them. A record already wrapped by an earlier start is searched again.
        const orig = c?.state === 'damaged' && 'damaged_record' in c ? c.damaged_record : c;
        const revoke = this._verifiedRevocation(orig?.revoke_jws, id) ? orig.revoke_jws : (c?.state === 'damaged' ? c.revoke_jws : undefined);
        const agentRevokes = [...(c?.state === 'damaged' && Array.isArray(c.agent_revokes) ? c.agent_revokes : [])];
        const agents = orig?.agents && typeof orig.agents === 'object' ? orig.agents : {};
        for (const [aid, a] of Object.entries(agents)) {
          for (const jws of [a?.revoke_jws, a?.damaged_record?.revoke_jws]) {
            if (!agentRevokes.includes(jws) && this._verifiedRevocation(jws, id, aid)) agentRevokes.push(jws);
          }
        }
        const next = { id, name: '(damaged record)', state: 'damaged', online: false, agents: {}, damaged_record: orig ?? null,
          created_at: c?.created_at || iso(), ...(revoke ? { revoke_jws: revoke } : {}), ...(agentRevokes.length ? { agent_revokes: agentRevokes } : {}) };
        if (JSON.stringify(next) !== JSON.stringify(c)) { this.computers[id] = next; changed = true; }
        continue;
      }
      if (!c.agents || typeof c.agents !== 'object' || Array.isArray(c.agents)) { c.damaged_agents = c.agents ?? null; c.agents = {}; changed = true; }
      for (const [aid, a] of Object.entries(c.agents)) {
        if (!a || typeof a !== 'object' || a.agent_id !== aid || (a.state !== 'damaged' && !okKey(a.jwk))) {
          // A damaged agent with a signed revocation stays `revoked`, so the revocation is still sent at sign-in.
          // A record already wrapped by an earlier start is searched again.
          const orig = a && typeof a === 'object' && 'damaged_record' in a ? a.damaged_record : a;
          const jws = [a?.revoke_jws, orig?.revoke_jws].find((j) => this._verifiedRevocation(j, id, aid));
          const next = jws ? { agent_id: aid, state: 'revoked', revoke_jws: jws, damaged_record: orig ?? null }
            : { agent_id: aid, state: 'damaged', damaged_record: orig ?? null };
          if (JSON.stringify(next) !== JSON.stringify(a)) { c.agents[aid] = next; changed = true; }
        }
      }
      if (!c.key_thumbprint) { c.key_thumbprint = thumbprint(c.signing_key); changed = true; }
      for (const a of Object.values(c.agents)) if (a.jwk && !a.key_thumbprint) { a.key_thumbprint = thumbprint(a.jwk); changed = true; }
      if (Array.isArray(c.relay_offs) && c.relay_offs.some((o) => typeof o === 'string')) {
        const bySwitch = new Map();
        for (const o of c.relay_offs) {
          if (typeof o === 'string' && SWITCHES.includes(o)) bySwitch.set(o, { switch: o, off_id: ulid('off') });
          else if (o && typeof o === 'object') bySwitch.set(o.switch, o);
        }
        c.relay_offs = [...bySwitch.values()];
        changed = true;
      }
    }
    // The repaired records serve from memory even if this write fails; the next successful save stores them.
    if (changed) {
      const repaired = this.store.data.computers;
      try { this.store.save(); } catch (e) {
        // save() puts memory back to what is on disk; keep serving the repaired records instead.
        this.store.data.computers = repaired;
        this.migrationSaveError = String(e?.message || e);
      }
    }
  }

  /** A stored revocation that verifies against the authority and names this computer (and agent). */
  _verifiedRevocation(jws, computerId, agentId = null) {
    if (typeof jws !== 'string') return null;
    try {
      const r = verifyJws(jws, 'yueh-revoke+jws', this.trusted);
      if (r.computer_id !== computerId) return null;
      if (agentId ? (r.subject !== 'agent' || r.agent_id !== agentId) : r.subject !== 'computer') return null;
      return r;
    } catch { return null; }
  }

  /** Relay offs not yet confirmed by the Mac. All are sent at sign-in, before any policy; a policy that clears
   *  one follows it, so the Mac ends in the state the latest policy sets. An off stays until the Mac reports
   *  it, or reports a policy version at or above the first one that cleared it (`cleared_by`). */
  _pendingOffs(c) {
    return (c.relay_offs || []).filter((o) => o && typeof o === 'object').map((o) => ({ switch: o.switch, off_id: o.off_id }));
  }

  // ----- WebSocket -----

  handleUpgrade(req, socket, head) {
    const ws = acceptUpgrade(req, socket, head, { maxMessage: MAX_FRAME });
    if (!ws) return;
    const s = { ws, state: 'new', addr: clientAddress(req, ws, this.trustProxy), lastHeard: this.now(), computerId: null };
    this.live.add(s);
    ws.on('message', (text) => {
      s.lastHeard = this.now();
      try { this._frame(s, text); } catch (e) {
        // A malformed field never takes Relay down; only this connection ends.
        this.onEvent('frame_error', { computer_id: s.computerId, error: String(e?.message || e).slice(0, 200) });
        try { this._error(s, 'bad_frame'); } catch { ws.close(1011, 'error'); }
      }
    });
    // Sign-in has an absolute deadline; answering pings does not extend it.
    s.authTimer = setTimeout(() => { if (s.state === 'new' || s.state === 'challenged') ws.close(1008, 'auth timeout'); }, this.authMs);
    s.authTimer.unref?.();
    ws.on('pong', () => { s.lastHeard = this.now(); this._touch(s); });
    ws.on('close', () => this._gone(s));
    s.timer = setInterval(() => {
      if (this.now() - s.lastHeard > this.deadMs) return ws.close(1001, 'no answer');
      ws.ping();
    }, this.pingMs);
    s.timer.unref?.();
  }

  _send(s, type, body = {}, re = null) {
    const f = { v: CONTRACT, type, id: ulid('frm'), ts: iso(this.now()), ...body };
    if (re) f.re = re;
    s.ws.send(JSON.stringify(f));
  }

  _error(s, code, re) {
    this._send(s, 'error', { code }, re);
    this.onEvent('refused', { code, computer_id: s.computerId, addr: s.addr });
    s.ws.close(1008, code);
  }

  _gone(s) {
    this.live.delete(s);
    clearInterval(s.timer);
    clearTimeout(s.approvalTimer);
    clearTimeout(s.authTimer);
    if (s.computerId && this.sessions.get(s.computerId) === s) {
      this.sessions.delete(s.computerId);
      const c = this.computers[s.computerId];
      if (c) { c.online = false; try { this.store.save(); } catch { /* online is also derived from live sessions */ } }
      for (const pl of this.plugins) pl.disconnect?.(this, s, c);
      this.onEvent('offline', { computer_id: s.computerId });
    }
    if (s.computerId && this.enrolling.get(s.computerId) === s) this.enrolling.delete(s.computerId);
  }

  _touch(s) {
    if (s.state !== 'ready') return;
    const c = this.computers[s.computerId];
    if (c) c.last_contact = iso(this.now());
  }

  _frame(s, text) {
    let f;
    try { f = strictParse(text); } catch { return this._error(s, 'bad_frame'); }
    if (f.v !== CONTRACT || typeof f.type !== 'string' || typeof f.id !== 'string') return this._error(s, 'bad_frame');
    if (s.state === 'new') {
      if (f.type === 'hello') return this._hello(s, f);
      if (f.type === 'enroll') return this._enroll(s, f);
      return this._error(s, 'bad_frame', f.id);
    }
    if (s.state === 'challenged') {
      if (f.type === 'auth') return this._auth(s, f);
      return this._error(s, 'bad_frame', f.id);
    }
    if (s.state === 'enrolled_wait') return; // nothing accepted until approval
    if (s.state !== 'ready') return this._error(s, 'bad_frame', f.id);
    const c = this.computers[s.computerId];
    if (!c || c.state !== 'active') return this._error(s, c?.state === 'revoked' ? 'revoked' : 'unknown_computer', f.id);
    this._touch(s);
    switch (f.type) {
      case 'health.report':
        // Health telemetry is transient and arrives every few seconds across the fleet; keep it in memory
        // rather than rewriting the full hub.json file on every ping.
        c.health = { ...f, at: iso(this.now()) };
        delete c.health.type;
        return;
      case 'inventory.report': {
        const nextInv = { ...f };
        delete nextInv.type;
        const nextVer = f.helper?.version ? String(f.helper.version) : c.helper_version;
        const unchanged =
          c.helper_version === nextVer && JSON.stringify(c.inventory || null) === JSON.stringify(nextInv);
        c.inventory = nextInv;
        if (f.helper?.version) c.helper_version = nextVer;
        for (const pl of this.plugins) pl.inventory?.(this, s, c, f);
        if (unchanged) return;
        break;
      }
      case 'policy.applied': {
        const offs = Array.isArray(f.offs) ? f.offs.filter((o) => o && isStr(o.off_id, 40) && SWITCHES.includes(o.switch)).slice(0, 200) : [];
        const sw = Object.fromEntries(SWITCHES.map((x) => [x, f.switches?.[x] === true]));
        c.policy_applied = { version: Number.isInteger(f.version) ? f.version : null, switches: sw, offs, at: iso(this.now()) };
        // A Relay off is done once the computer reports that exact off id as recorded, or reports applying the
        // stored policy that clears it.
        if (c.relay_offs?.length) {
          const seen = new Set(offs.map((o) => `${o.switch}/${o.off_id}`));
          const applied = Number.isInteger(f.version) ? f.version : -1;
          c.relay_offs = c.relay_offs.filter((o) => o && typeof o === 'object' && !seen.has(`${o.switch}/${o.off_id}`)
            && !(Number.isInteger(o.cleared_by) && applied >= o.cleared_by));
        }
        break;
      }
      case 'audit.event': return this._audit(s, c, f);
      case 'enroll_agent': return this._enrollAgent(s, c, f);
      default:
        for (const pl of this.plugins) if (pl.frame?.(this, s, c, f)) return;
        return; // frames of later stages
    }
    this.store.save();
  }

  _hello(s, f) {
    if (!isStr(f.computer_id, 40)) return this._error(s, 'bad_frame', f.id);
    const c = Object.hasOwn(this.computers, f.computer_id) ? this.computers[f.computer_id] : null;
    if (c?.state === 'damaged') {
      if (c.revoke_jws) this._send(s, 'revoke', { revoke_jws: c.revoke_jws });
      for (const j of c.agent_revokes || []) this._send(s, 'revoke', { revoke_jws: j });
    }
    if (!c || !['active', 'pending', 'revoked'].includes(c.state)) return this._error(s, 'unknown_computer', f.id);
    if (c.state === 'revoked') {
      // A computer revoked while offline gets the signed revocation first, whatever its clock says.
      if (c.revoke_jws) this._send(s, 'revoke', { revoke_jws: c.revoke_jws });
      return this._error(s, 'revoked', f.id);
    }
    if (f.contract !== CONTRACT) return this._error(s, 'contract_unsupported', f.id);
    const ts = Date.parse(f.ts);
    if (!Number.isFinite(ts) || Math.abs(ts - this.now()) > SKEW_MS) return this._error(s, 'clock_skew', f.id);
    if (c.state === 'pending') return this._error(s, 'pending_approval', f.id);
    if (typeof f.client_nonce !== 'string' || f.client_nonce.length < 16 || f.client_nonce.length > 64) return this._error(s, 'bad_frame', f.id);
    s.computerId = f.computer_id;
    s.clientNonce = f.client_nonce;
    s.serverNonce = b64u.enc(crypto.randomBytes(16));
    s.serverTime = iso(this.now());
    s.state = 'challenged';
    this._send(s, 'challenge', { server_nonce: s.serverNonce, server_time: s.serverTime }, f.id);
  }

  _auth(s, f) {
    const c = this.computers[s.computerId];
    const msg = challengeText('computer', s.computerId, s.clientNonce, s.serverNonce, s.serverTime);
    if (!c || c.state !== 'active') return this._error(s, 'unknown_computer', f.id);
    if (!verifyES256(c.signing_key, msg, f.sig)) {
      this.onEvent('bad_signature', { computer_id: s.computerId, addr: s.addr });
      return this._error(s, 'bad_signature', f.id);
    }
    const old = this.sessions.get(s.computerId);
    if (old && old !== s) old.ws.close(1000, 'replaced');
    s.state = 'ready';
    this.sessions.set(s.computerId, s);
    c.online = true;
    c.last_contact = iso(this.now());
    this.store.save();
    this.onEvent('online', { computer_id: s.computerId });
    // Offs Relay holds until the computer reports them. While any are pending, the policy is not in the welcome:
    // it follows the offs in its own frame, so even a helper that ignores `pending_offs` records the offs first.
    const pending = this._pendingOffs(c);
    const welcome = {
      session_id: ulid('ses'), policy_jws: c.policy_jws || null, keys_jws: this.store.data.keys?.jws || null,
      manifest_jws: null, server_time: iso(this.now()), pending_offs: pending,
    };
    // Objects stored before the 64 KB limit could push the welcome past the frame limit, and the helper would
    // drop it with the offs inside. Leave out the key list, then the policy, rather than the offs.
    const size = () => Buffer.byteLength(JSON.stringify({ v: CONTRACT, type: 'welcome', id: ulid('frm'), ts: iso(this.now()), re: f.id, ...welcome }));
    for (const field of ['keys_jws', 'policy_jws']) {
      if (size() <= MAX_FRAME) break;
      welcome[field] = null;
      this.onEvent('welcome_trimmed', { computer_id: c.id, left_out: field });
    }
    const heldPolicy = pending.length ? welcome.policy_jws : null;
    if (heldPolicy) welcome.policy_jws = null;
    this._send(s, 'welcome', welcome, f.id);
    if (pending.length) {
      this._send(s, 'policy.off', { switches: [...new Set(pending.map((o) => o.switch))], offs: pending });
      if (heldPolicy) this._send(s, 'policy.update', { policy_jws: heldPolicy });
    }
    for (const a of Object.values(c.agents)) if (a.state === 'revoked' && a.revoke_jws) this._send(s, 'revoke', { revoke_jws: a.revoke_jws });
    // Stage 4: plugins may follow the welcome with their own frames (the release plugin sends a pending update.offer).
    for (const pl of this.plugins) pl.welcome?.(this, s, c);
  }

  _codeLocked(addr) {
    const hour = this.now() - 3600_000;
    if (this.failures.size > 10_000) for (const [k, v] of this.failures) if (!v.some((t) => t > hour)) this.failures.delete(k);
    const list = (this.failures.get(addr) || []).filter((t) => t > hour);
    this.failures.set(addr, list);
    return list.length >= 20;
  }

  _enroll(s, f) {
    const allowed = ['v', 'type', 'id', 'ts', 'code', 'name', 'model', 'os_version', 'signing_key', 'receiving_key', 'receiving_key_sig'];
    if (Object.keys(f).some((k) => !allowed.includes(k))) return this._error(s, 'bad_frame', f.id);
    if (this._codeLocked(s.addr)) return this._error(s, 'bad_code', f.id);
    const code = typeof f.code === 'string' ? f.code : '';
    const entry = Object.entries(this.store.data.codes).find(([k]) => safeEqual(k, code));
    const rec = entry?.[1];
    if (!rec || rec.used || rec.expires_ms < this.now()) {
      // 20 wrong tries per address per hour lock that address for the hour. Codes carry 40 random bits and
      // live 10 minutes, so guessing is not practical within the limit. A wrong try cannot be tied to one
      // code, so it does not void other people's codes.
      this.failures.get(s.addr).push(this.now());
      return this._error(s, 'bad_code', f.id);
    }
    let signing, receiving;
    try { signing = checkJwk(f.signing_key); receiving = checkJwk(f.receiving_key); } catch { return this._error(s, 'bad_frame', f.id); }
    if (!isStr(f.receiving_key_sig, 100) || !isStr(f.model ?? '', 40) || !isStr(f.os_version ?? '', 20)) return this._error(s, 'bad_frame', f.id);
    const name = typeof f.name === 'string' ? f.name.replace(/\p{Cf}/gu, '').trim() : '';
    if (name.length < 1 || name.length > 40) return this._error(s, 'bad_frame', f.id);
    if (!verifyES256(signing, `yueh-keybind-v1\nreceiving\n${thumbprint(receiving)}`, f.receiving_key_sig)) {
      return this._error(s, 'bad_signature', f.id);
    }
    rec.used = true;
    const id = ulid('cmp');
    this.computers[id] = {
      id, name, model: String(f.model || '').slice(0, 40), os_version: String(f.os_version || '').slice(0, 20),
      state: 'pending', online: false, signing_key: signing, receiving_key: receiving, receiving_key_sig: f.receiving_key_sig,
      fingerprint: fingerprint(signing), key_thumbprint: thumbprint(signing), created_at: iso(this.now()), agents: {},
      policy_version: 0, policy_jws: null,
    };
    this.store.save();
    s.computerId = id;
    s.state = 'enrolled_wait';
    this.enrolling.set(id, s);
    clearTimeout(s.authTimer);
    s.approvalTimer = setTimeout(() => { if (this.enrolling.get(id) === s) s.ws.close(1000, 'approval expired'); }, APPROVAL_LIFE_MS);
    s.approvalTimer.unref?.();
    this._send(s, 'enroll.pending', { computer_id: id }, f.id);
    // Relay raises the Face ID approval here (contract 8.1) with the keys in the item's `helper` field.
    this.onEvent('enroll_pending', { computer_id: id, name, fingerprint: fingerprint(signing) });
  }

  _enrollAgent(s, c, f) {
    const allowed = ['v', 'type', 'id', 'ts', 'agent_id', 'agent_key', 'agent_key_sig'];
    if (Object.keys(f).some((k) => !allowed.includes(k))) return this._error(s, 'bad_frame', f.id);
    if (typeof f.agent_id !== 'string' || !/^[a-z0-9-]{1,32}$/.test(f.agent_id)) return this._send(s, 'error', { code: 'bad_agent' }, f.id);
    let key;
    try { key = checkJwk(f.agent_key); } catch { return this._send(s, 'error', { code: 'bad_agent' }, f.id); }
    if (!verifyES256(c.signing_key, `yueh-keybind-v1\nagent\n${f.agent_id}\n${thumbprint(key)}`, f.agent_key_sig)) {
      return this._send(s, 'error', { code: 'bad_agent' }, f.id);
    }
    const others = Object.values(c.agents).filter((a) => a.agent_id !== f.agent_id && a.state !== 'revoked');
    if (others.length) return this._send(s, 'error', { code: 'bad_agent' }, f.id);
    c.agents[f.agent_id] = { agent_id: f.agent_id, state: 'pending', jwk: key, sig: f.agent_key_sig, fingerprint: fingerprint(key),
      key_thumbprint: thumbprint(key), at: iso(this.now()) };
    this.store.save();
    this._send(s, 'enroll_agent.pending', { agent_id: f.agent_id }, f.id);
    this.onEvent('enroll_agent_pending', { computer_id: c.id, agent_id: f.agent_id, fingerprint: fingerprint(key) });
  }

  _audit(s, c, f) {
    if (!Array.isArray(f.events) || f.events.length > 100) return this._error(s, 'bad_frame', f.id);
    // Prune for age first, so a resent event whose stored copy is pruned now is stored again, not acknowledged.
    const yearAgo = this.now() - 365 * 86400_000;
    const held = this.store.data.audit[c.id] || [];
    const store = held.filter((e) => e && Date.parse(e.received_at) > yearAgo);
    this.store.data.audit[c.id] = store;
    this.auditIds ||= new Map();
    if (store.length !== held.length) this.auditIds.delete(c.id);   // rebuilt from the store below
    const known = this.auditIds.get(c.id) || new Set(store.map((e) => e.event_id));
    this.auditIds.set(c.id, known);
    const hour = this.now() - 3600_000;
    const rate = ((this.auditRate ||= new Map()).get(c.id) || []).filter((t) => t > hour);
    this.auditRate.set(c.id, rate);
    const ids = [];
    let stored = 0;
    for (const e of f.events) {
      // Already stored: acknowledge again, whatever the quota.
      if (e && typeof e.event_id === 'string' && known.has(e.event_id)) { ids.push(e.event_id); continue; }
      if (rate.length + stored >= AUDIT_MAX_PER_HOUR) continue;   // later duplicates in the batch are still acknowledged
      if (!e || typeof e !== 'object' || !isStr(e.event_id, 40) || !e.event_id.startsWith('evt_')) continue;
      // Known fields only, short strings or small numbers and booleans. Anything else is not stored.
      const keys = Object.keys(e);
      if (keys.length > 40 || keys.some((k) => !AUDIT_FIELDS.has(k))) continue;
      if (Object.values(e).some((v) => !(v === null || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v)) || isStr(v, 300)))) continue;
      if (!RFC3339_Z.test(e.at || '') || !AUDIT_KINDS.has(e.kind) || !AUDIT_OUTCOMES.has(e.outcome) || !isStr(e.decided_by, 60)) continue;
      if (store.length >= AUDIT_MAX_PER_COMPUTER) continue;
      // An event about another computer is refused: a helper speaks only for itself.
      if (e.computer_id != null && e.computer_id !== c.id) continue;
      store.push({ ...e, received_at: iso(this.now()) }); known.add(e.event_id);
      ids.push(e.event_id);
      stored++;
    }
    try { this.store.save(); } catch (e) {
      // Not stored, so not acknowledged and not charged to the quota; the helper resends. The id cache is
      // rebuilt from what is on disk.
      this.auditIds.delete(c.id);
      throw e;
    }
    for (let i = 0; i < stored; i++) rate.push(this.now());
    this._send(s, 'audit.ack', { event_ids: ids }, f.id);
  }

  // ----- /v0 API (Yueh and the dashboard) -----

  async handleApi(req, res) {
    try { return await this._api(req, res); } catch (e) {
      this.onEvent('api_error', { error: String(e?.message || e).slice(0, 200) });
      if (!res.headersSent) { res.writeHead(500, { 'content-type': 'application/json' }); res.end('{"error":"internal"}'); }
      return true;
    }
  }

  async _api(req, res) {
    const url = new URL(req.url, 'http://local');
    const send = (code, body) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)); };
    const auth = req.headers.authorization || '';
    const p = url.pathname;
    // The path family picks the one credential that opens it: a vault route takes only the vault credential, every
    // other route only the /v0 token. A vault route is then served only by plugins' vaultApi, never by api.
    const vaultRoute = VAULT_ROUTE.test(p);
    const holds = (t) => typeof t === 'string' && t !== '' && safeEqual(auth, `Bearer ${t}`);
    // The vault also reads the list of computers (contract 2.2, 3.7): exactly GET /v0/computers, nothing else.
    const vaultRead = req.method === 'GET' && p === '/v0/computers';
    if (!(vaultRoute ? holds(this.vaultToken) : holds(this.apiToken) || (vaultRead && holds(this.vaultToken)))) {
      return send(401, { error: 'unauthorized' }), true;
    }
    let body = {};
    if (req.method === 'POST') {
      let raw = '';
      for await (const chunk of req) { raw += chunk; if (raw.length > MAX_FRAME) return send(413, { error: 'too_big' }), true; }
      try { body = raw ? strictParse(raw) : {}; } catch { return send(400, { error: 'bad_json' }), true; }
    }
    if (vaultRoute) {
      for (const pl of this.plugins) if (await pl.vaultApi?.(req, url, body, send, this)) return true;
      return send(404, { error: 'not_found' }), true;
    }
    let m;
    if (req.method === 'GET' && p === '/v0/computers') return send(200, { computers: Object.values(this.computers).map((c) => this.view(c)) }), true;
    if (req.method === 'POST' && p === '/v0/computers/enrollment-codes') return send(200, this.newCode()), true;
    if ((m = p.match(/^\/v0\/computers\/(cmp_[0-9A-Z]{26})(\/[a-z/]+)?$/))) {
      const c = this.computers[m[1]];
      if (!c) return send(404, { error: 'not_found' }), true;
      const sub = m[2] || '';
      if (req.method === 'GET' && sub === '') return send(200, { ...this.view(c), audit: (this.store.data.audit[c.id] || []).slice(-50) }), true;
      if (req.method === 'POST' && sub === '/approve') return send(...this.approve(c, body)), true;
      if (req.method === 'POST' && sub === '/agents/approve') return send(...this.approveAgent(c, body)), true;
      if (req.method === 'POST' && sub === '/policy') return send(...this.setPolicy(c, body)), true;
      if (req.method === 'POST' && sub === '/switches/off') return send(...this.switchesOff(c, body)), true;
    }
    if (req.method === 'POST' && p === '/v0/revocations') return send(...this.revoke(body)), true;
    if (req.method === 'POST' && p === '/v0/keys') return send(...this.setKeys(body)), true;
    for (const pl of this.plugins) if (await pl.api?.(req, url, body, send, this)) return true;
    return false;
  }

  view(c) {
    const h = c.health || {};
    return {
      id: c.id, name: c.name, model: c.model, os_version: c.inventory?.os?.version || c.os_version,
      helper_version: c.helper_version || null, state: c.state, online: this.sessions.has(c.id), last_contact: c.last_contact || null,
      fingerprint: c.fingerprint, key_thumbprint: c.key_thumbprint || null,
      pending_offs: this._pendingOffs(c),
      health: h.at ? { cpu_used_pct: h.cpu?.used_pct ?? null, mem_used_bytes: h.memory?.used_bytes ?? null, mem_total_bytes: h.memory?.total_bytes ?? null,
        disk_free_bytes: h.disk?.free_bytes ?? null, disk_total_bytes: h.disk?.total_bytes ?? null, helper: h.helper || null, at: h.at } : null,
      agents: Object.values(c.agents).map((a) => ({ id: a.agent_id, state: a.state, fingerprint: a.fingerprint, key_thumbprint: a.key_thumbprint || null })),
      switches: c.policy_applied?.switches || Object.fromEntries(SWITCHES.map((x) => [x, false])),
      policy: { version: c.policy_version, applied: c.policy_applied?.version === c.policy_version, offs: c.policy_applied?.offs || [] },
      checks: h.checks || [],
      versions: c.inventory ? { helper: c.inventory.helper || null, runtimes: c.inventory.runtimes || [],
        workers: (c.inventory.agents || []).map((a) => ({ agent_id: a.agent_id, worker: a.worker || null })) } : null,
    };
  }

  newCode() {
    let code = '';
    for (const b of crypto.randomBytes(8)) code += CODE_ALPHABET[b & 31];
    const expires = this.now() + 10 * 60_000;
    for (const [k, r] of Object.entries(this.store.data.codes)) if (r.used || r.expires_ms < this.now()) delete this.store.data.codes[k];
    this.store.data.codes[code] = { expires_ms: expires, used: false, wrong: 0 };
    this.store.save();
    return { code, expires_at: iso(expires) };
  }

  /** Stand-in for the Face ID approval in Relay's Needs-you flow. The caller must have shown `fingerprint`. */
  approve(c, body) {
    if (c.state !== 'pending') return [409, { error: 'not_pending' }];
    if (this.now() - Date.parse(c.created_at) > APPROVAL_LIFE_MS) { c.state = 'expired'; this.store.save(); return [409, { error: 'approval_expired' }]; }
    if (body.fingerprint !== c.fingerprint) return [409, { error: 'fingerprint_mismatch' }];
    c.state = 'active';
    c.approved_at = iso(this.now());
    this.store.save();
    for (const pl of this.plugins) pl.computerChanged?.(this, c);
    const s = this.enrolling.get(c.id);
    if (s) { this._send(s, 'enroll.done', { computer_id: c.id }); this.enrolling.delete(c.id); }
    this.onEvent('enrolled', { computer_id: c.id });
    return [200, { id: c.id, state: c.state }];
  }

  approveAgent(c, body) {
    const a = c.agents[body.agent_id];
    if (!a || a.state !== 'pending') return [409, { error: 'not_pending' }];
    if (this.now() - Date.parse(a.at) > APPROVAL_LIFE_MS) { a.state = 'expired'; this.store.save(); return [409, { error: 'approval_expired' }]; }
    if (body.fingerprint !== a.fingerprint) return [409, { error: 'fingerprint_mismatch' }];
    a.state = 'active';
    this.store.save();
    const s = this.sessions.get(c.id);
    if (s) this._send(s, 'enroll_agent.done', { agent_id: a.agent_id });
    return [200, { agent_id: a.agent_id, state: a.state }];
  }

  setPolicy(c, body) {
    let p;
    // Each signed object is at most 64 KB, so a welcome carrying both stays under the helper's 256 KB frame limit.
    if (!isStr(body.policy_jws, 65_536)) return [422, { error: 'bad_policy' }];
    try { p = verifyJws(body.policy_jws, 'yueh-policy+jws', this.trusted); } catch { return [422, { error: 'bad_signature' }]; }
    if (p.computer_id !== c.id) return [422, { error: 'wrong_computer' }];
    const life = checkLife(p, this.now());
    if (life) return [422, { error: life }];
    if (Object.keys(p).sort().join() !== 'auto_fixes,cleared_offs,computer_id,computer_key,delete_roots,dialog_rules,expires_at,issued_at,switches,v,version' || p.v !== 1
      || p.computer_key !== c.key_thumbprint
      || !p.switches || typeof p.switches !== 'object' || Object.keys(p.switches).sort().join() !== [...SWITCHES].sort().join()
      || Object.values(p.switches).some((x) => typeof x !== 'boolean')
      || !isStrList(p.cleared_offs, 200, 40) || !isStrList(p.auto_fixes, 4, 20) || p.auto_fixes.some((x) => !FIXES.has(x))
      || !isStrList(p.delete_roots, 10, 200) || !validDialogRules(p.dialog_rules)) return [422, { error: 'bad_policy' }];
    if (!(Number.isInteger(p.version) && p.version > (c.policy_version || 0))) return [409, { error: 'stale_version' }];
    if (c.state !== 'active') return [409, { error: 'not_active' }];
    c.policy_version = p.version;
    c.policy_jws = body.policy_jws;
    // Remember the first version that clears each pending Relay off; the Mac's report of applying it ends the off.
    for (const o of c.relay_offs || []) if (o && typeof o === 'object' && !Number.isInteger(o.cleared_by) && p.cleared_offs.includes(o.off_id)) o.cleared_by = p.version;
    this.store.save();
    const s = this.sessions.get(c.id);
    if (s) this._send(s, 'policy.update', { policy_jws: body.policy_jws });
    return [200, { version: p.version }];
  }

  switchesOff(c, body) {
    const list = Array.isArray(body.switches) ? body.switches : [];
    if (!list.length || list.some((x) => !SWITCHES.includes(x))) return [422, { error: 'bad_switch' }];
    // Each request gets Relay's own off id per switch. Saved first, then sent; resent at every sign-in until
    // the computer reports that id. Relay also enforces the off itself for messages (stage 5) and actions (stage 6).
    const offs = [...new Set(list)].map((x) => ({ switch: x, off_id: ulid('off') }));
    // One pending Relay off per switch: a newer request for the same switch replaces the older one.
    c.relay_offs = [...(c.relay_offs || []).filter((o) => o && typeof o === 'object' && !offs.some((n) => n.switch === o.switch)), ...offs];
    this.store.save();
    const s = this.sessions.get(c.id);
    if (s) this._send(s, 'policy.off', { switches: offs.map((o) => o.switch), offs });
    return [200, { switches: list, offs, delivered: !!s }];
  }

  revoke(body) {
    let r;
    try { r = verifyJws(body.revoke_jws, 'yueh-revoke+jws', this.trusted); } catch { return [422, { error: 'bad_signature' }]; }
    // The same checks the helper makes, so Relay never stores a revocation the helper would refuse.
    if (Object.keys(r).sort().join() !== 'agent_id,agent_key,at,computer_id,computer_key,subject,v' || r.v !== 1
      || !RFC3339_Z.test(r.at || '') || !isThumb(r.computer_key) || !isStr(r.computer_id, 40)) return [422, { error: 'bad_revocation' }];
    if (r.subject === 'computer' && (r.agent_id !== null || r.agent_key !== null)) return [422, { error: 'bad_revocation' }];
    if (r.subject === 'agent' && (typeof r.agent_id !== 'string' || !/^[a-z0-9-]{1,32}$/.test(r.agent_id) || !isThumb(r.agent_key))) return [422, { error: 'bad_revocation' }];
    const c = Object.hasOwn(this.computers, r.computer_id) ? this.computers[r.computer_id] : null;
    if (!c) return [404, { error: 'not_found' }];
    if (r.computer_key !== c.key_thumbprint) return [422, { error: 'wrong_key' }];
    const s = this.sessions.get(c.id) || this.enrolling.get(c.id);
    if (r.subject === 'computer') {
      if (c.state === 'revoked') return [200, { done: true, already: true }];
      c.state = 'revoked';
      c.revoke_jws = body.revoke_jws;
      c.revoked_at = iso(this.now());
      for (const a of Object.values(c.agents)) a.state = 'revoked';
      this.store.save();
      if (s) { this._send(s, 'revoke', { revoke_jws: body.revoke_jws }); s.ws.close(1000, 'revoked'); }
    } else if (r.subject === 'agent') {
      const a = c.agents[r.agent_id];
      if (!a) return [404, { error: 'not_found' }];
      // The revocation names the agent key it is about; one for an earlier key does not touch the current one.
      if (r.agent_key !== a.key_thumbprint) return [409, { error: 'other_key' }];
      if (a.state === 'revoked') return [200, { done: true, already: true }];
      a.state = 'revoked';
      a.revoke_jws = body.revoke_jws;
      this.store.save();
      if (s) this._send(s, 'revoke', { revoke_jws: body.revoke_jws });
    } else return [422, { error: 'bad_subject' }];
    this.onEvent('revoked', { computer_id: c.id, agent_id: r.agent_id || null });
    for (const pl of this.plugins) pl.computerChanged?.(this, c);
    return [200, { done: true }];
  }

  setKeys(body) {
    let k;
    if (!isStr(body.keys_jws, 65_536)) return [422, { error: 'bad_keys' }];
    try { k = verifyJws(body.keys_jws, 'yueh-keys+jws', this.trusted); } catch { return [422, { error: 'bad_signature' }]; }
    const life = checkLife(k, this.now());
    if (life) return [422, { error: life }];
    if (Object.keys(k).sort().join() !== 'agents,expires_at,issued_at,v,version' || k.v !== 1 || !Array.isArray(k.agents) || k.agents.length > 1000) return [422, { error: 'bad_keys' }];
    const ids = new Set();
    for (const a of k.agents) {
      if (!a || typeof a !== 'object' || Object.keys(a).sort().join() !== 'agent_id,computer_id,jwk') return [422, { error: 'bad_keys' }];
      if (typeof a.agent_id !== 'string' || !/^[a-z0-9-]{1,32}$/.test(a.agent_id) || !isStr(a.computer_id, 40) || ids.has(a.agent_id)) return [422, { error: 'bad_keys' }];
      try { checkJwk(a.jwk); } catch { return [422, { error: 'bad_keys' }]; }
      ids.add(a.agent_id);
    }
    if (!(Number.isInteger(k.version) && k.version > (this.store.data.keys?.version || 0))) return [409, { error: 'stale_version' }];
    this.store.data.keys = { version: k.version, jws: body.keys_jws };
    this.store.save();
    for (const s of this.sessions.values()) this._send(s, 'keys.update', { keys_jws: body.keys_jws });
    return [200, { version: k.version }];
  }

  close() {
    for (const pl of this.plugins) pl.close?.();
    for (const s of [...this.live]) s.ws.close(1001, 'shutdown');
  }
}
