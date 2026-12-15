// Relay's peer directory plugin for Bridge 1.5.0.
// Spec: helper-app/docs/spike-1.5.0/hub-contract.md sections 2 and 3.
// Mount: new HelperHub({ ..., plugins: [..., peerDirectoryPlugin(peerDirectory)] }).
//
// Keeps persistent slot assignments (1..50 in confirmation order) so ⌘⌥1..5 stay stable across
// restarts, tracks live `bridge.state` (clipboard mode/paused + viewing computer IDs) strictly in
// memory, computes bidirectional `links`, broadcasts `peers.update` ONLY to sessions announcing
// `peers.v1`, and serves `GET /v0/peers` for the Relay dashboard.

import fs from 'node:fs';
import path from 'node:path';

const KNOWN_FEATURES = new Set(['peers.v1', 'clipboard.v1']);
const CLIPBOARD_MODES = new Set(['off', 'screen_share', 'always']);
const CMP_RE = /^cmp_[0-9A-HJKMNP-TV-Z]{26}$/;
const TAILNET_NAME_RE = /^[a-z0-9-]{1,63}$/;
const STATE_RATE_MS = 2000;
const MAX_PEERS = 50;
const MAX_VIEWING = 20;

export function parseFeatures(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw.slice(0, 8)) {
    if (typeof item === 'string' && KNOWN_FEATURES.has(item) && !seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

function sanitizeTailnet(raw, observedIp) {
  let name = null;
  let dns = null;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    if (typeof raw.name === 'string' && TAILNET_NAME_RE.test(raw.name)) name = raw.name;
    if (typeof raw.dns === 'string' && raw.dns.length > 0 && raw.dns.length <= 253 && !raw.dns.endsWith('.')) {
      dns = raw.dns;
    }
  }
  // `observed_ip` is ALWAYS observed by Relay from session.addr; an inventory field cannot override it.
  return { name, dns, observed_ip: observedIp ?? null };
}

function sanitizeScreenShare(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { enabled: false, sharing_name: null };
  }
  const enabled = raw.enabled === true;
  let sharing_name = null;
  if (typeof raw.sharing_name === 'string') {
    const cleaned = raw.sharing_name.replace(/\p{Cf}/gu, '').trim().slice(0, 63);
    if (cleaned.length > 0) sharing_name = cleaned;
  }
  return { enabled, sharing_name };
}

export class PeerDirectory {
  /**
   * @param {object} [o]
   * @param {string} [o.file]  JSON file storing only persistent slot assignments; omit for memory only
   * @param {function} [o.now]
   */
  constructor({ file, now = Date.now } = {}) {
    this.file = file;
    this.now = now;
    this.version = 0;
    this.data = { slots: {}, next_slot: 1 };
    if (file && fs.existsSync(file)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (parsed && typeof parsed === 'object') {
          this.data.slots = (parsed.slots && typeof parsed.slots === 'object') ? { ...parsed.slots } : {};
          this.data.next_slot = Number.isInteger(parsed.next_slot) && parsed.next_slot >= 1 ? parsed.next_slot : 1;
        }
      } catch {
        // Start with clean slot map if corrupt
      }
    }
    /** @type {Map<string, { clipboard: { mode: string, paused: boolean }, viewing: string[], lastStateAt: number }>} */
    this.states = new Map();
    /** @type {Map<string, string>} last observed session.addr per computer_id (in memory only) */
    this.observedIps = new Map();
    this.hub = null;
    this.lastBroadcastSig = '';
  }

  attach(hub) {
    this.hub = hub;
  }

  saveSlots() {
    if (!this.file) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  featuresOf(c) {
    return parseFeatures(c?.inventory?.features);
  }

  hasFeature(c, feature) {
    return this.featuresOf(c).includes(feature);
  }

  stateOf(computerId) {
    return this.states.get(computerId) ?? { clipboard: { mode: 'off', paused: false }, viewing: [], lastStateAt: 0 };
  }

  isOnline(hub, computerId) {
    const s = hub?.sessions?.get(computerId);
    return Boolean(s && s.state === 'ready');
  }

  /** True if X lists Y in live `viewing` OR Y lists X in live `viewing` (and both are online). */
  areLinked(hub, aId, bId) {
    if (!aId || !bId || aId === bId) return false;
    if (!this.isOnline(hub, aId) || !this.isOnline(hub, bId)) return false;
    const sa = this.states.get(aId);
    const sb = this.states.get(bId);
    return Boolean(sa?.viewing?.includes(bId) || sb?.viewing?.includes(aId));
  }

  _ensureSlots(hub) {
    const active = Object.values(hub.computers || {})
      .filter((c) => c && c.state === 'active')
      .sort((a, b) => {
        const ta = String(a.approved_at || a.created_at || '');
        const tb = String(b.approved_at || b.created_at || '');
        if (ta !== tb) return ta < tb ? -1 : 1;
        return String(a.id).localeCompare(String(b.id));
      });
    let changed = false;
    for (const c of active) {
      if (!Number.isInteger(this.data.slots[c.id])) {
        const used = new Set(Object.values(this.data.slots));
        let slot = this.data.next_slot;
        while (used.has(slot)) slot++;
        if (slot <= MAX_PEERS) {
          this.data.slots[c.id] = slot;
          this.data.next_slot = Math.max(this.data.next_slot, slot + 1);
          changed = true;
        }
      }
    }
    if (changed) this.saveSlots();
  }

  buildPeers(hub, excludeId = null) {
    this._ensureSlots(hub);
    const active = Object.values(hub.computers || {}).filter((c) => c && c.state === 'active');
    const activeIds = new Set(active.map((c) => c.id));

    // Compute bidirectional links among online active computers.
    /** @type {Map<string, Set<string>>} */
    const linkMap = new Map();
    for (const c of active) linkMap.set(c.id, new Set());
    for (const c of active) {
      if (!this.isOnline(hub, c.id)) continue;
      const st = this.states.get(c.id);
      if (!st) continue;
      for (const target of st.viewing) {
        if (target !== c.id && activeIds.has(target) && this.isOnline(hub, target)) {
          linkMap.get(c.id).add(target);
          linkMap.get(target).add(c.id);
        }
      }
    }

    const list = [];
    for (const c of active) {
      if (excludeId && c.id === excludeId) continue;
      const slot = this.data.slots[c.id];
      if (!Number.isInteger(slot)) continue;
      const session = hub.sessions?.get(c.id);
      const online = Boolean(session && session.state === 'ready');
      if (online && session.addr) this.observedIps.set(c.id, session.addr);
      const observedIp = (online && session.addr) ? session.addr : (this.observedIps.get(c.id) ?? null);
      const st = this.states.get(c.id);
      const agents = Object.values(c.agents || {})
        .filter((a) => a && a.state === 'active')
        .map((a) => a.agent_id)
        .sort();
      list.push({
        computer_id: c.id,
        slot,
        name: c.name || c.id,
        online,
        last_contact: c.last_contact ?? null,
        agents,
        tailnet: sanitizeTailnet(c.inventory?.tailnet, observedIp),
        screen_share: sanitizeScreenShare(c.inventory?.screen_share),
        bridge: {
          version: c.helper_version ?? null,
          features: this.featuresOf(c),
        },
        clipboard: st ? { mode: st.clipboard.mode, paused: st.clipboard.paused } : { mode: 'off', paused: false },
        links: [...(linkMap.get(c.id) ?? [])].sort(),
      });
    }
    list.sort((a, b) => a.slot - b.slot);
    return list.slice(0, MAX_PEERS);
  }

  _sendToSession(hub, s, c) {
    if (!s || s.state !== 'ready' || !c || c.state !== 'active') return;
    if (!this.hasFeature(c, 'peers.v1')) return;
    const peers = this.buildPeers(hub, c.id);
    hub._send(s, 'peers.update', { version: this.version, peers });
  }

  broadcastIfChanged(hub, force = false) {
    this.attach(hub);
    const full = this.buildPeers(hub, null);
    const sig = JSON.stringify(full);
    if (!force && sig === this.lastBroadcastSig) return false;
    this.lastBroadcastSig = sig;
    this.version += 1;
    for (const [cid, s] of (hub.sessions || new Map()).entries()) {
      const c = hub.computers?.[cid];
      this._sendToSession(hub, s, c);
    }
    return true;
  }

  onWelcome(hub, s, c) {
    this.attach(hub);
    if (s?.addr) this.observedIps.set(c.id, s.addr);
    // Notify all peers that this computer came online; also send directly to this session if it already has peers.v1.
    const broadcasted = this.broadcastIfChanged(hub, false);
    if (!broadcasted) {
      this._sendToSession(hub, s, c);
    }
  }

  onInventory(hub, s, c) {
    this.attach(hub);
    if (s?.addr) this.observedIps.set(c.id, s.addr);
    const broadcasted = this.broadcastIfChanged(hub, false);
    if (!broadcasted) {
      // Ensure a freshly connected helper announcing `peers.v1` for the first time receives the current list.
      this._sendToSession(hub, s, c);
    }
  }

  onDisconnect(hub, s, c) {
    this.attach(hub);
    const cid = c?.id ?? s?.computerId;
    if (cid) {
      const prev = this.states.get(cid);
      if (prev) {
        this.states.set(cid, { clipboard: prev.clipboard, viewing: [], lastStateAt: prev.lastStateAt });
      }
    }
    this.broadcastIfChanged(hub, false);
  }

  onComputerChanged(hub) {
    this.attach(hub);
    this.broadcastIfChanged(hub, false);
  }

  /** Handles `bridge.state` (hub contract 3.1). */
  onBridgeState(hub, s, c, f) {
    this.attach(hub);
    const allowed = new Set(['v', 'type', 'id', 'ts', 'clipboard', 'viewing']);
    if (Object.keys(f).some((k) => !allowed.has(k))) {
      return hub._error(s, 'bad_frame', f.id), true;
    }
    const cb = f.clipboard;
    if (!cb || typeof cb !== 'object' || Array.isArray(cb)
      || Object.keys(cb).sort().join() !== 'mode,paused'
      || !CLIPBOARD_MODES.has(cb.mode)
      || typeof cb.paused !== 'boolean') {
      return hub._error(s, 'bad_frame', f.id), true;
    }
    if (!Array.isArray(f.viewing) || f.viewing.length > MAX_VIEWING) {
      return hub._error(s, 'bad_frame', f.id), true;
    }
    const viewing = [];
    const seen = new Set();
    for (const id of f.viewing) {
      if (typeof id !== 'string' || !CMP_RE.test(id) || id === c.id || seen.has(id)) {
        return hub._error(s, 'bad_frame', f.id), true;
      }
      seen.add(id);
      viewing.push(id);
    }

    const t = this.now();
    const prev = this.states.get(c.id);
    if (prev && prev.lastStateAt > 0 && t - prev.lastStateAt < STATE_RATE_MS) {
      const retry = Math.max(1, Math.ceil((STATE_RATE_MS - (t - prev.lastStateAt)) / 1000));
      hub._send(s, 'error', { code: 'rate_limited', retry_after_s: retry }, f.id);
      return true;
    }

    this.states.set(c.id, {
      clipboard: { mode: cb.mode, paused: cb.paused },
      viewing,
      lastStateAt: t,
    });
    this.broadcastIfChanged(hub, false);
    return true;
  }
}

export function peerDirectoryPlugin(directory) {
  return {
    frame(hub, s, c, f) {
      if (f.type === 'bridge.state') return directory.onBridgeState(hub, s, c, f);
      return false;
    },
    welcome(hub, s, c) { directory.onWelcome(hub, s, c); },
    inventory(hub, s, c, f) { directory.onInventory(hub, s, c, f); },
    disconnect(hub, s, c) { directory.onDisconnect(hub, s, c); },
    computerChanged(hub, c) { directory.onComputerChanged(hub, c); },
    async api(req, url, _body, send, hub) {
      directory.attach(hub);
      if (req.method === 'GET' && url.pathname === '/v0/peers') {
        const peers = directory.buildPeers(hub, null);
        return send(200, { version: directory.version, peers }), true;
      }
      return false;
    },
  };
}
