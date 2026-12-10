import { OAuthProvider, OAuthStatus, type Prisma, type TenantSkill } from '@prisma/client';
import { invalidateBotConfigCache } from '../../config/cache.js';
import { pgPool, prisma } from '../../config/prisma.js';
import { ensureEngineTablesOnce } from '../engine/universalIntegrations.js';

const CHAT_HISTORY_RETENTION_MS = 2 * 24 * 60 * 60 * 1000;
const CHAT_PRUNE_THROTTLE_MS = 5 * 60 * 1000;
const CARRY_OVER_SCAN_LIMIT = 400;
import { getIstDateWindow } from '../recovery/recovery.repository.js';
import {
  chatClock,
  istChatDayKey,
  istChatDayStart,
  selectPendingCarryOver,
  type CarryOverCandidate
} from './chatDay.js';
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

export interface JeenuChatMessageDto {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  intent: string | null;
  uiWidget: Record<string, unknown> | null;
  createdAt: string;
}

export interface JeenuPendingActionDto {
  id: string;
  appKey: string;
  actionKey: string;
  previewType: string;
  title: string;
  createdAt: string;
}

export interface JeenuChatHistoryDto {
  sessionId: string | null;
  sessions: Array<{
    id: string;
    title: string;
    messageCount: number;
    lastMessagePreview: string;
    archived: boolean;
    updatedAt: string;
    createdAt: string;
  }>;
  messages: JeenuChatMessageDto[];
  hasMore: boolean;
  nextCursor: string | null;
  /** IST calendar date (YYYY-MM-DD) the visible chat belongs to. */
  dayKey: string;
  /** Sessions archived by this request because a new IST day started. */
  rolledOverSessions: number;
  /** Unfinished cards from archived days, for the Pending Flows pill (never rendered as bubbles). */
  pendingCarryOver: JeenuChatMessageDto[];
  /** All of the tenant's PENDING approvals, so none are lost when their chat card is archived. */
  pendingActions: JeenuPendingActionDto[];
}

type ChatMessageRow = {
  id: string;
  role: string;
  text: string;
  intent: string | null;
  uiWidgetJson: Prisma.JsonValue | null;
  createdAt: Date;
};

function toMessageDto(m: ChatMessageRow): JeenuChatMessageDto {
  return {
    id: m.id,
    role: m.role === 'assistant' ? 'assistant' : 'user',
    text: m.text,
    intent: m.intent,
    uiWidget: (m.uiWidgetJson as Record<string, unknown> | null) ?? null,
    createdAt: m.createdAt.toISOString()
  };
}

function pendingActionTitle(actionKey: string, payload: Prisma.JsonValue): string {
  const inputs =
    payload && typeof payload === 'object' && !Array.isArray(payload) ? (payload as Record<string, unknown>) : {};
  for (const key of ['campaignName', 'name', 'subject', 'title']) {
    const value = inputs[key];
    if (typeof value === 'string' && value.trim()) return value.trim().slice(0, 120);
  }
  return actionKey.replace(/[_-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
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
    return new Date(chatClock.now().getTime() - CHAT_HISTORY_RETENTION_MS);
  }

  /**
   * Archives the profile's open chat sessions (all of them, or only those last active before
   * `before`). Raw SQL so the archive stamp does not bump "updatedAt". Only chat bubbles are
   * affected: workflows, automations, jobs and PendingAgentAction rows are never touched.
   */
  private async archiveOpenSessions(
    tenantId: string,
    profileId: string,
    at: Date,
    before: Date | null
  ): Promise<number> {
    await this.ensureJeenuChatTablesOnce();
    const result = await pgPool.query(
      `UPDATE "JeenuChatSession"
          SET "archivedAt" = ($3::timestamptz AT TIME ZONE 'UTC')
        WHERE "tenantId" = $1::uuid
          AND "profileId" = $2::uuid
          AND "archivedAt" IS NULL
          AND ($4::timestamptz IS NULL OR "updatedAt" < ($4::timestamptz AT TIME ZONE 'UTC'))`,
      [tenantId, profileId, at.toISOString(), before ? before.toISOString() : null]
    );
    return result.rowCount ?? 0;
  }

  /** Archives sessions from earlier IST days so each morning starts with an empty chat box. */
  async rolloverChatDay(tenantId: string, profileId: string, at: Date = chatClock.now()): Promise<number> {
    return this.archiveOpenSessions(tenantId, profileId, at, istChatDayStart(at));
  }

  /** 00:00 IST sweep: archives every open session from an earlier IST day, for all tenants at once. */
  async rolloverAllChatDays(at: Date = chatClock.now()): Promise<number> {
    await this.ensureJeenuChatTablesOnce();
    const result = await pgPool.query(
      `UPDATE "JeenuChatSession"
          SET "archivedAt" = ($1::timestamptz AT TIME ZONE 'UTC')
        WHERE "archivedAt" IS NULL
          AND "updatedAt" < ($2::timestamptz AT TIME ZONE 'UTC')`,
      [at.toISOString(), istChatDayStart(at).toISOString()]
    );
    return result.rowCount ?? 0;
  }

  /** Manual "Clear Chat": same safe rules as the daily rollover, applied to today's session too. */
  async clearChat(tenantId: string, profileId: string): Promise<number> {
    return this.archiveOpenSessions(tenantId, profileId, chatClock.now(), null);
  }

  private async findOrCreateTodaySession(
    tx: Prisma.TransactionClient,
    params: { tenantId: string; profileId: string; sessionId?: string; titleText?: string },
    at: Date
  ) {
    const openToday = {
      tenantId: params.tenantId,
      profileId: params.profileId,
      archivedAt: null,
      updatedAt: { gte: istChatDayStart(at) }
    };
    const requested = params.sessionId
      ? await tx.jeenuChatSession.findFirst({ where: { id: params.sessionId, ...openToday } })
      : null;
    const existing =
      requested ?? (await tx.jeenuChatSession.findFirst({ where: openToday, orderBy: { updatedAt: 'desc' } }));
    if (existing) {
      return existing;
    }
    return tx.jeenuChatSession.create({
      data: {
        tenantId: params.tenantId,
        profileId: params.profileId,
        title: this.deriveSessionTitle(params.titleText),
        createdAt: at,
        updatedAt: at
      }
    });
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

          ALTER TABLE "JeenuChatSession" ADD COLUMN IF NOT EXISTS "archivedAt" TIMESTAMP(3);
          CREATE INDEX IF NOT EXISTS "JeenuChatSession_tenantId_profileId_archivedAt_idx" ON "JeenuChatSession"("tenantId", "profileId", "archivedAt");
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

    const now = chatClock.now();
    await this.rolloverChatDay(params.tenantId, params.profileId, now);
    return prisma.$transaction(async (tx) => {
      const existingSession = await this.findOrCreateTodaySession(
        tx,
        {
          tenantId: params.tenantId,
          profileId: params.profileId,
          sessionId: params.sessionId,
          titleText: params.userText
        },
        now
      );
      if (existingSession.title === 'New Chat' || existingSession.title === 'Jeenu Autopilot') {
        await tx.jeenuChatSession.update({
          where: { id: existingSession.id },
          data: { title: this.deriveSessionTitle(params.userText), updatedAt: now }
        });
      }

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
        data: { updatedAt: new Date(now.getTime() + 1) }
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

    const now = chatClock.now();
    await this.rolloverChatDay(params.tenantId, params.profileId, now);
    return prisma.$transaction(async (tx) => {
      const firstUserText = params.messages.find((m) => m.role === 'user')?.text ?? params.messages[0]?.text;
      const existingSession = await this.findOrCreateTodaySession(
        tx,
        {
          tenantId: params.tenantId,
          profileId: params.profileId,
          sessionId: params.sessionId,
          titleText: firstUserText
        },
        now
      );

      const baseMs = now.getTime();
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
        data: { updatedAt: new Date(baseMs + params.messages.length) }
      });

      return {
        sessionId: existingSession.id,
        messageIds
      };
    });
  }

  private async loadPendingWork(
    tenantId: string,
    profileId: string,
    cutoff: Date
  ): Promise<{ pendingCarryOver: JeenuChatMessageDto[]; pendingActions: JeenuPendingActionDto[] }> {
    await ensureEngineTablesOnce();
    const [archivedRows, pendingRows] = await Promise.all([
      prisma.jeenuChatMessage.findMany({
        where: {
          tenantId,
          profileId,
          createdAt: { gte: cutoff },
          session: { archivedAt: { not: null } }
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: CARRY_OVER_SCAN_LIMIT
      }),
      prisma.pendingAgentAction.findMany({
        where: { tenantId, status: 'PENDING' },
        orderBy: { createdAt: 'desc' },
        take: 25,
        select: { id: true, appKey: true, actionKey: true, previewType: true, payloadJson: true, createdAt: true }
      })
    ]);

    const chronological = [...archivedRows].reverse();
    const candidates: CarryOverCandidate[] = chronological.map((m) => ({
      id: m.id,
      sessionId: m.sessionId,
      role: m.role,
      text: m.text,
      intent: m.intent,
      uiWidget: (m.uiWidgetJson as Record<string, unknown> | null) ?? null,
      createdAt: m.createdAt
    }));
    const carried = selectPendingCarryOver(candidates, new Set(pendingRows.map((r) => r.id)));
    const carriedIds = new Set(carried.map((c) => c.id));

    return {
      pendingCarryOver: chronological
        .filter((m) => carriedIds.has(m.id))
        .map(toMessageDto),
      pendingActions: pendingRows.map((r) => ({
        id: r.id,
        appKey: r.appKey,
        actionKey: r.actionKey,
        previewType: r.previewType,
        title: pendingActionTitle(r.actionKey, r.payloadJson),
        createdAt: r.createdAt.toISOString()
      }))
    };
  }

  async getChatHistory(params: {
    tenantId: string;
    profileId: string;
    sessionId?: string;
    beforeId?: string;
    limit?: number;
    sessionsLimit?: number;
  }): Promise<JeenuChatHistoryDto> {
    await this.ensureJeenuChatTablesOnce();
    await this.pruneExpiredChatHistory(params.tenantId);

    const now = chatClock.now();
    const dayKey = istChatDayKey(now);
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
          createdAt: { gte: cutoff },
          session: { archivedAt: null }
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
        messages: sliced.map(toMessageDto),
        hasMore,
        nextCursor: hasMore ? sliced[0]?.id ?? null : null,
        dayKey,
        rolledOverSessions: 0,
        pendingCarryOver: [],
        pendingActions: []
      };
    }

    const rolledOverSessions = await this.rolloverChatDay(params.tenantId, params.profileId, now);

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

    // Only today's open session is shown as bubbles; archived days stay out of the chat box.
    const openSessions = rawSessions.filter((s) => s.archivedAt === null);
    const activeSession = params.sessionId
      ? openSessions.find((s) => s.id === params.sessionId) ??
        (await prisma.jeenuChatSession.findFirst({
          where: {
            id: params.sessionId,
            tenantId: params.tenantId,
            profileId: params.profileId,
            archivedAt: null,
            updatedAt: { gte: cutoff }
          }
        })) ??
        openSessions[0] ??
        null
      : openSessions[0] ?? null;

    const [latestRows, pendingWork] = await Promise.all([
      activeSession
        ? prisma.jeenuChatMessage.findMany({
            where: {
              sessionId: activeSession.id,
              createdAt: { gte: cutoff }
            },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            take: pageSize + 1
          })
        : Promise.resolve([]),
      this.loadPendingWork(params.tenantId, params.profileId, cutoff)
    ]);

    const hasMore = latestRows.length > pageSize;
    const chronological = latestRows.slice(0, pageSize).reverse();

    return {
      sessionId: activeSession?.id ?? null,
      sessions: rawSessions.map((s) => ({
        id: s.id,
        title: s.title,
        messageCount: s._count.messages,
        lastMessagePreview: s.messages[0]?.text.slice(0, 120) ?? '',
        archived: s.archivedAt !== null,
        updatedAt: s.updatedAt.toISOString(),
        createdAt: s.createdAt.toISOString()
      })),
      messages: chronological.map(toMessageDto),
      hasMore,
      nextCursor: hasMore ? chronological[0]?.id ?? null : null,
      dayKey,
      rolledOverSessions,
      ...pendingWork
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
        createdAt: { gte: cutoff },
        session: { archivedAt: null }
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
