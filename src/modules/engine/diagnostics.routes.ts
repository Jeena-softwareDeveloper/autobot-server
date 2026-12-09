import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { authMiddleware } from '../../middlewares/authMiddleware.js';
import { tenantGuard } from '../../middlewares/tenantGuard.js';
import { validateRequest } from '../../middlewares/validateRequest.js';
import { sendSuccess } from '../../utils/apiResponse.js';
import { AppError } from '../../utils/appError.js';
import { invalidateDiagnosticsCache, runIntegrationDiagnostics } from './diagnostics.service.js';
import { listRecentExecutions } from './unifiedExecutor.js';

const healthQuerySchema = z.object({
  refresh: z.union([z.literal('true'), z.literal('false'), z.boolean()]).optional(),
  ping: z.union([z.literal('true'), z.literal('false'), z.boolean()]).optional()
});

const executionsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).optional(),
  status: z.enum(['SUCCESS', 'FAILED']).optional()
});

export async function diagnosticsRoutes(app: FastifyInstance): Promise<void> {
  app.register(async (authed) => {
    authed.addHook('preHandler', authMiddleware);
    authed.addHook('preHandler', tenantGuard);

    authed.get(
      '/health',
      { preHandler: [validateRequest({ query: healthQuerySchema })] },
      async (request, reply) => {
        const tenantId = request.tenant?.tenantId;
        if (!tenantId) {
          throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
        }
        const query = request.query as z.infer<typeof healthQuerySchema>;
        const refresh = query.refresh === true || query.refresh === 'true';
        if (refresh) {
          invalidateDiagnosticsCache(tenantId);
        }
        const report = await runIntegrationDiagnostics({
          tenantId,
          ping: query.ping === false || query.ping === 'false' ? false : true,
          refresh
        });
        return sendSuccess(reply, report, 200);
      }
    );

    authed.get(
      '/executions',
      { preHandler: [validateRequest({ query: executionsQuerySchema })] },
      async (request, reply) => {
        const tenantId = request.tenant?.tenantId;
        if (!tenantId) {
          throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
        }
        const query = request.query as z.infer<typeof executionsQuerySchema>;
        const rows = await listRecentExecutions({
          tenantId,
          limit: query.limit ?? 20,
          ...(query.status ? { status: query.status } : {})
        });
        return sendSuccess(reply, rows, 200);
      }
    );
  });
}
