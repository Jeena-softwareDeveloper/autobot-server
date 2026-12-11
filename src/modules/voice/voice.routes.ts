import type { FastifyInstance, FastifyRequest } from 'fastify';
import { sendSuccess } from '../../utils/apiResponse.js';
import { AppError } from '../../utils/appError.js';
import { voiceCallService } from './voiceCall.service.js';

function webhookToken(request: FastifyRequest): string | null {
  const query = (request.query ?? {}) as Record<string, unknown>;
  const fromQuery = typeof query['token'] === 'string' ? query['token'] : null;
  const header = request.headers['x-voice-webhook-secret'];
  const fromHeader = typeof header === 'string' ? header : null;
  const auth = request.headers.authorization;
  const fromBearer = typeof auth === 'string' && auth.startsWith('Bearer ') ? auth.slice(7) : null;
  return (fromQuery ?? fromHeader ?? fromBearer)?.trim() || null;
}

/** Registered under `/api/v1/webhooks`; providers authenticate with the per-call token or VOICE_WEBHOOK_SECRET. */
export async function voiceWebhookRoutes(app: FastifyInstance): Promise<void> {
  app.addContentTypeParser(
    'application/x-www-form-urlencoded',
    { parseAs: 'string', bodyLimit: 256 * 1024 },
    (_request, body, done) => {
      try {
        done(null, Object.fromEntries(new URLSearchParams(String(body))));
      } catch (err) {
        done(err as Error, undefined);
      }
    }
  );

  app.post('/voice-call', async (request, reply) => {
    const body = request.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw AppError.badRequest('Voice webhook body must be an object', 'INVALID_VOICE_WEBHOOK');
    }
    const result = await voiceCallService.handleCallWebhook(body as Record<string, unknown>, webhookToken(request));
    return sendSuccess(reply, result, 200);
  });
}
