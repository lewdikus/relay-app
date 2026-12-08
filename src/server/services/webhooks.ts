import crypto from 'node:crypto';
import { listOutboundWebhooks, recordWebhookDelivery } from '../db/index.js';

export async function dispatchWebhookEvent(
  eventType: string,
  payload: Record<string, unknown>,
  extraCallbackUrl?: string | null
): Promise<void> {
  const hooks = listOutboundWebhooks().filter(
    (h) => h.active && (h.events.includes('*') || h.events.includes(eventType))
  );

  const bodyObj = {
    event: eventType,
    timestamp: new Date().toISOString(),
    data: payload,
  };
  const body = JSON.stringify(bodyObj);

  const deliveries = hooks.map(async (hook) => {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'x-relay-event': eventType,
    };
    if (hook.secret) {
      const sig = crypto.createHmac('sha256', hook.secret).update(body).digest('hex');
      headers['x-relay-signature'] = `sha256=${sig}`;
    }
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);
      const res = await fetch(hook.url, {
        method: 'POST',
        headers,
        body,
        signal: controller.signal,
      });
      clearTimeout(timer);
      recordWebhookDelivery(hook.id, res.status);
    } catch {
      recordWebhookDelivery(hook.id, 0);
    }
  });

  if (extraCallbackUrl) {
    deliveries.push(
      (async () => {
        try {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 8000);
          await fetch(extraCallbackUrl, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-relay-event': eventType,
            },
            body,
            signal: controller.signal,
          });
          clearTimeout(timer);
        } catch {
          // Non-fatal callback failure
        }
      })()
    );
  }

  await Promise.allSettled(deliveries);
}
