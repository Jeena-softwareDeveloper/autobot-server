import { OAuthProvider, type Prisma } from '@prisma/client';
import {
  invalidateOAuthCache,
  oauthCacheKey,
  oauthConnectionCache,
  type CachedOAuthSummary
} from '../../config/cache.js';
import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import { parseMetaErrorMessage } from '../../integrations/metaError.js';
import { AppError } from '../../utils/appError.js';
import { encryptSecret, signState, verifyState } from '../../utils/crypto.js';
import { oauthRepository } from './oauth.repository.js';
import type { OAuthCallbackQuery } from './tenant.validation.js';

interface OAuthStatePayload extends Record<string, unknown> {
  tenantId: string;
  profileId: string;
  provider: OAuthProvider;
}

interface ProviderTokenResult {
  externalAccountId: string;
  accessToken: string;
  refreshToken: string | null;
  expiresAt: Date | null;
  metadataJson?: Prisma.InputJsonValue;
}

export class OAuthService {
  buildAuthorizationUrl(
    tenantId: string,
    profileId: string,
    provider: OAuthProvider
  ): { provider: OAuthProvider; authorizationUrl: string } {
    const state = signState<OAuthStatePayload>({
      tenantId,
      profileId,
      provider
    });

    if (provider === 'META_ADS' || provider === 'WHATSAPP_CLOUD') {
      if (
        !env.META_APP_ID ||
        !/^\d+$/.test(env.META_APP_ID) ||
        !env.META_APP_SECRET ||
        !env.META_REDIRECT_URI
      ) {
        throw AppError.internal(
          'Meta OAuth is not configured on server',
          'META_OAUTH_NOT_CONFIGURED'
        );
      }

      const queryParams: Record<string, string> = {
        client_id: env.META_APP_ID,
        redirect_uri: env.META_REDIRECT_URI,
        state,
        response_type: 'code'
      };

      if (provider === 'META_ADS' && env.META_ADS_CONFIG_ID) {
        queryParams['config_id'] = env.META_ADS_CONFIG_ID;
        queryParams['override_default_response_type'] = 'true';
      } else {
        queryParams['scope'] =
          provider === 'META_ADS'
            ? env.META_ADS_SCOPES
            : 'whatsapp_business_management,whatsapp_business_messaging,business_management';
      }

      const params = new URLSearchParams(queryParams);

      return {
        provider,
        authorizationUrl: `https://www.facebook.com/v21.0/dialog/oauth?${params.toString()}`
      };
    }

    throw AppError.badRequest(
      `Unsupported OAuth provider: ${provider}`,
      'UNSUPPORTED_OAUTH_PROVIDER'
    );
  }

  async handleCallback(provider: OAuthProvider, query: OAuthCallbackQuery): Promise<string> {
    const state = verifyState<OAuthStatePayload>(query.state);
    if (state.provider !== provider) {
      throw AppError.badRequest('OAuth provider state mismatch', 'INVALID_OAUTH_STATE');
    }

    if (query.error || !query.code) {
      const reason = query.error_description ?? query.error ?? 'missing_code';
      return `${env.APP_DEEP_LINK_SCHEME}://oauth/callback?provider=${encodeURIComponent(provider)}&status=error&reason=${encodeURIComponent(reason)}`;
    }

    try {
      const tokenResult = await this.exchangeAuthorizationCode(provider, query.code);

      const accessTokenEncrypted = encryptSecret(tokenResult.accessToken);
      const refreshTokenEncrypted = tokenResult.refreshToken
        ? encryptSecret(tokenResult.refreshToken)
        : null;

      await oauthRepository.upsertConnection({
        tenantId: state.tenantId,
        connectedByProfileId: state.profileId,
        provider,
        externalAccountId: tokenResult.externalAccountId,
        accessTokenEncrypted,
        refreshTokenEncrypted,
        metadataJson: tokenResult.metadataJson,
        expiresAt: tokenResult.expiresAt
      });

      invalidateOAuthCache(state.tenantId);

      return `${env.APP_DEEP_LINK_SCHEME}://oauth/callback?provider=${encodeURIComponent(provider)}&status=connected`;
    } catch (err) {
      const reason =
        err instanceof Error ? err.message : 'Failed to complete OAuth connection';
      logger.error({ err, provider, tenantId: state.tenantId }, 'OAuth callback failed');
      return `${env.APP_DEEP_LINK_SCHEME}://oauth/callback?provider=${encodeURIComponent(provider)}&status=error&reason=${encodeURIComponent(reason)}`;
    }
  }

  async listConnections(tenantId: string): Promise<CachedOAuthSummary[]> {
    const cacheKey = oauthCacheKey(tenantId);
    const cached = oauthConnectionCache.get(cacheKey);
    if (cached) {
      return cached;
    }

    const connections = await oauthRepository.listConnectionsByTenant(tenantId);
    oauthConnectionCache.set(cacheKey, connections);
    return connections;
  }

  async disconnect(tenantId: string, provider: OAuthProvider): Promise<{ disconnected: true }> {
    const updatedCount = await oauthRepository.disconnectConnection(tenantId, provider);
    if (updatedCount === 0) {
      throw AppError.notFound('OAuth connection not found', 'OAUTH_CONNECTION_NOT_FOUND');
    }
    invalidateOAuthCache(tenantId);
    return { disconnected: true };
  }

  private async exchangeAuthorizationCode(
    provider: OAuthProvider,
    code: string
  ): Promise<ProviderTokenResult> {
    if (provider === 'META_ADS' || provider === 'WHATSAPP_CLOUD') {
      return this.exchangeMetaCode(code, provider);
    }
    throw AppError.badRequest(
      `Unsupported OAuth provider: ${provider}`,
      'UNSUPPORTED_OAUTH_PROVIDER'
    );
  }

  private async exchangeMetaCode(
    code: string,
    provider: OAuthProvider
  ): Promise<ProviderTokenResult> {
    if (
      !env.META_APP_ID ||
      !/^\d+$/.test(env.META_APP_ID) ||
      !env.META_APP_SECRET ||
      !env.META_REDIRECT_URI
    ) {
      throw AppError.internal(
        'Meta OAuth is not configured on server',
        'META_OAUTH_NOT_CONFIGURED'
      );
    }

    const tokenParams = new URLSearchParams({
      client_id: env.META_APP_ID,
      client_secret: env.META_APP_SECRET,
      redirect_uri: env.META_REDIRECT_URI,
      code
    });

    const tokenRes = await fetch(
      `https://graph.facebook.com/v21.0/oauth/access_token?${tokenParams.toString()}`,
      { method: 'GET', signal: AbortSignal.timeout(10000) }
    );

    if (!tokenRes.ok) {
      const errBody = await tokenRes.text().catch(() => '');
      logger.error(
        { status: tokenRes.status, body: errBody, provider },
        'Meta OAuth code exchange failed'
      );
      throw AppError.badGateway(
        parseMetaErrorMessage(errBody) ?? 'Failed to exchange Meta OAuth code',
        'META_OAUTH_EXCHANGE_FAILED'
      );
    }

    const tokenJson = (await tokenRes.json()) as {
      access_token?: string;
      expires_in?: number;
    };

    if (!tokenJson.access_token) {
      throw AppError.badGateway('Meta OAuth response missing access_token', 'META_OAUTH_INVALID');
    }

    let finalAccessToken = tokenJson.access_token;
    let finalExpiresIn = tokenJson.expires_in;

    const longLivedParams = new URLSearchParams({
      grant_type: 'fb_exchange_token',
      client_id: env.META_APP_ID,
      client_secret: env.META_APP_SECRET,
      fb_exchange_token: tokenJson.access_token
    });

    const longLivedRes = await fetch(
      `https://graph.facebook.com/v21.0/oauth/access_token?${longLivedParams.toString()}`,
      { method: 'GET', signal: AbortSignal.timeout(10000) }
    );

    if (longLivedRes.ok) {
      const longLivedJson = (await longLivedRes.json()) as {
        access_token?: string;
        expires_in?: number;
      };
      if (longLivedJson.access_token) {
        finalAccessToken = longLivedJson.access_token;
        finalExpiresIn = longLivedJson.expires_in ?? finalExpiresIn;
      }
    }

    const meRes = await fetch(
      `https://graph.facebook.com/v21.0/me?fields=id,name&access_token=${encodeURIComponent(finalAccessToken)}`,
      { method: 'GET', signal: AbortSignal.timeout(10000) }
    );

    if (!meRes.ok) {
      const errBody = await meRes.text().catch(() => '');
      logger.error(
        { status: meRes.status, body: errBody, provider },
        'Meta identity fetch failed'
      );
      throw AppError.badGateway(
        parseMetaErrorMessage(errBody) ?? 'Failed to fetch Meta account identity',
        'META_PROFILE_FAILED'
      );
    }

    const meJson = (await meRes.json()) as { id?: string; name?: string };
    if (!meJson.id) {
      throw AppError.badGateway('Meta identity response missing account id', 'META_PROFILE_INVALID');
    }

    let externalAccountId = meJson.id;
    let metadataJson: Prisma.InputJsonValue | undefined = meJson.name
      ? { accountName: meJson.name }
      : undefined;

    if (provider === 'META_ADS') {
      const adAccountsRes = await fetch(
        `https://graph.facebook.com/v21.0/me/adaccounts?fields=id,name,account_status,currency&access_token=${encodeURIComponent(finalAccessToken)}`,
        { method: 'GET', signal: AbortSignal.timeout(10000) }
      );

      if (adAccountsRes.ok) {
        const adAccountsJson = (await adAccountsRes.json()) as {
          data?: Array<{
            id: string;
            name?: string;
            account_status?: number;
            currency?: string;
          }>;
        };
        const adAccounts = adAccountsJson.data ?? [];
        const primaryAdAccount =
          adAccounts.find((account) => account.account_status === 1) ?? adAccounts[0];

        if (primaryAdAccount) {
          externalAccountId = primaryAdAccount.id;
        }

        metadataJson = {
          accountName: primaryAdAccount?.name ?? meJson.name ?? null,
          metaUserId: meJson.id,
          metaUserName: meJson.name ?? null,
          adAccountId: primaryAdAccount?.id ?? null,
          adAccountName: primaryAdAccount?.name ?? null,
          currency: primaryAdAccount?.currency ?? null,
          adAccounts: adAccounts.map((account) => ({
            id: account.id,
            name: account.name ?? null,
            accountStatus: account.account_status ?? null,
            currency: account.currency ?? null
          }))
        };
      }
    }

    return {
      externalAccountId,
      accessToken: finalAccessToken,
      refreshToken: null,
      expiresAt:
        typeof finalExpiresIn === 'number'
          ? new Date(Date.now() + finalExpiresIn * 1000)
          : null,
      metadataJson
    };
  }
}

export const oauthService = new OAuthService();
