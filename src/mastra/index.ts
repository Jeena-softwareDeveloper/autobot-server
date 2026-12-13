import { Mastra } from '@mastra/core/mastra';
import { registerApiRoute } from '@mastra/core/server';
import type { Context, Next } from 'hono';
import { env } from '../config/env';
import { ensureServerTables } from '../db/pool';
import { startWorkflowEngine } from '../domain/workflowEngine';
import { restApp } from '../http/app';
import { privacyPage } from '../http/routes/privacy';
import { termsPage } from '../http/routes/terms';
import { startSarvamPoolSync } from '../integrations/sarvamVoice';
import { jeenuAgent } from './agents/jeenu';
import { storage } from './storage';

const forward = (c: { req: { raw: Request } }) => restApp.fetch(c.req.raw);
const mount = (path: string) => registerApiRoute(path, { method: 'ALL', requiresAuth: false, handler: forward });

/**
 * Serve legal HTML via dedicated GET registerApiRoute handlers.
 * Mastra's root `GET *` welcome page steals unmatched paths; exact GET routes
 * registered here run first (same pattern as public webhooks, method-matched).
 */
const publicHtml = (path: string, handler: () => Response) =>
  registerApiRoute(path, { method: 'GET', requiresAuth: false, handler: () => handler() });

const publicRedirect = (path: string, to: string) =>
  registerApiRoute(path, {
    method: 'GET',
    requiresAuth: false,
    handler: (c) => c.redirect(to, 302)
  });

/** Normalize path for legal-page matching (strip trailing slash except root). */
const normPath = (pathname: string) => {
  if (pathname.length > 1 && pathname.endsWith('/')) return pathname.slice(0, -1);
  return pathname;
};

/**
 * Middleware short-circuit for Meta legal URLs.
 * Runs before Mastra's catch-all `GET *` welcome HTML, so /privacy and /terms
 * cannot fall through even if a custom route fails to register.
 */
const legalPagesMiddleware = async (c: Context, next: Next) => {
  const method = c.req.method;
  if (method !== 'GET' && method !== 'HEAD') return next();

  const path = normPath(new URL(c.req.url).pathname);
  if (path === '/privacy-policy') return c.redirect('/privacy', 302);
  if (path === '/terms-of-service') return c.redirect('/terms', 302);
  if (path === '/privacy' || path === '/api/privacy') return privacyPage();
  if (path === '/terms' || path === '/api/terms') return termsPage();
  return next();
};

export const mastra = new Mastra({
  agents: { jeenuAgent },
  storage,
  server: {
    port: Number(process.env.PORT) || 4111,
    // The app owns /api/v1; Mastra's own endpoints live under /mastra.
    apiPrefix: '/mastra',
    // Chat attachments (PDF/image base64) need headroom above the 4.5 MB default.
    bodySizeLimit: 15 * 1024 * 1024,
    // Mastra's default allowHeaders omit x-tenant-id; Expo web then fails CORS
    // (preflight 204, actual XHR blocked) even though restApp also sets cors.
    cors: {
      origin: '*',
      allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowHeaders: [
        'Content-Type',
        'Authorization',
        'A2A-Version',
        'x-mastra-client-type',
        'x-mastra-dev-playground',
        'x-tenant-id'
      ],
      exposeHeaders: ['Content-Length', 'X-Requested-With'],
      credentials: false
    },
    // Belt: intercept legal URLs before welcome catch-all.
    middleware: [legalPagesMiddleware],
    apiRoutes: [
      mount('/api/v1/*'),
      mount('/webhooks/*'),
      // Proven ALL+forward pattern (same as /webhooks/* which already works live).
      mount('/privacy'),
      mount('/privacy-policy'),
      mount('/terms'),
      mount('/terms-of-service'),
      mount('/api/privacy'),
      mount('/api/terms'),
      // Exact GET handlers + redirects (belt-and-suspenders with middleware + mount).
      publicHtml('/privacy', privacyPage),
      publicRedirect('/privacy-policy', '/privacy'),
      publicHtml('/terms', termsPage),
      publicRedirect('/terms-of-service', '/terms'),
      publicHtml('/api/privacy', privacyPage),
      publicHtml('/api/terms', termsPage)
    ]
  }
});

void ensureServerTables()
  .then(() => startSarvamPoolSync())
  .catch((error) => console.error('[startup] could not ensure server tables:', error));
if (env.SCHEDULER_ENABLED) startWorkflowEngine();
