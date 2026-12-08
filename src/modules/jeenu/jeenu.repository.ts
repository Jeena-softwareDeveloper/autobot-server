import { OAuthProvider, OAuthStatus, type Prisma, type TenantSkill } from '@prisma/client';
import { invalidateBotConfigCache } from '../../config/cache.js';
import { prisma } from '../../config/prisma.js';
import { getIstDateWindow } from '../recovery/recovery.repository.js';
import {
  knowledgeRepository,
  type SimilarKnowledgeChunk
} from '../tenants/knowledge.repository.js';

export interface JeenuChatContextData {
  tenant: {
    id: string;
    businessName: string;
    businessCategory: string;
    businessDetails: string | null;
    city: string | null;
    state: string | null;
    country: string | null;
    currencyCode: string | null;
    upiId: string | null;
    upiPayeeName: string | null;
  };
  preferredLanguage: string;
  userName: string;
  enabledSkills: TenantSkill[];
  allSkillFlags: Array<{ skillKey: string; isEnabled: boolean }>;
  metaConnected: boolean;
  whatsappConnected: boolean;
  upiConnected: boolean;
}

export class JeenuRepository {
  async findTenantSkill(tenantId: string, skillKey: string): Promise<TenantSkill | null> {
    return prisma.tenantSkill.findUnique({
      where: {
        tenantId_skillKey: {
          tenantId,
          skillKey
        }
      }
    });
  }

  async findTenantSkillById(tenantId: string, skillId: string): Promise<TenantSkill | null> {
    return prisma.tenantSkill.findFirst({
      where: {
        id: skillId,
        tenantId
      }
    });
  }

  async listTenantSkills(tenantId: string): Promise<TenantSkill[]> {
    return prisma.tenantSkill.findMany({
      where: { tenantId },
      orderBy: { skillKey: 'asc' }
    });
  }

  async upsertTenantSkill(
    tenantId: string,
    skillKey: string,
    data: { isEnabled?: boolean; configJson?: Prisma.InputJsonValue }
  ): Promise<TenantSkill> {
    return prisma.tenantSkill.upsert({
      where: {
        tenantId_skillKey: {
          tenantId,
          skillKey
        }
      },
      update: {
        ...(data.isEnabled !== undefined ? { isEnabled: data.isEnabled } : {}),
        ...(data.configJson !== undefined ? { configJson: data.configJson } : {})
      },
      create: {
        tenantId,
        skillKey,
        isEnabled: data.isEnabled ?? true,
        configJson: data.configJson
      }
    });
  }

  async searchSkillKnowledge(
    tenantId: string,
    skillId: string | null,
    queryVectorArray: number[],
    topK = 5
  ): Promise<SimilarKnowledgeChunk[]> {
    return knowledgeRepository.searchSimilarChunks(tenantId, queryVectorArray, topK, skillId);
  }

  async loadChatContext(tenantId: string, profileId?: string): Promise<JeenuChatContextData | null> {
    const [
      tenant,
      actorProfile,
      enabledSkills,
      allSkillFlags,
      oauthConnections,
      whatsappConnection,
      vaultIntegrations
    ] = await Promise.all([
      prisma.tenant.findUnique({
        where: { id: tenantId },
        select: {
          id: true,
          businessName: true,
          businessCategory: true,
          businessDetails: true,
          city: true,
          state: true,
          country: true,
          currencyCode: true,
          upiId: true,
          upiPayeeName: true,
          owner: {
            select: {
              fullName: true,
              preferredLanguage: true
            }
          }
        }
      }),
      profileId
        ? prisma.profile.findUnique({
            where: { id: profileId },
            select: {
              fullName: true,
              preferredLanguage: true
            }
          })
        : Promise.resolve(null),
      prisma.tenantSkill.findMany({
        where: {
          tenantId,
          isEnabled: true
        },
        orderBy: { skillKey: 'asc' }
      }),
      prisma.tenantSkill.findMany({
        where: { tenantId },
        select: {
          skillKey: true,
          isEnabled: true
        }
      }),
      prisma.oAuthConnection.findMany({
        where: {
          tenantId,
          status: OAuthStatus.CONNECTED
        },
        select: {
          provider: true
        }
      }),
      prisma.whatsAppConnection.findUnique({
        where: { tenantId },
        select: {
          status: true
        }
      }),
      prisma.tenantIntegration.findMany({
        where: {
          tenantId,
          status: OAuthStatus.CONNECTED,
          appKey: { in: ['meta_ads', 'whatsapp'] }
        },
        select: {
          appKey: true
        }
      })
    ]);

    if (!tenant) {
      return null;
    }

    const vaultApps = new Set(vaultIntegrations.map((v) => v.appKey));
    const metaConnected =
      vaultApps.has('meta_ads') ||
      oauthConnections.some((conn) => conn.provider === OAuthProvider.META_ADS);
    const whatsappOAuthConnected = oauthConnections.some(
      (conn) => conn.provider === OAuthProvider.WHATSAPP_CLOUD
    );
    const whatsappConnected =
      vaultApps.has('whatsapp') ||
      whatsappOAuthConnected ||
      whatsappConnection?.status === OAuthStatus.CONNECTED;
    const upiConnected = Boolean(tenant.upiId && tenant.upiId.trim().length > 0);

    return {
      tenant: {
        id: tenant.id,
        businessName: tenant.businessName,
        businessCategory: tenant.businessCategory,
        businessDetails: tenant.businessDetails,
        city: tenant.city,
        state: tenant.state,
        country: tenant.country,
        currencyCode: tenant.currencyCode,
        upiId: tenant.upiId,
        upiPayeeName: tenant.upiPayeeName
      },
      preferredLanguage: actorProfile?.preferredLanguage ?? tenant.owner.preferredLanguage ?? 'auto',
      userName: actorProfile?.fullName ?? tenant.owner.fullName ?? 'Owner',
      enabledSkills,
      allSkillFlags,
      metaConnected,
      whatsappConnected,
      upiConnected
    };
  }

  async getTodayIstStats(tenantId: string): Promise<{
    leadsTodayCount: number;
    billedTodayPaise: bigint;
  }> {
    const { istDayStartUtc, istDayEndUtc } = getIstDateWindow();

    const [leadsTodayCount, billedTodayAgg] = await Promise.all([
      prisma.lead.count({
        where: {
          tenantId,
          createdAt: {
            gte: istDayStartUtc,
            lt: istDayEndUtc
          }
        }
      }),
      prisma.invoice.aggregate({
        where: {
          tenantId,
          status: { not: 'CANCELLED' },
          createdAt: {
            gte: istDayStartUtc,
            lt: istDayEndUtc
          }
        },
        _sum: { totalPaise: true }
      })
    ]);

    return {
      leadsTodayCount,
      billedTodayPaise: billedTodayAgg._sum.totalPaise ?? 0n
    };
  }

  async updateTenantSkillRule(
    tenantId: string,
    skillKey: string,
    data: { customPrompt?: string; isEnabled?: boolean }
  ): Promise<TenantSkill> {
    const updated = await prisma.tenantSkill.upsert({
      where: {
        tenantId_skillKey: {
          tenantId,
          skillKey
        }
      },
      update: {
        ...(data.customPrompt !== undefined ? { customPrompt: data.customPrompt } : {}),
        ...(data.isEnabled !== undefined ? { isEnabled: data.isEnabled } : {})
      },
      create: {
        tenantId,
        skillKey,
        isEnabled: data.isEnabled ?? true,
        customPrompt: data.customPrompt ?? null
      }
    });

    if (skillKey === 'leadOutreach' && data.isEnabled !== undefined) {
      await prisma.botConfig.updateMany({
        where: { tenantId },
        data: { autoOutreachEnabled: data.isEnabled }
      });
      invalidateBotConfigCache(tenantId);
    }

    return updated;
  }
}

export const jeenuRepository = new JeenuRepository();
