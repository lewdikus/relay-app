import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DialogStore, isNonActionableDialog } from './dialog-store.mjs';
import { ApprovalBroker } from './approval-broker.mjs';

function makeFrame(overrides = {}) {
  return {
    v: 1,
    type: 'dialog.seen',
    id: 'frm_1',
    ts: '2026-12-20T20:11:45Z',
    re: null,
    dialog_id: 'dlg_01MAAH9T9M4QEKPMRJX7E10N86',
    app: {
      bundle_id: 'com.apple.finder',
      name: 'Finder',
      pid: 123,
      platform_binary: true,
      team_id: null,
    },
    title: 'Delete 3 files?',
    texts: ['These files will be removed permanently.'],
    buttons: [
      { index: 0, title: 'Cancel', default: false, cancel: true },
      { index: 1, title: 'Delete', default: true, cancel: false },
    ],
    fingerprint: '0339f81c460e5c8b774763c3b4e3f4c763ede00acdda4e2bc4fb3b7bf6d2388a',
    class: 'restricted',
    reason: 'no_rule',
    rule_id: null,
    ...overrides,
  };
}

function makeHub(events) {
  return {
    computers: { cmp_01M9KQC8JT7KKMF1QQ7R27PD31: { name: 'M2 Pro (Hub)' } },
    onEvent: (kind, detail) => events.push({ kind, detail }),
    _error: (s, reason) => events.push({ kind: 'error', reason }),
  };
}

function makeBroker(store, hub) {
  return new ApprovalBroker({
    store,
    hub: () => hub,
    signer: { passkeys: () => [], addPasskey: () => ({ ok: true }), sign: () => ({ error: 'no' }) },
    rpId: 'localhost',
    origin: 'http://127.0.0.1:4183',
    codeFile: path.join(os.tmpdir(), 'nonexistent-code-file.json'),
  });
}

test('ignores Wispr Flow status HUD with zero buttons', () => {
  const events = [];
  const hub = makeHub(events);
  const store = new DialogStore();
  const broker = makeBroker(store, hub);
  const c = { id: 'cmp_01M9KQC8JT7KKMF1QQ7R27PD31' };

  const frame = makeFrame({
    app: { bundle_id: 'com.electron.wispr-flow', name: 'Wispr Flow', pid: 88792, platform_binary: false, team_id: 'C9VQZ78H85' },
    title: 'Status',
    texts: [],
    buttons: [],
    class: 'restricted',
  });
  store.onSeen(hub, {}, c, frame);

  assert.equal(Object.keys(store.data.dialogs).length, 0);
  assert.equal(events.length, 0);
  assert.equal(broker.state().dialogs.length, 0);
});

test('ignores MenuBarAgent with blank buttons or labeled Screen Sharing chrome', () => {
  const events = [];
  const hub = makeHub(events);
  const store = new DialogStore();
  const broker = makeBroker(store, hub);
  const c = { id: 'cmp_01M9KQC8JT7KKMF1QQ7R27PD31' };

  store.onSeen(hub, {}, c, makeFrame({
    dialog_id: 'dlg_01MA2BHAR4WZ8R9M3XDNMKX54N',
    app: { bundle_id: 'com.apple.MenuBarAgent', name: 'MenuBarAgent', pid: 490, platform_binary: true, team_id: null },
    title: '',
    texts: [],
    buttons: Array.from({ length: 8 }, (_, index) => ({ index, title: '', default: false, cancel: false })),
  }));

  store.onSeen(hub, {}, c, makeFrame({
    dialog_id: 'dlg_01MA2BHAR4WZ8R9M3XDNMKX54P',
    app: { bundle_id: 'com.apple.MenuBarAgent', name: 'MenuBarAgent', pid: 490, platform_binary: true, team_id: null },
    title: '',
    texts: [],
    buttons: [
      { index: 0, title: 'Screen Sharing', default: false, cancel: false },
    ],
  }));

  assert.equal(Object.keys(store.data.dialogs).length, 0);
  assert.equal(events.length, 0);
  assert.equal(broker.state().dialogs.length, 0);
});

test('closes legacy open non-actionable dialogs loaded from disk on startup', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-dlg-test-'));
  const file = path.join(dir, 'dialogs.json');
  try {
    fs.writeFileSync(file, JSON.stringify({
      seq: 2,
      dialogs: {
        dlg_01MAAH9T9M4QEKPMRJX7E10N86: {
          seq: 1,
          computer_id: 'cmp_01M9KQC8JT7KKMF1QQ7R27PD31',
          dialog_id: 'dlg_01MAAH9T9M4QEKPMRJX7E10N86',
          app: { bundle_id: 'com.electron.wispr-flow', name: 'Wispr Flow', pid: 88792, platform_binary: false, team_id: 'C9VQZ78H85' },
          title: 'Status',
          texts: [],
          buttons: [],
          fingerprint: '0339f81c460e5c8b774763c3b4e3f4c763ede00acdda4e2bc4fb3b7bf6d2388a',
          class: 'restricted',
          reason: 'no_rule',
          rule_id: null,
          state: 'open',
          state_at: '2026-12-20T20:11:45Z',
          seen_at: '2026-12-20T20:11:45Z',
          result: null,
        },
        dlg_01MA2BHAR4WZ8R9M3XDNMKX54N: {
          seq: 2,
          computer_id: 'cmp_01M9KQC8JT7KKMF1QQ7R27PD31',
          dialog_id: 'dlg_01MA2BHAR4WZ8R9M3XDNMKX54N',
          app: { bundle_id: 'com.apple.MenuBarAgent', name: 'MenuBarAgent', pid: 490, platform_binary: true, team_id: null },
          title: '',
          texts: [],
          buttons: [{ index: 0, title: '', default: false, cancel: false }],
          fingerprint: '0339f81c460e5c8b774763c3b4e3f4c763ede00acdda4e2bc4fb3b7bf6d2388a',
          class: 'restricted',
          reason: 'no_rule',
          rule_id: null,
          state: 'open',
          state_at: '2026-12-20T20:11:45Z',
          seen_at: '2026-12-20T20:11:45Z',
          result: null,
        },
      },
    }));

    const store = new DialogStore({ file });
    const hub = makeHub([]);
    const broker = makeBroker(store, hub);

    assert.equal(store.data.dialogs.dlg_01MAAH9T9M4QEKPMRJX7E10N86.state, 'gone');
    assert.equal(store.data.dialogs.dlg_01MA2BHAR4WZ8R9M3XDNMKX54N.state, 'gone');
    assert.equal(broker.state().dialogs.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('keeps real restricted dialogs and real blocked system prompts', () => {
  const events = [];
  const hub = makeHub(events);
  const store = new DialogStore();
  const broker = makeBroker(store, hub);
  const c = { id: 'cmp_01M9KQC8JT7KKMF1QQ7R27PD31' };

  store.onSeen(hub, {}, c, makeFrame({
    dialog_id: 'dlg_01MAAH9T9M4QEKPMRJX7E10N87',
  }));

  store.onSeen(hub, {}, c, makeFrame({
    dialog_id: 'dlg_01MAAH9T9M4QEKPMRJX7E10N88',
    app: { bundle_id: 'com.apple.UserNotificationCenter', name: 'UserNotificationCenter', pid: 501, platform_binary: true, team_id: null },
    title: '',
    texts: ['"Codex" would like to access files in your Desktop folder.'],
    buttons: [
      { index: 0, title: 'Don’t Allow', default: false, cancel: true },
      { index: 1, title: 'Allow', default: true, cancel: false },
    ],
    class: 'blocked',
  }));

  store.onSeen(hub, {}, c, makeFrame({
    dialog_id: 'dlg_01MAAH9T9M4QEKPMRJX7E10N89',
    app: { bundle_id: 'com.apple.SecurityAgent', name: 'SecurityAgent', pid: 502, platform_binary: true, team_id: null },
    title: 'Keychain Access',
    texts: ['Enter your login password to unlock.'],
    buttons: [],
    class: 'blocked',
  }));

  assert.equal(broker.state().dialogs.length, 3);
  assert.equal(events.filter((e) => e.kind === 'dialog_needs_you').length, 3);
  assert.equal(isNonActionableDialog({ class: 'blocked', title: '', texts: [], buttons: [], app: { bundle_id: 'com.example.empty', name: 'Empty' } }), true);
});

test('ignores benign Chrome Leave site? alerts, scraped browser toolbars, and macOS file picker sheets', () => {
  const events = [];
  const hub = makeHub(events);
  const store = new DialogStore();
  const broker = makeBroker(store, hub);
  const c = { id: 'cmp_01M9KQC8JT7KKMF1QQ7R27PD31' };

  store.onSeen(hub, {}, c, makeFrame({
    dialog_id: 'dlg_01MAGNRBGT980PJS384S9V8VJ2',
    app: { bundle_id: 'com.google.Chrome', name: 'Google Chrome', pid: 21131, platform_binary: false, team_id: 'EQHXZ8M8AV' },
    title: '',
    texts: ['Leave site?', 'Changes you made may not be saved.'],
    buttons: [
      { index: 0, title: 'Cancel', default: false, cancel: true },
      { index: 1, title: 'Leave', default: true, cancel: false },
    ],
    reason: 'no_rule',
  }));

  store.onSeen(hub, {}, c, makeFrame({
    dialog_id: 'dlg_01MAGNRBGXFXY43WTRX2PK9K5P',
    app: { bundle_id: 'com.google.Chrome', name: 'Google Chrome', pid: 21131, platform_binary: false, team_id: 'EQHXZ8M8AV' },
    title: 'Inbox - Gmail - Google Chrome',
    texts: [],
    buttons: [
      { index: 0, title: 'Back', default: false, cancel: false },
      { index: 1, title: 'Forward', default: false, cancel: false },
      { index: 2, title: 'Reload', default: false, cancel: false },
      { index: 3, title: 'New Tab', default: false, cancel: false },
    ],
    reason: 'truncated',
  }));

  store.onSeen(hub, {}, c, makeFrame({
    dialog_id: 'dlg_01MAFMVH6JRBQCRY7JSJT41048',
    app: { bundle_id: 'com.google.Chrome', name: 'Google Chrome', pid: 21131, platform_binary: false, team_id: 'EQHXZ8M8AV' },
    title: '',
    texts: ['Recents', 'Shared', 'Favorites', 'Studio', 'Clients'],
    buttons: [{ index: 0, title: 'Previous Page', default: false, cancel: false }],
    reason: 'truncated',
  }));

  assert.equal(broker.state().dialogs.length, 0);
  assert.equal(events.filter((e) => e.kind === 'dialog_needs_you').length, 0);
});
