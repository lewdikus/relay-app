import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { b64u, thumbprint } from './helper-hub.mjs';
import { checkManifest, ReleaseStore, RELEASE_TYP } from './release-store.mjs';

const now = Date.UTC(2026, 11, 12);
const id = 'cmp_' + 'A'.repeat(26);
const file = { size: 1, sha256: '0'.repeat(64) }; // Synthetic metadata, no vendor downloads.
const vendors = [
  { name: 'codex', version: '0.177.3', vendor: true, team_id: '2DC432GLL2', ...file,
    url: 'https://github.com/openai/codex/releases/download/rust-v0.177.3/codex-package-aarch64-apple-darwin.tar.gz' },
  { name: 'agy', version: '1.5.30', vendor: true, team_id: 'EQHXZ8M8AV', ...file,
    url: 'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.30-6546581994995712/darwin-arm/cli_mac_arm64.tar.gz' },
];
const local = path => ({ ...file, url: 'https://relay.example/releases/' + path });
const original = [
  { name: 'helper', version: '1.4.0', ...local('helper.zip'), bundle_id: 'ai.yueh.helper', min_macos: '14.0', team_id: 'TESTTEAM01' },
  { name: 'relay-worker', version: '1', files: [{ path: 'worker.mjs', ...local('worker.mjs') }] },
  { name: 'relay-ask', version: '1', files: [{ path: 'relay-ask', ...local('relay-ask') }] },
  { name: 'claude-code', version: '2.0.0', vendor: true, team_id: 'Q6L2SF6YDW', ...file,
    url: 'https://downloads.claude.ai/claude-code-releases/2.0.0/darwin-arm64/claude' },
];

function manifest(components) {
  return { v: 1, sequence: 1, channel: 'stable', computers: [id], components,
    issued_at: new Date(now).toISOString(), expires_at: new Date(now + 86400000).toISOString() };
}

test('accepts the original four, either new tool, both tools and mixed releases', () => {
  for (const group of [original, [vendors[0]], [vendors[1]], vendors, [...original, vendors[0]], [...original, ...vendors]]) {
    assert.equal(checkManifest(manifest(group), now), null);
  }
});

test('rejects empty, unknown, duplicate, malformed and oversized lists', () => {
  for (const group of [[], [{ name: 'other', version: '1' }], [...vendors, vendors[0]],
    [{ ...vendors[1], version: '../bad' }], [...original, ...vendors, vendors[1]]]) {
    assert.equal(checkManifest(manifest(group), now), 'manifest_invalid');
  }
});

test('stores and offers the signed six-component release and compares reported tool versions', t => {
  const filesDir = mkdtempSync(join(tmpdir(), 'relay-release-'));
  t.after(() => rmSync(filesDir, { recursive: true, force: true }));
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const key = publicKey.export({ format: 'jwk' });
  const store = new ReleaseStore({ filesDir, releaseKeys: [key], now: () => now });
  const encode = obj => b64u.enc(JSON.stringify(obj));
  const head = encode({ alg: 'ES256', kid: thumbprint(key), typ: RELEASE_TYP });
  const payload = manifest([...original, ...vendors]);
  const input = head + '.' + encode(payload);
  const sig = b64u.enc(sign('sha256', Buffer.from(input), { key: privateKey, dsaEncoding: 'ieee-p1363' }));
  const body = { manifest_jws: input + '.' + sig };
  const changed = head + '.' + encode({ ...payload, sequence: 2 }) + '.' + sig;
  assert.deepEqual(store.addRelease({ manifest_jws: changed }), [422, { error: 'bad_signature' }]);
  assert.equal(store.addRelease(body)[1].error, 'file_missing');
  for (const name of ['helper.zip', 'worker.mjs', 'relay-ask']) writeFileSync(join(filesDir, name), 'x');
  assert.deepEqual(store.addRelease(body), [201, { sequence: 1 }]);
  const computer = { id, state: 'active' };
  const hub = { computers: { [id]: computer }, sessions: new Map(), onEvent() {} };
  assert.deepEqual(store.offer(hub, 1, { computers: [id] })[1].queued, [id]);
  assert.equal(store.offerFor(id).manifest_jws, body.manifest_jws);
  const report = { helper: '1.4.0', relay_worker: { bob: '1' }, relay_ask: '1', claude_code: '2.0.0',
    items: vendors.map(v => ({ component: v.name, state: 'done' })) };
  store.versions(computer, report);
  assert.deepEqual(store.view(hub).computers[0].behind, ['codex', 'agy']);
  store.versions(computer, { ...report, codex: '0.177.3', agy: '1.5.30' });
  const view = store.view(hub).computers[0];
  assert.deepEqual(view.behind, []);
  assert.deepEqual(view.items.map(i => i.component), ['codex', 'agy']);
});
