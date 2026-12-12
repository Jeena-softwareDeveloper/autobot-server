import { Mastra } from '@mastra/core/mastra';
import { registerApiRoute } from '@mastra/core/server';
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

export const mastra = new Mastra({
  agents: { jeenuAgent },
  storage,
  server: {
    port: Number(process.env.PORT) || 4111,
    // The app owns /api/v1; Mastra's own endpoints live under /mastra.
    apiPrefix: '/mastra',
    // Chat attachments (PDF/image base64) need headroom above the 4.5 MB default.
    bodySizeLimit: 15 * 1024 * 1024,
    apiRoutes: [
      mount('/api/v1/*'),
      mount('/webhooks/*'),
      // Exact GET routes beat Mastra's welcome catch-all for Meta App Review URLs.
      publicHtml('/privacy', privacyPage),
      publicRedirect('/privacy-policy', '/privacy'),
      publicHtml('/terms', termsPage),
      publicRedirect('/terms-of-service', '/terms')
    ]
  }
});

void ensureServerTables()
  .then(() => startSarvamPoolSync())
  .catch((error) => console.error('[startup] could not ensure server tables:', error));
if (env.SCHEDULER_ENABLED) startWorkflowEngine();
