// Relay's side of signed updates for Yueh Helper (contract section 7.5, stage 4).
// Mount: new HelperHub({ ..., plugins: [releasePlugin(store)] }), and send GET /releases/<file> to
// store.handleDownload(req, res) before any token check (the files are public on the tailnet; the helper checks
// each one against the signed manifest's SHA-256).
//
// Relay never decides what a computer installs: it stores manifests signed by the release key, passes them on, and
// records what each helper reports. The release key's public JWK is given to the store; Relay never holds the key.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { checkJwk, thumbprint, verifyJws } from './helper-hub.mjs';

export const RELEASE_TYP = 'yueh-release+jws';
const COMPONENTS = ['helper', 'relay-worker', 'relay-ask', 'claude-code', 'codex', 'agy'];
const MAX_LIFE_MS = 14 * 86400_000;
const MAX_FILE = 200 * 1024 * 1024;
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const CMP = /^cmp_[0-9A-Z]{26}$/;
const STATES = ['pending', 'waiting_idle', 'downloading', 'swapping', 'checking', 'done', 'rolled_back', 'failed', 'skipped', 'refused'];
const isIso = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/.test(s) && !Number.isNaN(Date.parse(s));
// A stored release reaches a computer only if its signed list names that computer. Releases stored before the
// list became required (null list) are never offered.
const targets = (m, cid) => Array.isArray(m?.computers) && m.computers.includes(cid);
const short = (v, n = 80) => (typeof v === 'string' ? v.slice(0, n) : null);

/** Checks the parts of a manifest Relay relies on. The helper checks every field again itself. */
export function checkManifest(m, now) {
  const keys = Object.keys(m || {}).sort().join(',');
  if (keys !== 'channel,components,computers,expires_at,issued_at,sequence,v' || m.v !== 1) return 'manifest_invalid';
  if (!Number.isSafeInteger(m.sequence) || m.sequence < 1) return 'manifest_invalid';
  if (!isIso(m.issued_at) || !isIso(m.expires_at)) return 'manifest_invalid';
  const life = Date.parse(m.expires_at) - Date.parse(m.issued_at);
  if (life <= 0 || life > MAX_LIFE_MS) return 'manifest_invalid';
  if (Date.parse(m.expires_at) <= now) return 'expired';
  // Every release names its computers; there is no "all" (a null list is refused here and on the Mac).
  if (!(Array.isArray(m.computers) && m.computers.length >= 1 && m.computers.length <= 100
    && m.computers.every((c) => CMP.test(c)) && new Set(m.computers).size === m.computers.length)) return 'manifest_invalid';
  if (!Array.isArray(m.components) || m.components.length < 1 || m.components.length > COMPONENTS.length) return 'manifest_invalid';
  const names = m.components.map((c) => c?.name);
  if (names.some((n) => !COMPONENTS.includes(n)) || new Set(names).size !== names.length) return 'manifest_invalid';
  if (m.components.some((c) => typeof c.version !== 'string' || !/^[0-9A-Za-z][0-9A-Za-z.+_-]{0,39}$/.test(c.version))) return 'manifest_invalid';
  return null;
}

export class ReleaseStore {
  /**
   * @param {object} o
   * @param {object[]} o.releaseKeys  release public JWKs (not the authority key)
   * @param {string} [o.file]         JSON store; omit for memory only
   * @param {string} o.filesDir       folder served at /releases/
   */
  constructor({ releaseKeys, file, filesDir, now = () => Date.now() }) {
    this.trusted = Object.fromEntries(releaseKeys.map((k) => [thumbprint(checkJwk(k)), checkJwk(k)]));
    this.file = file;
    this.filesDir = filesDir;
    this.now = now;
    fs.mkdirSync(filesDir, { recursive: true, mode: 0o700 });
    this.data = { releases: [], offers: {}, versions: {}, history: {} };
    if (file && fs.existsSync(file)) {
      try { this.data = { ...this.data, ...JSON.parse(fs.readFileSync(file, 'utf8')) }; } catch { /* a damaged store starts empty; manifests can be posted again */ }
    }
  }

  save() {
    if (!this.file) return;
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  /** POST /v0/releases {manifest_jws} */
  addRelease(body) {
    if (!body || typeof body.manifest_jws !== 'string' || body.manifest_jws.length > 64 * 1024) return [422, { error: 'manifest_invalid' }];
    let m;
    try { m = verifyJws(body.manifest_jws, RELEASE_TYP, this.trusted); } catch { return [422, { error: 'bad_signature' }]; }
    const why = checkManifest(m, this.now());
    if (why) return [422, { error: why }];
    const top = Math.max(0, ...this.data.releases.map((r) => r.sequence));
    if (m.sequence <= top) return [409, { error: 'sequence_not_newer', latest: top }];
    // Files served from this Relay must already be uploaded, with the size the manifest names.
    for (const f of this._files(m)) {
      const local = this._localName(f.url);
      if (local === null) continue;   // a vendor address
      const st = local && fs.statSync(path.join(this.filesDir, local), { throwIfNoEntry: false });
      if (!st || st.size !== f.size) return [422, { error: 'file_missing', file: local || f.url }];
    }
    this.data.releases.push({ sequence: m.sequence, manifest_jws: body.manifest_jws, manifest: m, added_at: new Date(this.now()).toISOString() });
    this.data.releases.sort((a, b) => a.sequence - b.sequence);
    this.save();
    return [201, { sequence: m.sequence }];
  }

  _files(m) {
    const out = [];
    for (const c of m.components) {
      if (Array.isArray(c.files)) out.push(...c.files);
      else if (typeof c.url === 'string') out.push({ url: c.url, size: c.size });
    }
    return out;
  }

  /** The file name under /releases/ for an address on this Relay, null for any other host, '' if malformed. */
  _localName(url) {
    let u;
    try { u = new URL(url); } catch { return ''; }
    const m = u.pathname.match(/^\/releases\/([^/]+)$/);
    if (!m) return null;
    return FILE_NAME.test(m[1]) ? m[1] : '';
  }

  release(seq) { return this.data.releases.find((r) => r.sequence === seq) || null; }

  /** The newest manifest offered to this computer that names it and has not expired. */
  offerFor(computerId) {
    const seq = this.data.offers[computerId];
    const r = seq ? this.release(seq) : null;
    if (!r || Date.parse(r.manifest.expires_at) <= this.now()) return null;
    if (!targets(r.manifest, computerId)) return null;
    return r;
  }

  /** POST /v0/releases/<seq>/offer {computers:[...]} — offers a release to computers it names (one first, by default). */
  offer(hub, seq, body) {
    const r = this.release(seq);
    if (!r) return [404, { error: 'not_found' }];
    if (Date.parse(r.manifest.expires_at) <= this.now()) return [409, { error: 'expired' }];
    const asked = body?.computers;
    if (!Array.isArray(asked) || asked.length < 1 || asked.length > 100 || !asked.every((c) => CMP.test(c))) return [400, { error: 'bad_computers' }];
    const sent = [], queued = [], refused = [];
    for (const cid of asked) {
      const c = hub.computers[cid];
      if (!c || c.state !== 'active') { refused.push({ computer_id: cid, reason: 'unknown_computer' }); continue; }
      if (!targets(r.manifest, cid)) { refused.push({ computer_id: cid, reason: 'not_targeted' }); continue; }
      this.data.offers[cid] = seq;
      const s = hub.sessions.get(cid);
      if (s) { hub._send(s, 'update.offer', { manifest_jws: r.manifest_jws }); sent.push(cid); } else queued.push(cid);
    }
    this.save();
    hub.onEvent('release_offered', { sequence: seq, sent, queued, refused });
    return [200, { sequence: seq, sent, queued, refused }];
  }

  /** `update.status` from a helper: kept per computer, newest 200. */
  status(c, f) {
    const row = {
      at: new Date(this.now()).toISOString(), update_id: short(f.update_id, 40), component: COMPONENTS.includes(f.component) ? f.component : null,
      from: short(f.from, 40), to: short(f.to, 40), state: STATES.includes(f.state) ? f.state : 'unknown', reason: short(f.reason, 80),
      tries: Number.isSafeInteger(f.tries) ? f.tries : null, sequence: Number.isSafeInteger(f.sequence) ? f.sequence : null,
    };
    const h = (this.data.history[c.id] ||= []);
    h.push(row);
    if (h.length > 200) h.splice(0, h.length - 200);
    this.save();
  }

  /** `update.versions` from a helper: what is installed and where each update stands. */
  versions(c, f) {
    const rw = f.relay_worker && typeof f.relay_worker === 'object' && !Array.isArray(f.relay_worker)
      ? Object.fromEntries(Object.entries(f.relay_worker).slice(0, 10).map(([k, v]) => [short(k, 32), short(v, 60)])) : {};
    const items = Array.isArray(f.items) ? f.items.slice(0, 8).map((i) => ({
      update_id: short(i?.update_id, 40), component: COMPONENTS.includes(i?.component) ? i.component : null, from: short(i?.from, 40),
      to: short(i?.to, 40), state: STATES.includes(i?.state) ? i.state : 'unknown', reason: short(i?.reason, 80),
      tries: Number.isSafeInteger(i?.tries) ? i.tries : null, at: isIso(i?.at) ? i.at : null,
    })) : [];
    this.data.versions[c.id] = {
      at: new Date(this.now()).toISOString(), helper: short(f.helper, 40), claude_code: short(f.claude_code, 40), relay_worker: rw,
      codex: short(f.codex, 40), agy: short(f.agy, 40),
      relay_ask: short(f.relay_ask, 60), manifest_sequence: Number.isSafeInteger(f.manifest_sequence) ? f.manifest_sequence : null, items,
    };
    // A helper reports a state change only while signed in. A change made while it was offline (for example a
    // rollback found at startup) arrives in this frame instead: add it to the history so the list is complete.
    const h = (this.data.history[c.id] ||= []);
    for (const i of items) {
      if (!i.update_id) continue;
      const last = [...h].reverse().find((r) => r.update_id === i.update_id);
      if (last && last.state === i.state && last.reason === i.reason && last.tries === i.tries) continue;
      h.push({ at: i.at || new Date(this.now()).toISOString(), update_id: i.update_id, component: i.component, from: i.from, to: i.to,
        state: i.state, reason: i.reason, tries: i.tries, sequence: this.data.versions[c.id].manifest_sequence });
    }
    if (h.length > 200) h.splice(0, h.length - 200);
    this.save();
  }

  /** GET /v0/versions — the version view: installed, target, and the state of each update, per computer. */
  view(hub) {
    const computers = Object.values(hub.computers).filter((c) => c && c.state === 'active').map((c) => {
      const v = this.data.versions[c.id] || null;
      const r = this.offerFor(c.id);
      const target = r ? Object.fromEntries(r.manifest.components.map((x) => [x.name, x.version])) : {};
      const installed = v ? {
        helper: v.helper, 'relay-worker': v.relay_worker, 'relay-ask': v.relay_ask,
        'claude-code': v.claude_code, codex: v.codex ?? null, agy: v.agy ?? null,
      } : null;
      const behind = [];
      if (installed) {
        for (const [name, want] of Object.entries(target)) {
          const have = installed[name];
          const ok = name === 'relay-worker' ? Object.values(have || {}).every((x) => x === want) && Object.keys(have || {}).length > 0 : have === want;
          if (!ok) behind.push(name);
        }
      }
      return {
        computer_id: c.id, name: c.name, online: hub.sessions.has(c.id), last_contact: c.last_contact || null,
        updates_switch: c.policy_applied?.switches?.updates === true,
        installed, reported_at: v?.at || null, offered_sequence: r?.sequence ?? null, target, behind,
        items: v?.items || [], recent: (this.data.history[c.id] || []).slice(-20),
      };
    });
    return { computers, latest_release: this.data.releases.at(-1)?.sequence ?? null };
  }

  listReleases() {
    return this.data.releases.map((r) => ({
      sequence: r.sequence, channel: r.manifest.channel, issued_at: r.manifest.issued_at, expires_at: r.manifest.expires_at,
      computers: r.manifest.computers, components: r.manifest.components.map((c) => ({ name: c.name, version: c.version })),
      offered_to: Object.entries(this.data.offers).filter(([, s]) => s === r.sequence).map(([cid]) => cid), added_at: r.added_at,
    }));
  }

  /** PUT /v0/releases/files/<name> (raw body, at most 200 MB). A name is written once: the same bytes again is fine. */
  async putFile(req, name) {
    if (!FILE_NAME.test(name)) return [400, { error: 'bad_name' }];
    const dest = path.join(this.filesDir, name);
    const tmp = path.join(this.filesDir, `.upload-${crypto.randomBytes(8).toString('hex')}`);
    const hash = crypto.createHash('sha256');
    let size = 0;
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try {
      for await (const chunk of req) {
        size += chunk.length;
        if (size > MAX_FILE) { fs.closeSync(fd); fs.rmSync(tmp, { force: true }); return [413, { error: 'too_big' }]; }
        hash.update(chunk);
        fs.writeSync(fd, chunk);
      }
      fs.fsyncSync(fd);
    } finally { try { fs.closeSync(fd); } catch {} }
    const sha256 = hash.digest('hex');
    if (fs.existsSync(dest)) {
      const old = crypto.createHash('sha256').update(fs.readFileSync(dest)).digest('hex');
      fs.rmSync(tmp, { force: true });
      return old === sha256 ? [200, { name, size, sha256, already: true }] : [409, { error: 'exists' }];
    }
    fs.renameSync(tmp, dest);
    return [201, { name, size, sha256 }];
  }

  /** GET /releases/<name>, no token. Returns true when it handled the request. */
  handleDownload(req, res) {
    const u = new URL(req.url, 'http://local');
    const m = u.pathname.match(/^\/releases\/([^/]+)$/);
    if (!m) return false;
    if (req.method !== 'GET' || !FILE_NAME.test(m[1])) { res.writeHead(404); res.end(); return true; }
    const p = path.join(this.filesDir, m[1]);
    const st = fs.statSync(p, { throwIfNoEntry: false });
    if (!st?.isFile()) { res.writeHead(404); res.end(); return true; }
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': st.size, 'cache-control': 'no-store' });
    fs.createReadStream(p).pipe(res);
    return true;
  }
}

/** Hub plugin: `update.status` and `update.versions` frames, the offer at sign-in, and the /v0 release routes. */
export function releasePlugin(store) {
  return {
    frame(hub, s, c, f) {
      if (f.type === 'update.status') { store.status(c, f); hub.onEvent('update_status', { computer_id: c.id, component: f.component, state: f.state, reason: f.reason }); return true; }
      if (f.type === 'update.versions') { store.versions(c, f); return true; }
      return false;
    },
    // After `welcome`: offer the release this computer was given, so a Mac that was offline gets it.
    welcome(hub, s, c) {
      const r = store.offerFor(c.id);
      if (r) hub._send(s, 'update.offer', { manifest_jws: r.manifest_jws });
    },
    async api(req, url, body, send, hub) {
      const p = url.pathname;
      let m;
      if (req.method === 'GET' && p === '/v0/releases') return send(200, { releases: store.listReleases() }), true;
      if (req.method === 'POST' && p === '/v0/releases') return send(...store.addRelease(body)), true;
      if (req.method === 'POST' && (m = p.match(/^\/v0\/releases\/(\d{1,15})\/offer$/))) return send(...store.offer(hub, Number(m[1]), body)), true;
      if (req.method === 'PUT' && (m = p.match(/^\/v0\/releases\/files\/([^/]+)$/))) return send(...(await store.putFile(req, m[1]))), true;
      if (req.method === 'GET' && p === '/v0/versions') return send(200, store.view(hub)), true;
      return false;
    },
  };
}
