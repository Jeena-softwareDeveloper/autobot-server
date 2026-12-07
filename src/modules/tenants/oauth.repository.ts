import type { OAuthProvider, Prisma } from '@prisma/client';
import type { CachedOAuthSummary } from '../../config/cache.js';
import { prisma } from '../../config/prisma.js';

export interface UpsertOAuthConnectionInput {
  tenantId: string;
  connectedByProfileId: string;
  provider: OAuthProvider;
  externalAccountId: string;
  accessTokenEncrypted: string;
  refreshTokenEncrypted: string | null;
  metadataJson?: Prisma.InputJsonValue;
  expiresAt: Date | null;
}

const SAFE_OAUTH_SELECT = {
  id: true,
  tenantId: true,
  connectedByProfileId: true,
  provider: true,
  externalAccountId: true,
  metadataJson: true,
  status: true,
  expiresAt: true,
  updatedAt: true
} as const;

export class OAuthRepository {
  async upsertConnection(input: UpsertOAuthConnectionInput): Promise<CachedOAuthSummary> {
    return prisma.oAuthConnection.upsert({
      where: {
        tenantId_provider: {
          tenantId: input.tenantId,
          provider: input.provider
        }
      },
      update: {
        connectedByProfileId: input.connectedByProfileId,
        externalAccountId: input.externalAccountId,
        accessTokenEncrypted: input.accessTokenEncrypted,
        refreshTokenEncrypted: input.refreshTokenEncrypted,
        metadataJson: input.metadataJson,
        status: 'CONNECTED',
        expiresAt: input.expiresAt
      },
      create: {
        tenantId: input.tenantId,
        connectedByProfileId: input.connectedByProfileId,
        provider: input.provider,
        externalAccountId: input.externalAccountId,
        accessTokenEncrypted: input.accessTokenEncrypted,
        refreshTokenEncrypted: input.refreshTokenEncrypted,
        metadataJson: input.metadataJson,
        status: 'CONNECTED',
        expiresAt: input.expiresAt
      },
      select: SAFE_OAUTH_SELECT
    });
  }

  async listConnectionsByTenant(tenantId: string): Promise<CachedOAuthSummary[]> {
    return prisma.oAuthConnection.findMany({
      where: { tenantId },
      orderBy: { provider: 'asc' },
      select: SAFE_OAUTH_SELECT
    });
  }

  async disconnectConnection(
    tenantId: string,
    provider: OAuthProvider
  ): Promise<number> {
    const result = await prisma.oAuthConnection.updateMany({
      where: {
        tenantId,
        provider
      },
      data: {
        status: 'DISCONNECTED',
        accessTokenEncrypted: '',
        refreshTokenEncrypted: null,
        expiresAt: null
      }
    });
    return result.count;
  }
}

export const oauthRepository = new OAuthRepository();
