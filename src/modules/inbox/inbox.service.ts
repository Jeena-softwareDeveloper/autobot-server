import { env } from '../../config/env.js';
import { boss } from '../../config/queue.js';
import { normalizeIndianPhoneE164 } from '../../integrations/serperClient.js';
import { sendTextMessage, verifyWebhookSignature } from '../../integrations/whatsappClient.js';
import { AppError } from '../../utils/appError.js';
import {
  buildCursorPage,
  normalizeCursorPagination
} from '../../utils/cursorPagination.js';
import {
  extractWhatsAppClientCredentials,
  universalIntegrations
} from '../engine/universalIntegrations.js';
import { leadFollowUpService } from '../leads/leadFollowUp.service.js';
import { workflowEngine } from '../workflows/workflowEngine.js';
import { inboxRepository } from './inbox.repository.js';
import {
  whatsappWebhookPayloadSchema,
  type AiToggleInput,
  type ListConversationsQuery,
  type ListMessagesQuery,
  type SendHumanMessageInput,
  type WhatsAppWebhookVerifyQuery
} from './inbox.validation.js';

export const INBOX_QUEUE_NAMES = {
  AI_REPLY: 'inbox.ai_reply'
} as const;

export type AiReplyJob = {
  tenantId: string;
  conversationId: string;
  leadId: string;
  inboundMessageText: string;
};

function extractInboundMessageText(message: {
  text?: { body: string };
  button?: { text: string };
  interactive?: {
    button_reply?: { title: string };
    list_reply?: { title: string };
  };
  type?: string;
}): string | null {
  if (message.text?.body) {
    return message.text.body.trim();
  }
  if (message.button?.text) {
    return message.button.text.trim();
  }
  if (message.interactive?.button_reply?.title) {
    return message.interactive.button_reply.title.trim();
  }
  if (message.interactive?.list_reply?.title) {
    return message.interactive.list_reply.title.trim();
  }
  return null;
}

export class InboxService {
  async listConversations(tenantId: string, query: ListConversationsQuery) {
    const pagination = normalizeCursorPagination(query.cursor, query.limit);
    const rows = await inboxRepository.listConversationsCursor(tenantId, {
      cursor: pagination.cursor,
      limit: pagination.limit,
      onlyHot: query.onlyHot,
      unreadOnly: query.unreadOnly
    });
    return buildCursorPage(rows, pagination.limit);
  }

  async listMessages(
    tenantId: string,
    conversationId: string,
    query: ListMessagesQuery
  ) {
    const pagination = normalizeCursorPagination(query.cursor, query.limit);
    const rows = await inboxRepository.listMessagesAndResetUnread(tenantId, conversationId, {
      cursor: pagination.cursor,
      limit: pagination.limit
    });

    if (!rows) {
      throw AppError.notFound('Conversation not found', 'CONVERSATION_NOT_FOUND');
    }

    return buildCursorPage(rows, pagination.limit);
  }

  async sendHumanReply(
    tenantId: string,
    profileId: string,
    conversationId: string,
    input: SendHumanMessageInput
  ) {
    const [conversation, rawWaCreds] = await Promise.all([
      inboxRepository.findConversationScoped(tenantId, conversationId),
      universalIntegrations.getTenantCredentials(tenantId, 'whatsapp')
    ]);
    const waCreds = extractWhatsAppClientCredentials(rawWaCreds);

    if (!conversation) {
      throw AppError.notFound('Conversation not found', 'CONVERSATION_NOT_FOUND');
    }

    if (!waCreds) {
      throw AppError.badRequest(
        'Connected WhatsApp Cloud integration is required to send messages',
        'WHATSAPP_NOT_CONNECTED'
      );
    }

    const sent = await sendTextMessage(
      waCreds,
      conversation.lead.contactPhone,
      input.content
    );

    return inboxRepository.recordOutboundMessage({
      tenantId,
      conversationId,
      senderType: 'HUMAN_STAFF',
      senderProfileId: profileId,
      content: input.content,
      externalMessageId: sent.externalMessageId
    });
  }

  async toggleAiAutoReply(
    tenantId: string,
    conversationId: string,
    input: AiToggleInput
  ) {
    const updated = await inboxRepository.toggleLeadAiAutoReply(
      tenantId,
      conversationId,
      input.aiAutoReply
    );
    if (!updated) {
      throw AppError.notFound('Conversation not found', 'CONVERSATION_NOT_FOUND');
    }
    return {
      conversationId,
      leadId: updated.id,
      aiAutoReply: updated.aiAutoReply,
      leadStatus: updated.status
    };
  }

  verifyWhatsAppWebhook(query: WhatsAppWebhookVerifyQuery): string {
    if (
      query['hub.mode'] === 'subscribe' &&
      query['hub.verify_token'] === env.WHATSAPP_WEBHOOK_VERIFY_TOKEN &&
      query['hub.challenge']
    ) {
      return query['hub.challenge'];
    }
    throw AppError.forbidden('WhatsApp webhook verification failed', 'WEBHOOK_VERIFICATION_FAILED');
  }

  assertWhatsAppSignature(
    rawBody: Buffer | undefined,
    signatureHeader: string | undefined
  ): void {
    if (!rawBody || !verifyWebhookSignature(rawBody, signatureHeader, env.META_APP_SECRET)) {
      throw AppError.unauthorized(
        'Invalid WhatsApp webhook signature',
        'INVALID_WEBHOOK_SIGNATURE'
      );
    }
  }

  async handleWhatsAppWebhookEvent(
    rawBody: Buffer | undefined,
    signatureHeader: string | undefined,
    payload: unknown
  ): Promise<{ accepted: true; processed: number; aiEnqueued: number }> {
    this.assertWhatsAppSignature(rawBody, signatureHeader);
    return this.handleVerifiedWhatsAppWebhookPayload(payload);
  }

  async handleVerifiedWhatsAppWebhookPayload(
    payload: unknown
  ): Promise<{ accepted: true; processed: number; aiEnqueued: number }> {

    const parsed = whatsappWebhookPayloadSchema.safeParse(payload);
    if (!parsed.success) {
      return { accepted: true, processed: 0, aiEnqueued: 0 };
    }

    const sourceId = await inboxRepository.resolveWhatsAppInboundSourceId();
    if (sourceId === null) {
      throw AppError.internal('WhatsApp inbound lead source is not seeded', 'LEAD_SOURCE_MISSING');
    }

    let processed = 0;
    let aiEnqueued = 0;

    for (const entry of parsed.data.entry ?? []) {
      for (const change of entry.changes ?? []) {
        const value = change.value;
        const phoneNumberId = value?.metadata?.phone_number_id;
        const messages = value?.messages ?? [];
        if (!phoneNumberId || messages.length === 0) {
          continue;
        }

        const oauth = await inboxRepository.findWhatsAppOAuthByPhoneNumberId(phoneNumberId);
        if (!oauth) {
          continue;
        }

        const contactNamesByWaId = new Map<string, string>();
        for (const contact of value.contacts ?? []) {
          if (contact.wa_id && contact.profile?.name) {
            contactNamesByWaId.set(contact.wa_id, contact.profile.name.trim());
          }
        }

        for (const msg of messages) {
          const textBody = extractInboundMessageText(msg);
          if (!textBody) {
            continue;
          }

          const digits = msg.from.replace(/\D/g, '');
          if (!digits) {
            continue;
          }
          const contactPhone = normalizeIndianPhoneE164(digits) ?? `+${digits}`;
          const contactName =
            contactNamesByWaId.get(msg.from) ??
            contactNamesByWaId.get(digits) ??
            contactPhone;

          const persisted = await inboxRepository.persistInboundWhatsAppMessage({
            tenantId: oauth.tenantId,
            sourceId,
            contactPhone,
            contactName,
            externalMessageId: msg.id,
            content: textBody
          });

          if (persisted.isDuplicate) {
            continue;
          }

          processed += 1;

          // Auto-Cancel Guard: cancel remaining scheduled follow-up jobs when customer replies
          if (persisted.leadId) {
            await leadFollowUpService
              .cancelFollowUpsForLead(
                oauth.tenantId,
                persisted.leadId,
                'CUSTOMER_REPLIED_WHATSAPP'
              )
              .catch(() => 0);
            if (persisted.isNewLead) {
              await workflowEngine.emit(oauth.tenantId, 'lead.created', {
                leadId: persisted.leadId,
                data: { source: 'whatsapp_inbound' }
              });
            }
            await workflowEngine.emit(oauth.tenantId, 'whatsapp.inbound', {
              leadId: persisted.leadId,
              data: { text: textBody.slice(0, 300) }
            });
          }

          if (persisted.shouldTriggerAiReply) {
            await boss.send(
              INBOX_QUEUE_NAMES.AI_REPLY,
              {
                tenantId: oauth.tenantId,
                conversationId: persisted.conversationId,
                leadId: persisted.leadId,
                inboundMessageText: textBody
              } satisfies AiReplyJob,
              {
                retryLimit: 2,
                retryDelay: 5,
                expireInMinutes: 10
              }
            );
            aiEnqueued += 1;
          }
        }
      }
    }

    return { accepted: true, processed, aiEnqueued };
  }
}

export const inboxService = new InboxService();
