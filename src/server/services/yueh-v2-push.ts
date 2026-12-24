import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as webpushMod from 'web-push';
const webpush = ((webpushMod as unknown as { default?: typeof webpushMod }).default || webpushMod) as typeof webpushMod;
import {
  deleteYuehV2PushSubByEndpoint,
  getNeedsYouItem,
  listYuehV2Devices,
  listYuehV2PushSubs,
  markYuehV2PushSent,
} from '../db/index.js';
import { eventBus, type StudioEvent } from './event-bus.js';

const DATA_DIR = process.env.RELAY_DATA_DIR || path.resolve(process.cwd(), 'data');
const VAPID_PATH = path.join(DATA_DIR, 'yueh-v2-vapid.json');

interface VapidKeys {
  publicKey: string;
  privateKey: string;
  subject: string;
}

let cachedVapid: VapidKeys | null = null;

export function getOrCreateVapidKeys(): VapidKeys {
  if (cachedVapid) return cachedVapid;
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (fs.existsSync(VAPID_PATH)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(VAPID_PATH, 'utf8')) as Partial<VapidKeys>;
      if (parsed.publicKey && parsed.privateKey) {
        cachedVapid = {
          publicKey: parsed.publicKey,
          privateKey: parsed.privateKey,
          subject: parsed.subject || 'mailto:luke@joinamply.com',
        };
        webpush.setVapidDetails(cachedVapid.subject, cachedVapid.publicKey, cachedVapid.privateKey);
        return cachedVapid;
      }
    } catch {
      // regenerate cleanly below
    }
  }
  const keys = webpush.generateVAPIDKeys();
  cachedVapid = {
    publicKey: keys.publicKey,
    privateKey: keys.privateKey,
    subject: 'mailto:luke@joinamply.com',
  };
  fs.writeFileSync(VAPID_PATH, JSON.stringify(cachedVapid, null, 2), { mode: 0o600 });
  webpush.setVapidDetails(cachedVapid.subject, cachedVapid.publicKey, cachedVapid.privateKey);
  return cachedVapid;
}

function isInQuietHours(
  startHhmm: string | null,
  endHhmm: string | null,
  tz = 'America/Denver'
): boolean {
  if (!startHhmm || !endHhmm) return false;
  const parse = (s: string) => {
    const m = s.match(/^(\d{1,2}):(\d{2})$/);
    return m ? Number(m[1]) * 60 + Number(m[2]) : null;
  };
  const start = parse(startHhmm);
  const end = parse(endHhmm);
  if (start === null || end === null || start === end) return false;
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(new Date());
  const h = Number(parts.find((p) => p.type === 'hour')?.value || 0) % 24;
  const m = Number(parts.find((p) => p.type === 'minute')?.value || 0);
  const nowMin = h * 60 + m;
  if (start < end) return nowMin >= start && nowMin < end;
  return nowMin >= start || nowMin < end; // wraps midnight (e.g. 22:00 to 07:00)
}

/**
 * Sends a generic lock-screen-safe Web Push notification to all subscribed Yueh v2 devices.
 * Never includes private draft text or email bodies; respects device quiet hours unless `urgent` is true.
 */
export async function sendYuehV2Push(params: {
  title: string;
  body: string;
  url?: string;
  tag?: string;
  badge?: number;
  urgent?: boolean;
  isDailyBrief?: boolean;
}): Promise<{ sent: number; skipped: number; failed: number }> {
  getOrCreateVapidKeys();
  const subs = listYuehV2PushSubs();
  if (subs.length === 0) return { sent: 0, skipped: 0, failed: 0 };

  const devicesById = new Map(listYuehV2Devices().map((d) => [d.id, d]));
  const payload = JSON.stringify({
    title: params.title.slice(0, 120),
    body: params.body.slice(0, 180),
    url: params.url || '/yueh/',
    tag: params.tag || undefined,
    badge: typeof params.badge === 'number' ? params.badge : undefined,
  });

  let sent = 0;
  let skipped = 0;
  let failed = 0;

  for (const sub of subs) {
    const dev = devicesById.get(sub.device_id);
    if (!dev || dev.revoked_at) {
      skipped++;
      continue;
    }
    if (params.isDailyBrief && !dev.push_daily_brief) {
      skipped++;
      continue;
    }
    if (!params.urgent && isInQuietHours(dev.quiet_hours_start, dev.quiet_hours_end)) {
      skipped++;
      continue;
    }
    try {
      await webpush.sendNotification(
        {
          endpoint: sub.endpoint,
          keys: { p256dh: sub.p256dh, auth: sub.auth },
        },
        payload,
        { TTL: 3600, urgency: params.urgent ? 'high' : 'normal' }
      );
      markYuehV2PushSent(sub.id);
      sent++;
    } catch (err) {
      const statusCode = (err as { statusCode?: number })?.statusCode;
      if (statusCode === 404 || statusCode === 410) {
        deleteYuehV2PushSubByEndpoint(sub.endpoint);
      }
      failed++;
    }
  }

  return { sent, skipped, failed };
}

export function initYuehV2PushListener(): void {
  const pushedItemIds = new Set<string>();
  eventBus.on('studio', (ev: StudioEvent) => {
    if (ev.type !== 'item.updated' || !ev.itemId) return;
    if (pushedItemIds.has(ev.itemId)) return;
    const item = getNeedsYouItem(ev.itemId);
    if (!item || item.state !== 'waiting') return;
    const meta = (item.meta || {}) as { routine_card_type?: string };
    // Routine alerts and batched routine cards send their own single grouped push in routines.ts
    if (meta.routine_card_type) return;
    pushedItemIds.add(item.id);
    if (pushedItemIds.size > 2000) {
      const oldest = pushedItemIds.values().next().value;
      if (oldest) pushedItemIds.delete(oldest);
    }
    const isUrgent = item.risk === 'high' || Boolean(item.require_face_id);
    void sendYuehV2Push({
      title: 'Needs your decision in Yueh',
      body: item.title,
      url: '/yueh/',
      tag: `item-${item.id}`,
      urgent: isUrgent,
    });
  });
}

// ---------- WebAuthn Face ID / Touch ID Verification (ES256 / P-256) ----------

interface PendingChallenge {
  challenge: string;
  deviceId: string;
  purpose: 'register' | 'verify';
  expiresAt: number;
}

const pendingChallenges = new Map<string, PendingChallenge>();

export function issueWebAuthnChallenge(deviceId: string, purpose: 'register' | 'verify'): string {
  const now = Date.now();
  for (const [k, v] of pendingChallenges.entries()) {
    if (v.expiresAt <= now) pendingChallenges.delete(k);
  }
  const challenge = crypto.randomBytes(32).toString('base64url');
  pendingChallenges.set(challenge, {
    challenge,
    deviceId,
    purpose,
    expiresAt: now + 5 * 60_000,
  });
  return challenge;
}

export function consumeWebAuthnChallenge(
  challenge: string,
  deviceId: string,
  purpose: 'register' | 'verify'
): boolean {
  const rec = pendingChallenges.get(challenge);
  if (!rec) return false;
  pendingChallenges.delete(challenge);
  if (rec.expiresAt <= Date.now()) return false;
  return rec.deviceId === deviceId && rec.purpose === purpose;
}

/** Verifies a WebAuthn assertion (Face ID / Touch ID) using stored DER SPKI public key. */
export function verifyWebAuthnAssertion(params: {
  publicKeySpkiBase64: string;
  expectedOrigin: string;
  expectedRpId: string;
  expectedChallenge: string;
  clientDataJSONBase64Url: string;
  authenticatorDataBase64Url: string;
  signatureBase64Url: string;
  previousSignCount: number;
}): { ok: true; newSignCount: number } | { ok: false; error: string } {
  try {
    const clientDataBuf = Buffer.from(params.clientDataJSONBase64Url, 'base64url');
    const clientData = JSON.parse(clientDataBuf.toString('utf8')) as {
      type?: string;
      challenge?: string;
      origin?: string;
    };
    if (clientData.type !== 'webauthn.get') return { ok: false, error: 'Invalid assertion type' };
    if (clientData.challenge !== params.expectedChallenge) return { ok: false, error: 'Challenge mismatch' };
    if (clientData.origin !== params.expectedOrigin) return { ok: false, error: 'Origin mismatch' };

    const authData = Buffer.from(params.authenticatorDataBase64Url, 'base64url');
    if (authData.length < 37) return { ok: false, error: 'Invalid authenticatorData' };

    const rpHash = crypto.createHash('sha256').update(params.expectedRpId).digest();
    if (!crypto.timingSafeEqual(authData.subarray(0, 32), rpHash)) {
      return { ok: false, error: 'RP ID hash mismatch' };
    }
    const flags = authData[32];
    const userPresent = Boolean(flags & 0x01);
    const userVerified = Boolean(flags & 0x04);
    if (!userPresent || !userVerified) {
      return { ok: false, error: 'Face ID / user verification required' };
    }

    const signCount = authData.readUInt32BE(33);
    if (signCount > 0 && params.previousSignCount > 0 && signCount <= params.previousSignCount) {
      return { ok: false, error: 'Replayed passkey counter' };
    }

    const clientDataHash = crypto.createHash('sha256').update(clientDataBuf).digest();
    const signedPayload = Buffer.concat([authData, clientDataHash]);
    const sigBuf = Buffer.from(params.signatureBase64Url, 'base64url');
    const pubKey = crypto.createPublicKey({
      key: Buffer.from(params.publicKeySpkiBase64, 'base64'),
      format: 'der',
      type: 'spki',
    });

    const verified = crypto.verify('sha256', signedPayload, pubKey, sigBuf);
    if (!verified) return { ok: false, error: 'Invalid passkey signature' };
    return { ok: true, newSignCount: signCount };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}
