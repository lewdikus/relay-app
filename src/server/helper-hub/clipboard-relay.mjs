// Relay's clipboard relay plugin for Bridge 1.5.0.
// Spec: helper-app/docs/spike-1.5.0/hub-contract.md section 4.
// Mount: new HelperHub({ ..., plugins: [..., peerDirectoryPlugin(peers), clipboardRelayPlugin(relay)] }).
//
// Strictly in memory: holds at most one in-flight clip per sender (<= 5 MB), releases buffers
// immediately on delivery or timeout, never writes clip bytes or hashes to disk or event logs.

import crypto from 'node:crypto';
import { looksLikeSecret as msgLooksLikeSecret } from './message-store.mjs';

const CLP_RE = /^clp_[0-9A-HJKMNP-TV-Z]{26}$/;
const CMP_RE = /^cmp_[0-9A-HJKMNP-TV-Z]{26}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const B64U_RE = /^[A-Za-z0-9_-]*$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

export const LIMITS = {
  maxBytes: 5_242_880,
  chunkRawBytes: 131_072,
  maxChunks: 40,
  maxRecipients: 20,
  offersPerMinute: 20,
  bytesPer10Min: 60 * 1024 * 1024,
  chunkTimeoutMs: 30_000,
  echoWindowMs: 30_000,
  ackStatusWaitMs: 10_000,
  ackAcceptWindowMs: 30_000,
};

const EXTRA_CLIPBOARD_SECRETS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY BLOCK-----/,
  /\b[rs]k_(live|test)_[A-Za-z0-9]{16,}/,
];

export function looksLikeClipboardSecret(text) {
  return msgLooksLikeSecret(text) || EXTRA_CLIPBOARD_SECRETS.some((re) => re.test(text));
}

const VALID_ACK_STATES = new Set(['written', 'unchanged', 'dropped']);
const VALID_DROP_REASONS = new Set([
  'paused', 'mode_off', 'not_linked', 'unknown_sender', 'hash_mismatch', 'too_big', 'incomplete', 'write_failed',
]);

function decodeStrictBase64Url(str) {
  if (typeof str !== 'string' || !B64U_RE.test(str) || str.length % 4 === 1) return null;
  try {
    return Buffer.from(str, 'base64url');
  } catch {
    return null;
  }
}

export class ClipboardRelay {
  /**
   * @param {object} o
   * @param {import('./peer-directory.mjs').PeerDirectory} o.peerDirectory
   * @param {function} [o.now]
   * @param {number} [o.sweepMs]
   * @param {number} [o.chunkTimeoutMs]
   * @param {number} [o.ackStatusWaitMs]
   * @param {number} [o.ackAcceptWindowMs]
   * @param {number} [o.echoWindowMs]
   */
  constructor({
    peerDirectory,
    now = Date.now,
    sweepMs = 1000,
    chunkTimeoutMs = LIMITS.chunkTimeoutMs,
    ackStatusWaitMs = LIMITS.ackStatusWaitMs,
    ackAcceptWindowMs = LIMITS.ackAcceptWindowMs,
    echoWindowMs = LIMITS.echoWindowMs,
  }) {
    this.peers = peerDirectory;
    this.now = now;
    this.sweepMs = sweepMs;
    this.chunkTimeoutMs = chunkTimeoutMs;
    this.ackStatusWaitMs = ackStatusWaitMs;
    this.ackAcceptWindowMs = ackAcceptWindowMs;
    this.echoWindowMs = echoWindowMs;

    /** @type {Map<string, object>} sender computer_id -> in-flight offer + chunks */
    this.inFlight = new Map();
    /** @type {Map<string, object>} clip_id -> pending ack tracker */
    this.pendingAcks = new Map();
    /** @type {Map<string, Array<{ at: number, bytes: number }>>} per-computer rate windows */
    this.rates = new Map();
    /** @type {Array<{ sha256: string, computerId: string, kind: 'offered' | 'delivered', at: number }>} */
    this.echoRecords = [];
    this.hub = null;
    this.timer = null;
  }

  attach(hub) {
    this.hub = hub;
    if (this.sweepMs > 0 && !this.timer) {
      this.timer = setInterval(() => this.tick(), this.sweepMs);
      this.timer.unref?.();
    }
  }

  close() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.inFlight.clear();
    this.pendingAcks.clear();
    this.echoRecords = [];
  }

  /** Periodic sweep for chunk assembly timeouts, 10s ack status flushes, and 30s echo/ack pruning. */
  tick() {
    const t = this.now();
    // 1. Expire incomplete chunk uploads (>30s)
    for (const [senderId, up] of [...this.inFlight.entries()]) {
      if (t - up.startedAt >= this.chunkTimeoutMs) {
        this.inFlight.delete(senderId);
        up.chunks = []; // release memory immediately
        const s = this._readySession(senderId);
        if (s) this._sendStatus(s, up.clipId, 'rejected', [], [], [], 'incomplete', up.offerFrameId);
        this._audit(up.clipId, up.kind, up.bytes, senderId, [], [], 'incomplete', null);
      }
    }

    // 2. Finalize pending acks after 10s (send clip.status with no_ack for stragglers) and expire after 30s
    for (const [clipId, p] of [...this.pendingAcks.entries()]) {
      if (!p.statusSent && t - p.lastChunkAt >= this.ackStatusWaitMs) {
        this._emitFinalStatus(p);
      }
      if (t - p.lastChunkAt >= this.ackAcceptWindowMs) {
        this.pendingAcks.delete(clipId);
      }
    }

    // 3. Prune expired echo hashes
    this.echoRecords = this.echoRecords.filter((e) => t - e.at < this.echoWindowMs);
  }

  onDisconnect(hub, s, c) {
    this.attach(hub);
    const cid = c?.id ?? s?.computerId;
    if (cid && this.inFlight.has(cid)) {
      const up = this.inFlight.get(cid);
      up.chunks = [];
      this.inFlight.delete(cid);
    }
  }

  _readySession(computerId) {
    const s = this.hub?.sessions?.get(computerId);
    return s && s.state === 'ready' ? s : null;
  }

  _sendStatus(s, clipId, state, deliveredTo, skipped, acks, reason = undefined, re = null, extra = {}) {
    const body = {
      clip_id: clipId,
      state,
      delivered_to: deliveredTo,
      skipped,
      acks,
      ...(reason ? { reason } : {}),
      ...extra,
    };
    this.hub._send(s, 'clip.status', body, re);
  }

  _audit(clipId, kind, bytes, from, deliveredTo, skipped, outcome, ackCounts) {
    // Strictly NO clip bytes, NO text content, NO sha256 hashes in audit events.
    this.hub?.onEvent?.('clip', {
      clip_id: clipId,
      kind,
      bytes,
      from,
      delivered_to: deliveredTo,
      skipped,
      outcome,
      ...(ackCounts ? { ack_counts: ackCounts } : {}),
    });
  }

  _checkRate(computerId, offerBytes, t) {
    const entries = (this.rates.get(computerId) ?? []).filter((e) => t - e.at < 10 * 60_000);
    this.rates.set(computerId, entries);

    const lastMin = entries.filter((e) => t - e.at < 60_000);
    if (lastMin.length >= LIMITS.offersPerMinute) {
      const oldest = lastMin[0].at;
      return Math.max(1, Math.ceil((oldest + 60_000 - t) / 1000));
    }

    const bytes10m = entries.reduce((sum, e) => sum + e.bytes, 0);
    if (bytes10m + offerBytes > LIMITS.bytesPer10Min) {
      const oldest = entries[0]?.at ?? t;
      return Math.max(1, Math.ceil((oldest + 10 * 60_000 - t) / 1000));
    }
    return 0;
  }

  _recordRate(computerId, offerBytes, t) {
    const entries = (this.rates.get(computerId) ?? []).filter((e) => t - e.at < 10 * 60_000);
    entries.push({ at: t, bytes: offerBytes });
    this.rates.set(computerId, entries);
  }

  _isEcho(senderId, sha256, t) {
    this.echoRecords = this.echoRecords.filter((e) => t - e.at < this.echoWindowMs);
    return this.echoRecords.some((e) => {
      if (e.sha256 !== sha256) return false;
      // Same hash delivered to this sender OR offered by any other computer in the last 30s.
      if (e.kind === 'delivered' && e.computerId === senderId) return true;
      if (e.kind === 'offered' && e.computerId !== senderId) return true;
      return false;
    });
  }

  _recordEcho(sha256, computerId, kind, t) {
    this.echoRecords.push({ sha256, computerId, kind, at: t });
  }

  // ----- Frames -----

  onOffer(hub, s, c, f) {
    this.attach(hub);
    // Check 1: Sender announced clipboard.v1 and is ready/active.
    if (!this.peers.hasFeature(c, 'clipboard.v1')) {
      return hub._error(s, 'no_feature', f.id), true;
    }

    // Check 2: Exact offer fields.
    const expectedKeys = 'bytes,chunks,clip_id,created_at,id,kind,mime,sha256,to,ts,type,v';
    if (Object.keys(f).sort().join() !== expectedKeys) {
      return hub._error(s, 'bad_frame', f.id), true;
    }
    const { clip_id: clipId, kind, mime, bytes, sha256, chunks, created_at: createdAt, to } = f;
    if (typeof clipId !== 'string' || !CLP_RE.test(clipId)) return hub._error(s, 'bad_frame', f.id), true;
    if (kind !== 'text' && kind !== 'image') return hub._error(s, 'bad_frame', f.id), true;
    const expectedMime = kind === 'text' ? 'text/plain;charset=utf-8' : 'image/png';
    if (mime !== expectedMime) return hub._error(s, 'bad_frame', f.id), true;
    if (!Number.isInteger(bytes) || bytes < 1 || bytes > LIMITS.maxBytes) return hub._error(s, 'bad_frame', f.id), true;
    if (typeof sha256 !== 'string' || !SHA256_RE.test(sha256)) return hub._error(s, 'bad_frame', f.id), true;
    const minChunks = Math.ceil(bytes / LIMITS.chunkRawBytes);
    if (!Number.isInteger(chunks) || chunks < 1 || chunks > LIMITS.maxChunks || chunks < minChunks) {
      return hub._error(s, 'bad_frame', f.id), true;
    }
    if (typeof createdAt !== 'string' || !ISO_RE.test(createdAt) || Number.isNaN(Date.parse(createdAt))) {
      return hub._error(s, 'bad_frame', f.id), true;
    }
    if (!Array.isArray(to) || to.length < 1 || to.length > LIMITS.maxRecipients) {
      return hub._error(s, 'bad_frame', f.id), true;
    }
    const uniqueTo = [];
    const seen = new Set();
    for (const id of to) {
      if (typeof id !== 'string' || !CMP_RE.test(id) || id === c.id || seen.has(id)) {
        return hub._error(s, 'bad_frame', f.id), true;
      }
      seen.add(id);
      uniqueTo.push(id);
    }

    const t = this.now();

    // Check 3: Rate limits.
    const retryAfter = this._checkRate(c.id, bytes, t);
    if (retryAfter > 0) {
      this._sendStatus(s, clipId, 'rejected', [], [], [], 'rate_limited', f.id, { retry_after_s: retryAfter });
      this._audit(clipId, kind, bytes, c.id, [], [], 'rate_limited', null);
      return true;
    }

    // Check 4: One in-flight clip per sender.
    if (this.inFlight.has(c.id)) {
      this._sendStatus(s, clipId, 'rejected', [], [], [], 'busy', f.id);
      this._audit(clipId, kind, bytes, c.id, [], [], 'busy', null);
      return true;
    }

    this._recordRate(c.id, bytes, t);
    this.inFlight.set(c.id, {
      clipId,
      senderId: c.id,
      senderName: c.name || c.id,
      kind,
      mime,
      bytes,
      sha256,
      expectedChunks: chunks,
      createdAt,
      to: uniqueTo,
      startedAt: t,
      offerFrameId: f.id,
      nextIndex: 0,
      chunks: [],
      receivedBytes: 0,
    });
    return true;
  }

  onChunk(hub, s, c, f) {
    this.attach(hub);
    if (!this.peers.hasFeature(c, 'clipboard.v1')) {
      return hub._error(s, 'no_feature', f.id), true;
    }
    if (Object.keys(f).sort().join() !== 'clip_id,data,id,index,ts,type,v') {
      return hub._error(s, 'bad_frame', f.id), true;
    }
    const up = this.inFlight.get(c.id);
    if (!up || up.clipId !== f.clip_id) {
      return hub._error(s, 'bad_frame', f.id), true;
    }

    const t = this.now();
    // Check 5: Arrival within 30s and strictly in order.
    if (t - up.startedAt >= this.chunkTimeoutMs) {
      this.inFlight.delete(c.id);
      up.chunks = [];
      this._sendStatus(s, up.clipId, 'rejected', [], [], [], 'incomplete', up.offerFrameId);
      this._audit(up.clipId, up.kind, up.bytes, c.id, [], [], 'incomplete', null);
      return true;
    }
    if (!Number.isInteger(f.index) || f.index !== up.nextIndex) {
      this.inFlight.delete(c.id);
      up.chunks = [];
      this._sendStatus(s, up.clipId, 'rejected', [], [], [], 'incomplete', up.offerFrameId);
      this._audit(up.clipId, up.kind, up.bytes, c.id, [], [], 'incomplete', null);
      return true;
    }

    const raw = decodeStrictBase64Url(f.data);
    if (!raw || raw.length > LIMITS.chunkRawBytes) {
      this.inFlight.delete(c.id);
      up.chunks = [];
      return hub._error(s, 'bad_frame', f.id), true;
    }

    up.chunks.push({ raw, b64: f.data });
    up.receivedBytes += raw.length;
    up.nextIndex += 1;

    if (up.receivedBytes > LIMITS.maxBytes || up.receivedBytes > up.bytes) {
      this.inFlight.delete(c.id);
      up.chunks = [];
      this._sendStatus(s, up.clipId, 'rejected', [], [], [], 'hash_mismatch', up.offerFrameId);
      this._audit(up.clipId, up.kind, up.bytes, c.id, [], [], 'hash_mismatch', null);
      return true;
    }

    if (up.nextIndex < up.expectedChunks) {
      return true;
    }

    // All chunks received -> release inFlight slot immediately and validate.
    this.inFlight.delete(c.id);
    this._finalizeUpload(hub, s, c, up, t);
    return true;
  }

  _finalizeUpload(hub, s, c, up, t) {
    const assembled = Buffer.concat(up.chunks.map((x) => x.raw));
    const encodedChunks = up.chunks.map((x) => x.b64);
    up.chunks = []; // free chunk Buffer references immediately

    // Check 6: Total length and SHA-256.
    const actualSha = crypto.createHash('sha256').update(assembled).digest('hex');
    if (assembled.length !== up.bytes || actualSha !== up.sha256) {
      this._sendStatus(s, up.clipId, 'rejected', [], [], [], 'hash_mismatch', up.offerFrameId);
      this._audit(up.clipId, up.kind, up.bytes, c.id, [], [], 'hash_mismatch', null);
      return;
    }

    // Check 7: Content validation (UTF-8 + secret check for text; PNG magic bytes for image).
    if (up.kind === 'text') {
      let decoded;
      try {
        decoded = UTF8_DECODER.decode(assembled);
      } catch {
        hub._error(s, 'bad_frame', up.offerFrameId);
        this._audit(up.clipId, up.kind, up.bytes, c.id, [], [], 'bad_frame', null);
        return;
      }
      if (looksLikeClipboardSecret(decoded)) {
        this._sendStatus(s, up.clipId, 'rejected', [], [], [], 'secret_in_text', up.offerFrameId);
        this._audit(up.clipId, up.kind, up.bytes, c.id, [], [], 'secret_in_text', null);
        return;
      }
    } else {
      if (assembled.length < PNG_SIG.length || !assembled.subarray(0, PNG_SIG.length).equals(PNG_SIG)) {
        hub._error(s, 'bad_frame', up.offerFrameId);
        this._audit(up.clipId, up.kind, up.bytes, c.id, [], [], 'bad_frame', null);
        return;
      }
    }

    // Check 8: Echo prevention.
    if (this._isEcho(c.id, up.sha256, t)) {
      this._sendStatus(s, up.clipId, 'rejected', [], [], [], 'echo', up.offerFrameId);
      this._audit(up.clipId, up.kind, up.bytes, c.id, [], [], 'echo', null);
      return;
    }

    // Record offer hash so other computers cannot echo it back within 30s.
    this._recordEcho(up.sha256, c.id, 'offered', t);

    // Check 9: Per-recipient routing and skip reasons.
    const senderState = this.peers.stateOf(c.id);
    const deliveredTo = [];
    const skipped = [];

    for (const targetId of up.to) {
      const targetComp = hub.computers?.[targetId];
      const targetSess = this._readySession(targetId);
      if (!targetComp || targetComp.state !== 'active' || !targetSess) {
        skipped.push({ computer_id: targetId, reason: 'offline' });
        continue;
      }
      if (!this.peers.hasFeature(targetComp, 'clipboard.v1')) {
        skipped.push({ computer_id: targetId, reason: 'no_feature' });
        continue;
      }
      const targetState = this.peers.stateOf(targetId);
      if (targetState.clipboard.paused) {
        skipped.push({ computer_id: targetId, reason: 'paused' });
        continue;
      }
      if (targetState.clipboard.mode === 'off') {
        skipped.push({ computer_id: targetId, reason: 'mode_off' });
        continue;
      }
      if (senderState.clipboard.mode === 'screen_share' || targetState.clipboard.mode === 'screen_share') {
        if (!this.peers.areLinked(hub, c.id, targetId)) {
          skipped.push({ computer_id: targetId, reason: 'not_linked' });
          continue;
        }
      }

      // Deliver `clip.deliver` + `clip.chunk` frames (from is ALWAYS set from authenticated session).
      hub._send(targetSess, 'clip.deliver', {
        clip_id: up.clipId,
        from: c.id,
        from_name: up.senderName,
        kind: up.kind,
        mime: up.mime,
        bytes: up.bytes,
        sha256: up.sha256,
        chunks: up.expectedChunks,
        created_at: up.createdAt,
      });
      for (let i = 0; i < encodedChunks.length; i++) {
        hub._send(targetSess, 'clip.chunk', {
          clip_id: up.clipId,
          index: i,
          data: encodedChunks[i],
        });
      }
      deliveredTo.push(targetId);
    }

    // If every recipient was skipped -> send clip.status immediately with empty acks.
    if (deliveredTo.length === 0) {
      const reason = skipped.length === 1 ? skipped[0].reason : 'all_skipped';
      this._sendStatus(s, up.clipId, 'rejected', [], skipped, [], reason, up.offerFrameId);
      this._audit(up.clipId, up.kind, up.bytes, c.id, [], skipped, 'skipped', null);
      return;
    }

    // Wait for acks (up to 10s for clip.status; accept acks up to 30s).
    this.pendingAcks.set(up.clipId, {
      clipId: up.clipId,
      senderId: c.id,
      offerFrameId: up.offerFrameId,
      kind: up.kind,
      bytes: up.bytes,
      sha256: up.sha256,
      deliveredTo,
      deliveredSet: new Set(deliveredTo),
      skipped,
      acks: new Map(),
      lastChunkAt: t,
      statusSent: false,
    });
  }

  onAck(hub, s, c, f) {
    this.attach(hub);
    if (!this.peers.hasFeature(c, 'clipboard.v1')) {
      return hub._error(s, 'no_feature', f.id), true;
    }
    const allowed = new Set(['v', 'type', 'id', 'ts', 'clip_id', 'state', 'reason']);
    if (Object.keys(f).some((k) => !allowed.has(k))
      || typeof f.clip_id !== 'string' || !CLP_RE.test(f.clip_id)
      || !VALID_ACK_STATES.has(f.state)) {
      return hub._error(s, 'bad_frame', f.id), true;
    }

    // Validate reason presence/absence strictly per hub contract 4.4.
    if (f.state === 'written' || f.state === 'unchanged') {
      if (f.reason !== undefined) return hub._error(s, 'bad_frame', f.id), true;
    } else if (f.state === 'dropped') {
      if (typeof f.reason !== 'string' || !VALID_DROP_REASONS.has(f.reason)) {
        return hub._error(s, 'bad_frame', f.id), true;
      }
    }

    const p = this.pendingAcks.get(f.clip_id);
    const t = this.now();
    // Accept only from a recipient, once, within 30s of the last chunk.
    if (!p || !p.deliveredSet.has(c.id) || p.acks.has(c.id) || t - p.lastChunkAt > this.ackAcceptWindowMs) {
      return hub._error(s, 'bad_frame', f.id), true;
    }

    const entry = f.state === 'dropped'
      ? { computer_id: c.id, state: 'dropped', reason: f.reason }
      : { computer_id: c.id, state: f.state };
    p.acks.set(c.id, entry);

    // For echo check (4.2 check 8 & 4.4), both `written` and `unchanged` count as delivered to this recipient.
    if (f.state === 'written' || f.state === 'unchanged') {
      this._recordEcho(p.sha256, c.id, 'delivered', t);
    }

    if (!p.statusSent && p.acks.size === p.deliveredTo.length) {
      this._emitFinalStatus(p);
    }
    return true;
  }

  _emitFinalStatus(p) {
    if (p.statusSent) return;
    p.statusSent = true;
    const acks = p.deliveredTo.map((cid) => p.acks.get(cid) ?? { computer_id: cid, state: 'no_ack' });
    const senderSess = this._readySession(p.senderId);
    if (senderSess) {
      this._sendStatus(senderSess, p.clipId, 'delivered', p.deliveredTo, p.skipped, acks, undefined, p.offerFrameId);
    }
    const counts = { written: 0, unchanged: 0, dropped: {}, no_ack: 0 };
    for (const a of acks) {
      if (a.state === 'written') counts.written += 1;
      else if (a.state === 'unchanged') counts.unchanged += 1;
      else if (a.state === 'no_ack') counts.no_ack += 1;
      else if (a.state === 'dropped') counts.dropped[a.reason] = (counts.dropped[a.reason] ?? 0) + 1;
    }
    this._audit(p.clipId, p.kind, p.bytes, p.senderId, p.deliveredTo, p.skipped, 'delivered', counts);
  }
}

export function clipboardRelayPlugin(relay) {
  return {
    frame(hub, s, c, f) {
      if (f.type === 'clip.offer') return relay.onOffer(hub, s, c, f);
      if (f.type === 'clip.chunk') return relay.onChunk(hub, s, c, f);
      if (f.type === 'clip.ack') return relay.onAck(hub, s, c, f);
      return false;
    },
    disconnect(hub, s, c) { relay.onDisconnect(hub, s, c); },
    close() { relay.close(); },
  };
}
