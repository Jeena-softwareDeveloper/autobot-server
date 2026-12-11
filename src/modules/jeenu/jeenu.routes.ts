import type { FastifyInstance } from 'fastify';
import { authMiddleware } from '../../middlewares/authMiddleware.js';
import { tenantGuard } from '../../middlewares/tenantGuard.js';
import { validateRequest } from '../../middlewares/validateRequest.js';
import { jeenuController } from './jeenu.controller.js';
import {
  jeenuApproveBodySchema,
  jeenuChatBodySchema,
  jeenuHistoryQuerySchema,
  jeenuMemoryParamsSchema,
  jeenuRecordHistoryBodySchema,
  jeenuSessionParamsSchema
} from './jeenu.validation.js';

export async function jeenuRoutes(app: FastifyInstance): Promise<void> {
  app.register(async (authenticatedApp) => {
    authenticatedApp.addHook('preHandler', authMiddleware);
    authenticatedApp.addHook('preHandler', tenantGuard);

    authenticatedApp.get(
      '/quick-actions',
      jeenuController.quickActions.bind(jeenuController)
    );

    authenticatedApp.get(
      '/tasks-hub',
      jeenuController.tasksHub.bind(jeenuController)
    );

    authenticatedApp.get(
      '/memories',
      jeenuController.listMemories.bind(jeenuController)
    );

    authenticatedApp.delete(
      '/memories/:id',
      {
        preHandler: [validateRequest({ params: jeenuMemoryParamsSchema })]
      },
      jeenuController.deleteMemory.bind(jeenuController)
    );

    authenticatedApp.get(
      '/history',
      {
        preHandler: [validateRequest({ query: jeenuHistoryQuerySchema })]
      },
      jeenuController.history.bind(jeenuController)
    );

    authenticatedApp.post(
      '/history/record',
      {
        preHandler: [validateRequest({ body: jeenuRecordHistoryBodySchema })]
      },
      jeenuController.recordHistory.bind(jeenuController)
    );

    authenticatedApp.delete(
      '/sessions/:sessionId',
      {
        preHandler: [validateRequest({ params: jeenuSessionParamsSchema })]
      },
      jeenuController.deleteSession.bind(jeenuController)
    );

    authenticatedApp.post(
      '/chat',
      {
        bodyLimit: 8 * 1024 * 1024,
        preHandler: [validateRequest({ body: jeenuChatBodySchema })]
      },
      jeenuController.chat.bind(jeenuController)
    );

    authenticatedApp.post('/chat/clear', jeenuController.clearChat.bind(jeenuController));

    authenticatedApp.post(
      '/approve',
      {
        preHandler: [validateRequest({ body: jeenuApproveBodySchema })]
      },
      jeenuController.approve.bind(jeenuController)
    );
  });
}
