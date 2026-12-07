import type { FastifyInstance } from 'fastify';
import { authMiddleware } from '../../middlewares/authMiddleware.js';
import { tenantGuard } from '../../middlewares/tenantGuard.js';
import { validateRequest } from '../../middlewares/validateRequest.js';
import { tenantSkillsController } from './skills.controller.js';
import {
  createTenantSkillBodySchema,
  tenantSkillParamsSchema,
  updateTenantSkillBodySchema
} from './skills.validation.js';

export async function tenantSkillsRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', authMiddleware);
  app.addHook('preHandler', tenantGuard);

  app.get('/', tenantSkillsController.listSkills.bind(tenantSkillsController));

  app.get(
    '/:skillId',
    {
      preHandler: [validateRequest({ params: tenantSkillParamsSchema })]
    },
    tenantSkillsController.getSkillDetail.bind(tenantSkillsController)
  );

  app.post(
    '/',
    {
      preHandler: [validateRequest({ body: createTenantSkillBodySchema })]
    },
    tenantSkillsController.createSkill.bind(tenantSkillsController)
  );

  app.patch(
    '/:skillId',
    {
      preHandler: [
        validateRequest({
          params: tenantSkillParamsSchema,
          body: updateTenantSkillBodySchema
        })
      ]
    },
    tenantSkillsController.updateSkill.bind(tenantSkillsController)
  );

  app.delete(
    '/:skillId',
    {
      preHandler: [validateRequest({ params: tenantSkillParamsSchema })]
    },
    tenantSkillsController.deleteSkill.bind(tenantSkillsController)
  );
}
