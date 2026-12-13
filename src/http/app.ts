import { Hono, type MiddlewareHandler } from 'hono';
import { cors } from 'hono/cors';
import { pool } from '../db/pool';
import { errorResponse, ok, requireAuth, requireTenant, type AppEnv } from './core';
import { authRoutes, profileRoutes } from './routes/auth';
import { integrationRoutes, oauthCallbackRoutes } from './routes/integrations';
import { privacyRoutes } from './routes/privacy';
import { termsRoutes } from './routes/terms';
import { webhookRoutes } from './routes/webhooks';
import { workspaceRoutes } from './routes/workspace';

export const API_PREFIX = '/api/v1';

const PUBLIC = [
  /^\/auth\//,
  /^\/health$/,
  /^\/integrations\/oauth\/callback$/,
  /^\/integrations\/google\/callback$/,
  /^\/tenants\/oauth\/[^/]+\/callback$/,
  /^\/oauth\/whatsapp\/callback$/,
  /^\/webhooks\//
];
// Signed in, but no business selected yet (login, tenant picker, onboarding).
const PROFILE_ONLY = [/^\/profiles\//, /^\/tenants\/mine$/, /^\/tenants$/, /^\/tenant\//];

/** One access policy for every route: public, profile-only, or tenant-scoped (the default). */
const accessPolicy: MiddlewareHandler<AppEnv> = async (c, next) => {
  const path = c.req.path.slice(API_PREFIX.length) || '/';
  if (PUBLIC.some((re) => re.test(path))) return next();
  return requireAuth(c, async () => {
    if (PROFILE_ONLY.some((re) => re.test(path))) await next();
    else await requireTenant(c, next);
  });
};

const api = new Hono<AppEnv>()
  .use('*', accessPolicy)
  .get('/health', async (c) => {
    await pool.query('select 1');
    return ok(c, { status: 'ok', time: new Date().toISOString() });
  })
  .route('/', authRoutes)
  .route('/', oauthCallbackRoutes)
  .route('/', profileRoutes)
  .route('/', integrationRoutes)
  .route('/', workspaceRoutes)
  .route('/', webhookRoutes);

export const restApp = new Hono()
  .use('*', cors({ origin: '*', allowHeaders: ['Authorization', 'Content-Type', 'x-tenant-id'], allowMethods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'] }))
  .route(API_PREFIX, api)
  .route('/', webhookRoutes)
  .route('/', privacyRoutes)
  .route('/', termsRoutes)
  .notFound((c) => c.json({ success: false, error: { code: 'NOT_FOUND', message: `No route for ${c.req.method} ${c.req.path}` } }, 404))
  .onError((error, c) => errorResponse(c, error));
