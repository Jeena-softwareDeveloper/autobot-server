import { Hono, type Context } from 'hono';
import { env } from '../../config/env';
import { verifyHmacSha256 } from '../../lib/crypto';
import { AppError } from '../../lib/errors';
import { processMetaWebhook, processVoiceWebhook, voiceWebhookAuthorized } from '../../domain/webhooks';
import { ok } from '../core';

function verifyChallenge(c: Context, expected: string | undefined) {
  const q = c.req.query();
  if (q['hub.mode'] === 'subscribe' && expected && q['hub.verify_token'] === expected) return c.text(q['hub.challenge'] ?? '', 200);
  return c.text('Forbidden', 403);
}

async function metaPayload(c: Context): Promise<Record<string, any>> {
  const raw = await c.req.text();
  if (env.META_APP_SECRET) {
    const signature = c.req.header('x-hub-signature-256') ?? '';
    if (!verifyHmacSha256(raw, signature, env.META_APP_SECRET)) throw AppError.unauthorized('Invalid webhook signature', 'INVALID_SIGNATURE');
  }
  return raw ? (JSON.parse(raw) as Record<string, any>) : {};
}

export const webhookRoutes = new Hono()
  .get('/webhooks/meta-leads', (c) => verifyChallenge(c, env.META_WEBHOOK_VERIFY_TOKEN))
  .post('/webhooks/meta-leads', async (c) => ok(c, await processMetaWebhook(await metaPayload(c), 'meta-leads')))
  .get('/webhooks/whatsapp', (c) => verifyChallenge(c, env.WHATSAPP_WEBHOOK_VERIFY_TOKEN ?? env.META_WEBHOOK_VERIFY_TOKEN))
  .post('/webhooks/whatsapp', async (c) => ok(c, await processMetaWebhook(await metaPayload(c), 'whatsapp')))
  .post('/webhooks/voice-call', async (c) => {
    if (!voiceWebhookAuthorized(c.req.header('x-webhook-secret'), c.req.query('secret'))) {
      throw AppError.unauthorized('Invalid webhook secret', 'INVALID_WEBHOOK_SECRET');
    }
    const raw = await c.req.text();
    return ok(c, await processVoiceWebhook(raw ? JSON.parse(raw) : {}, c.req.query('app') || undefined));
  });
