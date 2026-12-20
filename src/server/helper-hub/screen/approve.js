'use strict';
// The phone approval page. Dialog text comes from other programs, so it is only ever written with textContent.
const $ = (id) => document.getElementById(id);
const view = $('view');
const enc = (u8) => btoa(String.fromCharCode(...new Uint8Array(u8))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const dec = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(s.length / 4) * 4, '=')), (c) => c.charCodeAt(0));
const el = (tag, props = {}, ...kids) => { const e = document.createElement(tag); for (const [k, v] of Object.entries(props)) { if (k === 'text') e.textContent = v; else if (k === 'class') e.className = v; else e[k] = v; } for (const k of kids.flat()) if (k) e.append(k); return e; };
async function api(path, body) {
  const r = await fetch(path, body === undefined ? { cache: 'no-store' } : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  let j = {}; try { j = await r.json(); } catch {}
  return { status: r.status, body: j };
}
const REASONS = {
  challenge_gone: 'This request expired or was already used. Start again.', not_open: 'The dialog is no longer open on the Mac.', dialog_changed: 'The dialog changed on the Mac. Look again before you approve.',
  bad_confirmation: 'Face ID did not check out. Nothing was pressed.', computer_offline: 'The Mac is offline. Try again when it is back.', switch_off: 'Remote control is off for that Mac.',
  approval_invalid: 'The approval was refused. Nothing was pressed.', no_passkey: 'No Face ID passkey is set up yet. Open the Face ID tab.', slow_down: 'Too many requests. Wait a minute.',
  blocked: 'This dialog needs a person at the Mac.', bad_code: 'That code is wrong or has expired.', bad_registration: 'The phone did not answer correctly. Try again.',
  already_registered: 'This phone is already set up.', too_many_passkeys: 'There are 10 passkeys already.',
};
const why = (r) => REASONS[r.body.error] ?? 'Something went wrong. Nothing was pressed.';

let S = { dialogs: [], passkeys: [], registration_open: false };
let tab = 'wait';
let panel = null;       // the dialog and button being confirmed, or a result line
let busy = false;
let codeDraft = '';
let nameDraft = "Luke's iPhone";

async function refresh() {
  if (busy) return;
  const r = await api('/api/state');
  if (r.status === 200) {
    const prevRegOpen = S.registration_open;
    const prevKeys = JSON.stringify(S.passkeys);
    S = r.body;
    // Never destroy focused input fields on the Face ID tab while typing
    if (tab === 'setup' && prevRegOpen === S.registration_open && prevKeys === JSON.stringify(S.passkeys)) return;
    draw();
  }
}

function draw() {
  $('tab-wait').setAttribute('aria-selected', String(tab === 'wait'));
  $('tab-setup').setAttribute('aria-selected', String(tab === 'setup'));
  view.replaceChildren(...(tab === 'wait' ? drawWait() : drawSetup()));
}

function dialogCard(d) {
  const blocked = d.class === 'blocked';
  const sel = panel?.dialog === d.dialog_id ? panel : null;
  const kids = [el('h2', { text: d.title || '(no title)' }), el('p', { class: 'meta', text: `${d.app.name} on ${d.computer_name || d.computer_id}` }), ...d.texts.map((t) => el('p', { class: 'text', text: t }))];
  if (blocked) kids.push(el('p', { class: 'note', text: 'Needs a person at the Mac or Screen Sharing. This page cannot press it.' }));
  else if (sel?.confirm) {
    kids.push(el('p', { class: 'note', text: `Press "${sel.confirm.button}" in "${sel.confirm.title}" on ${sel.confirm.computer}? Face ID confirms exactly this.` }),
      el('div', { class: 'buttons' }, el('button', { class: 'act primary', id: 'confirm', text: 'Confirm with Face ID', disabled: busy, onclick: () => approve(sel) }),
        el('button', { class: 'act', id: 'cancel', text: 'Cancel', onclick: () => cancel(sel) })));
  } else {
    const labeled = d.buttons.filter((b) => String(b?.title ?? '').trim().length > 0);
    if (labeled.length) kids.push(el('div', { class: 'buttons' }, labeled.map((b) => el('button', { class: 'act', text: b.title, onclick: () => choose(d, b) }))));
  }
  if (sel?.result) kids.push(el('p', { class: `note ${sel.result.ok ? 'ok' : 'bad'}`, id: 'result', text: sel.result.text }));
  return el('div', { class: 'card', id: d.dialog_id }, kids);
}

function drawWait() {
  const list = S.dialogs.map(dialogCard);
  // A finished dialog leaves the list; its result stays visible until Luke moves on.
  if (panel?.result && !S.dialogs.some((d) => d.dialog_id === panel.dialog)) list.unshift(el('div', { class: 'card' }, el('p', { class: `note ${panel.result.ok ? 'ok' : 'bad'}`, id: 'result', text: panel.result.text })));
  return list.length ? list : [el('p', { class: 'note', id: 'empty', text: 'Nothing is waiting for you.' })];
}

async function choose(d, b) {
  if (!S.passkeys.length) { panel = { dialog: d.dialog_id, result: { ok: false, text: REASONS.no_passkey } }; return draw(); }
  const r = await api('/api/challenge', { dialog_id: d.dialog_id, button_index: b.index });
  if (r.status !== 200) { panel = { dialog: d.dialog_id, result: { ok: false, text: why(r) } }; return draw(); }
  panel = { dialog: d.dialog_id, challenge: r.body, confirm: { button: r.body.card.button, title: r.body.card.title, computer: r.body.card.computer } };
  draw();
}

async function cancel(sel) {
  await api('/api/cancel', { challenge_id: sel.challenge.challenge_id });
  panel = { dialog: sel.dialog, result: { ok: false, text: 'Cancelled. Nothing was pressed.' } };
  draw();
}

async function approve(sel) {
  busy = true; draw();
  let cred;
  try {
    cred = await navigator.credentials.get({ publicKey: { challenge: dec(sel.challenge.challenge), rpId: S.rp_id, userVerification: 'required', timeout: 110000,
      allowCredentials: sel.challenge.allow.map((id) => ({ type: 'public-key', id: dec(id) })) } });
  } catch {
    busy = false;
    await api('/api/cancel', { challenge_id: sel.challenge.challenge_id });
    panel = { dialog: sel.dialog, result: { ok: false, text: 'Face ID was cancelled. Nothing was pressed.' } };
    return draw();
  }
  const a = cred.response;
  const r = await api('/api/approve', { challenge_id: sel.challenge.challenge_id, assertion: { credential_id: enc(cred.rawId), authenticator_data: enc(a.authenticatorData),
    client_data_json: enc(a.clientDataJSON), signature: enc(a.signature) } });
  busy = false;
  panel = { dialog: sel.dialog, result: r.status === 202 ? { ok: true, text: 'Approved. The Mac will press the button and report back.' } : { ok: false, text: why(r) } };
  draw();
}

function drawSetup() {
  const kids = [el('div', { class: 'card' }, el('h2', { text: 'Face ID passkeys' }),
    ...(S.passkeys.length ? S.passkeys.map((p) => el('p', { class: 'text', text: p.name })) : [el('p', { class: 'note', text: 'No passkey yet.' })]))];
  if (!S.registration_open) kids.push(el('p', { class: 'note', id: 'nocode', text: 'To add this phone, run on the M2: node modules/dialogs/relay/approval-admin.mjs code' }));
  else kids.push(el('div', { class: 'card' }, el('h2', { text: 'Add this phone' }), el('label', { text: 'Code from the M2', htmlFor: 'code' }), el('input', { id: 'code', autocomplete: 'off', autocapitalize: 'characters', value: codeDraft, oninput: (e) => { codeDraft = e.target.value; } }),
    el('label', { text: 'Name', htmlFor: 'name' }), el('input', { id: 'name', value: nameDraft, oninput: (e) => { nameDraft = e.target.value; } }), el('div', { class: 'buttons' }, el('button', { class: 'act primary', id: 'register', text: 'Set up Face ID', disabled: busy, onclick: register })),
    null));
  // The result stays visible after the code is used up and the form is gone.
  if (panel?.setup) kids.push(el('p', { class: `note ${panel.setup.ok ? 'ok' : 'bad'}`, id: 'setup-result', text: panel.setup.text }));
  return kids;
}

async function register() {
  const code = ($('code')?.value ?? codeDraft).trim(), name = ($('name')?.value ?? nameDraft).trim();
  codeDraft = code;
  nameDraft = name || "Luke's iPhone";
  busy = true;
  draw();
  try {
    const c = await api('/api/register/challenge', { code });
    if (c.status !== 200) { panel = { setup: { ok: false, text: why(c) } }; return; }
    let cred;
    try {
      cred = await navigator.credentials.create({ publicKey: { challenge: dec(c.body.challenge), rp: c.body.rp, user: { id: dec(c.body.user_id), name: 'luke', displayName: 'Luke' },
        pubKeyCredParams: [{ type: 'public-key', alg: -7 }], authenticatorSelection: { userVerification: 'required', residentKey: 'preferred' }, attestation: 'none', timeout: 110000,
        excludeCredentials: c.body.exclude.map((id) => ({ type: 'public-key', id: dec(id) })) } });
    } catch (err) {
      panel = { setup: { ok: false, text: `Face ID setup was cancelled (${err?.name || 'error'}).` } };
      return;
    }
    const rr = cred.response;
    if (!rr.getPublicKey || !rr.getAuthenticatorData) { panel = { setup: { ok: false, text: 'This browser cannot hand the passkey over. Use Safari on the iPhone.' } }; return; }
    const r = await api('/api/register', { code, challenge_id: c.body.challenge_id, credential_id: enc(cred.rawId), spki: enc(rr.getPublicKey()), client_data_json: enc(rr.clientDataJSON),
      authenticator_data: enc(rr.getAuthenticatorData()), name: nameDraft });
    panel = { setup: { ok: r.status === 200, text: r.status === 200 ? 'This phone can now approve.' : `${why(r)} (${r.status} ${r.body?.error || ''})` } };
    if (r.status === 200) codeDraft = '';
  } finally {
    busy = false;
    await refresh();
    draw();
  }
}

$('tab-wait').onclick = () => { tab = 'wait'; panel = null; draw(); };
$('tab-setup').onclick = () => { tab = 'setup'; panel = null; refresh().then(draw); };
setInterval(refresh, 5000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
refresh();
