import { logger } from '../../config/logger.js';
import { prisma } from '../../config/prisma.js';
import { AppError } from '../../utils/appError.js';
import { formatPaiseToInr } from '../../utils/upi.js';
import { metaAdsService } from '../tenants/metaAds.service.js';
import { getCompiledPieceMeta } from './compiledPieceLoader.js';
import { ensureEngineTablesOnce, universalIntegrations } from './universalIntegrations.js';

export interface AppLiveDashboardItem {
  id: string;
  title: string;
  subtitle?: string;
  statusBadge?: string;
  statusTone?: 'success' | 'warning' | 'muted';
  createdByJeenu?: boolean;
  metrics?: Array<{ label: string; value: string }>;
  toggleAction?: {
    actionKey: string;
    targetId: string;
    currentState: 'ACTIVE' | 'PAUSED';
  };
}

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
    items: AppLiveDashboardItem[];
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

const MONETARY_FIELD_REGEX = /(balance|amount|budget|spend|revenue|credits|wallet|total|price|due)/i;

function currencySymbolFor(currency?: string | null): string {
  const code = (currency ?? 'INR').toUpperCase();
  if (code === 'INR') return '₹';
  if (code === 'USD') return '$';
  if (code === 'EUR') return '€';
  if (code === 'GBP') return '£';
  return `${code} `;
}

function formatMoneyMajor(amount: number, currency?: string | null): string {
  const sym = currencySymbolFor(currency);
  if (!Number.isFinite(amount)) {
    return `${sym}0`;
  }
  const rounded = Math.round(amount);
  return `${sym}${rounded.toLocaleString('en-IN')}`;
}

function formatMoneyMinor(minorStr: string | number | null | undefined, currency?: string | null): string {
  const sym = currencySymbolFor(currency);
  const num = Number(minorStr);
  if (!Number.isFinite(num) || num <= 0) {
    return `${sym}0`;
  }
  const major = Math.round(num / 100);
  return `${sym}${major.toLocaleString('en-IN')}`;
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

function extractMonetaryMetrics(
  source: unknown,
  currency?: string | null,
  maxItems = 3
): Array<{ label: string; value: string; numericValue: number }> {
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    return [];
  }

  const found: Array<{ label: string; value: string; numericValue: number }> = [];
  const seenLabels = new Set<string>();

  const scan = (obj: Record<string, unknown>, depth: number): void => {
    if (depth > 2 || found.length >= maxItems) return;
    for (const [key, val] of Object.entries(obj)) {
      if (found.length >= maxItems) break;
      if (val === null || val === undefined) continue;

      if (typeof val === 'number' || (typeof val === 'string' && /^-?\d+(\.\d+)?$/.test(val.trim()))) {
        if (MONETARY_FIELD_REGEX.test(key) && !/id$|count$|limit$/i.test(key)) {
          const num = Number(val);
          if (!Number.isFinite(num)) continue;
          const label = key
            .replace(/[_-]+/g, ' ')
            .replace(/([a-z])([A-Z])/g, '$1 $2')
            .replace(/\b\w/g, (c) => c.toUpperCase())
            .trim();
          if (seenLabels.has(label.toLowerCase())) continue;
          seenLabels.add(label.toLowerCase());

          const isCredits = /credits/i.test(key);
          const isMinor = /(paise|cents|minor)/i.test(key);
          const majorVal = isMinor ? num / 100 : num;
          const formatted = isCredits
            ? majorVal.toLocaleString('en-IN')
            : formatMoneyMajor(majorVal, currency);

          found.push({ label, value: formatted, numericValue: majorVal });
        }
      } else if (typeof val === 'object' && !Array.isArray(val)) {
        scan(val as Record<string, unknown>, depth + 1);
      }
    }
  };

  scan(source as Record<string, unknown>, 0);
  return found;
}

function collectJeenuProvenance(
  executedRows: Array<{ id: string; payloadJson: unknown; resultJson: unknown }>,
  automationRows: Array<{ id: string; name: string }>
): { ids: Set<string>; names: Set<string> } {
  const ids = new Set<string>();
  const names = new Set<string>();

  for (const rule of automationRows) {
    ids.add(rule.id.toLowerCase());
    if (rule.name.trim()) {
      names.add(rule.name.trim().toLowerCase());
    }
  }

  const walk = (node: unknown, depth: number): void => {
    if (depth > 4 || !node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const el of node.slice(0, 20)) walk(el, depth + 1);
      return;
    }
    const rec = node as Record<string, unknown>;
    for (const idKey of [
      'id',
      'campaignId',
      'campaign_id',
      'adSetId',
      'adset_id',
      'adId',
      'ad_id',
      'spreadsheetId',
      'spreadsheet_id',
      'sheetId',
      'messageId',
      'message_id',
      'orderId',
      'recordId',
      'threadId'
    ]) {
      const val = rec[idKey];
      if (typeof val === 'string' && val.trim().length >= 3) {
        ids.add(val.trim().toLowerCase());
      }
    }
    for (const nameKey of ['name', 'title', 'campaignName', 'campaign_name', 'subject', 'label']) {
      const val = rec[nameKey];
      if (typeof val === 'string' && val.trim().length >= 3) {
        names.add(val.trim().toLowerCase());
      }
    }
    for (const nestedKey of ['data', 'draft', 'result', 'campaign', 'output']) {
      if (rec[nestedKey]) walk(rec[nestedKey], depth + 1);
    }
  };

  for (const row of executedRows) {
    walk(row.payloadJson, 0);
    walk(row.resultJson, 0);
  }

  return { ids, names };
}

function isCreatedByJeenu(
  provenance: { ids: Set<string>; names: Set<string> },
  id?: string | null,
  name?: string | null
): boolean {
  if (id && provenance.ids.has(id.trim().toLowerCase())) {
    return true;
  }
  const cleanName = (name ?? '').trim().toLowerCase();
  if (!cleanName) return false;
  if (provenance.names.has(cleanName)) return true;
  for (const known of provenance.names) {
    if (known.length >= 8 && (cleanName.includes(known) || known.includes(cleanName))) {
      return true;
    }
  }
  return false;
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

    const [pendingRows, executedRows, automationRows] = await Promise.all([
      prisma.pendingAgentAction.findMany({
        where: {
          tenantId,
          appKey: { in: appVariants }
        },
        orderBy: { createdAt: 'desc' },
        take: 15
      }),
      prisma.pendingAgentAction.findMany({
        where: {
          tenantId,
          appKey: { in: appVariants },
          status: 'EXECUTED'
        },
        orderBy: { resolvedAt: 'desc' },
        take: 50,
        select: { id: true, payloadJson: true, resultJson: true }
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
        take: 15
      })
    ]);

    const jeenuProvenance = collectJeenuProvenance(executedRows, automationRows);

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

    // Meta Ads Live Campaign, Ad Sets Budget & Ad Account Insights dashboard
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

      let accountCurrency = 'INR';
      let accountBalanceMajor = 0;
      let accountSpentMajor = 0;
      let todaySpendMajor = 0;
      let todayClicks = 0;
      let todayReach = 0;

      interface MetaAdSetNode {
        id: string;
        campaign_id?: string;
        daily_budget?: string;
        lifetime_budget?: string;
        status?: string;
      }
      const adSetsByCampaign = new Map<string, MetaAdSetNode[]>();
      const campaignSpendByCampaign = new Map<string, { spend: number; clicks: number; reach: number }>();

      if (campaignResult.adAccountId) {
        const creds = await universalIntegrations.getValidCredentials(tenantId, 'meta_ads');
        if (creds?.accessToken) {
          const tokenParam = `access_token=${encodeURIComponent(creds.accessToken)}`;
          const acctIdEnc = encodeURIComponent(campaignResult.adAccountId);

          const [acctRes, adSetsRes, todayInsRes, campInsRes] = await Promise.allSettled([
            fetch(
              `https://graph.facebook.com/v21.0/${acctIdEnc}?fields=balance,amount_spent,spend_cap,currency,name&${tokenParam}`,
              { method: 'GET', signal: AbortSignal.timeout(5000) }
            ),
            fetch(
              `https://graph.facebook.com/v21.0/${acctIdEnc}/adsets?fields=id,name,campaign_id,daily_budget,lifetime_budget,status&limit=100&${tokenParam}`,
              { method: 'GET', signal: AbortSignal.timeout(5000) }
            ),
            fetch(
              `https://graph.facebook.com/v21.0/${acctIdEnc}/insights?fields=spend,reach,impressions,clicks&date_preset=today&${tokenParam}`,
              { method: 'GET', signal: AbortSignal.timeout(5000) }
            ),
            fetch(
              `https://graph.facebook.com/v21.0/${acctIdEnc}/insights?level=campaign&fields=campaign_id,spend,reach,clicks&date_preset=maximum&limit=50&${tokenParam}`,
              { method: 'GET', signal: AbortSignal.timeout(5000) }
            )
          ]);

          if (acctRes.status === 'fulfilled' && acctRes.value.ok) {
            const acctJson = (await acctRes.value.json().catch(() => ({}))) as {
              balance?: string;
              amount_spent?: string;
              currency?: string;
            };
            if (acctJson.currency) accountCurrency = acctJson.currency;
            if (acctJson.balance) {
              accountBalanceMajor = Math.round((Number(acctJson.balance) || 0) / 100);
            }
            if (acctJson.amount_spent) {
              accountSpentMajor = Math.round((Number(acctJson.amount_spent) || 0) / 100);
            }
          }

          if (adSetsRes.status === 'fulfilled' && adSetsRes.value.ok) {
            const adSetsJson = (await adSetsRes.value.json().catch(() => ({}))) as {
              data?: MetaAdSetNode[];
            };
            for (const adSet of adSetsJson.data ?? []) {
              if (!adSet.campaign_id) continue;
              const arr = adSetsByCampaign.get(adSet.campaign_id) ?? [];
              arr.push(adSet);
              adSetsByCampaign.set(adSet.campaign_id, arr);
            }
          }

          if (todayInsRes.status === 'fulfilled' && todayInsRes.value.ok) {
            const insJson = (await todayInsRes.value.json().catch(() => ({}))) as {
              data?: Array<{ spend?: string; clicks?: string; reach?: string }>;
            };
            const first = insJson.data?.[0];
            if (first?.spend) todaySpendMajor = Number(first.spend) || 0;
            if (first?.clicks) todayClicks = Number(first.clicks) || 0;
            if (first?.reach) todayReach = Number(first.reach) || 0;
          }

          if (campInsRes.status === 'fulfilled' && campInsRes.value.ok) {
            const cInsJson = (await campInsRes.value.json().catch(() => ({}))) as {
              data?: Array<{ campaign_id?: string; spend?: string; clicks?: string; reach?: string }>;
            };
            for (const row of cInsJson.data ?? []) {
              if (!row.campaign_id) continue;
              campaignSpendByCampaign.set(row.campaign_id, {
                spend: Number(row.spend) || 0,
                clicks: Number(row.clicks) || 0,
                reach: Number(row.reach) || 0
              });
            }
          }
        }
      }

      const resolveCampaignBudget = (c: (typeof campaigns)[number]): {
        dailyInr: number;
        lifetimeInr: number;
        label: string;
        sourceLabel: string;
      } => {
        const campDaily = (Number(c.dailyBudgetMinor) || 0) / 100;
        const campLife = (Number(c.lifetimeBudgetMinor) || 0) / 100;
        if (campDaily > 0) {
          return {
            dailyInr: campDaily,
            lifetimeInr: campLife,
            label: `${formatMoneyMajor(campDaily, accountCurrency)}/day`,
            sourceLabel: 'Campaign daily'
          };
        }

        const sets = adSetsByCampaign.get(c.id) ?? [];
        const preferredSets =
          c.status === 'ACTIVE' && sets.some((s) => s.status === 'ACTIVE')
            ? sets.filter((s) => s.status === 'ACTIVE')
            : sets;

        const adSetDaily = preferredSets.reduce(
          (sum, s) => sum + (Number(s.daily_budget) || 0) / 100,
          0
        );
        if (adSetDaily > 0) {
          return {
            dailyInr: adSetDaily,
            lifetimeInr: 0,
            label: `${formatMoneyMajor(adSetDaily, accountCurrency)}/day`,
            sourceLabel: `${preferredSets.length} ad set${preferredSets.length === 1 ? '' : 's'}`
          };
        }

        const adSetLife = preferredSets.reduce(
          (sum, s) => sum + (Number(s.lifetime_budget) || 0) / 100,
          0
        );
        if (campLife > 0 || adSetLife > 0) {
          const totalLife = campLife > 0 ? campLife : adSetLife;
          return {
            dailyInr: 0,
            lifetimeInr: totalLife,
            label: `${formatMoneyMajor(totalLife, accountCurrency)} lifetime`,
            sourceLabel: 'Lifetime budget'
          };
        }

        return {
          dailyInr: 0,
          lifetimeInr: 0,
          label: 'Budget not set',
          sourceLabel: 'No budget'
        };
      };

      const totalActiveDailyBudget = activeCampaigns.reduce(
        (sum, c) => sum + resolveCampaignBudget(c).dailyInr,
        0
      );

      const statusSummary =
        campaigns.length > 0
          ? `${activeCampaigns.length} Live · ${campaigns.length} Campaigns · ${formatMoneyMajor(totalActiveDailyBudget, accountCurrency)}/day active`
          : 'Connected · Ready to launch your first Meta Ad campaign';

      const sym = currencySymbolFor(accountCurrency);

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
            label: 'Active Daily Budget',
            value: `${formatMoneyMajor(totalActiveDailyBudget, accountCurrency)}/d`,
            subtext: `${activeCampaigns.length} live of ${campaigns.length} total`,
            tone: totalActiveDailyBudget > 0 ? 'success' : 'default'
          },
          {
            label: 'Total Spend',
            value:
              accountSpentMajor > 0
                ? formatMoneyMajor(accountSpentMajor, accountCurrency)
                : formatMoneyMajor(todaySpendMajor, accountCurrency),
            subtext:
              accountBalanceMajor > 0
                ? `Bal: ${sym}${accountBalanceMajor.toLocaleString('en-IN')}`
                : `Today: ${formatMoneyMajor(todaySpendMajor, accountCurrency)}`,
            tone: 'default'
          },
          {
            label: 'Live Campaigns',
            value: String(activeCampaigns.length),
            subtext: campaignResult.adAccountId ?? 'Meta Ad Account',
            tone: activeCampaigns.length > 0 ? 'success' : 'default'
          },
          {
            label: 'Reach / Clicks',
            value: todayReach > 0 ? todayReach.toLocaleString('en-IN') : String(todayClicks),
            subtext: `${todayClicks} clicks · ${metaLeadsCount} leads (${activeMetaLeads} hot)`,
            tone: todayReach > 0 || metaLeadsCount > 0 ? 'success' : 'default'
          }
        ],
        sections: [
          {
            id: 'campaigns',
            title: 'Meta Ad Campaigns',
            emptyText: 'No Meta Ad campaigns found yet. Tap "Launch New Meta Ad" or Ask AI below.',
            items: campaigns.map((c) => {
              const state: 'ACTIVE' | 'PAUSED' = c.status === 'ACTIVE' ? 'ACTIVE' : 'PAUSED';
              const budgetInfo = resolveCampaignBudget(c);
              const campInsights = campaignSpendByCampaign.get(c.id);
              const objLabel = c.objective ? c.objective.replace(/^OUTCOME_/, '') : 'CAMPAIGN';
              const spentLabel = campInsights
                ? formatMoneyMajor(campInsights.spend, accountCurrency)
                : `${sym}0`;

              const metrics: Array<{ label: string; value: string }> = [
                { label: 'Budget', value: budgetInfo.label },
                { label: 'Spent', value: spentLabel }
              ];
              if (campInsights && (campInsights.clicks > 0 || campInsights.reach > 0)) {
                metrics.push({
                  label: 'Clicks / Reach',
                  value: `${campInsights.clicks} / ${campInsights.reach.toLocaleString('en-IN')}`
                });
              } else {
                metrics.push({ label: 'ID', value: `...${c.id.slice(-6)}` });
              }

              return {
                id: c.id,
                title: c.name,
                subtitle: `${objLabel} · ${budgetInfo.label}`,
                statusBadge: c.effectiveStatus ?? state,
                statusTone: state === 'ACTIVE' ? 'success' : 'warning',
                createdByJeenu: isCreatedByJeenu(jeenuProvenance, c.id, c.name),
                metrics,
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
              statusTone: c.unreadCount > 0 ? 'warning' : 'success',
              createdByJeenu: isCreatedByJeenu(jeenuProvenance, c.id, c.lead.contactName)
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
              statusTone: rule.isActive ? 'success' : 'muted',
              createdByJeenu: true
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
    const liveItems: AppLiveDashboardItem[] = [];
    let extractedKpiMonetary: Array<{ label: string; value: string }> = [];

    // Probe a safe zero-required-prop read action if available (e.g. list_managed_pages, list_orders, get_balance)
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
          const topMonetary = extractMonetaryMetrics(probeRes, 'INR', 2);
          if (topMonetary.length > 0) {
            extractedKpiMonetary = topMonetary.map((m) => ({ label: m.label, value: m.value }));
          }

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
            const rowCurrency = typeof row['currency'] === 'string' ? row['currency'] : 'INR';
            const rowMonetary = extractMonetaryMetrics(row, rowCurrency, 2).map((m) => ({
              label: m.label,
              value: m.value
            }));

            liveItems.push({
              id,
              title,
              createdByJeenu: isCreatedByJeenu(jeenuProvenance, id, title),
              ...(subtitle ? { subtitle } : {}),
              ...(statusVal ? { statusBadge: statusVal, statusTone: 'muted' } : {}),
              ...(rowMonetary.length > 0 ? { metrics: rowMonetary } : {})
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

    // Fallback monetary inspection from latest executed action logs
    if (extractedKpiMonetary.length === 0) {
      for (const ex of executedRows) {
        const fromExec = [
          ...extractMonetaryMetrics(ex.resultJson, 'INR', 2),
          ...extractMonetaryMetrics(ex.payloadJson, 'INR', 2)
        ];
        if (fromExec.length > 0) {
          extractedKpiMonetary = fromExec.slice(0, 2).map((m) => ({ label: m.label, value: m.value }));
          break;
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
          statusTone: rule.isActive ? 'success' : 'muted',
          createdByJeenu: true
        }))
      }
    ];

    const kpis: AppLiveDashboardPayload['kpis'] = [
      {
        label: 'Connection',
        value: baseStatus === 'ACTIVE' ? 'Active' : 'Paused',
        subtext: catalogEntry.accountLabel ?? undefined,
        tone: baseStatus === 'ACTIVE' ? 'success' : 'warning'
      },
      extractedKpiMonetary[0]
        ? {
            label: extractedKpiMonetary[0].label,
            value: extractedKpiMonetary[0].value,
            tone: 'success'
          }
        : {
            label: 'Actions Run',
            value: String(recentExecutions.length),
            subtext: `${pendingRows.filter((p) => p.status === 'PENDING').length} pending`
          },
      extractedKpiMonetary[1]
        ? {
            label: extractedKpiMonetary[1].label,
            value: extractedKpiMonetary[1].value,
            tone: 'default'
          }
        : {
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
