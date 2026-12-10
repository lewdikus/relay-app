// Relay's message store for Yueh Helper (agent-to-agent messages). Spec: modules/messaging/docs/messaging.md and
// docs/architecture/interface-contract.md sections 4.3, 5.2, 7.6, 8 and 10.
// Mount: new HelperHub({ ..., plugins: [messagePlugin(store)] }) with store = new MessageStore({ file }).
// The hub calls plugin.frame() for `msg.send` and `msg.ack`, plugin.welcome() after each sign-in and plugin.api() for
// the /v0/messages and /v0/threads routes, after its own bearer-token check.
//
// What Relay does with a message: checks the sender's signature against the agent key it holds for that computer,
// the schema, size, secret shapes, both computers' messaging switches and the rate limits; stores it; hands it to
// the recipient's computer; and keeps the state each helper reports. It never turns a message into a task, an
// approval or a grant: the payload has no field for one, and an extra field is refused.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { b64u, strictParse, verifyES256 } from './helper-hub.mjs';

export const TYP = 'yueh-msg+jws';
export const MAX_BODY = 8000;
export const MAX_LIFE_MS = 7 * 24 * 3600_000;
export const MAX_JWS = 48 * 1024;
export const LIMITS = { perMinute: 6, perHour: 60, perPairPerHour: 30, perThreadPerDay: 50, queuePerRecipient: 200,
  loopChain: 10, loopWindowMs: 15 * 60_000 };
export const STATES = ['queued', 'accepted', 'delivered', 'done', 'failed', 'interrupted', 'expired', 'rejected', 'paused'];
const RANK = { queued: 1, paused: 1, accepted: 2, delivered: 3, done: 4, failed: 4, interrupted: 4, expired: 4, rejected: 4 };
const TERMINAL = new Set(['done', 'failed', 'interrupted', 'expired', 'rejected']);
const ACK_STATES = new Set(['accepted', 'delivered', 'done', 'failed', 'interrupted', 'expired', 'rejected']);
const REDELIVER_MS = 60_000;
const KEEP_MS = 365 * 24 * 3600_000;
const MAX_STORED = 20_000;
const ULID = '[0-9A-HJKMNP-TV-Z]{26}';
const ID = (p) => new RegExp(`^${p}_${ULID}$`);
const MSG_RE = ID('msg'), THR_RE = ID('thr'), CMP_RE = ID('cmp');
const AGENT_RE = /^[a-z0-9-]{1,32}$/;
const REASON_RE = /^[a-z_]{1,40}$/;
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
const isoOk = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(s) && !Number.isNaN(Date.parse(s));

// Text that looks like a secret even when Relay knows no delivered value: the same shapes as the helper's check
// (`SecretShapes` in modules/messaging). A 40-character hex string is not matched, because commit ids are common.
const SECRET_SHAPES = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/, /\bsk-ant-[A-Za-z0-9_-]{20,}/, /\bsk-[A-Za-z0-9_-]{32,}/, /\bgh[pousr]_[A-Za-z0-9]{30,}/,
  /\bgithub_pat_[A-Za-z0-9_]{30,}/, /\bxox[abposr]-[A-Za-z0-9-]{10,}/, /\b(AKIA|ASIA)[A-Z0-9]{16}\b/, /\bAIza[0-9A-Za-z_-]{35}\b/,
  /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/, /\bbearer\s+[A-Za-z0-9._~+/=-]{24,}/i,
  /\b(api[_-]?key|secret|token|password|passwd)\s*[:=]\s*["']?[A-Za-z0-9._~+/=-]{16,}/i,
];
export const looksLikeSecret = (text) => SECRET_SHAPES.some((re) => re.test(text));

const validBody = (s) => typeof s === 'string' && s.length > 0 && [...s].length <= MAX_BODY
  && ![...s].some((ch) => { const n = ch.codePointAt(0); return (n < 0x20 && n !== 10 && n !== 13 && n !== 9) || n === 0x7f; });

/** Checks a payload field by field. Returns the clean payload or a reason code. */
export function checkPayload(p) {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return { reason: 'bad_request' };
  if (Object.keys(p).sort().join() !== 'body,created_at,expires_at,from,msg_id,reply_to,thread_id,to,v') return { reason: 'bad_request' };
  const { from, to } = p;
  if (p.v !== 1 || !MSG_RE.test(p.msg_id) || !THR_RE.test(p.thread_id)) return { reason: 'bad_request' };
  if (!from || typeof from !== 'object' || Object.keys(from).sort().join() !== 'agent_id,computer_id'
    || !AGENT_RE.test(from.agent_id) || !CMP_RE.test(from.computer_id)) return { reason: 'bad_request' };
  if (!to || typeof to !== 'object' || Object.keys(to).sort().join() !== 'agent_id' || !AGENT_RE.test(to.agent_id)) return { reason: 'bad_request' };
  if (p.reply_to !== null && !MSG_RE.test(p.reply_to)) return { reason: 'bad_request' };
  if (!validBody(p.body) || !isoOk(p.created_at) || !isoOk(p.expires_at)) return { reason: 'bad_request' };
  const c = Date.parse(p.created_at), e = Date.parse(p.expires_at);
  if (!(e > c) || e - c > MAX_LIFE_MS) return { reason: 'bad_request' };
  return { payload: p, created: c, expires: e };
}

export class MessageStore {
  /**
   * @param {object} [o]
   * @param {string} [o.file]   JSON store; omit for memory only
   * @param {function} [o.now]
   * @param {number} [o.sweepMs] how often it expires and redelivers (default 5 s); 0 turns the timer off (tests call tick())
   */
  constructor({ file, now = Date.now, sweepMs = 5000 } = {}) {
    this.file = file;
    this.now = now;
    this.sweepMs = sweepMs;
    this.data = { seq: 0, messages: {}, threads: {} };
    if (file && fs.existsSync(file)) this.data = { ...this.data, ...JSON.parse(fs.readFileSync(file, 'utf8')) };
    this.hub = null;
    this.timer = null;
  }

  attach(hub) {
    this.hub = hub;
    if (this.sweepMs > 0 && !this.timer) { this.timer = setInterval(() => this.tick(), this.sweepMs); this.timer.unref?.(); }
  }
  close() { if (this.timer) clearInterval(this.timer); this.timer = null; }

  save() {
    if (!this.file) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  _event(kind, d) { this.hub?.onEvent?.(kind, d); }
  _computer(id) { return this.hub?.computers?.[id]; }
  _session(id) { const s = this.hub?.sessions?.get(id); return s && s.state === 'ready' ? s : null; }

  /** The computer last reported this switch on, and Relay holds no pending off for it. */
  _switchOn(c, name) {
    return c?.state === 'active' && c.policy_applied?.switches?.[name] === true && !this.hub._pendingOffs(c).some((o) => o.switch === name);
  }

  _all() { return Object.values(this.data.messages); }

  // ----- frames from helpers -----

  /** `msg.send`: a sender's helper hands over a signed message. Answers `msg.status` either way. */
  onSend(hub, s, c, f) {
    this.attach(hub);
    let hint = null;
    const answer = (state, reason, extra = {}) => {
      hub._send(s, 'msg.status', { msg_id: hint, state, ...(reason ? { reason } : {}), ...extra }, f.id);
      return true;
    };
    const jws = f.msg_jws;
    if (Object.keys(f).some((k) => !['v', 'type', 'id', 'ts', 'msg_jws'].includes(k)) || typeof jws !== 'string' || Buffer.byteLength(jws) > MAX_JWS) {
      return hub._error(s, 'bad_frame', f.id), true;
    }
    const parts = jws.split('.');
    let header, payload;
    try {
      if (parts.length !== 3) throw new Error('jws');
      header = strictParse(b64u.dec(parts[0]).toString('utf8'));
      payload = strictParse(b64u.dec(parts[1]).toString('utf8'));
    } catch { return hub._error(s, 'bad_frame', f.id), true; }
    if (typeof payload?.msg_id === 'string' && MSG_RE.test(payload.msg_id)) hint = payload.msg_id;
    if (!hint) return hub._error(s, 'bad_frame', f.id), true;
    const checked = checkPayload(payload);
    if (checked.reason || Object.keys(header).sort().join() !== 'alg,kid,typ' || header.alg !== 'ES256' || header.typ !== TYP) {
      return answer('rejected', 'bad_request');
    }
    const p = checked.payload;
    // The sender: this computer, an active agent of it, the key Relay holds for it.
    const a = c.agents?.[p.from.agent_id];
    if (p.from.computer_id !== c.id || !a || a.state !== 'active' || !a.jwk || !a.key_thumbprint || header.kid !== a.key_thumbprint
      || !verifyES256(a.jwk, `${parts[0]}.${parts[1]}`, parts[2])) return answer('rejected', 'unknown_sender');
    // A repeat of a message already stored: only its current state is answered.
    const old = this.data.messages[p.msg_id];
    if (old) {
      if (old.from.computer_id !== c.id || old.from.agent_id !== p.from.agent_id) return answer('rejected', 'bad_request');
      return answer(old.state, old.reason ?? undefined, { thread_id: old.thread_id });
    }
    const t = this.now();
    if (!this._switchOn(c, 'messaging')) return answer('rejected', 'switch_off');
    if (Date.parse(p.created_at) > t + 60_000 || Date.parse(p.created_at) < t - 10 * 60_000) return answer('rejected', 'clock_skew');
    if (Date.parse(p.expires_at) <= t) return answer('expired', 'expired');
    if (looksLikeSecret(p.body)) return answer('rejected', 'secret_in_text');
    // The recipient: an active agent on an active computer.
    const target = Object.values(hub.computers).find((x) => x.state === 'active' && x.agents?.[p.to.agent_id]?.state === 'active');
    if (!target || (target.id === c.id && p.to.agent_id === p.from.agent_id)) return answer('rejected', 'unknown_agent');
    const open = this._all().filter((m) => m.to.agent_id === p.to.agent_id && !TERMINAL.has(m.state)).length;
    if (open >= LIMITS.queuePerRecipient) return answer('rejected', 'recipient_queue_full');
    // Rates: counted over messages Relay stored.
    const limited = this._rate(p, t);
    if (limited) return answer('rejected', 'rate_limited', { retry_after_s: limited });
    const thread = this.data.threads[p.thread_id] ?? { thread_id: p.thread_id, paused: false, continued_at: 0 };
    if (thread.paused) return answer('paused', 'thread_paused');
    const loop = this._loop(p, t, thread);
    if (loop || this._threadCount(p.thread_id, t, thread) >= LIMITS.perThreadPerDay) {
      thread.paused = true; thread.paused_at = t; thread.paused_reason = loop ? 'loop' : 'thread_limit';
      this.data.threads[p.thread_id] = thread;
      this._write();
      this._event('thread_paused', { thread_id: p.thread_id, reason: thread.paused_reason, agents: [p.from.agent_id, p.to.agent_id] });
      return answer('paused', 'thread_paused');
    }
    this.data.threads[p.thread_id] = thread;
    const seq = ++this.data.seq;
    this.data.messages[p.msg_id] = { seq, msg_id: p.msg_id, from: p.from, to: { agent_id: p.to.agent_id }, to_computer_id: target.id,
      thread_id: p.thread_id, reply_to: p.reply_to, body: p.body, created_at: p.created_at, expires_at: p.expires_at, msg_jws: jws,
      state: 'queued', state_at: iso(t), reason: null, stored_at: t, pushed: 'queued' };
    this._prune(t);
    this._write();
    this._event('message', { msg_id: p.msg_id, from: p.from.agent_id, to: p.to.agent_id, thread_id: p.thread_id, state: 'queued' });
    answer('queued', undefined, { thread_id: p.thread_id });
    this._dispatch(this.data.messages[p.msg_id]);
    return true;
  }

  /** Seconds until the first rate window frees, or 0 when this message is within every limit. */
  _rate(p, t) {
    const own = this._all().filter((m) => m.from.agent_id === p.from.agent_id && m.from.computer_id === p.from.computer_id);
    const wait = (rows, windowMs, max) => {
      const times = rows.map((m) => m.stored_at).filter((x) => t - x < windowMs).sort((x, y) => x - y);
      return times.length >= max ? Math.max(1, Math.ceil((times[times.length - max] + windowMs - t) / 1000)) : 0;
    };
    return Math.max(wait(own, 60_000, LIMITS.perMinute), wait(own, 3600_000, LIMITS.perHour),
      wait(own.filter((m) => m.to.agent_id === p.to.agent_id), 3600_000, LIMITS.perPairPerHour));
  }

  _threadCount(threadId, t, thread) {
    return this._all().filter((m) => m.thread_id === threadId && t - m.stored_at < 24 * 3600_000 && m.stored_at > (thread.continued_at ?? 0)).length;
  }

  /** True when this message would be the 10th alternating one between the same two agents within 15 minutes. */
  _loop(p, t, thread) {
    const pair = [p.from.agent_id, p.to.agent_id].sort().join('|');
    const rows = this._all().filter((m) => [m.from.agent_id, m.to.agent_id].sort().join('|') === pair
      && t - m.stored_at < LIMITS.loopWindowMs && m.stored_at > (thread.continued_at ?? 0)).sort((x, y) => x.stored_at - y.stored_at);
    let chain = 1, last = p.from.agent_id;
    for (let i = rows.length - 1; i >= 0; i--) {
      if (rows[i].from.agent_id === last) break;     // the same agent twice in a row ends the alternation
      chain++; last = rows[i].from.agent_id;
    }
    return chain >= LIMITS.loopChain;
  }

  /** `msg.ack`: the recipient's helper reports the state of a message. */
  onAck(hub, s, c, f) {
    this.attach(hub);
    if (Object.keys(f).some((k) => !['v', 'type', 'id', 'ts', 'msg_id', 'state', 'reason'].includes(k))
      || !MSG_RE.test(f.msg_id) || !ACK_STATES.has(f.state) || (f.reason !== undefined && !REASON_RE.test(f.reason))) {
      return hub._error(s, 'bad_frame', f.id), true;
    }
    const m = this.data.messages[f.msg_id];
    // Only the computer the message was handed to may report on it. Anything else is ignored.
    if (!m || m.to_computer_id !== c.id) return true;
    this._set(m, f.state, f.reason ?? null);
    return true;
  }

  /** Moves a message to a state. A state never moves back, and a finished message stays as it ended. */
  _set(m, state, reason) {
    if (TERMINAL.has(m.state) || (RANK[state] ?? 0) < (RANK[m.state] ?? 0)) return false;
    if (m.state === state && (m.reason ?? null) === (reason ?? null)) return false;
    const changed = m.state !== state;
    m.state = state; m.reason = reason ?? null; m.state_at = iso(this.now());
    if (TERMINAL.has(state)) delete m.msg_jws;
    this._write();
    if (changed) this._event('message', { msg_id: m.msg_id, from: m.from.agent_id, to: m.to.agent_id, thread_id: m.thread_id, state, reason: m.reason });
    this._push(m);
    return true;
  }

  /** Tells the sender's computer the new state, if it is online. */
  _push(m) {
    const s = this._session(m.from.computer_id);
    if (!s) return;
    this.hub._send(s, 'msg.status', { msg_id: m.msg_id, state: m.state, ...(m.reason ? { reason: m.reason } : {}) });
    m.pushed = m.state;
  }

  /** Hands a message to the recipient's computer when it is online and messaging is on there. */
  _dispatch(m) {
    if (m.state !== 'queued' || !m.msg_jws) return false;
    const t = this.now();
    if (m.last_dispatch && t - m.last_dispatch < REDELIVER_MS) return false;
    const c = this._computer(m.to_computer_id), s = this._session(m.to_computer_id);
    if (!c || !s || !this._switchOn(c, 'messaging')) return false;
    this.hub._send(s, 'msg.deliver', { msg_jws: m.msg_jws });
    m.last_dispatch = t;
    return true;
  }

  /** After a sign-in: the recipient gets what waits for it, and the sender learns what changed while it was away. */
  welcome(hub, s, c) {
    this.attach(hub);
    for (const m of this._all().sort((x, y) => x.seq - y.seq)) {
      if (m.from.computer_id === c.id && m.pushed !== m.state) this._push(m);
      if (m.to_computer_id === c.id && m.state === 'queued') { delete m.last_dispatch; this._dispatch(m); }
    }
    this._write();
  }

  /** Expires what ran out and hands waiting messages to computers that came back or turned messaging on. */
  tick() {
    if (!this.hub) return;
    const t = this.now();
    for (const m of this._all()) {
      if (!TERMINAL.has(m.state) && Date.parse(m.expires_at) <= t) { this._set(m, 'expired', 'expired'); continue; }
      if (m.state === 'queued') this._dispatch(m);
    }
  }

  _prune(t) {
    const all = this._all();
    for (const m of all) if (TERMINAL.has(m.state) && t - m.stored_at > KEEP_MS) delete this.data.messages[m.msg_id];
    if (all.length > MAX_STORED) {
      for (const m of all.filter((x) => TERMINAL.has(x.state)).sort((x, y) => x.seq - y.seq).slice(0, all.length - MAX_STORED)) delete this.data.messages[m.msg_id];
    }
  }

  _write() { try { this.save(); } catch (e) { this._event('message_store_error', { error: String(e?.message || e).slice(0, 200) }); } }

  // ----- /v0 -----

  view(m) {
    return { msg_id: m.msg_id, from: m.from, to: m.to, thread_id: m.thread_id, reply_to: m.reply_to, body: m.body, created_at: m.created_at,
      state: m.state, state_at: m.state_at, reason: m.reason };
  }

  list(since, limit) {
    const rows = this._all().filter((m) => m.seq > since).sort((x, y) => x.seq - y.seq).slice(0, limit);
    return { messages: rows.map((m) => this.view(m)), cursor: String(rows.length ? rows[rows.length - 1].seq : since) };
  }

  /** Luke's answer to "continue this thread?". Counters start again from now. */
  cont(threadId, keep) {
    const th = this.data.threads[threadId];
    if (!th) return [404, { error: 'not_found' }];
    if (!keep) { th.paused = false; th.continued_at = this.now(); delete th.paused_reason; }
    this._write();
    this._event('thread_continue', { thread_id: threadId, continued: !keep });
    return [200, { thread_id: threadId, paused: th.paused }];
  }
}

/** Hub plugin: `msg.send` and `msg.ack` frames, the redelivery after a sign-in, and the /v0 message routes. */
export function messagePlugin(store) {
  return {
    frame(hub, s, c, f) {
      if (f.type === 'msg.send') return store.onSend(hub, s, c, f);
      if (f.type === 'msg.ack') return store.onAck(hub, s, c, f);
      return false;
    },
    welcome(hub, s, c) { store.welcome(hub, s, c); },
    async api(req, url, body, send, hub) {
      store.attach(hub);
      const p = url.pathname;
      let m;
      if (req.method === 'GET' && p === '/v0/messages') {
        const since = url.searchParams.get('since') ?? '0';
        const limit = url.searchParams.get('limit') ?? '100';
        if (!/^[0-9]{1,16}$/.test(since) || Number(since) > store.data.seq) return send(400, { error: 'bad_cursor' }), true;
        if (!/^[0-9]{1,3}$/.test(limit) || Number(limit) < 1) return send(400, { error: 'bad_limit' }), true;
        return send(200, store.list(Number(since), Math.min(500, Number(limit)))), true;
      }
      if (req.method === 'GET' && p === '/v0/threads') {
        const threads = Object.values(store.data.threads).map((th) => ({
          thread_id: th.thread_id,
          paused: Boolean(th.paused),
          paused_reason: th.paused_reason ?? null,
        }));
        return send(200, { threads }), true;
      }
      if (req.method === 'GET' && (m = p.match(/^\/v0\/threads\/(thr_[0-9A-HJKMNP-TV-Z]{26})$/))) {
        const th = store.data.threads[m[1]];
        if (!th) return send(404, { error: 'not_found' }), true;
        return send(200, { thread_id: th.thread_id, paused: th.paused, paused_reason: th.paused_reason ?? null,
          messages: store._all().filter((x) => x.thread_id === m[1]).sort((x, y) => x.seq - y.seq).map((x) => store.view(x)) }), true;
      }
      if (req.method === 'POST' && (m = p.match(/^\/v0\/threads\/(thr_[0-9A-HJKMNP-TV-Z]{26})\/continue$/))) {
        if (Object.keys(body).some((k) => k !== 'continue') || (body.continue !== undefined && typeof body.continue !== 'boolean')) return send(400, { error: 'bad_request' }), true;
        return send(...store.cont(m[1], body.continue === false)), true;
      }
      return false;
    },
  };
}
