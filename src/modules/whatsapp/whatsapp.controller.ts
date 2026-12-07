import type { FastifyReply, FastifyRequest } from 'fastify';
import { logger } from '../../config/logger.js';
import { sendSuccess } from '../../utils/apiResponse.js';
import { AppError } from '../../utils/appError.js';
import { inboxService } from '../inbox/inbox.service.js';
import type { WhatsAppWebhookVerifyQuery } from '../inbox/inbox.validation.js';
import { whatsappService } from './whatsapp.service.js';
import type { WhatsAppCallbackQuery } from './whatsapp.validation.js';

export class WhatsAppController {
  async getStatus(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const tenantId = request.tenant?.tenantId;
    if (!tenantId) {
      throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
    }
    const result = await whatsappService.getStatus(tenantId);
    return sendSuccess(reply, result, 200);
  }

  async connect(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const profileId = request.auth?.profileId;
    const tenantId = request.tenant?.tenantId;
    if (!profileId || !tenantId) {
      throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
    }
    const result = whatsappService.buildConnectUrl(tenantId, profileId);
    return sendSuccess(reply, result, 200);
  }

  async callback(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const query = request.query as WhatsAppCallbackQuery;
    const result = await whatsappService.handleCallback(query);
    return reply
      .code(302)
      .header('location', result.deepLinkUrl)
      .header('content-type', 'text/html; charset=utf-8')
      .send(result.html);
  }

  async disconnect(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const tenantId = request.tenant?.tenantId;
    if (!tenantId) {
      throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
    }
    const result = await whatsappService.disconnect(tenantId);
    return sendSuccess(reply, result, 200);
  }

  async verifyWebhook(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const query = request.query as WhatsAppWebhookVerifyQuery;
    const challenge = inboxService.verifyWhatsAppWebhook(query);
    return reply.code(200).header('content-type', 'text/plain').send(challenge);
  }

  async handleWebhook(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const rawHeader = request.headers['x-hub-signature-256'];
    const signatureHeader = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
    inboxService.assertWhatsAppSignature(request.rawBody, signatureHeader);

    void inboxService.handleVerifiedWhatsAppWebhookPayload(request.body).catch((error) => {
      logger.error({ err: error }, 'Async WhatsApp webhook processing failed');
    });

    return reply.code(200).send({ accepted: true });
  }
}

export const whatsappController = new WhatsAppController();
