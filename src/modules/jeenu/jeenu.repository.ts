import { OAuthProvider, OAuthStatus, type Prisma, type TenantSkill } from '@prisma/client';
import { invalidateBotConfigCache } from '../../config/cache.js';
import { pgPool, prisma } from '../../config/prisma.js';
import { ensureEngineTablesOnce } from '../engine/universalIntegrations.js';

const CHAT_HISTORY_RETENTION_MS = 2 * 24 * 60 * 60 * 1000;
const CHAT_PRUNE_THROTTLE_MS = 5 * 60 * 1000;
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

  private chatTablesInitPromise: Promise<void> | null = null;
  private lastChatPrunedAt = new Map<string, number>();

  private getChatRetentionCutoff(): Date {
    return new Date(Date.now() - CHAT_HISTORY_RETENTION_MS);
  }

  async pruneExpiredChatHistory(tenantId?: string, force = false): Promise<{
    deletedMessages: number;
    deletedSessions: number;
  }> {
    await this.ensureJeenuChatTablesOnce();
    const cacheKey = tenantId ?? '__all__';
    const nowMs = Date.now();
    const lastRun = this.lastChatPrunedAt.get(cacheKey) ?? 0;
    if (!force && nowMs - lastRun < CHAT_PRUNE_THROTTLE_MS) {
      return { deletedMessages: 0, deletedSessions: 0 };
    }
    this.lastChatPrunedAt.set(cacheKey, nowMs);

    const cutoff = this.getChatRetentionCutoff();
    return prisma.$transaction(async (tx) => {
      const deletedMessagesRes = await tx.jeenuChatMessage.deleteMany({
        where: {
          ...(tenantId ? { tenantId } : {}),
          createdAt: { lt: cutoff }
        }
      });

      const deletedSessionsRes = await tx.jeenuChatSession.deleteMany({
        where: {
          ...(tenantId ? { tenantId } : {}),
          OR: [{ updatedAt: { lt: cutoff } }, { messages: { none: {} } }]
        }
      });

      return {
        deletedMessages: deletedMessagesRes.count,
        deletedSessions: deletedSessionsRes.count
      };
    });
  }

  private async ensureJeenuChatTablesOnce(): Promise<void> {
    if (!this.chatTablesInitPromise) {
      this.chatTablesInitPromise = (async () => {
        await pgPool.query(`
          CREATE TABLE IF NOT EXISTS "JeenuChatSession" (
            "id" UUID NOT NULL DEFAULT gen_random_uuid(),
            "tenantId" UUID NOT NULL,
            "profileId" UUID NOT NULL,
            "title" TEXT NOT NULL DEFAULT 'New Chat',
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "JeenuChatSession_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "JeenuChatSession_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE,
            CONSTRAINT "JeenuChatSession_profileId_fkey" FOREIGN KEY ("profileId") REFERENCES "Profile"("id") ON DELETE CASCADE ON UPDATE CASCADE
          );
          CREATE INDEX IF NOT EXISTS "JeenuChatSession_tenantId_profileId_updatedAt_idx" ON "JeenuChatSession"("tenantId", "profileId", "updatedAt" DESC);

          CREATE TABLE IF NOT EXISTS "JeenuChatMessage" (
            "id" UUID NOT NULL DEFAULT gen_random_uuid(),
            "sessionId" UUID NOT NULL,
            "tenantId" UUID NOT NULL,
            "profileId" UUID NOT NULL,
            "role" TEXT NOT NULL,
            "text" TEXT NOT NULL,
            "intent" TEXT,
            "uiWidgetJson" JSONB,
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "JeenuChatMessage_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "JeenuChatMessage_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "JeenuChatSession"("id") ON DELETE CASCADE ON UPDATE CASCADE,
            CONSTRAINT "JeenuChatMessage_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE,
            CONSTRAINT "JeenuChatMessage_profileId_fkey" FOREIGN KEY ("profileId") REFERENCES "Profile"("id") ON DELETE CASCADE ON UPDATE CASCADE
          );
          CREATE INDEX IF NOT EXISTS "JeenuChatMessage_sessionId_createdAt_idx" ON "JeenuChatMessage"("sessionId", "createdAt" ASC);
          CREATE INDEX IF NOT EXISTS "JeenuChatMessage_tenantId_profileId_createdAt_idx" ON "JeenuChatMessage"("tenantId", "profileId", "createdAt" DESC);
        `);
      })().catch((err) => {
        this.chatTablesInitPromise = null;
        throw err;
      });
    }
    return this.chatTablesInitPromise;
  }

  private deriveSessionTitle(text?: string): string {
    const cleaned = (text ?? '').trim().replace(/\s+/g, ' ');
    if (!cleaned) {
      return 'New Chat';
    }
    return cleaned.length > 56 ? `${cleaned.slice(0, 53)}...` : cleaned;
  }

  async appendChatExchange(params: {
    tenantId: string;
    profileId: string;
    sessionId?: string;
    userText: string;
    replyText: string;
    intent?: string | null;
    uiWidget?: Record<string, unknown> | null;
  }): Promise<{
    sessionId: string;
    userMessageId: string;
    assistantMessageId: string;
  }> {
    await this.ensureJeenuChatTablesOnce();
    await this.pruneExpiredChatHistory(params.tenantId);

    const cutoff = this.getChatRetentionCutoff();
    return prisma.$transaction(async (tx) => {
      let existingSession = await tx.jeenuChatSession.findFirst({
        where: {
          ...(params.sessionId ? { id: params.sessionId } : {}),
          tenantId: params.tenantId,
          profileId: params.profileId,
          updatedAt: { gte: cutoff }
        },
        orderBy: { updatedAt: 'desc' }
      });

      if (!existingSession) {
        existingSession = await tx.jeenuChatSession.findFirst({
          where: {
            tenantId: params.tenantId,
            profileId: params.profileId,
            updatedAt: { gte: cutoff }
          },
          orderBy: { updatedAt: 'desc' }
        });
      }

      if (!existingSession) {
        existingSession = await tx.jeenuChatSession.create({
          data: {
            tenantId: params.tenantId,
            profileId: params.profileId,
            title: this.deriveSessionTitle(params.userText)
          }
        });
      } else if (existingSession.title === 'New Chat') {
        await tx.jeenuChatSession.update({
          where: { id: existingSession.id },
          data: { title: this.deriveSessionTitle(params.userText) }
        });
      }

      const now = new Date();
      const userMsg = await tx.jeenuChatMessage.create({
        data: {
          sessionId: existingSession.id,
          tenantId: params.tenantId,
          profileId: params.profileId,
          role: 'user',
          text: params.userText,
          createdAt: now
        },
        select: { id: true }
      });

      const assistantMsg = await tx.jeenuChatMessage.create({
        data: {
          sessionId: existingSession.id,
          tenantId: params.tenantId,
          profileId: params.profileId,
          role: 'assistant',
          text: params.replyText,
          intent: params.intent ?? null,
          ...(params.uiWidget ? { uiWidgetJson: params.uiWidget as Prisma.InputJsonValue } : {}),
          createdAt: new Date(now.getTime() + 1)
        },
        select: { id: true }
      });

      await tx.jeenuChatSession.update({
        where: { id: existingSession.id },
        data: { updatedAt: new Date() }
      });

      return {
        sessionId: existingSession.id,
        userMessageId: userMsg.id,
        assistantMessageId: assistantMsg.id
      };
    });
  }

  async recordChatMessages(params: {
    tenantId: string;
    profileId: string;
    sessionId?: string;
    messages: Array<{
      role: 'user' | 'assistant';
      text: string;
      intent?: string | null;
      uiWidget?: Record<string, unknown> | null;
    }>;
  }): Promise<{
    sessionId: string;
    messageIds: string[];
  }> {
    await this.ensureJeenuChatTablesOnce();
    await this.pruneExpiredChatHistory(params.tenantId);

    const cutoff = this.getChatRetentionCutoff();
    return prisma.$transaction(async (tx) => {
      const firstUserText = params.messages.find((m) => m.role === 'user')?.text ?? params.messages[0]?.text;
      let existingSession = await tx.jeenuChatSession.findFirst({
        where: {
          ...(params.sessionId ? { id: params.sessionId } : {}),
          tenantId: params.tenantId,
          profileId: params.profileId,
          updatedAt: { gte: cutoff }
        },
        orderBy: { updatedAt: 'desc' }
      });

      if (!existingSession) {
        existingSession = await tx.jeenuChatSession.findFirst({
          where: {
            tenantId: params.tenantId,
            profileId: params.profileId,
            updatedAt: { gte: cutoff }
          },
          orderBy: { updatedAt: 'desc' }
        });
      }

      if (!existingSession) {
        existingSession = await tx.jeenuChatSession.create({
          data: {
            tenantId: params.tenantId,
            profileId: params.profileId,
            title: this.deriveSessionTitle(firstUserText)
          }
        });
      }

      const baseMs = Date.now();
      const messageIds: string[] = [];
      for (let idx = 0; idx < params.messages.length; idx += 1) {
        const entry = params.messages[idx]!;
        const created = await tx.jeenuChatMessage.create({
          data: {
            sessionId: existingSession.id,
            tenantId: params.tenantId,
            profileId: params.profileId,
            role: entry.role,
            text: entry.text,
            intent: entry.intent ?? null,
            ...(entry.uiWidget ? { uiWidgetJson: entry.uiWidget as Prisma.InputJsonValue } : {}),
            createdAt: new Date(baseMs + idx)
          },
          select: { id: true }
        });
        messageIds.push(created.id);
      }

      await tx.jeenuChatSession.update({
        where: { id: existingSession.id },
        data: { updatedAt: new Date() }
      });

      return {
        sessionId: existingSession.id,
        messageIds
      };
    });
  }

  async getChatHistory(params: {
    tenantId: string;
    profileId: string;
    sessionId?: string;
    beforeId?: string;
    limit?: number;
    sessionsLimit?: number;
  }) {
    await this.ensureJeenuChatTablesOnce();
    await this.pruneExpiredChatHistory(params.tenantId);

    const cutoff = this.getChatRetentionCutoff();
    const pageSize = Math.min(Math.max(params.limit ?? 20, 5), 50);
    const sessionsTake = Math.min(Math.max(params.sessionsLimit ?? 15, 5), 30);

    // When paginating older messages (beforeId set), skip re-fetching sessions list
    if (params.beforeId && params.sessionId) {
      const olderRows = await prisma.jeenuChatMessage.findMany({
        where: {
          sessionId: params.sessionId,
          tenantId: params.tenantId,
          profileId: params.profileId,
          createdAt: { gte: cutoff }
        },
        cursor: { id: params.beforeId },
        skip: 1,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: pageSize + 1
      });

      const hasMore = olderRows.length > pageSize;
      const sliced = olderRows.slice(0, pageSize).reverse();

      return {
        sessionId: params.sessionId,
        sessions: [],
        messages: sliced.map((m) => ({
          id: m.id,
          role: m.role as 'user' | 'assistant',
          text: m.text,
          intent: m.intent,
          uiWidget: (m.uiWidgetJson as Record<string, unknown> | null) ?? null,
          createdAt: m.createdAt.toISOString()
        })),
        hasMore,
        nextCursor: hasMore ? sliced[0]?.id ?? null : null
      };
    }

    const rawSessions = await prisma.jeenuChatSession.findMany({
      where: {
        tenantId: params.tenantId,
        profileId: params.profileId,
        updatedAt: { gte: cutoff }
      },
      orderBy: { updatedAt: 'desc' },
      take: sessionsTake,
      include: {
        _count: {
          select: {
            messages: {
              where: { createdAt: { gte: cutoff } }
            }
          }
        },
        messages: {
          where: { createdAt: { gte: cutoff } },
          orderBy: { createdAt: 'desc' },
          take: 1,
          select: { text: true, createdAt: true }
        }
      }
    });

    const activeSession = params.sessionId
      ? rawSessions.find((s) => s.id === params.sessionId) ??
        (await prisma.jeenuChatSession.findFirst({
          where: {
            id: params.sessionId,
            tenantId: params.tenantId,
            profileId: params.profileId,
            updatedAt: { gte: cutoff }
          }
        }))
      : rawSessions[0] ?? null;

    const latestRows = activeSession
      ? await prisma.jeenuChatMessage.findMany({
          where: {
            sessionId: activeSession.id,
            createdAt: { gte: cutoff }
          },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: pageSize + 1
        })
      : [];

    const hasMore = latestRows.length > pageSize;
    const chronological = latestRows.slice(0, pageSize).reverse();

    return {
      sessionId: activeSession?.id ?? null,
      sessions: rawSessions.map((s) => ({
        id: s.id,
        title: s.title,
        messageCount: s._count.messages,
        lastMessagePreview: s.messages[0]?.text.slice(0, 120) ?? '',
        updatedAt: s.updatedAt.toISOString(),
        createdAt: s.createdAt.toISOString()
      })),
      messages: chronological.map((m) => ({
        id: m.id,
        role: m.role as 'user' | 'assistant',
        text: m.text,
        intent: m.intent,
        uiWidget: (m.uiWidgetJson as Record<string, unknown> | null) ?? null,
        createdAt: m.createdAt.toISOString()
      })),
      hasMore,
      nextCursor: hasMore ? chronological[0]?.id ?? null : null
    };
  }

  async listRecentMessagesForPrompt(
    tenantId: string,
    profileId: string,
    sessionId: string
  ): Promise<Array<{ role: 'user' | 'assistant'; text: string }>> {
    await this.ensureJeenuChatTablesOnce();
    const cutoff = this.getChatRetentionCutoff();
    const rows = await prisma.jeenuChatMessage.findMany({
      where: {
        sessionId,
        tenantId,
        profileId,
        createdAt: { gte: cutoff }
      },
      orderBy: { createdAt: 'desc' },
      take: 8,
      select: { role: true, text: true }
    });
    return rows.reverse().map((r) => ({
      role: r.role === 'assistant' ? 'assistant' : 'user',
      text: r.text
    }));
  }

  async deleteChatSession(tenantId: string, profileId: string, sessionId: string): Promise<boolean> {
    await this.ensureJeenuChatTablesOnce();
    const deleted = await prisma.jeenuChatSession.deleteMany({
      where: {
        id: sessionId,
        tenantId,
        profileId
      }
    });
    return deleted.count > 0;
  }

  async getTasksHubData(tenantId: string) {
    await ensureEngineTablesOnce();
    const [pendingRows, ruleRows, historyRows] = await Promise.all([
      prisma.pendingAgentAction.findMany({
        where: { tenantId, status: 'PENDING' },
        orderBy: { createdAt: 'desc' },
        take: 25
      }),
      prisma.automationRule.findMany({
        where: { tenantId },
        orderBy: { updatedAt: 'desc' },
        take: 30
      }),
      prisma.pendingAgentAction.findMany({
        where: { tenantId, status: { in: ['EXECUTED', 'REJECTED', 'UNCERTAIN'] } },
        orderBy: [{ resolvedAt: 'desc' }, { createdAt: 'desc' }],
        take: 30
      })
    ]);

    return {
      pendingRows,
      ruleRows,
      historyRows
    };
  }

  async listTenantMemories(tenantId: string) {
    await ensureEngineTablesOnce();
    return prisma.tenantMemoryFact.findMany({
      where: { tenantId },
      orderBy: { createdAt: 'desc' },
      take: 40
    });
  }

  async deleteTenantMemory(tenantId: string, memoryId: string): Promise<boolean> {
    await ensureEngineTablesOnce();
    const res = await prisma.tenantMemoryFact.deleteMany({
      where: { id: memoryId, tenantId }
    });
    return res.count > 0;
  }
}

export const jeenuRepository = new JeenuRepository();
