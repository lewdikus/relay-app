import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PeerDirectory, peerDirectoryPlugin } from './peer-directory.mjs';

const ID_A = 'cmp_01JFAAAAAAAAAAAAAAAAAAAAAA';
const ID_B = 'cmp_01JFBBBBBBBBBBBBBBBBBBBBBB';
const ID_C = 'cmp_01JFCCCCCCCCCCCCCCCCCCCCCC';
const ID_PENDING = 'cmp_01JFPENDING000000000000000';
const ID_REVOKED = 'cmp_01JFREVOKED000000000000000';

function makeFakeHub() {
  const events = [];
  const hub = {
    computers: {},
    sessions: new Map(),
    sentByComp: new Map(),
    errorsByComp: new Map(),
    onEvent(kind, detail) { events.push({ kind, detail }); },
    _send(s, type, body = {}, re = null) {
      const arr = hub.sentByComp.get(s.computerId) ?? [];
      arr.push({ type, ...body, ...(re ? { re } : {}) });
      hub.sentByComp.set(s.computerId, arr);
    },
    _error(s, code, re = null) {
      const arr = hub.errorsByComp.get(s.computerId) ?? [];
      arr.push({ code, re });
      hub.errorsByComp.set(s.computerId, arr);
      s.closedWith = code;
    },
    events,
  };
  return hub;
}

function addComputer(hub, { id, name, state = 'active', approvedAt, features = ['peers.v1', 'clipboard.v1'], tailnet = null, screenShare = null, addr = '100.64.0.1', online = true }) {
  const c = {
    id,
    name,
    state,
    approved_at: approvedAt,
    created_at: approvedAt,
    helper_version: '1.5.0',
    last_contact: '2026-12-15T20:00:00Z',
    agents: { [name.toLowerCase()]: { agent_id: name.toLowerCase(), state: 'active' } },
    inventory: {
      features,
      ...(tailnet ? { tailnet } : {}),
      ...(screenShare ? { screen_share: screenShare } : {}),
    },
  };
  hub.computers[id] = c;
  let s = null;
  if (online) {
    s = { computerId: id, state: 'ready', addr, ws: { close() {} } };
    hub.sessions.set(id, s);
  }
  return { c, s };
}

test('helper without peers.v1 receives no peers.update frames', () => {
  const dir = new PeerDirectory();
  const hub = makeFakeHub();
  const a = addComputer(hub, { id: ID_A, name: 'OldHelper', approvedAt: '2026-12-01T00:00:00Z', features: [] });
  const b = addComputer(hub, { id: ID_B, name: 'BridgeMac', approvedAt: '2026-12-02T00:00:00Z', features: ['peers.v1'] });

  dir.onWelcome(hub, a.s, a.c);
  dir.onWelcome(hub, b.s, b.c);

  assert.equal((hub.sentByComp.get(ID_A) ?? []).length, 0);
  const bUpdates = (hub.sentByComp.get(ID_B) ?? []).filter((m) => m.type === 'peers.update');
  assert.ok(bUpdates.length >= 1);
  assert.deepEqual(bUpdates.at(-1).peers.map((p) => p.computer_id), [ID_A]);
});

test('peers.update omits recipient and non-active computers, and slots persist across restarts', (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'relay-peers-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const storeFile = join(tmp, 'peers.json');

  const dir1 = new PeerDirectory({ file: storeFile });
  const hub = makeFakeHub();
  const a = addComputer(hub, { id: ID_A, name: 'Bob', approvedAt: '2026-12-01T00:00:00Z' });
  const b = addComputer(hub, { id: ID_B, name: 'Cami', approvedAt: '2026-12-02T00:00:00Z' });
  addComputer(hub, { id: ID_PENDING, name: 'PendingMac', state: 'pending', approvedAt: '2026-12-03T00:00:00Z', online: false });
  addComputer(hub, { id: ID_REVOKED, name: 'RevokedMac', state: 'revoked', approvedAt: '2026-12-04T00:00:00Z', online: false });

  dir1.onWelcome(hub, a.s, a.c);
  dir1.onWelcome(hub, b.s, b.c);

  const aPeers = hub.sentByComp.get(ID_A).at(-1).peers;
  assert.deepEqual(aPeers.map((p) => ({ id: p.computer_id, slot: p.slot })), [{ id: ID_B, slot: 2 }]);

  // Simulate restart: new PeerDirectory loads persisted slot map, even if a third Mac joins with an earlier timestamp.
  const dir2 = new PeerDirectory({ file: storeFile });
  const c = addComputer(hub, { id: ID_C, name: 'Zach', approvedAt: '2026-11-01T00:00:00Z' });
  dir2.onWelcome(hub, c.s, c.c);
  const all = dir2.buildPeers(hub, null);
  assert.deepEqual(
    all.map((p) => ({ id: p.computer_id, slot: p.slot })),
    [
      { id: ID_A, slot: 1 },
      { id: ID_B, slot: 2 },
      { id: ID_C, slot: 3 },
    ],
  );
  // Persisted file contains only slot assignments.
  const raw = JSON.parse(readFileSync(storeFile, 'utf8'));
  assert.equal(raw.slots[ID_A], 1);
  assert.equal(raw.slots[ID_B], 2);
  assert.equal(raw.slots[ID_C], 3);
});

test('observed_ip comes strictly from session.addr and cannot be spoofed in inventory.report', () => {
  const dir = new PeerDirectory();
  const hub = makeFakeHub();
  const a = addComputer(hub, {
    id: ID_A,
    name: 'Bob',
    approvedAt: '2026-12-01T00:00:00Z',
    addr: '100.126.169.96',
    tailnet: { name: 'bob', dns: 'bob.tail0aec10.ts.net', observed_ip: '1.2.3.4' },
    screenShare: { enabled: true, sharing_name: 'Bob\u200E Mac' },
  });
  dir.onWelcome(hub, a.s, a.c);
  dir.onInventory(hub, a.s, a.c);

  const [peer] = dir.buildPeers(hub, null);
  assert.equal(peer.tailnet.observed_ip, '100.126.169.96');
  assert.equal(peer.tailnet.name, 'bob');
  assert.equal(peer.screen_share.sharing_name, 'Bob Mac');
});

test('bridge.state validates fields, enforces 2s rate, computes bidirectional links, clears viewing on disconnect', () => {
  let now = 10_000;
  const dir = new PeerDirectory({ now: () => now });
  const pl = peerDirectoryPlugin(dir);
  const hub = makeFakeHub();
  const a = addComputer(hub, { id: ID_A, name: 'M2', approvedAt: '2026-12-01T00:00:00Z' });
  const b = addComputer(hub, { id: ID_B, name: 'M3', approvedAt: '2026-12-02T00:00:00Z' });
  dir.onWelcome(hub, a.s, a.c);
  dir.onWelcome(hub, b.s, b.c);

  // Unknown field -> bad_frame
  pl.frame(hub, a.s, a.c, {
    v: 1, type: 'bridge.state', id: 'frm_1', ts: '2026-12-15T20:00:00Z',
    clipboard: { mode: 'screen_share', paused: false }, viewing: [ID_B], extra: true,
  });
  assert.equal(hub.errorsByComp.get(ID_A)?.at(-1)?.code, 'bad_frame');

  // Valid bridge.state: A is viewing B -> links computed BOTH ways
  pl.frame(hub, a.s, a.c, {
    v: 1, type: 'bridge.state', id: 'frm_2', ts: '2026-12-15T20:00:00Z',
    clipboard: { mode: 'screen_share', paused: false }, viewing: [ID_B],
  });
  assert.equal(dir.areLinked(hub, ID_A, ID_B), true);
  assert.equal(dir.areLinked(hub, ID_B, ID_A), true);
  const peersFull = dir.buildPeers(hub, null);
  assert.deepEqual(peersFull.find((p) => p.computer_id === ID_A).links, [ID_B]);
  assert.deepEqual(peersFull.find((p) => p.computer_id === ID_B).links, [ID_A]);

  // Second bridge.state within 2s -> rate_limited
  now += 500;
  pl.frame(hub, a.s, a.c, {
    v: 1, type: 'bridge.state', id: 'frm_3', ts: '2026-12-15T20:00:01Z',
    clipboard: { mode: 'always', paused: false }, viewing: [],
  });
  assert.equal(hub.sentByComp.get(ID_A).at(-1).type, 'error');
  assert.equal(hub.sentByComp.get(ID_A).at(-1).code, 'rate_limited');
  assert.equal(dir.areLinked(hub, ID_A, ID_B), true);

  // After 2s -> accepted
  now += 1600;
  pl.frame(hub, a.s, a.c, {
    v: 1, type: 'bridge.state', id: 'frm_4', ts: '2026-12-15T20:00:03Z',
    clipboard: { mode: 'screen_share', paused: false }, viewing: [ID_B],
  });
  assert.equal(dir.areLinked(hub, ID_A, ID_B), true);

  // Disconnect clears viewing and breaks link
  hub.sessions.delete(ID_A);
  pl.disconnect(hub, a.s, a.c);
  assert.deepEqual(dir.stateOf(ID_A).viewing, []);
  assert.equal(dir.areLinked(hub, ID_A, ID_B), false);
});

test('GET /v0/peers returns full list with no recipient omitted', async () => {
  const dir = new PeerDirectory();
  const pl = peerDirectoryPlugin(dir);
  const hub = makeFakeHub();
  addComputer(hub, { id: ID_A, name: 'Bob', approvedAt: '2026-12-01T00:00:00Z' });
  addComputer(hub, { id: ID_B, name: 'Cami', approvedAt: '2026-12-02T00:00:00Z' });

  let status = 0;
  let body = null;
  const handled = await pl.api(
    { method: 'GET' },
    new URL('http://127.0.0.1/v0/peers'),
    {},
    (s, b) => { status = s; body = b; },
    hub,
  );
  assert.equal(handled, true);
  assert.equal(status, 200);
  assert.deepEqual(body.peers.map((p) => p.computer_id), [ID_A, ID_B]);
});
