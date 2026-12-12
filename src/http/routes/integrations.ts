import { Hono, type Context } from 'hono';
import { query } from '../../db/pool';
import { AppError, errorMessage } from '../../lib/errors';
import { buildCatalog, getBaseApps } from '../../registry/appRegistry';
import { listConnections } from '../../registry/connections';
import { executeAction, findAction, isExecutable } from '../../registry/executor';
import { autoCreateApp, connectApp, disconnectApp, getLiveDashboard, requireApp, runLiveAction, setAppActive } from '../../registry/integrationService';
import { appDeepLink, completeOAuthCallback } from '../../registry/oauth';
import { body, ok, type AppEnv } from '../core';

/** Old `/tenants/oauth/:provider` names (META_ADS, WHATSAPP_CLOUD) resolve through app keys and aliases. */
function appKeyForProvider(provider: string): string {
  const p = provider.toLowerCase().replace(/-/g, '_');
  if (p === 'meta_ads' || p === 'metaads') return 'meta_ads';
  if (p === 'whatsapp_cloud' || p === 'whatsapp' || p === 'wa') return 'whatsapp';
  const app = [...getBaseApps().values()].find((a) => a.appKey === p || a.aliases.includes(p));
  if (!app) throw AppError.notFound(`Unknown provider ${provider}`, 'PROVIDER_NOT_FOUND');
  return app.appKey;
}

async function oauthCallback(c: Context) {
  const q = c.req.query();
  try {
    const { appKey } = await completeOAuthCallback({ code: q['code'], state: q['state'], error: q['error_description'] ?? q['error'] });
    return c.redirect(appDeepLink({ status: 'connected', appKey, provider: appKey }), 302);
  } catch (error) {
    return c.redirect(appDeepLink({ status: 'error', reason: errorMessage(error).slice(0, 200) }), 302);
  }
}

export const oauthCallbackRoutes = new Hono<AppEnv>()
  .get('/integrations/oauth/callback', oauthCallback)
  .get('/tenants/oauth/:provider/callback', oauthCallback)
  .get('/oauth/whatsapp/callback', oauthCallback);

async function catalog(c: Context<AppEnv>) {
  const tenantId = c.get('tenantId');
  return ok(c, await buildCatalog(tenantId, await listConnections(tenantId)));
}

export const integrationRoutes = new Hono<AppEnv>()
  .get('/integrations', catalog)
  .get('/integrations/catalog', catalog)
  .get('/integrations/:appKey/schema', async (c) => {
    const app = await requireApp(c.req.param('appKey'), c.get('tenantId'));
    return ok(c, {
      appKey: app.appKey,
      displayName: app.displayName,
      authType: app.auth.authType,
      credentialFields: app.auth.credentialFields ?? [],
      actions: app.actions.map((a) => ({ key: a.key, name: a.name, description: a.description, requiresApproval: a.requiresApproval, executable: isExecutable(a), props: a.props }))
    });
  })
  .post('/integrations/:appKey/connect', async (c) => ok(c, await connectApp(c.get('tenantId'), c.get('profileId'), c.req.param('appKey'), await body(c))))
  .post('/integrations/:appKey/auto-create', async (c) => ok(c, await autoCreateApp(c.get('tenantId'), c.get('profileId'), c.req.param('appKey'))))
  .patch('/integrations/:appKey/active', async (c) => {
    const b = await body<{ active?: boolean }>(c);
    return ok(c, await setAppActive(c.get('tenantId'), c.req.param('appKey'), b.active !== false));
  })
  .get('/integrations/:appKey/live-dashboard', async (c) =>
    ok(c, await getLiveDashboard(c.get('tenantId'), c.get('profileId'), c.req.param('appKey'), c.req.query('refresh') === 'true'))
  )
  .post('/integrations/:appKey/live-action', async (c) => {
    const b = await body<{ actionKey?: string; inputs?: Record<string, unknown> }>(c);
    if (!b.actionKey) throw AppError.badRequest('actionKey is required', 'ACTION_KEY_REQUIRED');
    return ok(c, await runLiveAction(c.get('tenantId'), c.get('profileId'), c.req.param('appKey'), b.actionKey, b.inputs ?? {}));
  })
  .post('/integrations/:appKey/actions/:actionKey', async (c) => {
    const app = await requireApp(c.req.param('appKey'), c.get('tenantId'));
    findAction(app, c.req.param('actionKey'));
    const out = await executeAction({
      tenantId: c.get('tenantId'),
      profileId: c.get('profileId'),
      appKey: app.appKey,
      actionKey: c.req.param('actionKey'),
      inputs: await body(c),
      source: 'API'
    });
    return ok(c, { ...out.result, invalidateScreens: out.invalidateScreens });
  })
  .delete('/integrations/:appKey', async (c) => ok(c, await disconnectApp(c.get('tenantId'), c.req.param('appKey'))))

  // Legacy per-provider endpoints still used by older screens.
  .get('/tenants/oauth/:provider/url', async (c) => {
    const provider = c.req.param('provider');
    const res = await connectApp(c.get('tenantId'), c.get('profileId'), appKeyForProvider(provider), {});
    if (res.mode !== 'OAUTH_REDIRECT') throw AppError.badRequest('Provider does not use OAuth', 'NOT_OAUTH_APP');
    return ok(c, { provider, authorizationUrl: res.authorizationUrl });
  })
  .get('/tenants/oauth/connections', async (c) => {
    const rows = await query(
      `select * from "TenantIntegration" where "tenantId" = $1 and "accessTokenEncrypted" is not null order by "updatedAt" desc`,
      [c.get('tenantId')]
    );
    return ok(
      c,
      rows.map((r) => ({
        id: r.id,
        tenantId: r.tenantId,
        connectedByProfileId: r.connectedByProfileId,
        provider: r.appKey.toUpperCase(),
        externalAccountId: r.externalAccountId ?? '',
        metadataJson: r.metadataJson,
        status: r.status,
        expiresAt: r.expiresAt?.toISOString() ?? null,
        updatedAt: r.updatedAt.toISOString()
      }))
    );
  })
  .delete('/tenants/oauth/:provider', async (c) => ok(c, await disconnectApp(c.get('tenantId'), appKeyForProvider(c.req.param('provider')))))
  .get('/oauth/whatsapp/status', async (c) => {
    const conn = (await listConnections(c.get('tenantId'))).get('whatsapp');
    return ok(c, {
      status: conn?.status ?? 'DISCONNECTED',
      wabaId: conn?.metadata['wabaId'] ?? null,
      phoneNumberId: conn?.metadata['phoneNumberId'] ?? null,
      displayPhoneNumber: conn?.metadata['displayPhoneNumber'] ?? null,
      verifiedName: conn?.metadata['verifiedName'] ?? null,
      connectedAt: conn?.status === 'CONNECTED' ? conn.updatedAt.toISOString() : null
    });
  })
  .get('/oauth/whatsapp/connect', async (c) => {
    const res = await connectApp(c.get('tenantId'), c.get('profileId'), 'whatsapp', {});
    if (res.mode !== 'OAUTH_REDIRECT') throw AppError.badRequest('WhatsApp does not use OAuth here', 'NOT_OAUTH_APP');
    return ok(c, { authUrl: res.authUrl, authorizationUrl: res.authorizationUrl });
  })
  .post('/oauth/whatsapp/disconnect', async (c) => ok(c, await disconnectApp(c.get('tenantId'), 'whatsapp')))
  .post('/tenants/meta-ads/campaigns/:campaignId/status', async (c) => {
    const b = await body<{ status?: 'ACTIVE' | 'PAUSED' }>(c);
    const status = b.status === 'ACTIVE' ? 'ACTIVE' : 'PAUSED';
    const app = await requireApp('meta_ads', c.get('tenantId'));
    const toggle = app.liveDashboard?.item?.toggleAction;
    if (!toggle) throw AppError.unavailable('Meta Ads status changes are not configured', 'ACTION_NOT_CONFIGURED');
    await executeAction({
      tenantId: c.get('tenantId'),
      profileId: c.get('profileId'),
      appKey: app.appKey,
      actionKey: toggle.actionKey,
      inputs: { [toggle.targetInput]: c.req.param('campaignId'), [toggle.stateInput]: status },
      source: 'DASHBOARD'
    });
    return ok(c, { campaignId: c.req.param('campaignId'), status });
  });
