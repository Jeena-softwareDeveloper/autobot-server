import type { FastifyInstance } from 'fastify';
import { authMiddleware } from '../../middlewares/authMiddleware.js';
import { tenantGuard } from '../../middlewares/tenantGuard.js';
import { validateRequest } from '../../middlewares/validateRequest.js';
import { workflowController } from './workflow.controller.js';
import {
  listWorkflowRunsQuerySchema,
  updateWorkflowBodySchema,
  workflowParamsSchema
} from './workflow.validation.js';

export async function workflowRoutes(app: FastifyInstance): Promise<void> {
  app.register(async (authenticatedApp) => {
    authenticatedApp.addHook('preHandler', authMiddleware);
    authenticatedApp.addHook('preHandler', tenantGuard);

    authenticatedApp.get('/', workflowController.list.bind(workflowController));

    authenticatedApp.get(
      '/:id',
      { preHandler: [validateRequest({ params: workflowParamsSchema })] },
      workflowController.detail.bind(workflowController)
    );

    authenticatedApp.patch(
      '/:id',
      { preHandler: [validateRequest({ params: workflowParamsSchema, body: updateWorkflowBodySchema })] },
      workflowController.update.bind(workflowController)
    );

    authenticatedApp.get(
      '/:id/runs',
      { preHandler: [validateRequest({ params: workflowParamsSchema, query: listWorkflowRunsQuerySchema })] },
      workflowController.runs.bind(workflowController)
    );
  });
}

export async function blueprintRoutes(app: FastifyInstance): Promise<void> {
  app.register(async (authenticatedApp) => {
    authenticatedApp.addHook('preHandler', authMiddleware);
    authenticatedApp.addHook('preHandler', tenantGuard);

    authenticatedApp.get('/', workflowController.getBlueprint.bind(workflowController));
    authenticatedApp.post('/regenerate', workflowController.regenerateBlueprint.bind(workflowController));
    authenticatedApp.post('/ack', workflowController.acknowledgeBlueprint.bind(workflowController));
  });
}
