import { Hono, type Context } from 'hono';
import { env } from '../../config/env';
import { verifyHmacSha256 } from '../../lib/crypto';
import { AppError } from '../../lib/errors';
import { processMetaWebhook, processVoiceWebhook, voiceWebhookAuthorized } from '../../domain/webhooks';
import { resolveVoiceContext, verifySarvamWebhookSignature } from '../../integrations/sarvamVoice';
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

async function voiceCallHandler(c: Context) {
  const raw = await c.req.text();
  const sarvamSig = c.req.header('sarvam-signature') ?? c.req.header('Sarvam-Signature');
  const sarvamTs = c.req.header('sarvam-timestamp') ?? c.req.header('Sarvam-Timestamp');
  const hasSarvamHeaders = Boolean(sarvamSig || sarvamTs);

  if (env.SARVAM_WEBHOOK_SECRET && hasSarvamHeaders) {
    if (!verifySarvamWebhookSignature(raw, sarvamSig, sarvamTs)) {
      throw AppError.unauthorized('Invalid Sarvam webhook signature', 'INVALID_SARVAM_SIGNATURE');
    }
  } else if (!voiceWebhookAuthorized(c.req.header('x-webhook-secret'), c.req.query('secret'))) {
    throw AppError.unauthorized('Invalid webhook secret', 'INVALID_WEBHOOK_SECRET');
  }

  const payload = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  return ok(c, await processVoiceWebhook(payload, c.req.query('app') || undefined));
}

async function voiceContextHandler(c: Context) {
  const raw = await c.req.text();
  const payload = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  return ok(c, await resolveVoiceContext(payload));
}

export const webhookRoutes = new Hono()
  .get('/webhooks/meta-leads', (c) => verifyChallenge(c, env.META_WEBHOOK_VERIFY_TOKEN))
  .post('/webhooks/meta-leads', async (c) => ok(c, await processMetaWebhook(await metaPayload(c), 'meta-leads')))
  .get('/webhooks/whatsapp', (c) => verifyChallenge(c, env.WHATSAPP_WEBHOOK_VERIFY_TOKEN ?? env.META_WEBHOOK_VERIFY_TOKEN))
  .post('/webhooks/whatsapp', async (c) => ok(c, await processMetaWebhook(await metaPayload(c), 'whatsapp')))
  .post('/webhooks/voice-call', voiceCallHandler)
  .post('/webhooks/voice-context', voiceContextHandler);
