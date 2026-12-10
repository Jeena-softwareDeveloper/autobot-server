import { logger } from '../../config/logger.js';
import { prisma } from '../../config/prisma.js';
import { AppError } from '../../utils/appError.js';
import { formatPaiseToInr } from '../../utils/upi.js';
import { appLiveDashboardService } from '../engine/appLiveDashboard.service.js';
import { universalIntegrations } from '../engine/universalIntegrations.js';
import { activitiesRepository } from './activities.repository.js';
import type { LiveActivitiesQuery } from './activities.validation.js';

export type BotFlowRowKey = string;
export type BotFlowChannelKey = string;

export interface LiveBotFlowItem {
  key: BotFlowRowKey;
  appKey: string;
  botName: string;
  taskName: string;
  channelKey: BotFlowChannelKey;
  integrationLabel: string;
  category?: string;
  logoUrl?: string | null;
  statusSummary?: string;
  metricKind: 'count' | 'percent' | 'paise' | 'text';
  metricValue: string;
  metricPaise?: string;
  connected: boolean;
  enabled: boolean;
  wireColor: string;
}

export interface LivePipelineSnapshot {
  activeLeadsCount: number;
  hotLeadsCount?: number;
  leadsTodayCount: number;
  pendingFollowUpsCount?: number;
  wonTodayCount?: number;
  wonRevenueTodayPaise?: string;
  liveChatsCount: number;
  waitingChatsCount: number;
  billedTodayPaise: string;
  paidTodayCount: number;
  pendingDuesPaise: string;
  dueInvoicesCount: number;
}

export type LiveMovementTarget =
  | { kind: 'lead'; leadId: string }
  | {
      kind: 'chat';
      conversationId: string;
      contactName: string;
      contactPhone: string;
      leadStatus:
        | 'NEW'
        | 'AI_CHATTING'
        | 'HOT'
        | 'QUALIFIED'
        | 'FOLLOW_UP'
        | 'CONVERTED'
        | 'WON'
        | 'LOST';
    }
  | { kind: 'invoice'; invoiceId: string };

export interface LiveMovementItem {
  id: string;
  category: 'leads' | 'dues';
  kind: 'qualifier' | 'closer' | 'dues';
  title: string;
  description: string;
  timestampIso: string;
  target: LiveMovementTarget;
}

export interface LiveActivitiesPayload {
  flows: LiveBotFlowItem[];
  pipeline: LivePipelineSnapshot;
  movements: LiveMovementItem[];
  channels: {
    metaConnected: boolean;
    whatsappConnected: boolean;
    instagramConnected: boolean;
    upiConnected: boolean;
  };
  latencyMs: number;
  syncedAt: string;
}

export class ActivitiesService {
  async getLiveActivities(
    tenantId: string,
    query: LiveActivitiesQuery
  ): Promise<LiveActivitiesPayload> {
    const startedAt = Date.now();
    const [snapshot, catalog, recentActionCounts, ruleCounts] = await Promise.all([
      activitiesRepository.getLiveWorkspaceSnapshot(tenantId),
      universalIntegrations.listTenantCatalog(tenantId).catch(() => []),
      prisma.pendingAgentAction
        .groupBy({
          by: ['appKey'],
          where: { tenantId, status: 'EXECUTED' },
          _count: { _all: true }
        })
        .catch(() => []),
      prisma.automationRule
        .findMany({
          where: { tenantId, isActive: true },
          select: { triggerAppKey: true, actionAppKey: true }
        })
        .catch(() => [])
    ]);
    if (!snapshot) {
      throw AppError.notFound('Workspace not found', 'TENANT_NOT_FOUND');
    }

    const { channels, botConfig, pipeline } = snapshot;

    const categoryWireColor = (category: string): string => {
      switch (category) {
        case 'MARKETING':
          return '#2563EB';
        case 'COMMUNICATION':
          return '#16A34A';
        case 'COMMERCE':
          return '#EA580C';
        case 'CRM':
          return '#7C3AED';
        default:
          return '#0EA5E9';
      }
    };

    const actionCountMap = new Map<string, number>();
    for (const row of recentActionCounts) {
      const norm = row.appKey.toLowerCase().replace(/-/g, '_');
      actionCountMap.set(norm, (actionCountMap.get(norm) ?? 0) + row._count._all);
    }

    const activeRuleCountMap = new Map<string, number>();
    for (const rule of ruleCounts) {
      for (const k of [rule.triggerAppKey, rule.actionAppKey]) {
        const norm = k.toLowerCase().replace(/-/g, '_');
        activeRuleCountMap.set(norm, (activeRuleCountMap.get(norm) ?? 0) + 1);
      }
    }

    const connectedCatalog = catalog.filter((item) => item.connected);

    const liveSummaries = await Promise.all(
      connectedCatalog.slice(0, 8).map(async (app) => {
        try {
          const dash = await Promise.race([
            appLiveDashboardService.getAppLiveDashboard(tenantId, app.appKey),
            new Promise<null>((resolve) => setTimeout(() => resolve(null), 2500))
          ]);
          return [app.appKey, dash] as const;
        } catch (err) {
          logger.debug({ err, appKey: app.appKey }, 'Optional live summary skipped in activities feed');
          return [app.appKey, null] as const;
        }
      })
    );
    const liveDashByKey = new Map(liveSummaries);

    const flows: LiveBotFlowItem[] = connectedCatalog.map((app) => {
      const norm = app.appKey.toLowerCase().replace(/-/g, '_');
      const liveDash = liveDashByKey.get(app.appKey);
      const execCount = actionCountMap.get(norm) ?? 0;
      const rulesCount = activeRuleCountMap.get(norm) ?? 0;
      const firstKpi = liveDash?.kpis?.[0];
      const metricValue = firstKpi
        ? `${firstKpi.value}`
        : execCount > 0
          ? `${execCount} runs`
          : rulesCount > 0
            ? `${rulesCount} rules`
            : 'Connected';

      return {
        key: app.appKey,
        appKey: app.appKey,
        botName: 'Jeenu AI',
        taskName: app.category.charAt(0) + app.category.slice(1).toLowerCase(),
        channelKey: app.appKey,
        integrationLabel: app.displayName,
        category: app.category,
        logoUrl: app.logoUrl ?? null,
        statusSummary: liveDash?.statusSummary ?? (app.accountLabel ? `Connected · ${app.accountLabel}` : 'Connected'),
        metricKind: 'text',
        metricValue,
        connected: true,
        enabled: app.skillEnabled !== false,
        wireColor: categoryWireColor(app.category)
      };
    });

    if (channels.upiConnected) {
      flows.push({
        key: 'upi_pay',
        appKey: 'upi_pay',
        botName: 'Jeenu AI',
        taskName: 'Dues Sync',
        channelKey: 'upi_pay',
        integrationLabel: 'Direct UPI',
        category: 'COMMERCE',
        logoUrl: null,
        statusSummary: `${formatPaiseToInr(pipeline.collectedTodayPaise)} collected today`,
        metricKind: 'paise',
        metricValue: formatPaiseToInr(pipeline.collectedTodayPaise),
        metricPaise: pipeline.collectedTodayPaise.toString(),
        connected: true,
        enabled: botConfig.autoRecoveryEnabled,
        wireColor: '#EA580C'
      });
    }

    const movementEntries: Array<LiveMovementItem & { sortMs: number }> = [];

    for (const lead of snapshot.recentLeads) {
      const ts = lead.lastContactedAt ?? lead.updatedAt ?? lead.createdAt;
      const locationPart = [lead.companyName, lead.city].filter(Boolean).join(' · ');
      const description = lead.aiSummary
        ? `${lead.contactName}: ${lead.aiSummary}`
        : `${lead.contactName}${locationPart ? ` (${locationPart})` : ''} joined via ${lead.source.label}`;

      movementEntries.push({
        id: `lead-${lead.id}`,
        category: 'leads',
        kind: 'qualifier',
        title: 'Qualifier → Closer Bot',
        description,
        timestampIso: ts.toISOString(),
        sortMs: ts.getTime(),
        target: { kind: 'lead', leadId: lead.id }
      });
    }

    for (const conv of snapshot.recentConversations) {
      const ts = conv.lastMessageAt ?? conv.updatedAt;
      const description = conv.lastMessagePreview
        ? `${conv.lead.contactName}: ${conv.lastMessagePreview}`
        : `${conv.lead.contactName} thread active`;

      movementEntries.push({
        id: `chat-${conv.id}`,
        category: 'leads',
        kind: 'closer',
        title: 'Closer Bot · Messaging',
        description,
        timestampIso: ts.toISOString(),
        sortMs: ts.getTime(),
        target: {
          kind: 'chat',
          conversationId: conv.id,
          contactName: conv.lead.contactName,
          contactPhone: conv.lead.contactPhone,
          leadStatus: conv.lead.status
        }
      });
    }

    const loggedInvoiceIds = new Set<string>();
    for (const log of snapshot.recentRecoveryLogs) {
      loggedInvoiceIds.add(log.invoiceId);
      const amountText = formatPaiseToInr(log.invoice.totalPaise);
      const channelLabel = log.channel === 'WHATSAPP' ? 'WhatsApp' : 'SMS';
      movementEntries.push({
        id: `rlog-${log.id}`,
        category: 'dues',
        kind: 'dues',
        title: `Dues Bot · ${channelLabel} Reminder`,
        description: `${log.invoice.lead.contactName} · ${log.invoice.invoiceNumber} (${amountText}) ${log.deliveryStatus.toLowerCase()}`,
        timestampIso: log.sentAt.toISOString(),
        sortMs: log.sentAt.getTime(),
        target: { kind: 'invoice', invoiceId: log.invoiceId }
      });
    }

    for (const invoice of snapshot.recentUnpaidInvoices) {
      if (loggedInvoiceIds.has(invoice.id)) {
        continue;
      }
      const latestLink = invoice.paymentLinks[0];
      const ts = latestLink?.createdAt ?? invoice.createdAt;
      const amountText = formatPaiseToInr(invoice.totalPaise);
      movementEntries.push({
        id: `inv-${invoice.id}`,
        category: 'dues',
        kind: 'dues',
        title: 'Dues Bot · Reminder',
        description: latestLink
          ? `${invoice.lead.contactName} · ${invoice.invoiceNumber} (${amountText}) UPI link ${latestLink.status.toLowerCase()}`
          : `${invoice.lead.contactName} · ${invoice.invoiceNumber} (${amountText}) awaiting payment`,
        timestampIso: ts.toISOString(),
        sortMs: ts.getTime(),
        target: { kind: 'invoice', invoiceId: invoice.id }
      });
    }

    movementEntries.sort((a, b) => b.sortMs - a.sortMs);

    const filteredMovements =
      query.type === 'all'
        ? movementEntries
        : movementEntries.filter((item) => item.category === query.type);

    const movements: LiveMovementItem[] = filteredMovements
      .slice(0, 20)
      .map(({ sortMs: _ignored, ...rest }) => rest);

    return {
      flows,
      pipeline: {
        activeLeadsCount: pipeline.activeLeadsCount,
        hotLeadsCount: pipeline.hotLeadsCount,
        leadsTodayCount: pipeline.leadsTodayCount,
        pendingFollowUpsCount: pipeline.pendingFollowUpsCount,
        wonTodayCount: pipeline.wonTodayCount,
        wonRevenueTodayPaise: pipeline.wonRevenueTodayPaise.toString(),
        liveChatsCount: pipeline.liveChatsCount,
        waitingChatsCount: pipeline.waitingChatsCount,
        billedTodayPaise: pipeline.billedTodayPaise.toString(),
        paidTodayCount: pipeline.paidTodayCount,
        pendingDuesPaise: pipeline.pendingDuesPaise.toString(),
        dueInvoicesCount: pipeline.dueInvoicesCount
      },
      movements,
      channels,
      latencyMs: Math.max(1, Date.now() - startedAt),
      syncedAt: new Date().toISOString()
    };
  }
}

export const activitiesService = new ActivitiesService();
