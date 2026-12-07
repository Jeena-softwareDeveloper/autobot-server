import type { FastifyInstance } from 'fastify';
import { authMiddleware } from '../../middlewares/authMiddleware.js';
import { tenantGuard } from '../../middlewares/tenantGuard.js';
import { validateRequest } from '../../middlewares/validateRequest.js';
import { whatsappWebhookVerifyQuerySchema } from '../inbox/inbox.validation.js';
import { whatsappController } from './whatsapp.controller.js';
import { whatsappCallbackQuerySchema } from './whatsapp.validation.js';

export async function whatsappOAuthRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    '/status',
    {
      preHandler: [authMiddleware, tenantGuard]
    },
    whatsappController.getStatus.bind(whatsappController)
  );

  app.get(
    '/connect',
    {
      preHandler: [authMiddleware, tenantGuard]
    },
    whatsappController.connect.bind(whatsappController)
  );

  app.get(
    '/callback',
    {
      preHandler: [validateRequest({ query: whatsappCallbackQuerySchema })]
    },
    whatsappController.callback.bind(whatsappController)
  );

  app.post(
    '/disconnect',
    {
      preHandler: [authMiddleware, tenantGuard]
    },
    whatsappController.disconnect.bind(whatsappController)
  );
}

export async function whatsappWebhookRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    '/whatsapp',
    {
      preHandler: [validateRequest({ query: whatsappWebhookVerifyQuerySchema })]
    },
    whatsappController.verifyWebhook.bind(whatsappController)
  );

  app.post('/whatsapp', whatsappController.handleWebhook.bind(whatsappController));
}
