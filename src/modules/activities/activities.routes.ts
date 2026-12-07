import type { FastifyInstance } from 'fastify';
import { authMiddleware } from '../../middlewares/authMiddleware.js';
import { tenantGuard } from '../../middlewares/tenantGuard.js';
import { validateRequest } from '../../middlewares/validateRequest.js';
import { activitiesController } from './activities.controller.js';
import {
  botChannelParamsSchema,
  botChannelQuerySchema,
  liveActivitiesQuerySchema
} from './activities.validation.js';

export async function activitiesRoutes(app: FastifyInstance): Promise<void> {
  app.register(async (authenticatedApp) => {
    authenticatedApp.addHook('preHandler', authMiddleware);
    authenticatedApp.addHook('preHandler', tenantGuard);

    authenticatedApp.get(
      '/live',
      {
        preHandler: [validateRequest({ query: liveActivitiesQuerySchema })]
      },
      activitiesController.getLive.bind(activitiesController)
    );

    authenticatedApp.get(
      '/channel/:channel',
      {
        preHandler: [
          validateRequest({
            params: botChannelParamsSchema,
            query: botChannelQuerySchema
          })
        ]
      },
      activitiesController.getChannelDetail.bind(activitiesController)
    );
  });
}
