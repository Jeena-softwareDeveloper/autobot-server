import type { FastifyInstance } from 'fastify';
import { authMiddleware } from '../../middlewares/authMiddleware.js';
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
}
