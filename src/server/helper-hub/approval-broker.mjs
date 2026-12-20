// The phone approval step for restricted dialogs (contract 7.1) and the passkey registration for it.
// Spec: modules/dialogs/docs/dialogs.md "Phone approval screen". Used by approval-screen.mjs (the page and its listener).
//
// Flow for one press: the page asks for a challenge for (dialog, button). The broker builds the exact card (what Luke
// sees and what the signer will check), makes a random nonce, and remembers it for 2 minutes, for one use. The phone
// answers with Face ID. The broker re-reads the dialog (still open, same fingerprint, same button title, same
// computer), runs the production signer with the assertion, and hands the approval to DialogStore.decide.
//
// A challenge is used up by its first answer, good or bad. Cancel, expiry, a changed dialog and a second answer all end
// with no approval. The signer enforces the rest (user verified, counter, assertion used once, this origin and relying party).
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { approvalCard, approvalChallenge, isNonActionableDialog } from './dialog-store.mjs';

export const CHALLENGE_TTL_MS = 120_000;
export const CODE_TTL_MS = 10 * 60_000;
const MAX_CHALLENGES_PER_MIN = 10;
const MAX_PASSKEYS = 10;
const CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const B64U = /^[A-Za-z0-9_-]+$/;
const sha256hex = (s) => crypto.createHash('sha256').update(s).digest('hex');
const b64u = (b) => Buffer.from(b).toString('base64url');

/** Makes a registration code (10 characters, no look-alikes) and writes its hash and expiry to `file` (mode 600). Returns the code. */
export function openRegistration(file, { now = Date.now, ttlMs = CODE_TTL_MS } = {}) {
  let code = '';
  for (const b of crypto.randomBytes(10)) code += CODE_ALPHABET[b % CODE_ALPHABET.length];
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ sha256: sha256hex(code), expires_at: now() + ttlMs, failures: 0 }), { mode: 0o600 });
  fs.renameSync(tmp, file);
  return code;
}

/** The production signer and passkey book on the Mac that holds the authority key: runs `yueh-authority`. */
export function authoritySigner({ bin, keyFile, passkeysFile, rpId, origin }) {
  const run = (args) => { const r = spawnSync(bin, args, { encoding: 'utf8', timeout: 30_000 }); return { code: r.status, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() }; };
  const readBook = () => { try { return JSON.parse(fs.readFileSync(passkeysFile, 'utf8')).passkeys ?? []; } catch { return []; } };
  return {
    passkeys: () => readBook().map((p) => ({ credential_id: p.credential_id, name: p.name })),
    addPasskey({ credentialId, spki, name }) {
      const r = run(['passkey-add', '--passkeys', passkeysFile, '--credential-id', credentialId, '--spki', spki, '--name', name]);
      return r.code === 0 ? { ok: true } : { ok: false, error: r.err.includes('already') ? 'already_registered' : 'bad_passkey' };
    },
    sign(request, assertion) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yueh-approve-'));
      try {
        fs.chmodSync(dir, 0o700);
        const rq = path.join(dir, 'request.json'), af = path.join(dir, 'assertion.json');
        fs.writeFileSync(rq, JSON.stringify(request), { mode: 0o600 });
        fs.writeFileSync(af, JSON.stringify(assertion), { mode: 0o600 });
        const r = run(['sign-approval-faceid', '--key', keyFile, '--passkeys', passkeysFile, '--rp-id', rpId, '--origin', origin, '--request', rq, '--assertion', af]);
        return r.code === 0 ? { jws: r.out } : { error: 'bad_confirmation' };
      } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    },
  };
}

export class ApprovalBroker {
  /**
   * @param {object} o
   * @param {object} o.store      the DialogStore
   * @param {() => object} o.hub  the HelperHub the store is mounted on
   * @param {object} o.signer     { passkeys(), addPasskey({credentialId, spki, name}), sign(request, assertion) } (see authoritySigner)
   * @param {string} o.rpId       the WebAuthn relying party id (a host name)
   * @param {string} o.origin     the page's exact origin; the signer checks the assertion carries it
   * @param {string} o.codeFile   where `openRegistration` wrote the registration code
   */
  constructor({ store, hub, signer, rpId, origin, codeFile, now = Date.now, challengeTtlMs = CHALLENGE_TTL_MS }) {
    Object.assign(this, { store, hubOf: hub, signer, rpId, origin, codeFile, now, challengeTtlMs });
    this.pending = new Map();      // challenge_id -> { dialogId, buttonIndex, fingerprint, title, computerId, nonce, expires }
    this.regPending = new Map();   // challenge_id -> { challenge, expires }
    this.issued = [];              // times of recent challenges, for the rate limit
  }
  _event(kind, d) { this.hubOf()?.onEvent?.(kind, d); }
  _sweep() { const t = this.now(); for (const [k, v] of this.pending) if (v.expires <= t) this.pending.delete(k); for (const [k, v] of this.regPending) if (v.expires <= t) this.regPending.delete(k); }

  _name(id) { const n = this.hubOf()?.computers?.[id]?.name; return typeof n === 'string' && n ? n.slice(0, 80) : id; }

  /** What the page lists: restricted dialogs that are open, with the buttons. Blocked dialogs are shown read-only. */
  state() {
    const dialogs = this.store._all().filter((d) => d.state === 'open' && d.class !== 'auto' && !isNonActionableDialog(d)).sort((a, b) => b.seq - a.seq).slice(0, 20).map((d) => ({ ...this.store.view(d), computer_name: this._name(d.computer_id) }));
    return { rp_id: this.rpId, origin: this.origin, passkeys: this.signer.passkeys(), registration_open: this._readCode() !== null, dialogs };
  }

  /** A challenge for one button of one dialog. Returns [status, body]. */
  issue({ dialog_id, button_index }) {
    const t = this.now();
    this._sweep();
    this.issued = this.issued.filter((x) => t - x < 60_000);
    if (this.issued.length >= MAX_CHALLENGES_PER_MIN) return [429, { error: 'slow_down' }];
    const d = this.store.data.dialogs[dialog_id];
    if (!d) return [404, { error: 'not_found' }];
    if (d.class === 'blocked') return [422, { error: 'blocked', message: 'Needs a person at the Mac or Screen Sharing.' }];
    if (d.class !== 'restricted') return [422, { error: 'not_restricted' }];
    if (d.state !== 'open') return [409, { error: 'not_open', state: d.state }];
    if (!Number.isInteger(button_index)) return [400, { error: 'bad_request' }];
    const card = approvalCard(d, button_index);
    if (!card) return [422, { error: 'bad_button' }];
    const keys = this.signer.passkeys();
    if (!keys.length) return [409, { error: 'no_passkey' }];
    const nonce = crypto.randomBytes(24).toString('hex');
    const challengeId = `chl_${crypto.randomBytes(16).toString('hex')}`;
    // One live challenge per dialog: a new one replaces the old, so only the card on screen can be answered.
    for (const [k, v] of this.pending) if (v.dialogId === dialog_id) this.pending.delete(k);
    this.pending.set(challengeId, { dialogId: dialog_id, buttonIndex: button_index, fingerprint: d.fingerprint, title: d.buttons[button_index].title,
      computerId: d.computer_id, nonce, expires: t + this.challengeTtlMs });
    this.issued.push(t);
    const challenge = approvalChallenge({ itemId: card.item_id, option: card.option, targetSha256: card.target_sha256, nonce });
    this._event('approval_challenge', { dialog_id, computer_id: d.computer_id, option: card.option });
    return [200, { challenge_id: challengeId, challenge: b64u(challenge), expires_at: new Date(t + this.challengeTtlMs).toISOString().replace(/\.\d{3}Z$/, 'Z'),
      allow: keys.map((k) => k.credential_id), card: { dialog_id, computer_id: d.computer_id, computer: this._name(d.computer_id), app: d.app.name, title: d.title, texts: d.texts, button: d.buttons[button_index].title } }];
  }

  cancel({ challenge_id }) {
    const p = this.pending.get(challenge_id);
    if (p) { this.pending.delete(challenge_id); this._event('approval_cancelled', { dialog_id: p.dialogId, computer_id: p.computerId }); }
    return [200, { cancelled: Boolean(p) }];
  }

  /** The phone's answer. Returns [status, body]. */
  complete({ challenge_id, assertion }, device = 'phone') {
    this._sweep();
    const p = this.pending.get(challenge_id);
    if (!p) return [410, { error: 'challenge_gone' }];       // unknown, used, cancelled or expired
    this.pending.delete(challenge_id);                       // used up by this answer, whatever it is
    const refuse = (code, body, why) => { this._event('approval_refused', { dialog_id: p.dialogId, computer_id: p.computerId, reason: why }); return [code, body]; };
    const a = assertion;
    if (!a || typeof a !== 'object' || Object.keys(a).sort().join() !== 'authenticator_data,client_data_json,credential_id,signature'
      || !Object.values(a).every((v) => typeof v === 'string' && v.length <= 4096 && B64U.test(v))) return refuse(400, { error: 'bad_request' }, 'bad_request');
    const d = this.store.data.dialogs[p.dialogId];
    if (!d || d.state !== 'open') return refuse(409, { error: 'not_open', state: d?.state ?? 'gone' }, 'not_open');
    const b = d.buttons[p.buttonIndex];
    // The dialog Luke saw must be the dialog now on the Mac: same text fingerprint, same button, same computer.
    if (d.fingerprint !== p.fingerprint || !b || b.title !== p.title || d.computer_id !== p.computerId) return refuse(409, { error: 'dialog_changed' }, 'dialog_changed');
    const card = approvalCard(d, p.buttonIndex);
    const r = this.signer.sign({ item_id: card.item_id, computer_id: card.computer_id, action: card.action, option: card.option, target_b64: card.target_b64,
      nonce: p.nonce, device: String(device).slice(0, 60) }, a);
    if (!r.jws) return refuse(422, { error: 'bad_confirmation' }, 'bad_confirmation');
    const [code, body] = this.store.decide(this.hubOf(), d, { button_index: p.buttonIndex, approval_jws: r.jws });
    this._event(code === 202 ? 'approval_signed' : 'approval_refused', { dialog_id: p.dialogId, computer_id: p.computerId, option: card.option, decision_status: code, ...(code === 202 ? {} : { reason: body.error }) });
    return [code, body];
  }

  // ----- passkey registration (the code is the trust root, like the secrets page) -----

  _readCode() {
    try {
      const c = JSON.parse(fs.readFileSync(this.codeFile, 'utf8'));
      return c.expires_at > this.now() && c.failures < 5 ? c : null;
    } catch { return null; }
  }
  _checkCode(code) {
    const c = this._readCode();
    if (!c || typeof code !== 'string') return false;
    const given = code.toUpperCase().replace(/[^A-Z0-9]/g, '');
    const ok = given.length === 10 && crypto.timingSafeEqual(Buffer.from(sha256hex(given)), Buffer.from(c.sha256));
    if (!ok) { try { fs.writeFileSync(this.codeFile, JSON.stringify({ ...c, failures: c.failures + 1 }), { mode: 0o600 }); } catch {} this._event('approval_register_refused', {}); }
    return ok;
  }

  registerChallenge({ code }) {
    if (!this._checkCode(code)) return [403, { error: 'bad_code' }];
    if (this.signer.passkeys().length >= MAX_PASSKEYS) return [409, { error: 'too_many_passkeys' }];
    this._sweep();
    const id = `reg_${crypto.randomBytes(16).toString('hex')}`;
    const challenge = crypto.randomBytes(32);
    this.regPending.set(id, { challenge: b64u(challenge), expires: this.now() + this.challengeTtlMs });
    return [200, { challenge_id: id, challenge: b64u(challenge), rp: { id: this.rpId, name: 'Yueh approvals' }, user_id: b64u(crypto.randomBytes(16)),
      exclude: this.signer.passkeys().map((k) => k.credential_id) }];
  }

  /** The page's registration result: checks what the phone made, then registers its public key with the signer. */
  register({ code, challenge_id, credential_id, spki, client_data_json, authenticator_data, name }) {
    this._sweep();
    const p = this.regPending.get(challenge_id);
    if (!p) return [410, { error: 'challenge_gone' }];
    this.regPending.delete(challenge_id);
    if (!this._checkCode(code)) return [403, { error: 'bad_code' }];
    for (const v of [credential_id, spki, client_data_json, authenticator_data]) if (typeof v !== 'string' || !B64U.test(v) || v.length > 2048) return [400, { error: 'bad_request' }];
    let cd, ad;
    try { cd = JSON.parse(Buffer.from(client_data_json, 'base64url').toString('utf8')); ad = Buffer.from(authenticator_data, 'base64url'); } catch { return [400, { error: 'bad_request' }]; }
    if (cd.type !== 'webauthn.create' || cd.challenge !== p.challenge || cd.origin !== this.origin || cd.crossOrigin === true) return [422, { error: 'bad_registration' }];
    // authenticator data: rpIdHash(32) flags(1) counter(4) aaguid(16) credIdLen(2) credId. Needs user present, user verified, attested credential.
    const idLen = ad.length >= 55 ? ad.readUInt16BE(53) : -1;
    if (ad.length < 55 + idLen || idLen < 1 || !ad.subarray(0, 32).equals(crypto.createHash('sha256').update(this.rpId).digest()) || (ad[32] & 0x45) !== 0x45
      || !ad.subarray(55, 55 + idLen).equals(Buffer.from(credential_id, 'base64url'))) return [422, { error: 'bad_registration' }];
    const nm = typeof name === 'string' && name.trim() ? name.trim().slice(0, 60) : 'Luke\'s phone';
    const r = this.signer.addPasskey({ credentialId: credential_id, spki, name: nm });
    if (!r.ok) return [r.error === 'already_registered' ? 409 : 422, { error: r.error }];
    try { fs.rmSync(this.codeFile, { force: true }); } catch {}   // a code registers one passkey
    this._event('approval_passkey_registered', { name: nm });
    return [200, { registered: true, name: nm }];
  }
}
