import type { FastifyInstance } from 'fastify';
import { authMiddleware } from '../../middlewares/authMiddleware.js';
import { superAdminGuard } from '../../middlewares/superAdminGuard.js';
import { tenantMembershipGuard } from '../../middlewares/tenantGuard.js';
import { subscriptionController } from './subscription.controller.js';

export async function adminPlanRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', authMiddleware);
  app.addHook('preHandler', superAdminGuard);

  app.get('/', (request, reply) =>
    subscriptionController.listAllPlansAdmin(request, reply)
  );
  app.post('/', (request, reply) =>
    subscriptionController.createPlanAdmin(request, reply)
  );
  app.patch('/:planId', (request, reply) =>
    subscriptionController.updatePlanAdmin(request, reply)
  );
  app.delete('/:planId', (request, reply) =>
    subscriptionController.deletePlanAdmin(request, reply)
  );
}

export async function subscriptionRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    '/plans',
    { preHandler: [authMiddleware] },
    (request, reply) => subscriptionController.listActivePlans(request, reply)
  );

  app.get(
    '/current',
    { preHandler: [authMiddleware, tenantMembershipGuard] },
    (request, reply) => subscriptionController.getCurrentSubscription(request, reply)
  );

  app.post(
    '/checkout',
    { preHandler: [authMiddleware, tenantMembershipGuard] },
    (request, reply) => subscriptionController.createCheckout(request, reply)
  );

  app.get('/demo-checkout/:orderId', (request, reply) =>
    subscriptionController.renderDemoCheckout(request, reply)
  );

  app.post('/demo-checkout/:orderId/confirm', (request, reply) =>
    subscriptionController.confirmDemoCheckout(request, reply)
  );

  app.get('/callback/redirect', (request, reply) =>
    subscriptionController.callbackRedirect(request, reply)
  );
}
