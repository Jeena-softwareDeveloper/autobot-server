import type { FastifyInstance } from 'fastify';
import { authMiddleware } from '../../middlewares/authMiddleware.js';
import { tenantGuard } from '../../middlewares/tenantGuard.js';
import { validateRequest } from '../../middlewares/validateRequest.js';
import { inboxController } from './inbox.controller.js';
import {
  aiToggleBodySchema,
  conversationIdParamsSchema,
  listConversationsQuerySchema,
  listMessagesQuerySchema,
  sendHumanMessageBodySchema,
  whatsappWebhookVerifyQuerySchema
} from './inbox.validation.js';

export async function inboxRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    '/webhooks/whatsapp',
    {
      preHandler: [validateRequest({ query: whatsappWebhookVerifyQuerySchema })]
    },
    inboxController.verifyWhatsAppWebhook.bind(inboxController)
  );

  app.post(
    '/webhooks/whatsapp',
    inboxController.handleWhatsAppWebhook.bind(inboxController)
  );

  app.register(async (authenticatedApp) => {
    authenticatedApp.addHook('preHandler', authMiddleware);
    authenticatedApp.addHook('preHandler', tenantGuard);

    authenticatedApp.get(
      '/conversations',
      {
        preHandler: [validateRequest({ query: listConversationsQuerySchema })]
      },
      inboxController.listConversations.bind(inboxController)
    );

    authenticatedApp.get(
      '/conversations/:conversationId/messages',
      {
        preHandler: [
          validateRequest({
            params: conversationIdParamsSchema,
            query: listMessagesQuerySchema
          })
        ]
      },
      inboxController.listMessages.bind(inboxController)
    );

    authenticatedApp.post(
      '/conversations/:conversationId/messages',
      {
        preHandler: [
          validateRequest({
            params: conversationIdParamsSchema,
            body: sendHumanMessageBodySchema
          })
        ]
      },
      inboxController.sendHumanReply.bind(inboxController)
    );

    authenticatedApp.patch(
      '/conversations/:conversationId/ai-toggle',
      {
        preHandler: [
          validateRequest({
            params: conversationIdParamsSchema,
            body: aiToggleBodySchema
          })
        ]
      },
      inboxController.toggleAiAutoReply.bind(inboxController)
    );
  });
}
