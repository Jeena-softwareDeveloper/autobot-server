import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { authMiddleware } from '../../middlewares/authMiddleware.js';
import { superAdminGuard } from '../../middlewares/superAdminGuard.js';
import { tenantGuard } from '../../middlewares/tenantGuard.js';
import { validateRequest } from '../../middlewares/validateRequest.js';
import { sendSuccess } from '../../utils/apiResponse.js';
import { AppError } from '../../utils/appError.js';
import { renderWhatsAppCallbackHtml } from '../whatsapp/whatsapp.service.js';
import { automationEngine } from './automationEngine.js';
import {
  appLiveDashboardService,
  invalidateAppLiveDashboardCache
} from './appLiveDashboard.service.js';
import { prisma } from '../../config/prisma.js';
import { mcpManager } from './mcpManager.js';
import { n8nMultiTenantService } from './n8nMultiTenant.service.js';
import { ensureEngineTablesOnce, universalIntegrations } from './universalIntegrations.js';

const appKeyParamsSchema = z.object({
  appKey: z.string().trim().min(2).max(60)
});

const connectAppBodySchema = z
  .object({
    apiKey: z.string().trim().min(1).max(2000).optional(),
    metadata: z.record(z.unknown()).optional()
  })
  .optional();

const setAppActiveBodySchema = z.object({
  active: z.boolean()
});

const liveDashboardQuerySchema = z.object({
  refresh: z.union([z.literal('true'), z.literal('false'), z.boolean()]).optional()
});

const liveActionBodySchema = z.object({
  actionKey: z.string().trim().min(2).max(80),
  inputs: z.record(z.unknown()).optional()
});

const callbackQuerySchema = z.object({
  code: z.string().min(1).optional(),
  state: z.string().min(10),
  error: z.string().optional(),
  error_description: z.string().optional()
});

const executeActionParamsSchema = z.object({
  appKey: z.string().trim().min(2).max(60),
  actionKey: z.string().trim().min(2).max(80)
});

const executeActionBodySchema = z.record(z.unknown()).default({});

const updateAdminProviderBodySchema = z
  .object({
    clientId: z.string().trim().max(300).nullable().optional(),
    clientSecret: z.string().trim().max(1000).nullable().optional(),
    isEnabled: z.boolean().optional(),
    configJson: z.record(z.unknown()).optional()
  })
  .refine(
    (data) =>
      data.clientId !== undefined ||
      data.clientSecret !== undefined ||
      data.isEnabled !== undefined ||
      data.configJson !== undefined,
    { message: 'At least one provider field must be provided' }
  );

export async function integrationRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    '/:appKey/callback',
    {
      preHandler: [
        validateRequest({
          params: appKeyParamsSchema,
          query: callbackQuerySchema
        })
      ]
    },
    async (request, reply) => {
      const params = request.params as z.infer<typeof appKeyParamsSchema>;
      const query = request.query as z.infer<typeof callbackQuerySchema>;
      const redirectUrl = await universalIntegrations.handleOAuthCallback(params.appKey, query);
      const isError = redirectUrl.includes('status=error');
      const html = renderWhatsAppCallbackHtml({
        title: isError ? 'Connection Cancelled' : 'App Connected',
        message: isError
          ? 'Unable to complete connection. Returning to Jeenora AI...'
          : `${params.appKey} connected successfully. Returning to Jeenora AI...`,
        deepLinkUrl: redirectUrl,
        isError
      });
      return reply
        .code(302)
        .header('location', redirectUrl)
        .header('content-type', 'text/html; charset=utf-8')
        .send(html);
    }
  );

  app.register(async (authed) => {
    authed.addHook('preHandler', authMiddleware);
    authed.addHook('preHandler', tenantGuard);

    authed.get('/catalog', async (request, reply) => {
      const tenantId = request.tenant?.tenantId;
      if (!tenantId) {
        throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
      }
      const catalog = await universalIntegrations.listTenantCatalog(tenantId);
      return sendSuccess(reply, catalog, 200);
    });

    authed.get(
      '/:appKey/live-dashboard',
      {
        preHandler: [
          validateRequest({
            params: appKeyParamsSchema,
            query: liveDashboardQuerySchema
          })
        ]
      },
      async (request, reply) => {
        const tenantId = request.tenant?.tenantId;
        if (!tenantId) {
          throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
        }
        const params = request.params as z.infer<typeof appKeyParamsSchema>;
        const query = request.query as z.infer<typeof liveDashboardQuerySchema>;
        const payload = await appLiveDashboardService.getAppLiveDashboard(
          tenantId,
          params.appKey,
          { refresh: query.refresh === true || query.refresh === 'true' }
        );
        return sendSuccess(reply, payload, 200);
      }
    );

    authed.post(
      '/:appKey/live-action',
      {
        preHandler: [
          validateRequest({
            params: appKeyParamsSchema,
            body: liveActionBodySchema
          })
        ]
      },
      async (request, reply) => {
        const tenantId = request.tenant?.tenantId;
        if (!tenantId) {
          throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
        }
        const params = request.params as z.infer<typeof appKeyParamsSchema>;
        const body = request.body as z.infer<typeof liveActionBodySchema>;
        const result = await universalIntegrations.executeAction(
          tenantId,
          params.appKey,
          body.actionKey,
          body.inputs ?? {}
        );
        invalidateAppLiveDashboardCache(tenantId, params.appKey);
        const dashboard = await appLiveDashboardService.getAppLiveDashboard(
          tenantId,
          params.appKey,
          { refresh: true }
        );
        return sendSuccess(
          reply,
          { executed: true, actionKey: body.actionKey, result, dashboard },
          200
        );
      }
    );

    authed.post(
      '/:appKey/connect',
      {
        preHandler: [
          validateRequest({
            params: appKeyParamsSchema,
            body: connectAppBodySchema
          })
        ]
      },
      async (request, reply) => {
        const tenantId = request.tenant?.tenantId;
        const profileId = request.auth?.profileId;
        if (!tenantId || !profileId) {
          throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
        }
        const params = request.params as z.infer<typeof appKeyParamsSchema>;
        const body = request.body as z.infer<typeof connectAppBodySchema>;
        const result = await universalIntegrations.connectApp(
          tenantId,
          profileId,
          params.appKey,
          body
        );
        return sendSuccess(reply, result, 200);
      }
    );

    authed.post(
      '/:appKey/actions/:actionKey',
      {
        preHandler: [
          validateRequest({
            params: executeActionParamsSchema,
            body: executeActionBodySchema
          })
        ]
      },
      async (request, reply) => {
        const tenantId = request.tenant?.tenantId;
        if (!tenantId) {
          throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
        }
        const params = request.params as z.infer<typeof executeActionParamsSchema>;
        const body = request.body as Record<string, unknown>;
        const result = await universalIntegrations.executeAction(
          tenantId,
          params.appKey,
          params.actionKey,
          body
        );
        return sendSuccess(reply, result, 200);
      }
    );

    authed.patch(
      '/:appKey/active',
      {
        preHandler: [
          validateRequest({
            params: appKeyParamsSchema,
            body: setAppActiveBodySchema
          })
        ]
      },
      async (request, reply) => {
        const tenantId = request.tenant?.tenantId;
        if (!tenantId) {
          throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
        }
        const params = request.params as z.infer<typeof appKeyParamsSchema>;
        const body = request.body as z.infer<typeof setAppActiveBodySchema>;
        const result = await universalIntegrations.setAppSkillActive(
          tenantId,
          params.appKey,
          body.active
        );
        return sendSuccess(reply, result, 200);
      }
    );

    authed.delete(
      '/:appKey',
      {
        preHandler: [
          validateRequest({
            params: appKeyParamsSchema
          })
        ]
      },
      async (request, reply) => {
        const tenantId = request.tenant?.tenantId;
        if (!tenantId) {
          throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
        }
        const params = request.params as z.infer<typeof appKeyParamsSchema>;
        const result = await universalIntegrations.disconnectApp(tenantId, params.appKey);
        return sendSuccess(reply, result, 200);
      }
    );
  });
}

export async function adminIntegrationRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', authMiddleware);
  app.addHook('preHandler', superAdminGuard);

  app.get('/providers', async (_request, reply) => {
    const providers = await universalIntegrations.listAdminProviders();
    return sendSuccess(reply, providers, 200);
  });

  app.put(
    '/providers/:appKey',
    {
      preHandler: [
        validateRequest({
          params: appKeyParamsSchema,
          body: updateAdminProviderBodySchema
        })
      ]
    },
    async (request, reply) => {
      const adminProfileId = request.auth?.profileId;
      if (!adminProfileId) {
        throw AppError.unauthorized('Authentication required', 'UNAUTHORIZED');
      }
      const params = request.params as z.infer<typeof appKeyParamsSchema>;
      const body = request.body as z.infer<typeof updateAdminProviderBodySchema>;
      const updated = await universalIntegrations.upsertAdminProvider(
        adminProfileId,
        params.appKey,
        body
      );
      return sendSuccess(reply, updated, 200);
    }
  );
}

const webhookTriggerParamsSchema = z.object({
  ruleId: z.string().uuid(),
  secret: z.string().trim().min(10).max(200)
});

const ruleIdParamsSchema = z.object({
  id: z.string().uuid()
});

const createAutomationBodySchema = z.object({
  name: z.string().trim().min(2).max(120),
  triggerAppKey: z.string().trim().min(2).max(60),
  triggerKey: z.string().trim().min(2).max(80),
  triggerConfig: z.record(z.unknown()).optional(),
  actionAppKey: z.string().trim().min(2).max(60),
  actionKey: z.string().trim().min(2).max(80),
  actionConfig: z.record(z.unknown()).optional(),
  isActive: z.boolean().optional()
});

const toggleAutomationBodySchema = z
  .object({
    isActive: z.boolean().optional()
  })
  .optional();

export async function automationRoutes(app: FastifyInstance): Promise<void> {
  app.post(
    '/webhooks/:ruleId/:secret',
    {
      preHandler: [validateRequest({ params: webhookTriggerParamsSchema })]
    },
    async (request, reply) => {
      const params = request.params as z.infer<typeof webhookTriggerParamsSchema>;
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(request.headers)) {
        if (typeof v === 'string') {
          headers[k] = v;
        } else if (Array.isArray(v)) {
          headers[k] = v.join(', ');
        }
      }
      const queryParams: Record<string, string> = {};
      if (request.query && typeof request.query === 'object') {
        for (const [k, v] of Object.entries(request.query as Record<string, unknown>)) {
          if (v !== undefined) {
            queryParams[k] = String(v);
          }
        }
      }
      const result = await automationEngine.handleWebhookTrigger({
        ruleId: params.ruleId,
        secret: params.secret,
        body: request.body ?? {},
        headers,
        queryParams,
        rawBody: request.rawBody
      });
      return sendSuccess(reply, result, 200);
    }
  );

  app.register(async (authed) => {
    authed.addHook('preHandler', authMiddleware);
    authed.addHook('preHandler', tenantGuard);

    authed.get('/', async (request, reply) => {
      const tenantId = request.tenant?.tenantId;
      if (!tenantId) {
        throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
      }
      const rules = await automationEngine.listRules(tenantId);
      return sendSuccess(reply, rules, 200);
    });

    authed.post(
      '/',
      { preHandler: [validateRequest({ body: createAutomationBodySchema })] },
      async (request, reply) => {
        const tenantId = request.tenant?.tenantId;
        if (!tenantId) {
          throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
        }
        const body = request.body as z.infer<typeof createAutomationBodySchema>;
        const created = await automationEngine.createRule(tenantId, body);
        return sendSuccess(reply, created, 201);
      }
    );

    authed.patch(
      '/:id/toggle',
      {
        preHandler: [
          validateRequest({
            params: ruleIdParamsSchema,
            body: toggleAutomationBodySchema
          })
        ]
      },
      async (request, reply) => {
        const tenantId = request.tenant?.tenantId;
        if (!tenantId) {
          throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
        }
        const params = request.params as z.infer<typeof ruleIdParamsSchema>;
        const body = request.body as z.infer<typeof toggleAutomationBodySchema>;
        const updated = await automationEngine.toggleRule(tenantId, params.id, body?.isActive);
        return sendSuccess(reply, updated, 200);
      }
    );

    authed.patch(
      '/:appKey/active',
      {
        preHandler: [
          validateRequest({
            params: appKeyParamsSchema,
            body: setAppActiveBodySchema
          })
        ]
      },
      async (request, reply) => {
        const tenantId = request.tenant?.tenantId;
        if (!tenantId) {
          throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
        }
        const params = request.params as z.infer<typeof appKeyParamsSchema>;
        const body = request.body as z.infer<typeof setAppActiveBodySchema>;
        const result = await universalIntegrations.setAppSkillActive(
          tenantId,
          params.appKey,
          body.active
        );
        return sendSuccess(reply, result, 200);
      }
    );

    authed.delete(
      '/:id',
      { preHandler: [validateRequest({ params: ruleIdParamsSchema })] },
      async (request, reply) => {
        const tenantId = request.tenant?.tenantId;
        if (!tenantId) {
          throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
        }
        const params = request.params as z.infer<typeof ruleIdParamsSchema>;
        const deleted = await automationEngine.deleteRule(tenantId, params.id);
        return sendSuccess(reply, deleted, 200);
      }
    );

    authed.get('/n8n/workflows', async (request, reply) => {
      const tenantId = request.tenant?.tenantId;
      if (!tenantId) throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
      const res = await n8nMultiTenantService.listTenantWorkflows(tenantId);
      return sendSuccess(reply, res, 200);
    });

    authed.post('/n8n/workflows', async (request, reply) => {
      const tenantId = request.tenant?.tenantId;
      if (!tenantId) throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
      const body = z
        .object({
          n8nWorkflowId: z.string().trim().min(1).max(120),
          name: z.string().trim().min(1).max(160),
          description: z.string().trim().max(500).optional(),
          webhookUrl: z.string().url().optional(),
          triggerMode: z.enum(['WEBHOOK', 'API']).optional()
        })
        .parse(request.body ?? {});
      const row = await n8nMultiTenantService.registerTenantWorkflow({ tenantId, ...body });
      return sendSuccess(reply, row, 201);
    });

    authed.delete('/n8n/workflows/:n8nWorkflowId', async (request, reply) => {
      const tenantId = request.tenant?.tenantId;
      if (!tenantId) throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
      const params = z.object({ n8nWorkflowId: z.string().trim().min(1) }).parse(request.params);
      const res = await n8nMultiTenantService.removeTenantWorkflow(tenantId, params.n8nWorkflowId);
      return sendSuccess(reply, res, 200);
    });

    authed.post('/n8n/workflows/:n8nWorkflowId/trigger', async (request, reply) => {
      const tenantId = request.tenant?.tenantId;
      if (!tenantId) throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
      const params = z.object({ n8nWorkflowId: z.string().trim().min(1) }).parse(request.params);
      const body = z
        .object({ payload: z.record(z.unknown()).optional() })
        .optional()
        .parse(request.body);
      const res = await n8nMultiTenantService.triggerTenantWorkflow({
        tenantId,
        n8nWorkflowId: params.n8nWorkflowId,
        payload: body?.payload
      });
      return sendSuccess(reply, res, 200);
    });

    authed.get('/memory', async (request, reply) => {
      const tenantId = request.tenant?.tenantId;
      if (!tenantId) throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
      await ensureEngineTablesOnce();
      const rows = await prisma.tenantMemoryFact.findMany({
        where: { tenantId },
        orderBy: { createdAt: 'desc' },
        take: 50
      });
      return sendSuccess(reply, rows, 200);
    });

    authed.delete('/memory/:id', async (request, reply) => {
      const tenantId = request.tenant?.tenantId;
      if (!tenantId) throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
      const params = z.object({ id: z.string().uuid() }).parse(request.params);
      await ensureEngineTablesOnce();
      const del = await prisma.tenantMemoryFact.deleteMany({ where: { id: params.id, tenantId } });
      return sendSuccess(reply, { deleted: del.count }, 200);
    });

    authed.get('/policies', async (request, reply) => {
      const tenantId = request.tenant?.tenantId;
      if (!tenantId) throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
      await ensureEngineTablesOnce();
      const rows = await prisma.tenantPolicyRule.findMany({
        where: { tenantId },
        orderBy: { createdAt: 'desc' },
        take: 50
      });
      return sendSuccess(reply, rows, 200);
    });

    authed.post('/policies', async (request, reply) => {
      const tenantId = request.tenant?.tenantId;
      if (!tenantId) throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
      const body = z
        .object({
          ruleText: z.string().trim().min(3).max(400),
          mode: z.enum(['ALLOW', 'DENY']).default('ALLOW')
        })
        .parse(request.body ?? {});
      await ensureEngineTablesOnce();
      const row = await prisma.tenantPolicyRule.create({
        data: { tenantId, ruleText: body.ruleText, mode: body.mode, isActive: true }
      });
      return sendSuccess(reply, row, 201);
    });

    authed.delete('/policies/:id', async (request, reply) => {
      const tenantId = request.tenant?.tenantId;
      if (!tenantId) throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
      const params = z.object({ id: z.string().uuid() }).parse(request.params);
      await ensureEngineTablesOnce();
      const del = await prisma.tenantPolicyRule.deleteMany({ where: { id: params.id, tenantId } });
      return sendSuccess(reply, { deleted: del.count }, 200);
    });
  });
}

const registerMcpBodySchema = z.object({
  name: z.string().trim().min(2).max(80),
  transportType: z.enum(['HTTP', 'SSE', 'STDIO']),
  url: z.string().trim().url().optional(),
  command: z.string().trim().min(1).max(200).optional(),
  args: z.array(z.string()).optional(),
  headers: z.record(z.string()).optional()
});

export async function mcpRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', authMiddleware);
  app.addHook('preHandler', tenantGuard);

  app.get('/servers', async (request, reply) => {
    const tenantId = request.tenant?.tenantId;
    if (!tenantId) {
      throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
    }
    const servers = await mcpManager.listServers(tenantId);
    return sendSuccess(reply, servers, 200);
  });

  app.post(
    '/servers',
    { preHandler: [validateRequest({ body: registerMcpBodySchema })] },
    async (request, reply) => {
      const tenantId = request.tenant?.tenantId;
      if (!tenantId) {
        throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
      }
      const body = request.body as z.infer<typeof registerMcpBodySchema>;
      const allowUnsafeStdio = request.auth?.platformRole === 'SUPER_ADMIN';
      const created = await mcpManager.registerServer(tenantId, {
        ...body,
        allowUnsafeStdio
      });
      return sendSuccess(reply, created, 201);
    }
  );

  app.post(
    '/servers/:id/test',
    { preHandler: [validateRequest({ params: ruleIdParamsSchema })] },
    async (request, reply) => {
      const tenantId = request.tenant?.tenantId;
      if (!tenantId) {
        throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
      }
      const params = request.params as z.infer<typeof ruleIdParamsSchema>;
      const tools = await mcpManager.discoverServerTools(tenantId, params.id);
      return sendSuccess(reply, { tools }, 200);
    }
  );

  app.delete(
    '/servers/:id',
    { preHandler: [validateRequest({ params: ruleIdParamsSchema })] },
    async (request, reply) => {
      const tenantId = request.tenant?.tenantId;
      if (!tenantId) {
        throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
      }
      const params = request.params as z.infer<typeof ruleIdParamsSchema>;
      const deleted = await mcpManager.deleteServer(tenantId, params.id);
      return sendSuccess(reply, deleted, 200);
    }
  );
}
