import compress from '@fastify/compress';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import underPressure from '@fastify/under-pressure';
import Fastify, { type FastifyBaseLogger, type FastifyInstance } from 'fastify';
import { corsAllowedOrigins, env } from './config/env.js';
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
import { diagnosticsRoutes } from './modules/engine/diagnostics.routes.js';
import { knowledgeRoutes } from './modules/tenants/knowledge.routes.js';
import { storageRoutes } from './modules/storage/storage.routes.js';
import { tenantSkillsRoutes } from './modules/tenants/skills.routes.js';
import {
  singularTenantOnboardingRoutes,
  tenantRoutes
} from './modules/tenants/tenant.routes.js';
import {
  whatsappOAuthRoutes,
  whatsappWebhookRoutes
} from './modules/whatsapp/whatsapp.routes.js';
import { autopilotRoutes } from './modules/autopilot/autopilot.routes.js';
import { voiceWebhookRoutes } from './modules/voice/voice.routes.js';
import { blueprintRoutes, workflowRoutes } from './modules/workflows/workflow.routes.js';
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
    // Matches the app's 90s chat timeout; the agent itself stops at ~50s.
    requestTimeout: 90000,
    connectionTimeout: 90000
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
  if (corsAllowedOrigins.length === 0 && env.NODE_ENV === 'production') {
    app.log.warn(
      'CORS_ALLOWED_ORIGINS is not set; any website can call this API from a browser. Set it to the admin panel origin(s).'
    );
  }
  await app.register(cors, {
    origin: (origin, callback) => {
      // Native apps, webhooks and server-to-server calls send no Origin header.
      if (!origin || corsAllowedOrigins.length === 0) {
        callback(null, true);
        return;
      }
      callback(null, corsAllowedOrigins.includes(origin.replace(/\/+$/, '')));
    },
    credentials: false
  });
  await app.register(compress, {
    global: true,
    threshold: 1024
  });
  await app.register(multipart, {
    limits: {
      fileSize: 50 * 1024 * 1024,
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

  const renderLegalPage = (title: string, bodyHtml: string): string => `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${title} — Jeenora</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; max-width: 760px; margin: 40px auto; padding: 0 20px; line-height: 1.6; color: #0f172a; }
    h1 { font-size: 1.75rem; margin-bottom: 0.5rem; }
    h2 { font-size: 1.15rem; margin-top: 1.5rem; }
    p, li { color: #334155; }
    .meta { color: #64748b; font-size: 0.9rem; margin-bottom: 1.5rem; }
  </style>
</head>
<body>
  <h1>${title}</h1>
  <p class="meta">Jeenora Business Automation · Contact: <a href="mailto:jeenoraofficial@gmail.com">jeenoraofficial@gmail.com</a></p>
  ${bodyHtml}
</body>
</html>`;

  app.get('/privacy-policy', async (_request, reply) => {
    return reply
      .code(200)
      .type('text/html; charset=utf-8')
      .send(
        renderLegalPage(
          'Privacy Policy',
          `<p>Jeenora collects only the account profile, business workspace details, and explicitly authorized OAuth integration tokens needed to run user-approved business workflows.</p>
<h2>1. Google & Third-Party API Data</h2>
<p>When you connect Gmail, Google Sheets, Google Drive, Google Calendar, or Meta services, Jeenora accesses data strictly to execute actions and automations you trigger or approve. We do not sell user data or share Google user data with third-party advertisers.</p>
<h2>2. Security & Retention</h2>
<p>OAuth tokens are encrypted at rest. You may disconnect any integration or request account deletion at any time.</p>`
        )
      );
  });

  app.get('/terms-of-service', async (_request, reply) => {
    return reply
      .code(200)
      .type('text/html; charset=utf-8')
      .send(
        renderLegalPage(
          'Terms of Service',
          `<p>By using Jeenora, you agree to connect only business accounts and integrations you are authorized to manage, and to review external actions before approval.</p>
<h2>1. Acceptable Use</h2>
<p>You are responsible for messages, campaigns, invoices, and automations executed on your connected accounts through Jeenora.</p>
<h2>2. Service Availability</h2>
<p>Jeenora integrates with third-party APIs (such as Google and Meta) subject to their respective terms and rate limits.</p>`
        )
      );
  });

  app.get('/data-deletion', async (_request, reply) => {
    return reply
      .code(200)
      .type('text/html; charset=utf-8')
      .send(
        renderLegalPage(
          'User Data Deletion Instructions',
          `<p>To disconnect your account or delete all workspace data and OAuth tokens stored by Jeenora:</p>
<ol>
  <li>Open the Jeenora app -> <strong>Apps</strong> -> tap the connected app -> <strong>Disconnect</strong> to revoke and purge its stored tokens immediately.</li>
  <li>To delete your entire account and workspace data, email <a href="mailto:jeenoraofficial@gmail.com">jeenoraofficial@gmail.com</a> from your registered email address with subject <strong>Data Deletion Request</strong>.</li>
</ol>`
        )
      );
  });

  await app.register(authRoutes, { prefix: '/api/v1/auth' });
  await app.register(profileRoutes, { prefix: '/api/v1/profiles' });
  await app.register(tenantRoutes, { prefix: '/api/v1/tenants' });
  await app.register(singularTenantOnboardingRoutes, { prefix: '/api/v1/tenant' });
  await app.register(knowledgeRoutes, { prefix: '/api/v1/tenants/knowledge' });
  await app.register(storageRoutes, { prefix: '/api/v1/storage' });
  await app.register(tenantSkillsRoutes, { prefix: '/api/v1/tenants/skills' });
  await app.register(leadRoutes, { prefix: '/api/v1/leads' });
  await app.register(inboxRoutes, { prefix: '/api/v1/inbox' });
  await app.register(billingRoutes, { prefix: '/api/v1/billing' });
  await app.register(recoveryRoutes, { prefix: '/api/v1/recovery' });
  await app.register(jeenuRoutes, { prefix: '/api/v1/jeenu' });
  await app.register(integrationRoutes, { prefix: '/api/v1/integrations' });
  await app.register(automationRoutes, { prefix: '/api/v1/automations' });
  await app.register(workflowRoutes, { prefix: '/api/v1/workflows' });
  await app.register(blueprintRoutes, { prefix: '/api/v1/blueprint' });
  await app.register(autopilotRoutes, { prefix: '/api/v1/autopilot' });
  await app.register(diagnosticsRoutes, { prefix: '/api/v1/diagnostics' });
  await app.register(mcpRoutes, { prefix: '/api/v1/mcp' });
  await app.register(adminIntegrationRoutes, { prefix: '/api/v1/admin/integrations' });
  await app.register(activitiesRoutes, { prefix: '/api/v1/activities' });
  await app.register(subscriptionRoutes, { prefix: '/api/v1/subscriptions' });
  await app.register(adminRoutes, { prefix: '/api/v1/admin' });
  await app.register(adminPlanRoutes, { prefix: '/api/v1/admin/plans' });
  await app.register(planRoutes, { prefix: '/api/v1/plans' });
  await app.register(whatsappOAuthRoutes, { prefix: '/api/v1/oauth/whatsapp' });
  await app.register(whatsappWebhookRoutes, { prefix: '/api/v1/webhooks' });
  await app.register(voiceWebhookRoutes, { prefix: '/api/v1/webhooks' });

  return app;
}
