import { env, readEnv } from '../config/env';
import { signState, verifyState } from '../lib/crypto';
import { AppError, errorMessage } from '../lib/errors';
import { getPath, render } from '../lib/template';
import { getApp, resolveOAuthClient } from './appRegistry';
import { saveConnection } from './connections';
import { runHttpSteps } from './httpRunner';
import type { AppDefinition } from './types';

export const GENERIC_CALLBACK_PATH = '/api/v1/integrations/oauth/callback';

function redirectUriFor(app: AppDefinition): string {
  return (
    (app.auth.redirectUriEnv && readEnv(app.auth.redirectUriEnv)) ||
    `${env.SERVER_PUBLIC_BASE_URL.replace(/\/+$/, '')}${GENERIC_CALLBACK_PATH}`
  );
}

function scopesFor(app: AppDefinition): string[] {
  const fromEnv = app.auth.scopesEnv ? readEnv(app.auth.scopesEnv) : undefined;
  return fromEnv ? fromEnv.split(/[\s,]+/).filter(Boolean) : (app.auth.scopes ?? []);
}

export async function buildAuthorizationUrl(app: AppDefinition, tenantId: string, profileId: string): Promise<string> {
  if (app.auth.authType !== 'OAUTH2' || !app.auth.authUrl) {
    throw AppError.badRequest(`${app.displayName} does not use OAuth`, 'NOT_OAUTH_APP');
  }
  const client = await resolveOAuthClient(app);
  if (!client) {
    throw AppError.unavailable(
      `${app.displayName} sign-in is not configured on this server yet.`,
      'OAUTH_CLIENT_NOT_CONFIGURED'
    );
  }
  const isFacebook = app.auth.authUrl.includes('facebook.com');
  const separator = app.auth.scopeSeparator ?? (isFacebook ? ',' : ' ');
  const extra = render(app.auth.extraAuthParams ?? {}, { env: process.env }) as Record<string, string>;
  const url = new URL(app.auth.authUrl);
  const params: Record<string, string> = {
    client_id: client.clientId,
    redirect_uri: redirectUriFor(app),
    response_type: 'code',
    state: signState({ tenantId, profileId, appKey: app.appKey }),
    ...extra
  };

  // Facebook Login for Business (Graph v26.0): when config_id is present, scopes come
  // from that configuration — never append `scope`. Always send response_type=code
  // with override_default_response_type=true so Meta returns an auth code.
  const configId = typeof params['config_id'] === 'string' ? params['config_id'].trim() : '';
  if (isFacebook && configId) {
    params['config_id'] = configId;
    params['response_type'] = 'code';
    params['override_default_response_type'] = 'true';
    delete params['scope'];
  } else {
    const scopes = scopesFor(app);
    if (scopes.length > 0) params['scope'] = scopes.join(separator);
  }

  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || String(v).length === 0) continue;
    url.searchParams.set(k, String(v));
  }
  return url.toString();
}

/** Exchanges the code, runs the app's `postConnect` discovery steps and stores the connection. */
export async function completeOAuthCallback(params: { code?: string; state?: string; error?: string }) {
  if (!params.state) throw AppError.badRequest('Missing OAuth state', 'INVALID_STATE');
  const state = verifyState<{ tenantId: string; profileId: string; appKey: string }>(params.state);
  if (params.error) throw AppError.badRequest(params.error, 'OAUTH_DENIED');
  if (!params.code) throw AppError.badRequest('Missing authorization code', 'OAUTH_NO_CODE');

  const app = await getApp(state.appKey, state.tenantId);
  if (!app?.auth.tokenUrl) throw AppError.notFound('Unknown OAuth app', 'APP_NOT_FOUND');
  const client = await resolveOAuthClient(app);
  if (!client) throw AppError.unavailable('OAuth client not configured', 'OAUTH_CLIENT_NOT_CONFIGURED');

  const res = await fetch(app.auth.tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code: params.code,
      redirect_uri: redirectUriFor(app),
      client_id: client.clientId,
      client_secret: client.clientSecret
    }),
    signal: AbortSignal.timeout(15_000)
  });
  const token = (await res.json().catch(() => ({}))) as Record<string, any>;
  if (!res.ok || typeof token['access_token'] !== 'string') {
    throw AppError.badRequest(
      String(getPath(token, 'error.message') ?? token['error_description'] ?? 'Token exchange failed'),
      'OAUTH_TOKEN_EXCHANGE_FAILED'
    );
  }

  const credentials: Record<string, unknown> = {
    accessToken: token['access_token'],
    refreshToken: token['refresh_token']
  };
  const metadata: Record<string, unknown> = {};
  let externalAccountId: string | null = null;
  let accountLabel: string | null = null;

  for (const step of app.auth.postConnect ?? []) {
    const ctx = { credentials, metadata, env: process.env };
    try {
      const results = await runHttpSteps([step], ctx);
      const body = results[step.id];
      if (body === undefined) continue;
      for (const [key, path] of Object.entries(step.saveCredentials ?? {})) {
        const value = getPath(body, path);
        if (value !== undefined) credentials[key] = value;
      }
      for (const [key, path] of Object.entries(step.saveMetadata ?? {})) {
        const value = getPath(body, path);
        if (value !== undefined) metadata[key] = value;
      }
      if (step.account?.externalAccountId) {
        externalAccountId = String(getPath(body, step.account.externalAccountId) ?? externalAccountId ?? '') || null;
      }
      if (step.account?.accountLabel) {
        accountLabel = String(getPath(body, step.account.accountLabel) ?? accountLabel ?? '') || null;
      }
    } catch (error) {
      if (!step.optional) throw AppError.badRequest(`Connected, but setup failed: ${errorMessage(error)}`, 'POST_CONNECT_FAILED');
    }
  }

  const expiresIn = Number(token['expires_in']);
  await saveConnection({
    tenantId: state.tenantId,
    profileId: state.profileId,
    appKey: app.appKey,
    accessToken: String(credentials['accessToken']),
    refreshToken: typeof credentials['refreshToken'] === 'string' ? credentials['refreshToken'] : null,
    externalAccountId,
    accountLabel: accountLabel ?? app.displayName,
    metadata,
    expiresAt: Number.isFinite(expiresIn) && expiresIn > 0 ? new Date(Date.now() + expiresIn * 1000) : null
  });
  return { appKey: app.appKey, tenantId: state.tenantId };
}

export function appDeepLink(query: Record<string, string>): string {
  // Older app builds read `provider`; newer ones also accept `appKey`.
  if (query['appKey'] && !query['provider']) {
    query = { ...query, provider: query['appKey'] };
  }
  return `${env.APP_DEEP_LINK_SCHEME}://oauth/callback?${new URLSearchParams(query).toString()}`;
}
