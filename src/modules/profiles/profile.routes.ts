import type { FastifyInstance } from 'fastify';
import { authMiddleware } from '../../middlewares/authMiddleware.js';
import { validateRequest } from '../../middlewares/validateRequest.js';
import { profileController } from './profile.controller.js';
import { updateProfileBodySchema } from './profile.validation.js';

export async function profileRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', authMiddleware);

  app.get('/me', profileController.getMe.bind(profileController));

  app.patch(
    '/me',
    {
      preHandler: [validateRequest({ body: updateProfileBodySchema })]
    },
    profileController.updateMe.bind(profileController)
  );
}
