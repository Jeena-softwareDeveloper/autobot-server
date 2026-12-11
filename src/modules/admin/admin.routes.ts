import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { testFtpConnection } from '../../lib/ftpStorage.js';
import { testGeminiConnection } from '../../lib/gemini.js';
import { authMiddleware } from '../../middlewares/authMiddleware.js';
import { sendSuccess } from '../../utils/apiResponse.js';
import { AppError } from '../../utils/appError.js';
import {
  listPlatformSettingsForAdmin,
  updatePlatformSettings
} from '../platform/platformSettings.js';
import { superAdminGuard } from '../../middlewares/superAdminGuard.js';
import { validateRequest } from '../../middlewares/validateRequest.js';
import { adminController } from './admin.controller.js';
import {
  adminJobIdParamsSchema,
  adminTenantIdParamsSchema,
  createTenantAdminBodySchema,
  listAdminJobsQuerySchema,
  listAdminTenantsQuerySchema,
  listAuditLogsQuerySchema,
  updateTenantFullBodySchema,
  updateTenantPlanBodySchema,
  updateTenantQuotaBodySchema
} from './admin.validation.js';

export async function adminRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', authMiddleware);
  app.addHook('preHandler', superAdminGuard);

  app.get('/overview', adminController.getOverview.bind(adminController));

  app.get(
    '/tenants',
    {
      preHandler: [validateRequest({ query: listAdminTenantsQuerySchema })]
    },
    adminController.listTenants.bind(adminController)
  );

  app.get(
    '/tenants/:tenantId',
    {
      preHandler: [validateRequest({ params: adminTenantIdParamsSchema })]
    },
    adminController.getTenantDetail.bind(adminController)
  );

  app.post(
    '/tenants',
    {
      preHandler: [validateRequest({ body: createTenantAdminBodySchema })]
    },
    adminController.createTenant.bind(adminController)
  );

  app.patch(
    '/tenants/:tenantId',
    {
      preHandler: [
        validateRequest({
          params: adminTenantIdParamsSchema,
          body: updateTenantFullBodySchema
        })
      ]
    },
    adminController.updateTenant.bind(adminController)
  );

  app.patch(
    '/tenants/:tenantId/plan',
    {
      preHandler: [
        validateRequest({
          params: adminTenantIdParamsSchema,
          body: updateTenantPlanBodySchema
        })
      ]
    },
    adminController.updateTenantPlan.bind(adminController)
  );

  app.patch(
    '/tenants/:tenantId/quota',
    {
      preHandler: [
        validateRequest({
          params: adminTenantIdParamsSchema,
          body: updateTenantQuotaBodySchema
        })
      ]
    },
    adminController.updateTenantQuota.bind(adminController)
  );

  app.get(
    '/jobs',
    {
      preHandler: [validateRequest({ query: listAdminJobsQuerySchema })]
    },
    adminController.listJobs.bind(adminController)
  );

  app.post(
    '/jobs/:jobId/retry',
    {
      preHandler: [validateRequest({ params: adminJobIdParamsSchema })]
    },
    adminController.retryJob.bind(adminController)
  );

  app.get(
    '/audit-logs',
    {
      preHandler: [validateRequest({ query: listAuditLogsQuerySchema })]
    },
    adminController.listAuditLogs.bind(adminController)
  );

  app.get('/settings', async (_request, reply) =>
    sendSuccess(reply, { settings: await listPlatformSettingsForAdmin() }, 200)
  );

  app.put(
    '/settings',
    { preHandler: [validateRequest({ body: updatePlatformSettingsBodySchema })] },
    async (request, reply) => {
      const profileId = request.auth?.profileId;
      if (!profileId) {
        throw AppError.unauthorized();
      }
      const body = request.body as z.infer<typeof updatePlatformSettingsBodySchema>;
      const settings = await updatePlatformSettings(profileId, body.values);
      return sendSuccess(reply, { settings }, 200);
    }
  );

  app.post(
    '/settings/test',
    { preHandler: [validateRequest({ body: testPlatformSettingsBodySchema })] },
    async (request, reply) => {
      const body = request.body as z.infer<typeof testPlatformSettingsBodySchema>;
      const result = body.target === 'gemini' ? await testGeminiConnection() : await testFtpConnection();
      return sendSuccess(reply, result, 200);
    }
  );
}

const updatePlatformSettingsBodySchema = z.object({
  values: z.record(z.string().max(80), z.string().max(500).nullable())
});

const testPlatformSettingsBodySchema = z.object({
  target: z.enum(['gemini', 'ftp'])
});
