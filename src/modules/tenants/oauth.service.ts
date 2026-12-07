import type { OAuthProvider } from '@prisma/client';
import type { CachedOAuthSummary } from '../../config/cache.js';
import { universalIntegrations } from '../engine/universalIntegrations.js';
import type { OAuthCallbackQuery } from './tenant.validation.js';

export class OAuthService {
  buildAuthorizationUrl(
    tenantId: string,
    profileId: string,
    provider: OAuthProvider
  ): Promise<{ provider: OAuthProvider; authorizationUrl: string }> {
    return universalIntegrations.buildLegacyMetaAuthUrl(tenantId, profileId, provider);
  }

  async handleCallback(provider: OAuthProvider, query: OAuthCallbackQuery): Promise<string> {
    return universalIntegrations.handleLegacyMetaCallback(provider, query);
  }

  async listConnections(tenantId: string): Promise<CachedOAuthSummary[]> {
    return universalIntegrations.listLegacyOAuthSummaries(tenantId);
  }

  async disconnect(tenantId: string, provider: OAuthProvider): Promise<{ disconnected: true }> {
    return universalIntegrations.disconnectLegacyOAuth(tenantId, provider);
  }
}

export const oauthService = new OAuthService();
