// Relay's dialog store for Yueh Helper. Spec: modules/dialogs/docs/dialogs.md and interface-contract.md sections 4.3,
// 4.6, 7.1 and 11. Mount: new HelperHub({ ..., plugins: [dialogPlugin(store)] }) with store = new DialogStore({ file }).
// The hub calls plugin.frame() for `dialog.seen`, `dialog.gone` and `dialog.result`, and plugin.api() for the
// /v0/dialogs routes, after its own bearer-token check.
//
// Relay keeps what the helper saw, shows it to Luke (event `dialog_needs_you`, for the Needs-you card) and passes
// on his decision. A decision is a press only if it carries an approval Yueh signed after Face ID for this exact
// dialog and button. Relay checks the approval first so it does not forward a bad one; the helper checks it again
// and is the one that refuses. A blocked dialog has no decision route at all.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { strictParse, verifyJws } from './helper-hub.mjs';

export const APPROVAL_TYP = 'yueh-approval+jws';
/** The test tool's type (no Face ID check). Relay refuses it unless the store is made with `allowDevApprovals`, which only test runs do. */
export const APPROVAL_DEV_TYP = 'yueh-approval-dev+jws';

/**
 * The WebAuthn challenge for one Face ID card (contract 7.1): SHA-256 of
 * `yueh-approval-v1\n<item_id>\n<option>\n<target_sha256>\n<nonce>`, as bytes. The Yueh screen passes it to
 * `navigator.credentials.get`; the signer checks the assertion over the same bytes.
 */
export function approvalChallenge({ itemId, option, targetSha256, nonce }) {
  return crypto.createHash('sha256').update(`yueh-approval-v1\n${itemId}\n${option}\n${targetSha256}\n${nonce}`).digest();
}

/** What the Face ID card for a dialog holds: the exact target bytes and the option, for the signer's request file. */
export function approvalCard(d, buttonIndex) {
  const b = d.buttons[buttonIndex];
  if (!b) return null;
  const bytes = targetBytes({ computerId: d.computer_id, dialogId: d.dialog_id, fingerprint: d.fingerprint, buttonIndex: b.index, buttonTitle: b.title });
  return { item_id: d.dialog_id, computer_id: d.computer_id, action: 'dialog_press', option: `button_${b.index}`, target_b64: bytes.toString('base64'),
    target_sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
}
export const LIMITS = { title: 200, texts: 5, text: 600, buttons: 8, buttonTitle: 120, openPerComputer: 20 };
const CLASSES = ['auto', 'restricted', 'blocked'];
const DLG_RE = /^dlg_[0-9A-HJKMNP-TV-Z]{26}$/;
const KEEP_MS = 365 * 24 * 3600_000;
const MAX_STORED = 5000;
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
const isStr = (s, max) => typeof s === 'string' && s.length <= max;

/** macOS desktop/menu-bar chrome processes that Accessibility occasionally surfaces as dialogs. */
export const IGNORED_DIALOG_BUNDLES = new Set([
  'com.apple.menubaragent',
  'com.apple.notificationcenterui',
  'com.apple.controlcenter',
  'com.apple.dock',
  'com.apple.windowmanager',
  'com.apple.systemuiserver',
  'com.apple.spotlight',
]);
export const IGNORED_DIALOG_APPS = new Set([
  'menubaragent',
  'notification center',
  'control center',
  'dock',
  'windowmanager',
  'systemuiserver',
  'spotlight',
]);

export const BROWSER_BUNDLES = new Set([
  'com.google.chrome',
  'com.google.chrome.canary',
  'com.apple.safari',
  'company.thebrowser.browser',
  'org.mozilla.firefox',
  'com.brave.browser',
  'com.microsoft.edgemac',
]);

/**
 * True when a dialog record is macOS desktop chrome, a non-actionable status HUD
 * (such as Wispr Flow's floating "Status" pill with zero buttons, or MenuBarAgent with blank buttons),
 * a normal browser navigation/tab-close alert ("Leave site? Changes you made may not be saved."),
 * a scraped browser window toolbar (Back/Forward/Reload/New Tab), or a standard macOS file picker sheet.
 * Real `blocked` system prompts (e.g. UserNotificationCenter or Keychain) stay visible as long as
 * they carry a title, body text, or labeled buttons.
 */
export function isNonActionableDialog(d) {
  if (!d || typeof d !== 'object') return true;
  const bundleId = String(d.app?.bundle_id ?? d.bundle_id ?? '').trim().toLowerCase();
  const appName = String(typeof d.app === 'string' ? d.app : (d.app?.name ?? '')).trim().toLowerCase();
  if ((bundleId && IGNORED_DIALOG_BUNDLES.has(bundleId)) || (appName && IGNORED_DIALOG_APPS.has(appName))) {
    return true;
  }
  const title = String(d.title ?? '').trim();
  const texts = Array.isArray(d.texts) ? d.texts.map((t) => String(t ?? '').trim()).filter(Boolean) : [];
  const labeledButtons = Array.isArray(d.buttons)
    ? d.buttons.filter((b) => String(typeof b === 'string' ? b : (b?.title ?? '')).trim().length > 0)
    : [];
  const buttonTitles = new Set(
    labeledButtons.map((b) => String(typeof b === 'string' ? b : (b?.title ?? '')).trim().toLowerCase())
  );
  // Restricted dialogs exist solely so Luke can press a labeled button with Face ID.
  if (d.class === 'restricted' && labeledButtons.length === 0) return true;
  // Ignore completely blank ghost windows for any class.
  if (!title && texts.length === 0 && labeledButtons.length === 0) return true;

  const combinedText = `${title}\n${texts.join('\n')}`.toLowerCase();
  const isBrowser = (bundleId && BROWSER_BUNDLES.has(bundleId)) || /\b(chrome|safari|firefox|arc|brave|edge)\b/i.test(appName);

  // Ignore benign browser tab-close / beforeunload alerts ("Leave site? Changes you made may not be saved.")
  if (
    isBrowser &&
    (/\b(leave site\?|reload site\?|changes you made may not be saved|are you sure you want to leave this page)\b/i.test(combinedText) ||
      (buttonTitles.has('leave') && buttonTitles.has('cancel') && combinedText.includes('leave')))
  ) {
    return true;
  }

  // Ignore full browser window chrome mistakenly scraped by Accessibility (Back / Forward / Reload / New Tab)
  if (
    isBrowser &&
    ((buttonTitles.has('back') && buttonTitles.has('forward') && (buttonTitles.has('reload') || buttonTitles.has('new tab'))) ||
      (d.reason === 'truncated' && buttonTitles.has('new tab')))
  ) {
    return true;
  }

  // Ignore standard macOS Open/Save file picker sidebar scrapes (Recents + Favorites / Shared)
  const textSet = new Set(texts.map((t) => t.toLowerCase()));
  if (
    d.reason === 'truncated' &&
    textSet.has('recents') &&
    (textSet.has('favorites') || textSet.has('shared'))
  ) {
    return true;
  }

  return false;
}

/** The bytes Yueh and the helper both hash: the same six fields as the helper's `DialogTarget`. */
export function targetBytes({ computerId, dialogId, fingerprint, buttonIndex, buttonTitle }) {
  return Buffer.from(JSON.stringify({ button_index: buttonIndex, button_title: buttonTitle, computer_id: computerId, dialog_id: dialogId,
    fingerprint, kind: 'dialog_press' }));
}

/** Checks a `dialog.seen` frame. Returns the clean record or a reason code. */
export function checkSeen(f) {
  const keys = ['v', 'type', 'id', 'ts', 're', 'dialog_id', 'app', 'title', 'texts', 'buttons', 'fingerprint', 'class', 'reason', 'rule_id'];
  if (Object.keys(f).some((k) => !keys.includes(k))) return { reason: 'bad_frame' };
  if (!DLG_RE.test(f.dialog_id) || !/^[0-9a-f]{64}$/.test(f.fingerprint ?? '') || !CLASSES.includes(f.class)) return { reason: 'bad_frame' };
  const a = f.app;
  if (!a || typeof a !== 'object' || Object.keys(a).sort().join() !== 'bundle_id,name,pid,platform_binary,team_id'
    || !isStr(a.bundle_id, 255) || !a.bundle_id || !isStr(a.name, 200) || !(a.team_id === null || /^[A-Z0-9]{10}$/.test(a.team_id))
    || typeof a.platform_binary !== 'boolean' || !Number.isInteger(a.pid)) return { reason: 'bad_frame' };
  if (!isStr(f.title, LIMITS.title) || !Array.isArray(f.texts) || f.texts.length > LIMITS.texts || !f.texts.every((t) => isStr(t, LIMITS.text))) return { reason: 'bad_frame' };
  if (!Array.isArray(f.buttons) || f.buttons.length > LIMITS.buttons) return { reason: 'bad_frame' };
  for (const [i, b] of f.buttons.entries()) {
    if (!b || typeof b !== 'object' || Object.keys(b).sort().join() !== 'cancel,default,index,title' || b.index !== i || !isStr(b.title, LIMITS.buttonTitle)
      || typeof b.default !== 'boolean' || typeof b.cancel !== 'boolean') return { reason: 'bad_frame' };
  }
  if (!isStr(f.reason, 80) || !(f.rule_id === null || (isStr(f.rule_id, 40) && /^rule_[a-z0-9_]+$/.test(f.rule_id)))) return { reason: 'bad_frame' };
  return { record: { dialog_id: f.dialog_id, app: { ...a }, title: f.title, texts: [...f.texts], buttons: f.buttons.map((b) => ({ ...b })),
    fingerprint: f.fingerprint, class: f.class, reason: f.reason, rule_id: f.rule_id } };
}

export class DialogStore {
  constructor({ file, now = Date.now, allowDevApprovals = false } = {}) {
    this.file = file;
    this.now = now;
    this.allowDevApprovals = allowDevApprovals === true;
    this.data = { seq: 0, dialogs: {} };
    if (file && fs.existsSync(file)) this.data = { ...this.data, ...JSON.parse(fs.readFileSync(file, 'utf8')) };
    this.hub = null;
    // Close any legacy open non-actionable HUD/desktop-chrome dialogs loaded from disk.
    let cleaned = false;
    const nowIso = iso(this.now());
    for (const d of Object.values(this.data.dialogs)) {
      if (d && d.state === 'open' && isNonActionableDialog(d)) {
        d.state = 'gone';
        d.state_at = nowIso;
        cleaned = true;
      }
    }
    if (cleaned) this._write();
  }
  attach(hub) { this.hub = hub; }
  save() {
    if (!this.file) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
  _write() { try { this.save(); } catch (e) { this.hub?.onEvent?.('dialog_store_error', { error: String(e?.message || e).slice(0, 200) }); } }
  _event(kind, d) { this.hub?.onEvent?.(kind, d); }
  _all() { return Object.values(this.data.dialogs); }
  openFor(computerId) { return this._all().filter((d) => d.computer_id === computerId && d.state === 'open'); }

  // ----- frames from helpers -----

  onSeen(hub, s, c, f) {
    this.attach(hub);
    const r = checkSeen(f);
    if (r.reason) return hub._error(s, r.reason, f.id), true;
    if (isNonActionableDialog(r.record)) {
      const existing = this.data.dialogs[r.record.dialog_id];
      if (existing && existing.state === 'open') {
        existing.state = 'gone';
        existing.state_at = iso(this.now());
        this._write();
      }
      return true;
    }
    const old = this.data.dialogs[r.record.dialog_id];
    if (old) {
      // A repeat (the helper reports open dialogs again after a sign-in). Another computer's id, or a dialog that
      // reads differently under the same id, is ignored.
      if (old.computer_id !== c.id || old.fingerprint !== r.record.fingerprint) this._event('dialog_refused', { computer_id: c.id, dialog_id: r.record.dialog_id, reason: 'id_reused' });
      else if (old.state === 'gone') { old.state = 'open'; old.state_at = iso(this.now()); this._write(); }
      return true;
    }
    if (this.openFor(c.id).length >= LIMITS.openPerComputer) {
      this._event('dialog_refused', { computer_id: c.id, dialog_id: r.record.dialog_id, reason: 'too_many_open' });
      return true;
    }
    const t = this.now();
    const d = { seq: ++this.data.seq, computer_id: c.id, ...r.record, state: 'open', state_at: iso(t), seen_at: iso(t), result: null };
    // An auto dialog is pressed by the helper on its own; the item shows it as handled. Restricted waits for Face ID.
    if (d.class === 'auto') d.state = 'open';
    this.data.dialogs[d.dialog_id] = d;
    this._prune(t);
    this._write();
    this._event('dialog_seen', { dialog_id: d.dialog_id, computer_id: c.id, class: d.class, reason: d.reason, app: d.app.bundle_id, rule_id: d.rule_id });
    if (d.class !== 'auto') {
      // Luke's Needs-you item: a card with the dialog's buttons (restricted, Face ID) or a note to use the Mac (blocked).
      this._event('dialog_needs_you', { dialog_id: d.dialog_id, computer_id: c.id, class: d.class, title: d.title, texts: d.texts,
        buttons: d.buttons.map((b) => b.title), app: d.app.name, bundle_id: d.app.bundle_id, kind: 'computer_use', confirm: d.class === 'restricted' ? 'face_id' : 'none' });
    }
    return true;
  }

  onGone(hub, s, c, f) {
    this.attach(hub);
    if (Object.keys(f).some((k) => !['v', 'type', 'id', 'ts', 'dialog_id'].includes(k)) || !DLG_RE.test(f.dialog_id)) return hub._error(s, 'bad_frame', f.id), true;
    const d = this.data.dialogs[f.dialog_id];
    if (!d || d.computer_id !== c.id || d.state !== 'open') return true;
    d.state = 'gone'; d.state_at = iso(this.now());
    this._write();
    this._event('dialog_gone', { dialog_id: d.dialog_id, computer_id: c.id });
    return true;
  }

  onResult(hub, s, c, f) {
    this.attach(hub);
    const ok = !Object.keys(f).some((k) => !['v', 'type', 'id', 'ts', 'dialog_id', 'pressed', 'reason', 'action_id', 'closed_after_ms', 'still_open'].includes(k))
      && DLG_RE.test(f.dialog_id) && typeof f.pressed === 'boolean' && (f.reason === null || /^[a-z_]{1,40}$/.test(f.reason))
      && (f.action_id === null || isStr(f.action_id, 40)) && (f.closed_after_ms === undefined || Number.isInteger(f.closed_after_ms))
      && (f.still_open === undefined || f.still_open === true);
    if (!ok) return hub._error(s, 'bad_frame', f.id), true;
    const d = this.data.dialogs[f.dialog_id];
    if (!d || d.computer_id !== c.id || d.state === 'pressed') return true;   // a press is final
    const t = this.now();
    d.result = { pressed: f.pressed, reason: f.reason, action_id: f.action_id, closed_after_ms: f.closed_after_ms ?? null, still_open: f.still_open ?? false, at: iso(t) };
    if (f.pressed) { d.state = 'pressed'; d.state_at = iso(t); }
    else if (f.reason === 'gone') { d.state = 'gone'; d.state_at = iso(t); }
    else d.state_at = iso(t);
    this._write();
    this._event('dialog_result', { dialog_id: d.dialog_id, computer_id: c.id, pressed: f.pressed, reason: f.reason });
    return true;
  }

  /** After a sign-in the helper reports what is still open; what it does not report again is closed. */
  welcome(hub, s, c) { this.attach(hub); }

  _prune(t) {
    const all = this._all();
    for (const d of all) if (d.state !== 'open' && t - Date.parse(d.seen_at) > KEEP_MS) delete this.data.dialogs[d.dialog_id];
    if (all.length > MAX_STORED) for (const d of all.filter((x) => x.state !== 'open').sort((x, y) => x.seq - y.seq).slice(0, all.length - MAX_STORED)) delete this.data.dialogs[d.dialog_id];
  }

  // ----- Luke's decision -----

  /**
   * Passes a decision to the helper. `approval_jws` must be the authority's approval for exactly this dialog and
   * button, made with Face ID. Returns [status, body].
   */
  decide(hub, d, body) {
    this.attach(hub);
    if (Object.keys(body).sort().join() !== 'approval_jws,button_index' || !Number.isInteger(body.button_index) || typeof body.approval_jws !== 'string'
      || body.approval_jws.length > 8192) return [400, { error: 'bad_request' }];
    if (d.class === 'blocked') return [422, { error: 'blocked', message: 'Needs a person at the Mac or Screen Sharing.' }];
    if (d.state !== 'open') return [409, { error: 'not_open', state: d.state }];
    const b = d.buttons[body.button_index];
    if (!b) return [422, { error: 'bad_button' }];
    const c = hub.computers[d.computer_id];
    const s = hub.sessions.get(d.computer_id);
    if (!c || c.state !== 'active' || !s || s.state !== 'ready') return [409, { error: 'computer_offline' }];
    if (c.policy_applied?.switches?.remote_control !== true || hub._pendingOffs(c).some((o) => o.switch === 'remote_control')) return [409, { error: 'switch_off' }];
    const bytes = targetBytes({ computerId: d.computer_id, dialogId: d.dialog_id, fingerprint: d.fingerprint, buttonIndex: b.index, buttonTitle: b.title });
    let a;
    let dev = false;
    try { a = verifyJws(body.approval_jws, APPROVAL_TYP, hub.trusted); } catch {
      // The test tool's approvals pass only where the store was made for tests.
      if (!this.allowDevApprovals) return [422, { error: 'approval_invalid' }];
      try { a = verifyJws(body.approval_jws, APPROVAL_DEV_TYP, hub.trusted); dev = true; } catch { return [422, { error: 'approval_invalid' }]; }
    }
    const t = this.now();
    const base = 'action,approval_id,computer_id,confirmed,decided_by,device,expires_at,issued_at,item_id,option,target_sha256,v';
    const fields = dev ? base : [...base.split(','), 'assertion_sha256', 'credential_id'].sort().join();
    const hex64 = (x) => typeof x === 'string' && /^[0-9a-f]{64}$/.test(x);
    const evidenceOk = dev ? String(a.approval_id).startsWith('apr_dev_')
      : !String(a.approval_id).startsWith('apr_dev_') && hex64(a.assertion_sha256) && typeof a.credential_id === 'string' && /^[A-Za-z0-9_-]{1,1400}$/.test(a.credential_id);
    if (Object.keys(a).sort().join() !== fields || !evidenceOk || a.v !== 1 || a.computer_id !== d.computer_id || a.action !== 'dialog_press'
      || a.target_sha256 !== crypto.createHash('sha256').update(bytes).digest('hex') || a.option !== `button_${b.index}` || a.confirmed !== 'face_id'
      || a.decided_by !== 'luke' || Date.parse(a.issued_at) > t + 60_000 || !(Date.parse(a.expires_at) > t)
      || Date.parse(a.expires_at) - Date.parse(a.issued_at) > 10 * 60_000) return [422, { error: 'approval_invalid' }];
    hub._send(s, 'dialog.decision', { dialog_id: d.dialog_id, target_b64: bytes.toString('base64'), approval_jws: body.approval_jws });
    d.decision_sent_at = iso(t);
    this._write();
    this._event('dialog_decision', { dialog_id: d.dialog_id, computer_id: d.computer_id, button_index: b.index, approval_id: a.approval_id });
    return [202, { dialog_id: d.dialog_id, sent: true }];
  }

  view(d) {
    return { dialog_id: d.dialog_id, computer_id: d.computer_id, app: d.app, title: d.title, texts: d.texts, buttons: d.buttons, fingerprint: d.fingerprint,
      class: d.class, reason: d.reason, rule_id: d.rule_id, state: d.state, state_at: d.state_at, seen_at: d.seen_at, result: d.result };
  }
}

/** Hub plugin: dialog frames and the /v0/dialogs routes. */
export function dialogPlugin(store) {
  return {
    frame(hub, s, c, f) {
      if (f.type === 'dialog.seen') return store.onSeen(hub, s, c, f);
      if (f.type === 'dialog.gone') return store.onGone(hub, s, c, f);
      if (f.type === 'dialog.result') return store.onResult(hub, s, c, f);
      return false;
    },
    welcome(hub, s, c) { store.welcome(hub, s, c); },
    async api(req, url, body, send, hub) {
      store.attach(hub);
      const p = url.pathname;
      let m;
      if (req.method === 'GET' && p === '/v0/dialogs') {
        const state = url.searchParams.get('state');
        if (state !== null && !['open', 'pressed', 'gone'].includes(state)) return send(400, { error: 'bad_state' }), true;
        const rows = store._all().filter((d) => state === null || d.state === state).sort((x, y) => y.seq - x.seq).slice(0, 100);
        return send(200, { dialogs: rows.map((d) => store.view(d)) }), true;
      }
      if (req.method === 'GET' && (m = p.match(/^\/v0\/computers\/(cmp_[0-9A-Z]{26})\/dialogs$/))) {
        if (!hub.computers[m[1]]) return send(404, { error: 'not_found' }), true;
        const rows = store._all().filter((d) => d.computer_id === m[1]).sort((x, y) => y.seq - x.seq).slice(0, 20);
        return send(200, { dialogs: rows.map((d) => store.view(d)) }), true;
      }
      if ((m = p.match(/^\/v0\/dialogs\/(dlg_[0-9A-HJKMNP-TV-Z]{26})(\/decision)?$/))) {
        const d = store.data.dialogs[m[1]];
        if (!d) return send(404, { error: 'not_found' }), true;
        if (req.method === 'GET' && !m[2]) return send(200, store.view(d)), true;
        if (req.method === 'POST' && m[2]) return send(...store.decide(hub, d, body)), true;
      }
      return false;
    },
  };
}
