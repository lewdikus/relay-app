import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PeerDirectory, peerDirectoryPlugin } from './peer-directory.mjs';
import { ClipboardRelay, clipboardRelayPlugin, LIMITS } from './clipboard-relay.mjs';

const ID_A = 'cmp_01JFAAAAAAAAAAAAAAAAAAAAAA';
const ID_B = 'cmp_01JFBBBBBBBBBBBBBBBBBBBBBB';
const ID_C = 'cmp_01JFCCCCCCCCCCCCCCCCCCCCCC';
const ID_D = 'cmp_01JFDDDDDDDDDDDDDDDDDDDDDD';
const ID_E = 'cmp_01JFEEEEEEEEEEEEEEEEEEEEEE';

let clipSeq = 1;
function nextClipId() {
  const suffix = String(clipSeq++).padStart(26, '0');
  return `clp_${suffix}`;
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function makeRig({ storeFile } = {}) {
  let now = 1_700_000_000_000;
  const events = [];
  const sent = new Map();
  const errors = new Map();
  const hub = {
    computers: {},
    sessions: new Map(),
    onEvent(kind, detail) { events.push({ kind, detail }); },
    _send(s, type, body = {}, re = null) {
      const arr = sent.get(s.computerId) ?? [];
      arr.push({ type, ...body, ...(re ? { re } : {}) });
      sent.set(s.computerId, arr);
    },
    _error(s, code, re = null) {
      const arr = errors.get(s.computerId) ?? [];
      arr.push({ code, re });
      errors.set(s.computerId, arr);
    },
  };
  const dir = new PeerDirectory({ file: storeFile, now: () => now });
  const relay = new ClipboardRelay({ peerDirectory: dir, now: () => now, sweepMs: 0 });
  const dirPl = peerDirectoryPlugin(dir);
  const clipPl = clipboardRelayPlugin(relay);

  function addMac(id, name, { features = ['peers.v1', 'clipboard.v1'], mode = 'always', paused = false, viewing = [], online = true } = {}) {
    const c = {
      id, name, state: 'active', approved_at: '2026-12-01T00:00:00Z',
      helper_version: '1.5.0', agents: {},
      inventory: { features, tailnet: { name: name.toLowerCase() }, screen_share: { enabled: true, sharing_name: name } },
    };
    hub.computers[id] = c;
    let s = null;
    if (online) {
      s = { computerId: id, state: 'ready', addr: '100.64.0.1', ws: { close() {} } };
      hub.sessions.set(id, s);
      dir.onWelcome(hub, s, c);
      if (mode !== 'off' || paused || viewing.length) {
        dir.states.set(id, { clipboard: { mode, paused }, viewing, lastStateAt: now - 5000 });
      }
    }
    return { c, s };
  }

  function sendClip(from, toIds, buf, { kind = 'text', mime = null, clipId = nextClipId(), overrideSha = null, overrideBytes = null, overrideChunks = null } = {}) {
    const chunkCount = overrideChunks ?? Math.max(1, Math.ceil(buf.length / LIMITS.chunkRawBytes));
    const offer = {
      v: 1, type: 'clip.offer', id: `frm_o_${clipId}`, ts: '2026-12-15T20:00:00Z',
      clip_id: clipId, kind, mime: mime ?? (kind === 'text' ? 'text/plain;charset=utf-8' : 'image/png'),
      bytes: overrideBytes ?? buf.length, sha256: overrideSha ?? sha256(buf),
      chunks: chunkCount, created_at: '2026-12-15T20:00:00Z', to: toIds,
    };
    clipPl.frame(hub, from.s, from.c, offer);
    if (!relay.inFlight.has(from.c.id)) return clipId;
    for (let i = 0; i < chunkCount; i++) {
      const slice = buf.subarray(i * LIMITS.chunkRawBytes, (i + 1) * LIMITS.chunkRawBytes);
      clipPl.frame(hub, from.s, from.c, {
        v: 1, type: 'clip.chunk', id: `frm_c_${clipId}_${i}`, ts: '2026-12-15T20:00:00Z',
        clip_id: clipId, index: i, data: slice.toString('base64url'),
      });
    }
    return clipId;
  }

  return {
    hub, dir, relay, dirPl, clipPl, events, sent, errors, addMac, sendClip,
    getNow: () => now,
    advance: (ms) => { now += ms; },
  };
}

test('helper without clipboard.v1 gets no clip frames and cannot send offers', () => {
  const r = makeRig();
  const a = r.addMac(ID_A, 'OldHelper', { features: [] });
  const b = r.addMac(ID_B, 'BridgeB', { features: ['peers.v1', 'clipboard.v1'] });

  r.sendClip(a, [ID_B], Buffer.from('hello'));
  assert.equal(r.errors.get(ID_A)?.at(-1)?.code, 'no_feature');
  assert.equal((r.sent.get(ID_B) ?? []).filter((m) => m.type.startsWith('clip.')).length, 0);

  // Sending TO OldHelper skips it with no_feature
  const cid = r.sendClip(b, [ID_A], Buffer.from('hello'));
  const st = r.sent.get(ID_B).find((m) => m.type === 'clip.status' && m.clip_id === cid);
  assert.deepEqual(st.skipped, [{ computer_id: ID_A, reason: 'no_feature' }]);
  assert.equal((r.sent.get(ID_A) ?? []).filter((m) => m.type.startsWith('clip.')).length, 0);
});

test('clip.offer validation: size, chunk count, hash, PNG signature, UTF-8, secrets, rate, busy, timeout, echo', () => {
  const r = makeRig();
  const a = r.addMac(ID_A, 'MacA');
  const b = r.addMac(ID_B, 'MacB');

  // Oversize (> 5,242,880) -> bad_frame
  r.clipPl.frame(r.hub, a.s, a.c, {
    v: 1, type: 'clip.offer', id: 'frm_big', ts: '2026-12-15T20:00:00Z',
    clip_id: nextClipId(), kind: 'text', mime: 'text/plain;charset=utf-8',
    bytes: LIMITS.maxBytes + 1, sha256: '0'.repeat(64), chunks: 40,
    created_at: '2026-12-15T20:00:00Z', to: [ID_B],
  });
  assert.equal(r.errors.get(ID_A).at(-1).code, 'bad_frame');

  // Bad chunk count (>40) -> bad_frame
  r.clipPl.frame(r.hub, a.s, a.c, {
    v: 1, type: 'clip.offer', id: 'frm_ch', ts: '2026-12-15T20:00:00Z',
    clip_id: nextClipId(), kind: 'text', mime: 'text/plain;charset=utf-8',
    bytes: 100, sha256: '0'.repeat(64), chunks: 41,
    created_at: '2026-12-15T20:00:00Z', to: [ID_B],
  });
  assert.equal(r.errors.get(ID_A).at(-1).code, 'bad_frame');

  // Hash mismatch -> rejected / hash_mismatch
  const badHashCid = r.sendClip(a, [ID_B], Buffer.from('hello'), { overrideSha: 'f'.repeat(64) });
  assert.equal(r.sent.get(ID_A).find((m) => m.clip_id === badHashCid).reason, 'hash_mismatch');

  // Bad PNG signature -> bad_frame
  r.errors.set(ID_A, []);
  r.sendClip(a, [ID_B], Buffer.from('not-a-png-header'), { kind: 'image' });
  assert.equal(r.errors.get(ID_A).at(-1).code, 'bad_frame');

  // Invalid UTF-8 -> bad_frame
  r.errors.set(ID_A, []);
  r.sendClip(a, [ID_B], Buffer.from([0xff, 0xfe, 0xfd]), { kind: 'text' });
  assert.equal(r.errors.get(ID_A).at(-1).code, 'bad_frame');

  // Secret shapes: sk-, sk_live_, ghp_, PEM, PGP -> rejected / secret_in_text
  const secrets = [
    'sk-1234567890abcdefghijklmnopqrstuvwxyz1234',
    'sk_live_abcdefghijklmnop123456',
    'ghp_1234567890abcdefghijklmnopqrstuvwxyz',
    '-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----',
    '-----BEGIN PGP PRIVATE KEY BLOCK-----\nabc\n-----END PGP PRIVATE KEY BLOCK-----',
  ];
  for (const s of secrets) {
    const cid = r.sendClip(a, [ID_B], Buffer.from(s));
    const st = r.sent.get(ID_A).find((m) => m.clip_id === cid);
    assert.equal(st.state, 'rejected', `secret rejected: ${s}`);
    assert.equal(st.reason, 'secret_in_text');
  }

  // Busy: second offer while first is incomplete -> rejected / busy; then timeout -> incomplete & memory freed
  const firstCid = nextClipId();
  r.clipPl.frame(r.hub, a.s, a.c, {
    v: 1, type: 'clip.offer', id: 'frm_busy1', ts: '2026-12-15T20:00:00Z',
    clip_id: firstCid, kind: 'text', mime: 'text/plain;charset=utf-8',
    bytes: 20, sha256: sha256(Buffer.from('12345678901234567890')), chunks: 2,
    created_at: '2026-12-15T20:00:00Z', to: [ID_B],
  });
  const secondCid = nextClipId();
  r.clipPl.frame(r.hub, a.s, a.c, {
    v: 1, type: 'clip.offer', id: 'frm_busy2', ts: '2026-12-15T20:00:00Z',
    clip_id: secondCid, kind: 'text', mime: 'text/plain;charset=utf-8',
    bytes: 5, sha256: sha256(Buffer.from('hello')), chunks: 1,
    created_at: '2026-12-15T20:00:00Z', to: [ID_B],
  });
  assert.equal(r.sent.get(ID_A).find((m) => m.clip_id === secondCid).reason, 'busy');
  r.advance(31_000);
  r.relay.tick();
  assert.equal(r.sent.get(ID_A).find((m) => m.clip_id === firstCid).reason, 'incomplete');
  assert.equal(r.relay.inFlight.size, 0);

  // Echo: another computer offers the same hash within 30s -> rejected / echo
  const payload = Buffer.from('shared clip from A');
  r.sendClip(a, [ID_B], payload);
  const echoCid = r.sendClip(b, [ID_A], payload);
  assert.equal(r.sent.get(ID_B).find((m) => m.clip_id === echoCid).reason, 'echo');

  // Rate limit: 20 offers/min
  r.advance(61_000);
  for (let i = 0; i < 20; i++) {
    r.sendClip(a, [ID_B], Buffer.from(`rate msg ${i}`));
  }
  const limitedCid = r.sendClip(a, [ID_B], Buffer.from('rate msg 21'));
  const limitedStatus = r.sent.get(ID_A).find((m) => m.clip_id === limitedCid);
  assert.equal(limitedStatus.reason, 'rate_limited');
  assert.ok(limitedStatus.retry_after_s >= 1);
});

test('routing skips paused, mode_off, not_linked, offline with exact reasons; from is always sender session', () => {
  const r = makeRig();
  const a = r.addMac(ID_A, 'SenderA', { mode: 'screen_share', viewing: [ID_E] });
  r.addMac(ID_B, 'PausedB', { mode: 'always', paused: true });
  r.addMac(ID_C, 'OffC', { mode: 'off', paused: false });
  r.addMac(ID_D, 'UnlinkedD', { mode: 'always', paused: false });
  const e = r.addMac(ID_E, 'LinkedE', { mode: 'screen_share', paused: false });
  const offlineId = 'cmp_01JFFFFFFFFFFFFFFFFFFFFFFF';

  const cid = r.sendClip(a, [ID_B, ID_C, ID_D, ID_E, offlineId], Buffer.from('routed clip'));
  // Only E gets clip.deliver, with `from` set to ID_A
  const deliver = r.sent.get(ID_E).find((m) => m.type === 'clip.deliver' && m.clip_id === cid);
  assert.ok(deliver);
  assert.equal(deliver.from, ID_A);
  assert.equal(deliver.from_name, 'SenderA');

  r.clipPl.frame(r.hub, e.s, e.c, { v: 1, type: 'clip.ack', id: 'frm_a1', ts: '2026-12-15T20:00:00Z', clip_id: cid, state: 'written' });
  const st = r.sent.get(ID_A).find((m) => m.type === 'clip.status' && m.clip_id === cid);
  assert.equal(st.state, 'delivered');
  assert.deepEqual(st.delivered_to, [ID_E]);
  assert.deepEqual(st.skipped, [
    { computer_id: ID_B, reason: 'paused' },
    { computer_id: ID_C, reason: 'mode_off' },
    { computer_id: ID_D, reason: 'not_linked' },
    { computer_id: offlineId, reason: 'offline' },
  ]);
});

test('5 MB PNG arrives intact in 40 chunks, memory is released, and zero clip bytes appear in store or event log', (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'relay-clip-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const storeFile = join(tmp, 'peers.json');

  const r = makeRig({ storeFile });
  const a = r.addMac(ID_A, 'MacA');
  const b = r.addMac(ID_B, 'MacB');

  // Exact 5,242,880-byte valid-header PNG with unique sentinel marker inside
  const png = Buffer.alloc(LIMITS.maxBytes, 0x42);
  Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]).copy(png, 0);
  Buffer.from('SENTINEL_NEVER_LOG_ME_12345').copy(png, 64);
  const expectedSha = sha256(png);

  const cid = r.sendClip(a, [ID_B], png, { kind: 'image' });
  assert.equal(r.relay.inFlight.size, 0, 'in-flight upload buffer released after delivery');

  const bFrames = r.sent.get(ID_B);
  const deliver = bFrames.find((m) => m.type === 'clip.deliver' && m.clip_id === cid);
  const chunks = bFrames.filter((m) => m.type === 'clip.chunk' && m.clip_id === cid);
  assert.equal(deliver.chunks, 40);
  assert.equal(chunks.length, 40);
  const reassembled = Buffer.concat(chunks.map((c) => Buffer.from(c.data, 'base64url')));
  assert.equal(reassembled.length, LIMITS.maxBytes);
  assert.equal(sha256(reassembled), expectedSha);

  r.clipPl.frame(r.hub, b.s, b.c, { v: 1, type: 'clip.ack', id: 'frm_ok', ts: '2026-12-15T20:00:00Z', clip_id: cid, state: 'written' });

  // Neither the store file nor any audit event contains clip bytes or SHA-256 hash
  const eventsJson = JSON.stringify(r.events);
  assert.ok(!eventsJson.includes('SENTINEL_NEVER_LOG_ME_12345'));
  assert.ok(!eventsJson.includes(expectedSha));
  const storeText = readFileSync(storeFile, 'utf8');
  assert.ok(!storeText.includes('SENTINEL_NEVER_LOG_ME_12345'));
  assert.ok(!storeText.includes(expectedSha));
});

test('acks: written/unchanged/dropped/no_ack, bad_frame enforcement, and unchanged triggers echo', () => {
  const r = makeRig();
  const a = r.addMac(ID_A, 'SenderA');
  const b = r.addMac(ID_B, 'RecipB');
  const c = r.addMac(ID_C, 'RecipC');
  const d = r.addMac(ID_D, 'RecipD');
  const e = r.addMac(ID_E, 'BystanderE');

  const payload = Buffer.from('multi-recipient clip');
  const cid = r.sendClip(a, [ID_B, ID_C, ID_D], payload);

  // Non-recipient ack -> bad_frame
  r.clipPl.frame(r.hub, e.s, e.c, { v: 1, type: 'clip.ack', id: 'frm_e', ts: '2026-12-15T20:00:00Z', clip_id: cid, state: 'written' });
  assert.equal(r.errors.get(ID_E).at(-1).code, 'bad_frame');

  // `unchanged` with a reason -> bad_frame
  r.clipPl.frame(r.hub, b.s, b.c, { v: 1, type: 'clip.ack', id: 'frm_b_bad', ts: '2026-12-15T20:00:00Z', clip_id: cid, state: 'unchanged', reason: 'paused' });
  assert.equal(r.errors.get(ID_B).at(-1).code, 'bad_frame');

  // `dropped` without a reason -> bad_frame
  r.clipPl.frame(r.hub, c.s, c.c, { v: 1, type: 'clip.ack', id: 'frm_c_bad', ts: '2026-12-15T20:00:00Z', clip_id: cid, state: 'dropped' });
  assert.equal(r.errors.get(ID_C).at(-1).code, 'bad_frame');

  // Valid acks: B -> unchanged, C -> dropped/paused, D -> silent (will time out to no_ack after 10s)
  r.clipPl.frame(r.hub, b.s, b.c, { v: 1, type: 'clip.ack', id: 'frm_b_ok', ts: '2026-12-15T20:00:01Z', clip_id: cid, state: 'unchanged' });
  // Repeated ack from B -> bad_frame
  r.clipPl.frame(r.hub, b.s, b.c, { v: 1, type: 'clip.ack', id: 'frm_b_dup', ts: '2026-12-15T20:00:01Z', clip_id: cid, state: 'unchanged' });
  assert.equal(r.errors.get(ID_B).at(-1).code, 'bad_frame');

  r.clipPl.frame(r.hub, c.s, c.c, { v: 1, type: 'clip.ack', id: 'frm_c_ok', ts: '2026-12-15T20:00:01Z', clip_id: cid, state: 'dropped', reason: 'paused' });

  // Status not yet sent because D hasn't answered
  assert.equal((r.sent.get(ID_A) ?? []).filter((m) => m.type === 'clip.status' && m.clip_id === cid).length, 0);

  // Advance 10s and tick -> clip.status emitted with unchanged, dropped/paused, and no_ack
  r.advance(10_000);
  r.relay.tick();
  const st = r.sent.get(ID_A).find((m) => m.type === 'clip.status' && m.clip_id === cid);
  assert.equal(st.state, 'delivered');
  assert.deepEqual(st.acks, [
    { computer_id: ID_B, state: 'unchanged' },
    { computer_id: ID_C, state: 'dropped', reason: 'paused' },
    { computer_id: ID_D, state: 'no_ack' },
  ]);

  // Recipient B (who answered `unchanged`) offering the same hash within 30s -> rejected / echo
  const bEchoCid = r.sendClip(b, [ID_A], payload);
  assert.equal(r.sent.get(ID_B).find((m) => m.clip_id === bEchoCid).reason, 'echo');
});
