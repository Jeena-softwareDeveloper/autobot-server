import { google, type Auth } from 'googleapis';
import { env, readEnv } from '../config/env';
import { encryptSecret, signState, verifyState } from '../lib/crypto';
import { AppError } from '../lib/errors';
import { disconnect, getConnection, saveConnection, updateConnectionMetadata } from '../registry/connections';

/** Exact scopes for Sheets (drive.file), Calendar events, and Gmail send — never broaden. */
export const GOOGLE_OAUTH_SCOPES = [
  'https://www.googleapis.com/auth/drive.file',
  'https://www.googleapis.com/auth/calendar.events',
  'https://www.googleapis.com/auth/gmail.send'
] as const;

/** Canonical integration key; one login unlocks Sheets + Calendar + Gmail. */
export const GOOGLE_APP_KEY = 'google';

/** Product app keys that share the unified Google OAuth connection. */
export const GOOGLE_PRODUCT_APP_KEYS = ['gmail', 'google-sheets', 'google-calendar'] as const;

const GOOGLE_CONNECT_ALIASES = new Set([
  GOOGLE_APP_KEY,
  ...GOOGLE_PRODUCT_APP_KEYS,
  'googlesheets',
  'google_sheets',
  'googlecalendar',
  'google_calendar',
  'google-workspace',
  'google_workspace',
  'gsheets',
  'sheets'
]);

export function isGoogleConnectAppKey(appKey: string): boolean {
  const key = appKey.trim().toLowerCase().replace(/_/g, '-');
  return GOOGLE_CONNECT_ALIASES.has(key) || GOOGLE_CONNECT_ALIASES.has(appKey.trim().toLowerCase());
}

function resolveGoogleOAuthClientId(): string | undefined {
  // Prefer dedicated web client so login's multi-audience GOOGLE_CLIENT_ID is not used for token exchange.
  const dedicated = readEnv('GOOGLE_OAUTH_CLIENT_ID');
  if (dedicated) return dedicated;
  const raw = readEnv('GOOGLE_CLIENT_ID');
  if (!raw) return undefined;
  return raw.split(',').map((s) => s.trim()).filter(Boolean)[0];
}

export function resolveGoogleOAuthConfig(): {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
} {
  const clientId = resolveGoogleOAuthClientId();
  const clientSecret = readEnv('GOOGLE_CLIENT_SECRET');
  const redirectUri =
    readEnv('GOOGLE_REDIRECT_URI') ??
    `${env.SERVER_PUBLIC_BASE_URL.replace(/\/+$/, '')}/api/v1/integrations/google/callback`;
  if (!clientId || !clientSecret) {
    throw AppError.unavailable(
      'Google Workspace sign-in is not configured on this server yet.',
      'GOOGLE_OAUTH_NOT_CONFIGURED'
    );
  }
  return { clientId, clientSecret, redirectUri };
}

export function isGoogleOAuthConfigured(): boolean {
  try {
    resolveGoogleOAuthConfig();
    return true;
  } catch {
    return false;
  }
}

function createOAuth2Client(): Auth.OAuth2Client {
  const { clientId, clientSecret, redirectUri } = resolveGoogleOAuthConfig();
  return new google.auth.OAuth2(clientId, clientSecret, redirectUri);
}

export function buildGoogleAuthorizationUrl(tenantId: string, profileId: string): string {
  const oauth2Client = createOAuth2Client();
  return oauth2Client.generateAuthUrl({
    access_type: 'offline',
    prompt: 'consent',
    scope: [...GOOGLE_OAUTH_SCOPES],
    include_granted_scopes: true,
    state: signState({ tenantId, profileId, appKey: GOOGLE_APP_KEY })
  });
}

async function fetchGoogleEmail(oauth2Client: Auth.OAuth2Client): Promise<string | null> {
  try {
    const oauth2 = google.oauth2({ version: 'v2', auth: oauth2Client });
    const me = await oauth2.userinfo.get();
    return typeof me.data.email === 'string' ? me.data.email : null;
  } catch {
    return null;
  }
}

async function persistGoogleTokens(params: {
  tenantId: string;
  profileId: string;
  accessToken: string;
  refreshToken?: string | null;
  expiryDate?: number | null;
  email?: string | null;
  metadataPatch?: Record<string, unknown>;
}) {
  const expiresAt =
    typeof params.expiryDate === 'number' && params.expiryDate > 0 ? new Date(params.expiryDate) : null;
  const accountLabel = params.email ?? 'Google Workspace';
  const metadata = {
    email: params.email ?? undefined,
    provider: 'google',
    linkedProducts: [...GOOGLE_PRODUCT_APP_KEYS],
    ...(params.metadataPatch ?? {})
  };

  const saved = await saveConnection({
    tenantId: params.tenantId,
    profileId: params.profileId,
    appKey: GOOGLE_APP_KEY,
    accessToken: params.accessToken,
    refreshToken: params.refreshToken ?? null,
    externalAccountId: params.email ?? null,
    accountLabel,
    metadata,
    expiresAt
  });

  // Mirror so catalog rows for Sheets / Calendar / Gmail show Connected after one login.
  for (const productKey of GOOGLE_PRODUCT_APP_KEYS) {
    await saveConnection({
      tenantId: params.tenantId,
      profileId: params.profileId,
      appKey: productKey,
      accessToken: params.accessToken,
      refreshToken: params.refreshToken ?? null,
      externalAccountId: params.email ?? null,
      accountLabel,
      metadata: { ...metadata, parentAppKey: GOOGLE_APP_KEY },
      expiresAt
    });
  }

  return saved;
}

export async function completeGoogleOAuthCallback(params: {
  code?: string;
  state?: string;
  error?: string;
}): Promise<{ tenantId: string; email: string | null }> {
  if (!params.state) throw AppError.badRequest('Missing OAuth state', 'INVALID_STATE');
  const state = verifyState<{ tenantId: string; profileId: string; appKey: string }>(params.state);
  if (params.error) throw AppError.badRequest(params.error, 'OAUTH_DENIED');
  if (!params.code) throw AppError.badRequest('Missing authorization code', 'OAUTH_NO_CODE');

  const oauth2Client = createOAuth2Client();
  const { tokens } = await oauth2Client.getToken(params.code);
  if (!tokens.access_token) {
    throw AppError.badRequest('Token exchange failed', 'OAUTH_TOKEN_EXCHANGE_FAILED');
  }
  oauth2Client.setCredentials(tokens);
  const email = await fetchGoogleEmail(oauth2Client);

  await persistGoogleTokens({
    tenantId: state.tenantId,
    profileId: state.profileId,
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token ?? null,
    expiryDate: tokens.expiry_date ?? null,
    email
  });

  return { tenantId: state.tenantId, email };
}

export function googleOAuthDeepLink(query: Record<string, string>): string {
  return `${env.APP_DEEP_LINK_SCHEME}://oauth-callback?${new URLSearchParams(query).toString()}`;
}

export async function isGoogleConnected(tenantId: string): Promise<boolean> {
  const conn = await getConnection(tenantId, GOOGLE_APP_KEY);
  return conn?.status === 'CONNECTED' && Boolean(conn.accessToken || conn.refreshToken);
}

export async function getGoogleConnectionEmail(tenantId: string): Promise<string | null> {
  const conn = await getConnection(tenantId, GOOGLE_APP_KEY);
  if (conn?.status !== 'CONNECTED') return null;
  const email = conn.metadata['email'];
  if (typeof email === 'string' && email) return email;
  return conn.accountLabel && conn.accountLabel.includes('@') ? conn.accountLabel : null;
}

export async function getGoogleSpreadsheetId(tenantId: string): Promise<string | null> {
  const conn = await getConnection(tenantId, GOOGLE_APP_KEY);
  const id = conn?.metadata['spreadsheetId'];
  return typeof id === 'string' && id ? id : null;
}

export async function setGoogleSpreadsheetId(tenantId: string, spreadsheetId: string): Promise<void> {
  await updateConnectionMetadata(tenantId, GOOGLE_APP_KEY, { spreadsheetId });
  for (const productKey of GOOGLE_PRODUCT_APP_KEYS) {
    await updateConnectionMetadata(tenantId, productKey, { spreadsheetId, parentAppKey: GOOGLE_APP_KEY });
  }
}

/**
 * Loads the tenant's encrypted Google tokens, attaches an auto-persist `tokens` listener,
 * and returns a ready OAuth2 client. Marks NEEDS_REAUTH / disconnects cleanly on revocation.
 */
export async function getAuthenticatedGoogleClient(tenantId: string): Promise<Auth.OAuth2Client> {
  const conn = await getConnection(tenantId, GOOGLE_APP_KEY);
  if (!conn || conn.status !== 'CONNECTED' || (!conn.accessToken && !conn.refreshToken)) {
    throw new AppError(409, 'GOOGLE_NOT_CONNECTED', 'Connect Google Workspace first.');
  }

  const oauth2Client = createOAuth2Client();
  oauth2Client.setCredentials({
    access_token: conn.accessToken ?? undefined,
    refresh_token: conn.refreshToken ?? undefined,
    expiry_date: conn.expiresAt?.getTime()
  });

  oauth2Client.on('tokens', (tokens) => {
    void (async () => {
      try {
        if (!tokens.access_token) return;
        const { query } = await import('../db/pool');
        await query(
          `update "TenantIntegration" set "accessTokenEncrypted" = $2,
             "refreshTokenEncrypted" = coalesce($3, "refreshTokenEncrypted"),
             "expiresAt" = $4, "updatedAt" = now()
           where "tenantId" = $1 and "appKey" = any($5::text[])`,
          [
            tenantId,
            encryptSecret(tokens.access_token),
            tokens.refresh_token ? encryptSecret(tokens.refresh_token) : null,
            typeof tokens.expiry_date === 'number' ? new Date(tokens.expiry_date) : null,
            [GOOGLE_APP_KEY, ...GOOGLE_PRODUCT_APP_KEYS]
          ]
        );
      } catch (error) {
        console.error('[google-oauth] failed to persist refreshed tokens:', error);
      }
    })();
  });

  // Force a refresh if we only have a refresh token or the access token is expired.
  const expired = conn.expiresAt && conn.expiresAt.getTime() <= Date.now() + 60_000;
  if ((!conn.accessToken || expired) && conn.refreshToken) {
    try {
      const { credentials } = await oauth2Client.refreshAccessToken();
      oauth2Client.setCredentials(credentials);
    } catch {
      const { query } = await import('../db/pool');
      await query(
        `update "TenantIntegration" set status = 'NEEDS_REAUTH', "updatedAt" = now()
         where "tenantId" = $1 and "appKey" = any($2::text[])`,
        [tenantId, [GOOGLE_APP_KEY, ...GOOGLE_PRODUCT_APP_KEYS]]
      );
      throw new AppError(409, 'NEEDS_REAUTH', 'Google Workspace needs to be reconnected.');
    }
  }

  return oauth2Client;
}

export async function disconnectGoogle(tenantId: string): Promise<boolean> {
  const conn = await getConnection(tenantId, GOOGLE_APP_KEY);
  if (conn?.accessToken || conn?.refreshToken) {
    try {
      const oauth2Client = createOAuth2Client();
      const token = conn.accessToken ?? conn.refreshToken;
      if (token) await oauth2Client.revokeToken(token).catch(() => undefined);
    } catch {
      // Revocation is best-effort; always clear local credentials.
    }
  }

  let any = await disconnect(tenantId, GOOGLE_APP_KEY);
  for (const productKey of GOOGLE_PRODUCT_APP_KEYS) {
    any = (await disconnect(tenantId, productKey)) || any;
  }
  return any;
}
