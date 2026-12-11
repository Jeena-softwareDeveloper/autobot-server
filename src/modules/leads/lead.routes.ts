import type { FastifyInstance } from 'fastify';
import { authMiddleware } from '../../middlewares/authMiddleware.js';
import { tenantGuard } from '../../middlewares/tenantGuard.js';
import { validateRequest } from '../../middlewares/validateRequest.js';
import { leadController } from './lead.controller.js';
import {
  aiCallBodySchema,
  captureLeadBodySchema,
  createLeadBodySchema,
  discoverLeadsBodySchema,
  leadIdParamsSchema,
  listLeadsQuerySchema,
  logLeadActivityBodySchema,
  metaWebhookVerifyQuerySchema,
  outreachBodySchema,
  updateLeadBodySchema
} from './lead.validation.js';

export async function leadRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    '/webhooks/meta',
    {
      preHandler: [validateRequest({ query: metaWebhookVerifyQuerySchema })]
    },
    leadController.verifyMetaWebhook.bind(leadController)
  );

  app.post(
    '/webhooks/meta',
    leadController.handleMetaWebhook.bind(leadController)
  );

  app.register(async (authenticatedApp) => {
    authenticatedApp.addHook('preHandler', authMiddleware);
    authenticatedApp.addHook('preHandler', tenantGuard);

    authenticatedApp.post(
      '/discover',
      {
        preHandler: [validateRequest({ body: discoverLeadsBodySchema })]
      },
      leadController.discover.bind(leadController)
    );

    authenticatedApp.post(
      '/capture',
      {
        preHandler: [validateRequest({ body: captureLeadBodySchema })]
      },
      leadController.capture.bind(leadController)
    );

    authenticatedApp.post(
      '/',
      {
        preHandler: [validateRequest({ body: createLeadBodySchema })]
      },
      leadController.create.bind(leadController)
    );

    authenticatedApp.get(
      '/',
      {
        preHandler: [validateRequest({ query: listLeadsQuerySchema })]
      },
      leadController.list.bind(leadController)
    );

    authenticatedApp.get(
      '/:leadId',
      {
        preHandler: [validateRequest({ params: leadIdParamsSchema })]
      },
      leadController.getById.bind(leadController)
    );

    authenticatedApp.patch(
      '/:leadId',
      {
        preHandler: [
          validateRequest({
            params: leadIdParamsSchema,
            body: updateLeadBodySchema
          })
        ]
      },
      leadController.update.bind(leadController)
    );

    authenticatedApp.post(
      '/:leadId/activity',
      {
        preHandler: [
          validateRequest({
            params: leadIdParamsSchema,
            body: logLeadActivityBodySchema
          })
        ]
      },
      leadController.logActivity.bind(leadController)
    );

    authenticatedApp.post(
      '/:leadId/ai-call',
      {
        config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
        preHandler: [
          validateRequest({
            params: leadIdParamsSchema,
            body: aiCallBodySchema
          })
        ]
      },
      leadController.aiCall.bind(leadController)
    );

    authenticatedApp.get(
      '/:leadId/ai-calls',
      {
        preHandler: [validateRequest({ params: leadIdParamsSchema })]
      },
      leadController.listAiCalls.bind(leadController)
    );

    authenticatedApp.post(
      '/outreach',
      {
        preHandler: [validateRequest({ body: outreachBodySchema })]
      },
      leadController.outreach.bind(leadController)
    );
  });
}
