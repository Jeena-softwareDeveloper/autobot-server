import type { FastifyInstance } from 'fastify';
import { authMiddleware } from '../../middlewares/authMiddleware.js';
import { subscriptionController } from '../subscriptions/subscription.controller.js';

export async function planRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    '/',
    { preHandler: [authMiddleware] },
    (request, reply) => subscriptionController.listActivePlans(request, reply)
  );
}
