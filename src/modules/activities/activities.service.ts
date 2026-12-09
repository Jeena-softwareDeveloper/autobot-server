import { logger } from '../../config/logger.js';
import { prisma } from '../../config/prisma.js';
import { AppError } from '../../utils/appError.js';
import { formatPaiseToInr } from '../../utils/upi.js';
import { appLiveDashboardService } from '../engine/appLiveDashboard.service.js';
import { universalIntegrations } from '../engine/universalIntegrations.js';
import {
  activitiesRepository,
  type BotActivityChannel,
  type BotActivityRange
} from './activities.repository.js';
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
  leadsTodayCount: number;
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
      leadStatus: 'NEW' | 'AI_CHATTING' | 'HOT' | 'CONVERTED' | 'LOST';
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

export type BotRuntimeStatus = 'RUNNING' | 'OFFLINE' | 'PAUSED';

export interface BotChannelStat {
  label: string;
  value: string;
}

export interface BotChannelActivityItem {
  id: string;
  actionBadge: string;
  badgeTone: 'blue' | 'green' | 'orange' | 'neutral';
  title: string;
  description: string;
  entityType: 'lead' | 'chat' | 'invoice';
  entityId: string;
  chatMeta?: {
    contactName: string;
    contactPhone: string;
    leadStatus: 'NEW' | 'AI_CHATTING' | 'HOT' | 'CONVERTED' | 'LOST';
  };
  amountPaise?: string;
  amount?: string;
  createdAt: string;
}

export interface BotChannelActivitiesPayload {
  channel: BotActivityChannel;
  status: BotRuntimeStatus;
  stats: BotChannelStat[];
  items: BotChannelActivityItem[];
}

function resolveChannelStatus(
  connected: boolean,
  enabled: boolean
): BotRuntimeStatus {
  if (!connected) {
    return 'OFFLINE';
  }
  if (!enabled) {
    return 'PAUSED';
  }
  return 'RUNNING';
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
        : `${conv.lead.contactName} WhatsApp thread active`;

      movementEntries.push({
        id: `chat-${conv.id}`,
        category: 'leads',
        kind: 'closer',
        title: 'Closer Bot · WhatsApp',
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
        leadsTodayCount: pipeline.leadsTodayCount,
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

  async getChannelActivities(
    tenantId: string,
    channel: BotActivityChannel,
    range: BotActivityRange,
    limit: number
  ): Promise<BotChannelActivitiesPayload> {
    const raw = await activitiesRepository.getChannelActivityData(
      tenantId,
      channel,
      range,
      limit
    );
    if (!raw) {
      throw AppError.notFound('Workspace not found', 'TENANT_NOT_FOUND');
    }

    const { channels, botConfig } = raw.baseState;
    const entries: Array<BotChannelActivityItem & { sortMs: number }> = [];

    if (raw.channel === 'meta_ads' && 'metaAds' in raw && raw.metaAds) {
      const status = resolveChannelStatus(
        channels.metaConnected,
        botConfig.autoOutreachEnabled
      );

      for (const lead of raw.metaAds.leads) {
        const location = [lead.companyName, lead.city].filter(Boolean).join(' · ');
        const isQualified = lead.status === 'HOT' || lead.status === 'CONVERTED';

        entries.push({
          id: `meta-lead-${lead.id}`,
          actionBadge: isQualified ? 'Qualified Lead' : 'Lead Created',
          badgeTone: isQualified ? 'green' : 'blue',
          title: lead.contactName,
          description: lead.aiSummary
            ? lead.aiSummary
            : `Captured from ${lead.source.label}${location ? ` · ${location}` : ''}`,
          entityType: 'lead',
          entityId: lead.id,
          createdAt: lead.createdAt.toISOString(),
          sortMs: lead.createdAt.getTime()
        });

        if (lead.conversation?.lastMessageAt) {
          entries.push({
            id: `meta-handoff-${lead.conversation.id}`,
            actionBadge: 'Chat Handoff',
            badgeTone: 'orange',
            title: lead.contactName,
            description: 'Meta Lead Ad inquiry handed off to AI chat',
            entityType: 'chat',
            entityId: lead.conversation.id,
            chatMeta: {
              contactName: lead.contactName,
              contactPhone: lead.contactPhone,
              leadStatus: lead.status
            },
            createdAt: lead.conversation.lastMessageAt.toISOString(),
            sortMs: lead.conversation.lastMessageAt.getTime()
          });
        }
      }

      entries.sort((a, b) => b.sortMs - a.sortMs);
      return {
        channel,
        status,
        stats: [
          {
            label: 'Leads Created',
            value: raw.metaAds.leadsCreatedCount.toLocaleString('en-IN')
          },
          {
            label: 'Qualified',
            value: raw.metaAds.qualifiedCount.toLocaleString('en-IN')
          },
          {
            label: 'Chat Handoffs',
            value: raw.metaAds.handoffsCount.toLocaleString('en-IN')
          }
        ],
        items: entries.slice(0, limit).map(({ sortMs: _ignored, ...item }) => item)
      };
    }

    if (raw.channel === 'whatsapp' && 'whatsapp' in raw && raw.whatsapp) {
      const status = resolveChannelStatus(
        channels.whatsappConnected,
        botConfig.aiCloserEnabled || botConfig.autoOutreachEnabled
      );

      for (const msg of raw.whatsapp.botMessages) {
        const badge =
          msg.messageType === 'PAYMENT_LINK'
            ? { text: 'Payment Link', tone: 'orange' as const }
            : msg.messageType === 'DOCUMENT'
              ? { text: 'Bill Shared', tone: 'blue' as const }
              : msg.deliveryStatus === 'OUTREACH_SENT'
                ? { text: 'Auto-Outreach', tone: 'blue' as const }
                : { text: 'Auto-Reply', tone: 'green' as const };

        entries.push({
          id: `wa-msg-${msg.id}`,
          actionBadge: badge.text,
          badgeTone: badge.tone,
          title: msg.conversation.lead.contactName,
          description: msg.content,
          entityType: 'chat',
          entityId: msg.conversation.id,
          chatMeta: {
            contactName: msg.conversation.lead.contactName,
            contactPhone: msg.conversation.lead.contactPhone,
            leadStatus: msg.conversation.lead.status
          },
          createdAt: msg.createdAt.toISOString(),
          sortMs: msg.createdAt.getTime()
        });
      }

      for (const inv of raw.whatsapp.sharedInvoices) {
        const amount = formatPaiseToInr(inv.totalPaise);
        entries.push({
          id: `wa-inv-${inv.id}`,
          actionBadge: inv.status === 'PAID' ? 'Paid' : 'Bill Shared',
          badgeTone: inv.status === 'PAID' ? 'green' : 'blue',
          title: inv.lead.contactName,
          description: `Invoice ${inv.invoiceNumber} (${amount}) shared via WhatsApp`,
          entityType: 'invoice',
          entityId: inv.id,
          amountPaise: inv.totalPaise.toString(),
          amount,
          createdAt: inv.createdAt.toISOString(),
          sortMs: inv.createdAt.getTime()
        });
      }

      if (entries.length === 0) {
        for (const conv of raw.whatsapp.inboundConversations) {
          const ts = conv.lastMessageAt ?? conv.updatedAt;
          entries.push({
            id: `wa-conv-${conv.id}`,
            actionBadge: 'Inquiry',
            badgeTone: 'neutral',
            title: conv.lead.contactName,
            description:
              conv.lastMessagePreview ?? 'Customer conversation active',
            entityType: 'chat',
            entityId: conv.id,
            chatMeta: {
              contactName: conv.lead.contactName,
              contactPhone: conv.lead.contactPhone,
              leadStatus: conv.lead.status
            },
            createdAt: ts.toISOString(),
            sortMs: ts.getTime()
          });
        }
      }

      entries.sort((a, b) => b.sortMs - a.sortMs);
      return {
        channel,
        status,
        stats: [
          {
            label: 'Replies Sent',
            value: raw.whatsapp.repliesSentCount.toLocaleString('en-IN')
          },
          {
            label: 'Bills Shared',
            value: raw.whatsapp.billsSharedCount.toLocaleString('en-IN')
          },
          {
            label: 'Inquiries',
            value: raw.whatsapp.inquiriesCount.toLocaleString('en-IN')
          }
        ],
        items: entries.slice(0, limit).map(({ sortMs: _ignored, ...item }) => item)
      };
    }

    if (raw.channel === 'instagram' && 'instagram' in raw && raw.instagram) {
      const status = resolveChannelStatus(
        channels.instagramConnected,
        botConfig.aiCloserEnabled
      );

      for (const msg of raw.instagram.replies) {
        entries.push({
          id: `ig-msg-${msg.id}`,
          actionBadge: 'DM Reply',
          badgeTone: 'green',
          title: msg.conversation.lead.contactName,
          description: msg.content,
          entityType: 'chat',
          entityId: msg.conversation.id,
          chatMeta: {
            contactName: msg.conversation.lead.contactName,
            contactPhone: msg.conversation.lead.contactPhone,
            leadStatus: msg.conversation.lead.status
          },
          createdAt: msg.createdAt.toISOString(),
          sortMs: msg.createdAt.getTime()
        });
      }

      for (const lead of raw.instagram.leads) {
        entries.push({
          id: `ig-lead-${lead.id}`,
          actionBadge: 'Lead Captured',
          badgeTone: 'blue',
          title: lead.contactName,
          description: lead.aiSummary
            ? lead.aiSummary
            : `Captured from Instagram / Meta (${lead.contactPhone})`,
          entityType: 'lead',
          entityId: lead.id,
          createdAt: lead.createdAt.toISOString(),
          sortMs: lead.createdAt.getTime()
        });
      }

      entries.sort((a, b) => b.sortMs - a.sortMs);
      return {
        channel,
        status,
        stats: [
          {
            label: 'Leads Captured',
            value: raw.instagram.leadsCapturedCount.toLocaleString('en-IN')
          },
          {
            label: 'DM Replies',
            value: raw.instagram.dmRepliesCount.toLocaleString('en-IN')
          },
          {
            label: 'Qualified',
            value: raw.instagram.qualifiedCount.toLocaleString('en-IN')
          }
        ],
        items: entries.slice(0, limit).map(({ sortMs: _ignored, ...item }) => item)
      };
    }

    const upiData = 'upiPay' in raw ? raw.upiPay : undefined;
    const status = resolveChannelStatus(
      channels.upiConnected,
      botConfig.autoRecoveryEnabled
    );

    if (upiData) {
      for (const inv of upiData.paidInvoices) {
        const ts = inv.paidMarkedAt ?? inv.updatedAt;
        const amount = formatPaiseToInr(inv.totalPaise);
        entries.push({
          id: `upi-paid-${inv.id}`,
          actionBadge: 'Paid',
          badgeTone: 'green',
          title: inv.lead.contactName,
          description: `Invoice ${inv.invoiceNumber} marked paid via UPI`,
          entityType: 'invoice',
          entityId: inv.id,
          amountPaise: inv.totalPaise.toString(),
          amount,
          createdAt: ts.toISOString(),
          sortMs: ts.getTime()
        });
      }

      for (const link of upiData.paymentLinks) {
        const amount = formatPaiseToInr(link.amountPaise);
        entries.push({
          id: `upi-link-${link.id}`,
          actionBadge: 'UPI Link',
          badgeTone: 'blue',
          title: link.invoice.lead.contactName,
          description: `Generated payment link for ${link.invoice.invoiceNumber} (${link.status.toLowerCase()})`,
          entityType: 'invoice',
          entityId: link.invoice.id,
          amountPaise: link.amountPaise.toString(),
          amount,
          createdAt: link.createdAt.toISOString(),
          sortMs: link.createdAt.getTime()
        });
      }

      for (const log of upiData.recoveryLogs) {
        const amount = formatPaiseToInr(log.invoice.totalPaise);
        const channelName = log.channel === 'WHATSAPP' ? 'WhatsApp' : 'SMS';
        entries.push({
          id: `upi-rem-${log.id}`,
          actionBadge: 'Reminder Sent',
          badgeTone: 'orange',
          title: log.invoice.lead.contactName,
          description: `Sent ${channelName} payment reminder for ${log.invoice.invoiceNumber}`,
          entityType: 'invoice',
          entityId: log.invoice.id,
          amountPaise: log.invoice.totalPaise.toString(),
          amount,
          createdAt: log.sentAt.toISOString(),
          sortMs: log.sentAt.getTime()
        });
      }
    }

    entries.sort((a, b) => b.sortMs - a.sortMs);
    return {
      channel,
      status,
      stats: [
        {
          label: 'Collected',
          value: formatPaiseToInr(upiData?.collectedPaise ?? 0n)
        },
        {
          label: 'Reminders',
          value: (upiData?.remindersSentCount ?? 0).toLocaleString('en-IN')
        },
        {
          label: 'UPI Links',
          value: (upiData?.linksGeneratedCount ?? 0).toLocaleString('en-IN')
        }
      ],
      items: entries.slice(0, limit).map(({ sortMs: _ignored, ...item }) => item)
    };
  }
}

export const activitiesService = new ActivitiesService();
