import { OAuthProvider } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../../../config/prisma.js';
import { whatsappService } from '../../whatsapp/whatsapp.service.js';
import { metaAdsService } from '../../tenants/metaAds.service.js';
import type { EnginePieceDefinition } from './types.js';

async function fetchMetaJson<T>(
  pathUrl: string,
  accessToken: string,
  options?: { method?: 'GET' | 'POST'; body?: Record<string, string> }
): Promise<T> {
  const url = pathUrl.startsWith('http')
    ? pathUrl
    : `https://graph.facebook.com/v21.0${pathUrl}`;
  const res = await fetch(url, {
    method: options?.method ?? 'GET',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      ...(options?.body ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {})
    },
    ...(options?.body ? { body: new URLSearchParams(options.body).toString() } : {}),
    signal: AbortSignal.timeout(12000)
  });

  const raw = await res.text().catch(() => '');
  if (!res.ok) {
    throw new Error(`Meta API HTTP ${res.status}: ${raw.slice(0, 220)}`);
  }
  return raw ? (JSON.parse(raw) as T) : ({} as T);
}

async function resolveMetaProfile(accessToken: string) {
  const [me, accountsRes] = await Promise.all([
    fetchMetaJson<{ id?: string; name?: string }>('/me?fields=id,name', accessToken),
    fetchMetaJson<{ data?: Array<{ id?: string; name?: string }> }>(
      '/me/accounts?fields=id,name&limit=25',
      accessToken
    ).catch(() => ({ data: [] }))
  ]);
  const pages = (accountsRes.data ?? [])
    .filter((p): p is { id: string; name?: string } => Boolean(p.id))
    .map((p) => ({ id: p.id, name: p.name ?? p.id }));
  return {
    externalAccountId: me.id ?? 'meta_user',
    accountLabel: me.name ?? 'Meta Business Account',
    metadata: {
      pageId: pages[0]?.id ?? null,
      pages
    }
  };
}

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
  return `${sym}${Math.round(amount).toLocaleString('en-IN')}`;
}

interface MetaAdSetNode {
  id: string;
  campaign_id?: string;
  daily_budget?: string;
  lifetime_budget?: string;
  status?: string;
}

async function loadEnrichedMetaAdsSnapshot(tenantId: string, accessToken?: string | null) {
  const [campaignResult, metaLeadsCount, hotMetaLeads] = await Promise.all([
    metaAdsService.listCampaigns(tenantId),
    prisma.lead.count({
      where: {
        tenantId,
        source: {
          code: { in: ['meta_ad', 'META_ADS', 'meta_ads', 'FACEBOOK_LEADS', 'facebook_leads'] }
        }
      }
    }),
    prisma.lead.count({
      where: {
        tenantId,
        status: { in: ['HOT', 'QUALIFIED'] },
        source: {
          code: { in: ['meta_ad', 'META_ADS', 'meta_ads', 'FACEBOOK_LEADS', 'facebook_leads'] }
        }
      }
    })
  ]);

  let accountCurrency = 'INR';
  let accountBalanceMajor = 0;
  let accountSpentMajor = 0;
  let todaySpendMajor = 0;
  let todayClicks = 0;
  let todayReach = 0;

  const adSetsByCampaign = new Map<string, MetaAdSetNode[]>();
  const campaignSpendByCampaign = new Map<string, { spend: number; clicks: number; reach: number }>();

  if (campaignResult.adAccountId && accessToken) {
    const tokenParam = `access_token=${encodeURIComponent(accessToken)}`;
    const acctIdEnc = encodeURIComponent(campaignResult.adAccountId);

    const [acctRes, adSetsRes, todayInsRes, campInsRes] = await Promise.allSettled([
      fetch(
        `https://graph.facebook.com/v21.0/${acctIdEnc}?fields=balance,amount_spent,spend_cap,currency,name&${tokenParam}`,
        { method: 'GET', signal: AbortSignal.timeout(3500) }
      ),
      fetch(
        `https://graph.facebook.com/v21.0/${acctIdEnc}/adsets?fields=id,name,campaign_id,daily_budget,lifetime_budget,status&limit=100&${tokenParam}`,
        { method: 'GET', signal: AbortSignal.timeout(3500) }
      ),
      fetch(
        `https://graph.facebook.com/v21.0/${acctIdEnc}/insights?fields=spend,reach,impressions,clicks&date_preset=today&${tokenParam}`,
        { method: 'GET', signal: AbortSignal.timeout(3500) }
      ),
      fetch(
        `https://graph.facebook.com/v21.0/${acctIdEnc}/insights?level=campaign&fields=campaign_id,spend,reach,clicks&date_preset=maximum&limit=50&${tokenParam}`,
        { method: 'GET', signal: AbortSignal.timeout(3500) }
      )
    ]);

    if (acctRes.status === 'fulfilled' && acctRes.value.ok) {
      const acctJson = (await acctRes.value.json().catch(() => ({}))) as {
        balance?: string;
        amount_spent?: string;
        currency?: string;
      };
      if (acctJson.currency) accountCurrency = acctJson.currency;
      if (acctJson.balance) accountBalanceMajor = Math.round((Number(acctJson.balance) || 0) / 100);
      if (acctJson.amount_spent) accountSpentMajor = Math.round((Number(acctJson.amount_spent) || 0) / 100);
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

  const campaigns = campaignResult.campaigns.map((c) => {
    const campDaily = (Number(c.dailyBudgetMinor) || 0) / 100;
    const campLife = (Number(c.lifetimeBudgetMinor) || 0) / 100;
    const sets = adSetsByCampaign.get(c.id) ?? [];
    const preferredSets =
      c.status === 'ACTIVE' && sets.some((s) => s.status === 'ACTIVE')
        ? sets.filter((s) => s.status === 'ACTIVE')
        : sets;

    const adSetDaily = preferredSets.reduce((sum, s) => sum + (Number(s.daily_budget) || 0) / 100, 0);
    const adSetLife = preferredSets.reduce((sum, s) => sum + (Number(s.lifetime_budget) || 0) / 100, 0);

    const resolvedDaily = campDaily > 0 ? campDaily : adSetDaily;
    const resolvedLife = campLife > 0 ? campLife : adSetLife;

    const budgetLabel =
      resolvedDaily > 0
        ? `${formatMoneyMajor(resolvedDaily, accountCurrency)}/day`
        : resolvedLife > 0
          ? `${formatMoneyMajor(resolvedLife, accountCurrency)} lifetime`
          : 'Budget not set';

    const insights = campaignSpendByCampaign.get(c.id);
    const spentMajor = insights?.spend ?? 0;
    const objLabel = c.objective ? c.objective.replace(/^OUTCOME_/, '') : 'CAMPAIGN';
    const state = c.status === 'ACTIVE' ? 'ACTIVE' : 'PAUSED';

    return {
      id: c.id,
      title: c.name,
      name: c.name,
      objective: c.objective,
      subtitle: `${objLabel} · ${budgetLabel}`,
      status: state,
      effective_status: c.effectiveStatus ?? state,
      daily_budget: resolvedDaily,
      lifetime_budget: resolvedLife,
      budget: budgetLabel,
      spend: spentMajor,
      clicks: insights?.clicks ?? 0,
      reach: insights?.reach ?? 0,
      currency: accountCurrency,
      created_time: c.createdTime
    };
  });

  const activeCampaigns = campaigns.filter((c) => c.status === 'ACTIVE');
  const totalActiveDailyBudget = activeCampaigns.reduce((sum, c) => sum + c.daily_budget, 0);

  return {
    adAccountId: campaignResult.adAccountId,
    currency: accountCurrency,
    accountBalanceMajor,
    accountSpentMajor,
    todaySpendMajor,
    todayClicks,
    todayReach,
    metaLeadsCount,
    hotMetaLeads,
    totalActiveDailyBudget,
    liveCampaignsCount: activeCampaigns.length,
    totalCampaignsCount: campaigns.length,
    campaigns
  };
}

export const metaAdsPiece: EnginePieceDefinition = {
  appKey: 'meta_ads',
  displayName: 'Meta Ads',
  description: 'Create, launch, pause, and monitor Facebook & Instagram Ad campaigns.',
  tagline: 'Capture instant ad leads into Jeenu CRM',
  category: 'MARKETING',
  authType: 'OAUTH2',
  authUrl: 'https://www.facebook.com/v21.0/dialog/oauth',
  tokenUrl: 'https://graph.facebook.com/v21.0/oauth/access_token',
  scopes: ['ads_read', 'ads_management', 'business_management'],
  legacyOAuthProvider: OAuthProvider.META_ADS,
  resolveAccountInfo: async (accessToken) => {
    const me = await resolveMetaProfile(accessToken);
    try {
      const adRes = await fetchMetaJson<{
        data?: Array<{ id: string; name?: string; currency?: string; account_status?: number }>;
      }>('/me/adaccounts?fields=id,name,account_status,currency', accessToken);
      const primary =
        adRes.data?.find((item) => item.account_status === 1) ?? adRes.data?.[0];
      if (primary?.id) {
        return {
          externalAccountId: primary.id,
          accountLabel: primary.name ?? me.accountLabel,
          metadata: {
            adAccountId: primary.id,
            adAccountName: primary.name ?? null,
            currency: primary.currency ?? 'INR',
            metaUserName: me.accountLabel
          }
        };
      }
    } catch {
      return me;
    }
    return me;
  },
  actions: [
    {
      key: 'create_campaign',
      name: 'Create Meta Ad Campaign',
      description: 'Create a Meta Ads campaign, ad set, and ad copy in Meta Ads Manager.',
      requiresApproval: true,
      previewType: 'META_AD_PREVIEW',
      inputSchema: z.object({
        campaignName: z.string().trim().min(2).max(120).optional(),
        objective: z
          .enum(['OUTCOME_TRAFFIC', 'OUTCOME_ENGAGEMENT', 'OUTCOME_LEADS', 'OUTCOME_AWARENESS'])
          .optional(),
        dailyBudgetInr: z.number().min(100).max(500000).optional(),
        city: z.string().trim().min(2).max(120).optional(),
        targetAudience: z.string().trim().min(2).max(200).optional(),
        audienceSegments: z.array(z.string().trim().min(1).max(80)).max(12).optional(),
        ageMin: z.number().int().min(18).max(64).optional(),
        ageMax: z.number().int().min(18).max(65).optional(),
        gender: z.enum(['ALL', 'MALE', 'FEMALE']).optional(),
        callToActionType: z
          .enum(['CALL_NOW', 'WHATSAPP_MESSAGE', 'LEARN_MORE', 'SIGN_UP'])
          .optional(),
        ctaPhoneNumber: z.string().trim().max(24).optional(),
        startDate: z.string().trim().max(40).optional(),
        endDate: z.string().trim().max(40).optional(),
        mediaType: z.enum(['NONE', 'IMAGE', 'VIDEO']).optional(),
        mediaAssetId: z.string().trim().max(120).optional(),
        headline: z.string().trim().min(2).max(100).optional(),
        primaryText: z.string().trim().min(5).max(500).optional(),
        activateImmediately: z.boolean().optional()
      }),
      execute: async (input, credentials) => {
        const res = await metaAdsService.createMetaAdCampaign(credentials.tenantId, {
          campaignName: typeof input['campaignName'] === 'string' ? input['campaignName'] : undefined,
          objective: input['objective'] as
            | 'OUTCOME_TRAFFIC'
            | 'OUTCOME_ENGAGEMENT'
            | 'OUTCOME_LEADS'
            | 'OUTCOME_AWARENESS'
            | undefined,
          dailyBudgetInr:
            typeof input['dailyBudgetInr'] === 'number' ? input['dailyBudgetInr'] : undefined,
          city: typeof input['city'] === 'string' ? input['city'] : undefined,
          targetAudience:
            typeof input['targetAudience'] === 'string' ? input['targetAudience'] : undefined,
          audienceSegments: Array.isArray(input['audienceSegments'])
            ? input['audienceSegments'].map(String)
            : undefined,
          ageMin: typeof input['ageMin'] === 'number' ? input['ageMin'] : undefined,
          ageMax: typeof input['ageMax'] === 'number' ? input['ageMax'] : undefined,
          gender:
            input['gender'] === 'MALE' || input['gender'] === 'FEMALE' || input['gender'] === 'ALL'
              ? input['gender']
              : undefined,
          callToActionType:
            typeof input['callToActionType'] === 'string'
              ? (input['callToActionType'] as 'CALL_NOW' | 'WHATSAPP_MESSAGE' | 'LEARN_MORE' | 'SIGN_UP')
              : undefined,
          ctaPhoneNumber:
            typeof input['ctaPhoneNumber'] === 'string' ? input['ctaPhoneNumber'] : undefined,
          startDate: typeof input['startDate'] === 'string' ? input['startDate'] : undefined,
          endDate: typeof input['endDate'] === 'string' ? input['endDate'] : undefined,
          mediaType:
            input['mediaType'] === 'IMAGE' || input['mediaType'] === 'VIDEO' || input['mediaType'] === 'NONE'
              ? input['mediaType']
              : undefined,
          mediaAssetId: typeof input['mediaAssetId'] === 'string' ? input['mediaAssetId'] : undefined,
          headline: typeof input['headline'] === 'string' ? input['headline'] : undefined,
          primaryText: typeof input['primaryText'] === 'string' ? input['primaryText'] : undefined,
          activateImmediately: Boolean(input['activateImmediately'])
        });
        return res as unknown as Record<string, unknown>;
      }
    },
    {
      key: 'get_account_summary',
      name: 'Get Meta Ad Account Summary',
      description: 'Fetch Ad Account balance, spend, active daily budget (including Ad Sets), and live insights.',
      inputSchema: z.object({}),
      execute: async (_input, credentials) => {
        const snap = await loadEnrichedMetaAdsSnapshot(credentials.tenantId, credentials.accessToken);
        const sym = currencySymbolFor(snap.currency);
        const statusSummary =
          snap.totalCampaignsCount > 0
            ? `${snap.liveCampaignsCount} Live · ${snap.totalCampaignsCount} Campaigns · ${formatMoneyMajor(snap.totalActiveDailyBudget, snap.currency)}/day active`
            : 'Connected · Ready to launch your first ad campaign';

        return {
          adAccountId: snap.adAccountId,
          currency: snap.currency,
          balance: snap.accountBalanceMajor,
          amountSpent: snap.accountSpentMajor,
          todaySpend: snap.todaySpendMajor,
          activeDailyBudget: snap.totalActiveDailyBudget,
          liveCampaigns: snap.liveCampaignsCount,
          totalCampaigns: snap.totalCampaignsCount,
          reach: snap.todayReach,
          clicks: snap.todayClicks,
          leadsCount: snap.metaLeadsCount,
          hotLeads: snap.hotMetaLeads,
          statusSummary,
          kpis: [
            {
              label: 'Active Daily Budget',
              value: `${formatMoneyMajor(snap.totalActiveDailyBudget, snap.currency)}/d`,
              subtext: `${snap.liveCampaignsCount} live of ${snap.totalCampaignsCount} total`,
              tone: snap.totalActiveDailyBudget > 0 ? 'success' : 'default'
            },
            {
              label: 'Total Spend',
              value:
                snap.accountSpentMajor > 0
                  ? formatMoneyMajor(snap.accountSpentMajor, snap.currency)
                  : formatMoneyMajor(snap.todaySpendMajor, snap.currency),
              subtext:
                snap.accountBalanceMajor > 0
                  ? `Bal: ${sym}${snap.accountBalanceMajor.toLocaleString('en-IN')}`
                  : `Today: ${formatMoneyMajor(snap.todaySpendMajor, snap.currency)}`,
              tone: 'default'
            },
            {
              label: 'Live Campaigns',
              value: String(snap.liveCampaignsCount),
              subtext: snap.adAccountId ?? 'Ad Account',
              tone: snap.liveCampaignsCount > 0 ? 'success' : 'default'
            },
            {
              label: 'Reach / Clicks',
              value:
                snap.todayReach > 0
                  ? snap.todayReach.toLocaleString('en-IN')
                  : String(snap.todayClicks),
              subtext: `${snap.todayClicks} clicks · ${snap.metaLeadsCount} leads`,
              tone: snap.todayReach > 0 || snap.metaLeadsCount > 0 ? 'success' : 'default'
            }
          ]
        };
      }
    },
    {
      key: 'list_campaigns',
      name: 'List Meta Ad Campaigns',
      description: 'Fetch active and paused Meta Ad campaigns with Ad Set budgets and spend.',
      inputSchema: z.object({}),
      execute: async (_input, credentials) => {
        const snap = await loadEnrichedMetaAdsSnapshot(credentials.tenantId, credentials.accessToken);
        return {
          connected: true,
          adAccountId: snap.adAccountId,
          currency: snap.currency,
          sectionTitle: 'Campaigns',
          items: snap.campaigns,
          campaigns: snap.campaigns
        };
      }
    },
    {
      key: 'toggle_campaign_status',
      name: 'Update Campaign Status',
      description: 'Activate or pause an existing campaign by ID.',
      inputSchema: z.object({
        campaignId: z.string().trim().min(3).optional(),
        id: z.string().trim().min(3).optional(),
        targetId: z.string().trim().min(3).optional(),
        status: z.enum(['ACTIVE', 'PAUSED'])
      }),
      execute: async (input, credentials) => {
        const resolvedId = String(input['campaignId'] ?? input['id'] ?? input['targetId'] ?? '').trim();
        if (!resolvedId) {
          throw new Error('Campaign ID is required');
        }
        return metaAdsService.updateCampaignStatus(
          credentials.tenantId,
          resolvedId,
          input['status'] as 'ACTIVE' | 'PAUSED'
        );
      }
    }
  ]
};

export const whatsappPiece: EnginePieceDefinition = {
  appKey: 'whatsapp',
  displayName: 'WhatsApp Business',
  description: 'Send WhatsApp Cloud API messages and automated customer outreach.',
  tagline: 'AI qualification & auto follow-up to sale',
  category: 'COMMUNICATION',
  authType: 'OAUTH2',
  authUrl: 'https://www.facebook.com/v21.0/dialog/oauth',
  tokenUrl: 'https://graph.facebook.com/v21.0/oauth/access_token',
  scopes: ['whatsapp_business_management', 'whatsapp_business_messaging'],
  legacyOAuthProvider: OAuthProvider.WHATSAPP_CLOUD,
  actions: [
    {
      key: 'send_text_message',
      name: 'Send WhatsApp Message',
      description: 'Send a direct WhatsApp message to a customer phone number.',
      requiresApproval: true,
      inputSchema: z.object({
        phone: z.string().trim().min(10).max(20),
        message: z.string().trim().min(1).max(2000)
      }),
      execute: async (input, credentials) => {
        return whatsappService.sendWhatsAppMessage(credentials.tenantId, String(input['phone']), {
          type: 'text',
          text: { body: String(input['message']) }
        });
      }
    },
    {
      key: 'get_channel_summary',
      name: 'Get WhatsApp Activity Summary',
      description: 'Fetch 24h message count, unread threads, dues reminders, and active rules.',
      inputSchema: z.object({}),
      execute: async (_input, credentials) => {
        const tenantId = credentials.tenantId;
        const [threadsCount, unreadCount, messagesTodayCount, duesSentCount, activeRulesCount] =
          await Promise.all([
            prisma.conversation.count({ where: { tenantId } }),
            prisma.conversation.count({ where: { tenantId, unreadCount: { gt: 0 } } }),
            prisma.message.count({
              where: {
                conversation: { tenantId },
                createdAt: { gte: new Date(Date.now() - 24 * 60 * 60 * 1000) }
              }
            }),
            prisma.recoveryLog.count({ where: { tenantId, channel: 'WHATSAPP' } }),
            prisma.automationRule.count({
              where: {
                tenantId,
                isActive: true,
                OR: [{ triggerAppKey: 'whatsapp' }, { actionAppKey: 'whatsapp' }]
              }
            })
          ]);

        return {
          statusSummary: `${threadsCount} Active Threads · ${messagesTodayCount} msgs in 24h`,
          kpis: [
            {
              label: '24h Messages',
              value: String(messagesTodayCount),
              tone: messagesTodayCount > 0 ? 'success' : 'default'
            },
            {
              label: 'Unread Threads',
              value: String(unreadCount),
              tone: unreadCount > 0 ? 'warning' : 'success'
            },
            {
              label: 'Dues Reminders',
              value: String(duesSentCount),
              tone: 'default'
            },
            {
              label: '24/7 Rules',
              value: String(activeRulesCount),
              tone: activeRulesCount > 0 ? 'success' : 'default'
            }
          ]
        };
      }
    },
    {
      key: 'list_conversations',
      name: 'List Recent WhatsApp Threads',
      description: 'Fetch recent customer WhatsApp threads and unread counts.',
      inputSchema: z.object({}),
      execute: async (_input, credentials) => {
        const conversations = await prisma.conversation.findMany({
          where: { tenantId: credentials.tenantId },
          orderBy: { updatedAt: 'desc' },
          take: 12,
          include: {
            lead: {
              select: { contactName: true, contactPhone: true, status: true }
            }
          }
        });
        return {
          sectionTitle: 'Recent WhatsApp Threads',
          items: conversations.map((c) => ({
            id: c.id,
            title: c.lead.contactName,
            subtitle: c.lastMessagePreview ?? c.lead.contactPhone,
            status: c.unreadCount > 0 ? `${c.unreadCount} unread` : c.lead.status,
            unreadCount: c.unreadCount
          }))
        };
      }
    }
  ]
};
