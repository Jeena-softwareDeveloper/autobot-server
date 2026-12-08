import compress from '@fastify/compress';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import underPressure from '@fastify/under-pressure';
import Fastify, { type FastifyBaseLogger, type FastifyInstance } from 'fastify';
import { logger } from './config/logger.js';
import { prisma } from './config/prisma.js';
import { isQueueReady } from './config/queue.js';
import { errorHandler } from './middlewares/errorHandler.js';
import { adminRoutes } from './modules/admin/admin.routes.js';
import { activitiesRoutes } from './modules/activities/activities.routes.js';
import { authRoutes } from './modules/auth/auth.routes.js';
import { billingRoutes } from './modules/billing/billing.routes.js';
import { inboxRoutes } from './modules/inbox/inbox.routes.js';
import { jeenuRoutes } from './modules/jeenu/jeenu.routes.js';
import { leadRoutes } from './modules/leads/lead.routes.js';
import { planRoutes } from './modules/plans/plans.routes.js';
import { profileRoutes } from './modules/profiles/profile.routes.js';
import { recoveryRoutes } from './modules/recovery/recovery.routes.js';
import {
  adminPlanRoutes,
  subscriptionRoutes
} from './modules/subscriptions/subscription.routes.js';
import {
  adminIntegrationRoutes,
  automationRoutes,
  integrationRoutes,
  mcpRoutes
} from './modules/engine/engine.routes.js';
import { knowledgeRoutes } from './modules/tenants/knowledge.routes.js';
import { tenantSkillsRoutes } from './modules/tenants/skills.routes.js';
import {
  singularTenantOnboardingRoutes,
  tenantRoutes
} from './modules/tenants/tenant.routes.js';
import {
  whatsappOAuthRoutes,
  whatsappWebhookRoutes
} from './modules/whatsapp/whatsapp.routes.js';
import { sendSuccess, serializeJsonWithBigInt } from './utils/apiResponse.js';
import { AppError } from './utils/appError.js';

declare module 'fastify' {
  interface FastifyRequest {
    rawBody?: Buffer;
  }
}

export async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({
    loggerInstance: logger as FastifyBaseLogger,
    trustProxy: true,
    requestTimeout: 60000,
    connectionTimeout: 60000
  });

  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (req, body, done) => {
    const rawBuffer = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
    req.rawBody = rawBuffer;
    if (rawBuffer.length === 0) {
      done(null, {});
      return;
    }
    try {
      done(null, JSON.parse(rawBuffer.toString('utf8')));
    } catch (error) {
      done(error as Error, undefined);
    }
  });

  app.setReplySerializer((payload) => serializeJsonWithBigInt(payload));
  app.setErrorHandler(errorHandler);
  app.setNotFoundHandler((request) => {
    throw AppError.notFound(
      `Route ${request.method} ${request.url} not found`,
      'ROUTE_NOT_FOUND'
    );
  });

  await app.register(helmet);
  await app.register(cors, {
    origin: true,
    credentials: true
  });
  await app.register(compress, {
    global: true,
    threshold: 1024
  });
  await app.register(multipart, {
    limits: {
      fileSize: 15 * 1024 * 1024,
      files: 1
    }
  });
  await app.register(rateLimit, {
    max: 120,
    timeWindow: '1 minute'
  });
  await app.register(underPressure, {
    maxEventLoopDelay: 250,
    maxEventLoopUtilization: 0.9,
    retryAfter: 30,
    pressureHandler: (_req, rep) => {
      rep.code(503).send({
        success: false,
        error: {
          code: 'SERVICE_UNAVAILABLE',
          message: 'Server under high load, please retry shortly'
        }
      });
    }
  });

  app.get('/health', async (_request, reply) => {
    let databaseHealthy = false;
    try {
      await prisma.$queryRaw`SELECT 1`;
      databaseHealthy = true;
    } catch {
      databaseHealthy = false;
    }

    const queueHealthy = isQueueReady();
    const healthy = databaseHealthy && queueHealthy;

    return sendSuccess(
      reply,
      {
        status: healthy ? 'ok' : 'degraded',
        database: databaseHealthy ? 'up' : 'down',
        queue: queueHealthy ? 'up' : 'down'
      },
      healthy ? 200 : 503
    );
  });

  await app.register(authRoutes, { prefix: '/api/v1/auth' });
  await app.register(profileRoutes, { prefix: '/api/v1/profiles' });
  await app.register(tenantRoutes, { prefix: '/api/v1/tenants' });
  await app.register(singularTenantOnboardingRoutes, { prefix: '/api/v1/tenant' });
  await app.register(knowledgeRoutes, { prefix: '/api/v1/tenants/knowledge' });
  await app.register(tenantSkillsRoutes, { prefix: '/api/v1/tenants/skills' });
  await app.register(leadRoutes, { prefix: '/api/v1/leads' });
  await app.register(inboxRoutes, { prefix: '/api/v1/inbox' });
  await app.register(billingRoutes, { prefix: '/api/v1/billing' });
  await app.register(recoveryRoutes, { prefix: '/api/v1/recovery' });
  await app.register(jeenuRoutes, { prefix: '/api/v1/jeenu' });
  await app.register(integrationRoutes, { prefix: '/api/v1/integrations' });
  await app.register(automationRoutes, { prefix: '/api/v1/automations' });
  await app.register(mcpRoutes, { prefix: '/api/v1/mcp' });
  await app.register(adminIntegrationRoutes, { prefix: '/api/v1/admin/integrations' });
  await app.register(activitiesRoutes, { prefix: '/api/v1/activities' });
  await app.register(subscriptionRoutes, { prefix: '/api/v1/subscriptions' });
  await app.register(adminRoutes, { prefix: '/api/v1/admin' });
  await app.register(adminPlanRoutes, { prefix: '/api/v1/admin/plans' });
  await app.register(planRoutes, { prefix: '/api/v1/plans' });
  await app.register(whatsappOAuthRoutes, { prefix: '/api/v1/oauth/whatsapp' });
  await app.register(whatsappWebhookRoutes, { prefix: '/api/v1/webhooks' });

  return app;
}
