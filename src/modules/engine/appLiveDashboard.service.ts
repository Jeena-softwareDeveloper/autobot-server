import { logger } from '../../config/logger.js';
import { prisma } from '../../config/prisma.js';
import { AppError } from '../../utils/appError.js';
import { formatPaiseToInr } from '../../utils/upi.js';
import { metaAdsService } from '../tenants/metaAds.service.js';
import { getCompiledPieceMeta } from './compiledPieceLoader.js';
import { ensureEngineTablesOnce, universalIntegrations } from './universalIntegrations.js';

export interface AppLiveDashboardPayload {
  appKey: string;
  displayName: string;
  category: string;
  logoUrl?: string | null;
  status: 'ACTIVE' | 'NEEDS_ATTENTION' | 'DISCONNECTED';
  statusSummary: string;
  syncedAt: string;
  kpis: Array<{
    label: string;
    value: string;
    subtext?: string;
    tone?: 'default' | 'success' | 'warning';
  }>;
  sections: Array<{
    id: string;
    title: string;
    emptyText: string;
    items: Array<{
      id: string;
      title: string;
      subtitle?: string;
      statusBadge?: string;
      statusTone?: 'success' | 'warning' | 'muted';
      metrics?: Array<{ label: string; value: string }>;
      toggleAction?: {
        actionKey: string;
        targetId: string;
        currentState: 'ACTIVE' | 'PAUSED';
      };
    }>;
  }>;
  recentExecutions: Array<{
    id: string;
    title: string;
    status: string;
    timestamp: string;
    detail?: string;
  }>;
  quickPrompts: Array<{
    label: string;
    prompt: string;
  }>;
}

function summarizePayload(payload: unknown): string | undefined {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return undefined;
  }
  const entries = Object.entries(payload as Record<string, unknown>)
    .filter(([k, v]) => v !== null && v !== undefined && v !== '' && !/secret|token|password/i.test(k))
    .slice(0, 3)
    .map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : String(v)}`);
  return entries.length > 0 ? entries.join(' · ').slice(0, 140) : undefined;
}

function extractArrayItems(raw: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(raw)) {
    return raw.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'));
  }
  if (raw && typeof raw === 'object') {
    const rec = raw as Record<string, unknown>;
    for (const key of ['data', 'items', 'records', 'rows', 'orders', 'results', 'media', 'forms', 'pages']) {
      if (Array.isArray(rec[key])) {
        return (rec[key] as unknown[]).filter(
          (x): x is Record<string, unknown> => Boolean(x && typeof x === 'object')
        );
      }
    }
  }
  return [];
}

function formatBudgetMinorToInr(minorStr?: string | null): string {
  const num = Number(minorStr);
  if (!Number.isFinite(num) || num <= 0) {
    return '₹0/day';
  }
  return `₹${Math.round(num / 100)}/day`;
}

export class AppLiveDashboardService {
  async getAppLiveDashboard(tenantId: string, rawAppKey: string): Promise<AppLiveDashboardPayload> {
    await ensureEngineTablesOnce();
    const catalog = await universalIntegrations.listTenantCatalog(tenantId);
    const reqNorm = rawAppKey.trim().toLowerCase();
    const reqCanonical = reqNorm.replace(/-/g, '_');

    const catalogEntry = catalog.find(
      (c) =>
        c.appKey.toLowerCase() === reqNorm ||
        c.appKey.toLowerCase().replace(/-/g, '_') === reqCanonical
    );
    if (!catalogEntry) {
      throw AppError.notFound(`Integration "${rawAppKey}" not found`, 'UNKNOWN_INTEGRATION');
    }

    const appVariants = Array.from(
      new Set([
        catalogEntry.appKey,
        catalogEntry.appKey.toLowerCase(),
        reqCanonical,
        reqCanonical.replace(/_/g, '-')
      ])
    );

    const [pendingRows, automationRows] = await Promise.all([
      prisma.pendingAgentAction.findMany({
        where: {
          tenantId,
          appKey: { in: appVariants }
        },
        orderBy: { createdAt: 'desc' },
        take: 15
      }),
      prisma.automationRule.findMany({
        where: {
          tenantId,
          OR: [
            { triggerAppKey: { in: appVariants } },
            { actionAppKey: { in: appVariants } }
          ]
        },
        orderBy: { updatedAt: 'desc' },
        take: 10
      })
    ]);

    const recentExecutions: AppLiveDashboardPayload['recentExecutions'] = pendingRows.map((row) => ({
      id: row.id,
      title: row.actionKey.replace(/[_-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()),
      status: row.status,
      timestamp: (row.resolvedAt ?? row.createdAt).toISOString(),
      detail: summarizePayload(row.payloadJson)
    }));

    const syncedAt = new Date().toISOString();

    if (!catalogEntry.connected) {
      return {
        appKey: catalogEntry.appKey,
        displayName: catalogEntry.displayName,
        category: catalogEntry.category,
        logoUrl: catalogEntry.logoUrl ?? null,
        status: 'DISCONNECTED',
        statusSummary: `${catalogEntry.displayName} is disconnected. Connect it to view live activity.`,
        syncedAt,
        kpis: [
          { label: 'Status', value: 'Offline', tone: 'warning' },
          { label: 'Available Actions', value: String(catalogEntry.actions.length) }
        ],
        sections: [
          {
            id: 'rules',
            title: '24/7 Automations',
            emptyText: `Connect ${catalogEntry.displayName} to enable automated workflows.`,
            items: []
          }
        ],
        recentExecutions,
        quickPrompts: [
          {
            label: `Connect ${catalogEntry.displayName}`,
            prompt: `Connect my ${catalogEntry.displayName} account`
          }
        ]
      };
    }

    const baseStatus: AppLiveDashboardPayload['status'] =
      catalogEntry.skillEnabled === false ? 'NEEDS_ATTENTION' : 'ACTIVE';

    // Meta Ads Live Campaign & Ad Insights dashboard
    if (reqCanonical === 'meta_ads') {
      const [campaignResult, metaLeadsCount, activeMetaLeads] = await Promise.all([
        metaAdsService.listCampaigns(tenantId).catch((err) => {
          logger.warn({ err, tenantId }, 'Failed fetching Meta Ad campaigns for live dashboard');
          return { connected: true, adAccountId: null, campaigns: [] };
        }),
        prisma.lead.count({
          where: {
            tenantId,
            source: { code: { in: ['META_ADS', 'meta_ads', 'FACEBOOK_LEADS', 'facebook_leads'] } }
          }
        }),
        prisma.lead.count({
          where: {
            tenantId,
            status: 'HOT',
            source: { code: { in: ['META_ADS', 'meta_ads', 'FACEBOOK_LEADS', 'facebook_leads'] } }
          }
        })
      ]);

      const campaigns = campaignResult.campaigns;
      const activeCampaigns = campaigns.filter((c) => c.status === 'ACTIVE');
      const totalDailyBudgetInr = activeCampaigns.reduce((sum, c) => {
        const val = Number(c.dailyBudgetMinor);
        return sum + (Number.isFinite(val) ? val / 100 : 0);
      }, 0);

      let todaySpendText = '₹0';
      let todayClicksText = '0';
      if (campaignResult.adAccountId) {
        const creds = await universalIntegrations.getValidCredentials(tenantId, 'meta_ads');
        if (creds?.accessToken) {
          try {
            const insRes = await fetch(
              `https://graph.facebook.com/v21.0/${encodeURIComponent(campaignResult.adAccountId)}/insights?fields=spend,impressions,clicks&date_preset=today&access_token=${encodeURIComponent(creds.accessToken)}`,
              { method: 'GET', signal: AbortSignal.timeout(5000) }
            );
            if (insRes.ok) {
              const insJson = (await insRes.json()) as {
                data?: Array<{ spend?: string; clicks?: string; impressions?: string }>;
              };
              const first = insJson.data?.[0];
              if (first?.spend) {
                todaySpendText = `₹${Math.round(Number(first.spend) || 0)}`;
              }
              if (first?.clicks) {
                todayClicksText = String(first.clicks);
              }
            }
          } catch {
            // Optional insights timeout should never block campaign listing
          }
        }
      }

      const statusSummary =
        campaigns.length > 0
          ? `${activeCampaigns.length} Live · ${campaigns.length} Total Campaigns · ₹${Math.round(totalDailyBudgetInr)}/day active budget`
          : 'Connected · Ready to launch your first Meta Ad campaign';

      return {
        appKey: catalogEntry.appKey,
        displayName: catalogEntry.displayName,
        category: catalogEntry.category,
        logoUrl: catalogEntry.logoUrl ?? null,
        status: baseStatus,
        statusSummary,
        syncedAt,
        kpis: [
          {
            label: 'Live Campaigns',
            value: String(activeCampaigns.length),
            subtext: `${campaigns.length} total`,
            tone: activeCampaigns.length > 0 ? 'success' : 'default'
          },
          {
            label: 'Today Spend',
            value: todaySpendText,
            subtext: `${todayClicksText} clicks`,
            tone: 'default'
          },
          {
            label: 'Active Budget',
            value: `₹${Math.round(totalDailyBudgetInr)}/d`,
            subtext: campaignResult.adAccountId ?? 'Ad Account',
            tone: 'default'
          },
          {
            label: 'Meta Leads',
            value: String(metaLeadsCount),
            subtext: `${activeMetaLeads} hot`,
            tone: metaLeadsCount > 0 ? 'success' : 'default'
          }
        ],
        sections: [
          {
            id: 'campaigns',
            title: 'Meta Ad Campaigns',
            emptyText: 'No Meta Ad campaigns found yet. Tap "Launch New Meta Ad" or Ask AI below.',
            items: campaigns.map((c) => {
              const state: 'ACTIVE' | 'PAUSED' = c.status === 'ACTIVE' ? 'ACTIVE' : 'PAUSED';
              return {
                id: c.id,
                title: c.name,
                subtitle: `${c.objective ? c.objective.replace(/^OUTCOME_/, '') : 'CAMPAIGN'} · ${formatBudgetMinorToInr(c.dailyBudgetMinor)}`,
                statusBadge: c.effectiveStatus ?? state,
                statusTone: state === 'ACTIVE' ? 'success' : 'warning',
                metrics: [
                  { label: 'Budget', value: formatBudgetMinorToInr(c.dailyBudgetMinor) },
                  { label: 'ID', value: `...${c.id.slice(-6)}` }
                ],
                toggleAction: {
                  actionKey: 'toggle_campaign_status',
                  targetId: c.id,
                  currentState: state
                }
              };
            })
          }
        ],
        recentExecutions,
        quickPrompts: [
          { label: 'Launch New Meta Ad', prompt: 'Create and launch a new Meta Ad campaign' },
          { label: 'Check Ad Performance', prompt: 'Show performance and budget summary of my Meta Ads' },
          { label: 'Lead Follow-Up Automation', prompt: 'When a new Meta Lead arrives, auto-reply on WhatsApp' }
        ]
      };
    }

    // WhatsApp Business Live Conversations & Automations dashboard
    if (reqCanonical === 'whatsapp') {
      const [conversations, activeChatsCount, messagesTodayCount, duesSentCount] = await Promise.all([
        prisma.conversation.findMany({
          where: { tenantId },
          orderBy: { updatedAt: 'desc' },
          take: 10,
          include: {
            lead: {
              select: { contactName: true, contactPhone: true, status: true }
            }
          }
        }),
        prisma.conversation.count({
          where: { tenantId, unreadCount: { gt: 0 } }
        }),
        prisma.message.count({
          where: {
            conversation: { tenantId },
            createdAt: { gte: new Date(Date.now() - 24 * 60 * 60 * 1000) }
          }
        }),
        prisma.recoveryLog.count({
          where: { tenantId, channel: 'WHATSAPP' }
        })
      ]);

      return {
        appKey: catalogEntry.appKey,
        displayName: catalogEntry.displayName,
        category: catalogEntry.category,
        logoUrl: catalogEntry.logoUrl ?? null,
        status: baseStatus,
        statusSummary: `${conversations.length} Active Threads · ${messagesTodayCount} msgs in 24h`,
        syncedAt,
        kpis: [
          {
            label: '24h Messages',
            value: String(messagesTodayCount),
            tone: messagesTodayCount > 0 ? 'success' : 'default'
          },
          {
            label: 'Unread Threads',
            value: String(activeChatsCount),
            tone: activeChatsCount > 0 ? 'warning' : 'success'
          },
          {
            label: 'Dues Reminders',
            value: String(duesSentCount)
          },
          {
            label: '24/7 Rules',
            value: String(automationRows.filter((r) => r.isActive).length)
          }
        ],
        sections: [
          {
            id: 'threads',
            title: 'Recent WhatsApp Threads',
            emptyText: 'No recent WhatsApp customer threads yet.',
            items: conversations.map((c) => ({
              id: c.id,
              title: c.lead.contactName,
              subtitle: c.lastMessagePreview ?? c.lead.contactPhone,
              statusBadge: c.unreadCount > 0 ? `${c.unreadCount} unread` : c.lead.status,
              statusTone: c.unreadCount > 0 ? 'warning' : 'success'
            }))
          },
          {
            id: 'automations',
            title: 'WhatsApp 24/7 Automations',
            emptyText: 'No automated WhatsApp workflows active yet.',
            items: automationRows.map((rule) => ({
              id: rule.id,
              title: rule.name,
              subtitle: `${rule.triggerAppKey}.${rule.triggerKey} → ${rule.actionAppKey}.${rule.actionKey}`,
              statusBadge: rule.isActive ? `Active (${rule.runCount} runs)` : 'Paused',
              statusTone: rule.isActive ? 'success' : 'muted'
            }))
          }
        ],
        recentExecutions,
        quickPrompts: [
          { label: 'Send Customer Broadcast', prompt: 'Send a WhatsApp update to recent leads' },
          { label: 'Check Unread Replies', prompt: 'Summarize unread WhatsApp customer chats' },
          { label: 'Auto-Reply Rule', prompt: 'Set up an automatic WhatsApp follow-up rule' }
        ]
      };
    }

    // Universal compiled-piece live dashboard for ALL remaining 775+ apps
    const compiledMeta = getCompiledPieceMeta(catalogEntry.appKey);
    const liveItems: AppLiveDashboardPayload['sections'][number]['items'] = [];

    // Probe a safe zero-required-prop read action if available (e.g. list_managed_pages, list_orders)
    if (compiledMeta) {
      const safeReadAction = compiledMeta.actions.find((a) => {
        if (!/^(list|get|fetch)[_-]/i.test(a.key)) {
          return false;
        }
        const requiredProps = Object.values(a.props).filter(
          (p) => p && p.required && p.type !== 'MARKDOWN'
        );
        return requiredProps.length === 0;
      });

      if (safeReadAction) {
        try {
          const probeRes = await Promise.race([
            universalIntegrations.executeAction(tenantId, catalogEntry.appKey, safeReadAction.key, {}),
            new Promise<null>((resolve) => setTimeout(() => resolve(null), 5000))
          ]);
          const rows = extractArrayItems(probeRes).slice(0, 12);
          for (let i = 0; i < rows.length; i += 1) {
            const row = rows[i]!;
            const id = String(row['id'] ?? row['key'] ?? row['uuid'] ?? i);
            const title = String(
              row['name'] ?? row['title'] ?? row['subject'] ?? row['email'] ?? row['caption'] ?? `Item #${i + 1}`
            ).slice(0, 90);
            const subtitle = summarizePayload(row);
            const statusVal =
              typeof row['status'] === 'string'
                ? row['status']
                : typeof row['media_type'] === 'string'
                  ? row['media_type']
                  : undefined;
            liveItems.push({
              id,
              title,
              ...(subtitle ? { subtitle } : {}),
              ...(statusVal ? { statusBadge: statusVal, statusTone: 'muted' } : {})
            });
          }
        } catch (err) {
          logger.debug(
            { err, appKey: catalogEntry.appKey, actionKey: safeReadAction.key },
            'Optional universal live probe skipped'
          );
        }
      }
    }

    const totalRuns = automationRows.reduce((sum, r) => sum + r.runCount, 0);
    const activeRules = automationRows.filter((r) => r.isActive).length;
    const statusSummary =
      liveItems.length > 0
        ? `Synced ${liveItems.length} live items · ${recentExecutions.length} bot actions`
        : recentExecutions.length > 0 || activeRules > 0
          ? `${recentExecutions.length} recent actions · ${activeRules} active automations`
          : `Connected as ${catalogEntry.accountLabel ?? catalogEntry.displayName}`;

    const sections: AppLiveDashboardPayload['sections'] = [
      ...(liveItems.length > 0
        ? [
            {
              id: 'live_items',
              title: `Live ${catalogEntry.displayName} Data`,
              emptyText: `No live items returned from ${catalogEntry.displayName}.`,
              items: liveItems
            }
          ]
        : []),
      {
        id: 'automations',
        title: '24/7 Trigger & Action Workflows',
        emptyText: `No 24/7 workflows set up for ${catalogEntry.displayName} yet. Ask AI below to automate tasks.`,
        items: automationRows.map((rule) => ({
          id: rule.id,
          title: rule.name,
          subtitle: `${rule.triggerAppKey}.${rule.triggerKey} → ${rule.actionAppKey}.${rule.actionKey}`,
          statusBadge: rule.isActive ? `Active (${rule.runCount} runs)` : 'Paused',
          statusTone: rule.isActive ? 'success' : 'muted'
        }))
      }
    ];

    // Special hint metric for billing/payments if UPI / Razorpay / Stripe
    const kpis: AppLiveDashboardPayload['kpis'] = [
      {
        label: 'Connection',
        value: baseStatus === 'ACTIVE' ? 'Active' : 'Paused',
        subtext: catalogEntry.accountLabel ?? undefined,
        tone: baseStatus === 'ACTIVE' ? 'success' : 'warning'
      },
      {
        label: 'Actions Run',
        value: String(recentExecutions.length),
        subtext: `${pendingRows.filter((p) => p.status === 'PENDING').length} pending`
      },
      {
        label: '24/7 Rules',
        value: String(activeRules),
        subtext: `${totalRuns} total runs`
      },
      {
        label: 'Capabilities',
        value: String(catalogEntry.actions.length),
        subtext: `${catalogEntry.triggers?.length ?? 0} triggers`
      }
    ];

    if (/razorpay|stripe|upi/i.test(reqCanonical)) {
      const paidTodayAgg = await prisma.paymentLink.count({
        where: { tenantId, status: 'PAID' }
      });
      kpis[1] = {
        label: 'Paid Links',
        value: String(paidTodayAgg),
        tone: paidTodayAgg > 0 ? 'success' : 'default'
      };
      const dueAgg = await prisma.invoice.aggregate({
        where: { tenantId, status: { in: ['SENT', 'PARTIALLY_PAID', 'OVERDUE'] } },
        _sum: { totalPaise: true }
      });
      kpis[2] = {
        label: 'Pending Dues',
        value: formatPaiseToInr(dueAgg?._sum?.totalPaise ?? 0n),
        tone: 'default'
      };
    }

    return {
      appKey: catalogEntry.appKey,
      displayName: catalogEntry.displayName,
      category: catalogEntry.category,
      logoUrl: catalogEntry.logoUrl ?? null,
      status: baseStatus,
      statusSummary,
      syncedAt,
      kpis,
      sections,
      recentExecutions,
      quickPrompts: [
        {
          label: `Run ${catalogEntry.displayName} Action`,
          prompt: `Run an action using ${catalogEntry.displayName}`
        },
        {
          label: `Fetch Latest Data`,
          prompt: `Check and summarize latest data from ${catalogEntry.displayName}`
        },
        {
          label: `Automate ${catalogEntry.displayName}`,
          prompt: `Create a 24/7 automation with ${catalogEntry.displayName}`
        }
      ]
    };
  }
}

export const appLiveDashboardService = new AppLiveDashboardService();
