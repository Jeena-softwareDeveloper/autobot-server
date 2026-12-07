import type { FastifyReply, FastifyRequest } from 'fastify';
import { sendSuccess } from '../../utils/apiResponse.js';
import { AppError } from '../../utils/appError.js';
import { inboxService } from './inbox.service.js';
import type {
  AiToggleInput,
  ConversationIdParams,
  ListConversationsQuery,
  ListMessagesQuery,
  SendHumanMessageInput,
  WhatsAppWebhookVerifyQuery
} from './inbox.validation.js';

export class InboxController {
  async listConversations(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const tenantId = request.tenant?.tenantId;
    if (!tenantId) {
      throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
    }
    const query = request.query as ListConversationsQuery;
    const result = await inboxService.listConversations(tenantId, query);
    return sendSuccess(reply, result, 200);
  }

  async listMessages(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const tenantId = request.tenant?.tenantId;
    if (!tenantId) {
      throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
    }
    const params = request.params as ConversationIdParams;
    const query = request.query as ListMessagesQuery;
    const result = await inboxService.listMessages(tenantId, params.conversationId, query);
    return sendSuccess(reply, result, 200);
  }

  async sendHumanReply(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const profileId = request.auth?.profileId;
    const tenantId = request.tenant?.tenantId;
    if (!profileId || !tenantId) {
      throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
    }
    const params = request.params as ConversationIdParams;
    const body = request.body as SendHumanMessageInput;
    const result = await inboxService.sendHumanReply(
      tenantId,
      profileId,
      params.conversationId,
      body
    );
    return sendSuccess(reply, result, 201);
  }

  async toggleAiAutoReply(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const tenantId = request.tenant?.tenantId;
    if (!tenantId) {
      throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
    }
    const params = request.params as ConversationIdParams;
    const body = request.body as AiToggleInput;
    const result = await inboxService.toggleAiAutoReply(
      tenantId,
      params.conversationId,
      body
    );
    return sendSuccess(reply, result, 200);
  }

  async verifyWhatsAppWebhook(
    request: FastifyRequest,
    reply: FastifyReply
  ): Promise<FastifyReply> {
    const query = request.query as WhatsAppWebhookVerifyQuery;
    const challenge = inboxService.verifyWhatsAppWebhook(query);
    return reply.code(200).type('text/plain').send(challenge);
  }

  async handleWhatsAppWebhook(
    request: FastifyRequest,
    reply: FastifyReply
  ): Promise<FastifyReply> {
    const rawSig = request.headers['x-hub-signature-256'];
    const signatureHeader = Array.isArray(rawSig) ? rawSig[0] : rawSig;
    const result = await inboxService.handleWhatsAppWebhookEvent(
      request.rawBody,
      signatureHeader,
      request.body
    );
    return reply.code(200).send(result);
  }
}

export const inboxController = new InboxController();
