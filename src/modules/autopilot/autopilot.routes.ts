import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { authMiddleware } from '../../middlewares/authMiddleware.js';
import { tenantGuard } from '../../middlewares/tenantGuard.js';
import { validateRequest } from '../../middlewares/validateRequest.js';
import { sendSuccess } from '../../utils/apiResponse.js';
import { AppError } from '../../utils/appError.js';
import { autopilotService } from './autopilot.service.js';

const feedQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(50).optional().default(20)
});
const suggestionParamsSchema = z.object({ id: z.string().uuid() });
const actBodySchema = z.object({ action: z.enum(['APPROVE', 'DISMISS', 'SNOOZE', 'DONE']) });
const settingsBodySchema = z.object({ autopilotEnabled: z.boolean() });

function requireContext(request: FastifyRequest): { tenantId: string; profileId: string } {
  const tenantId = request.tenant?.tenantId;
  const profileId = request.auth?.profileId;
  if (!tenantId || !profileId) {
    throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
  }
  return { tenantId, profileId };
}

export async function autopilotRoutes(app: FastifyInstance): Promise<void> {
  app.register(async (authenticatedApp) => {
    authenticatedApp.addHook('preHandler', authMiddleware);
    authenticatedApp.addHook('preHandler', tenantGuard);

    authenticatedApp.get(
      '/feed',
      { preHandler: [validateRequest({ query: feedQuerySchema })] },
      async (request: FastifyRequest, reply: FastifyReply) => {
        const { tenantId } = requireContext(request);
        const query = request.query as z.infer<typeof feedQuerySchema>;
        return sendSuccess(reply, await autopilotService.getFeed(tenantId, query.limit), 200);
      }
    );

    authenticatedApp.post(
      '/:id/act',
      { preHandler: [validateRequest({ params: suggestionParamsSchema, body: actBodySchema })] },
      async (request: FastifyRequest, reply: FastifyReply) => {
        const { tenantId, profileId } = requireContext(request);
        const params = request.params as z.infer<typeof suggestionParamsSchema>;
        const body = request.body as z.infer<typeof actBodySchema>;
        return sendSuccess(reply, await autopilotService.act(tenantId, profileId, params.id, body.action), 200);
      }
    );

    authenticatedApp.post('/run', async (request: FastifyRequest, reply: FastifyReply) => {
      const { tenantId } = requireContext(request);
      return sendSuccess(reply, await autopilotService.runSweepForTenant(tenantId), 200);
    });

    authenticatedApp.get('/settings', async (request: FastifyRequest, reply: FastifyReply) => {
      const { tenantId } = requireContext(request);
      return sendSuccess(reply, await autopilotService.getSettings(tenantId), 200);
    });

    authenticatedApp.patch(
      '/settings',
      { preHandler: [validateRequest({ body: settingsBodySchema })] },
      async (request: FastifyRequest, reply: FastifyReply) => {
        const { tenantId, profileId } = requireContext(request);
        const body = request.body as z.infer<typeof settingsBodySchema>;
        return sendSuccess(reply, await autopilotService.updateSettings(tenantId, profileId, body), 200);
      }
    );
  });
}
