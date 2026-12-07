import { OAuthProvider, OAuthStatus } from '@prisma/client';
import { z } from 'zod';
import { logger } from '../../config/logger.js';
import { prisma } from '../../config/prisma.js';
import { parseMetaErrorMessage } from '../../integrations/metaError.js';
import { askDeepSeekJson } from '../../lib/deepseek.js';
import { AppError } from '../../utils/appError.js';
import { decryptSecret } from '../../utils/crypto.js';

const META_GRAPH_VERSION = 'v21.0';

export type MetaAdObjective =
  | 'OUTCOME_TRAFFIC'
  | 'OUTCOME_ENGAGEMENT'
  | 'OUTCOME_LEADS'
  | 'OUTCOME_AWARENESS';

export interface CreateMetaAdInput {
  campaignName?: string;
  objective?: MetaAdObjective;
  dailyBudgetInr?: number;
  city?: string;
  targetAudience?: string;
  headline?: string;
  primaryText?: string;
  destinationUrl?: string;
  activateImmediately?: boolean;
}

export interface MetaAdDraftDetails {
  campaignName: string;
  objective: MetaAdObjective;
  dailyBudgetInr: number;
  city: string;
  targetAudience: string;
  headline: string;
  primaryText: string;
  destinationUrl: string;
}

export interface MetaAdCampaignResult {
  mode: 'CREATED' | 'NEEDS_CONNECTION' | 'ERROR';
  connected: boolean;
  adAccountId: string | null;
  adAccountName: string | null;
  currency: string;
  campaignId: string | null;
  adSetId: string | null;
  adId: string | null;
  status: 'PAUSED' | 'ACTIVE' | 'DRAFT';
  adsManagerUrl: string | null;
  draft: MetaAdDraftDetails;
  note: string | null;
}

export interface MetaCampaignSummary {
  id: string;
  name: string;
  objective: string | null;
  status: string;
  effectiveStatus: string | null;
  dailyBudgetMinor: string | null;
  createdTime: string | null;
}

const generatedCopySchema = z.object({
  campaignName: z.string().trim().min(3).max(120),
  headline: z.string().trim().min(4).max(80),
  primaryText: z.string().trim().min(10).max(400),
  targetAudience: z.string().trim().min(3).max(160)
});

interface MetaAdAccountNode {
  id: string;
  name?: string;
  account_status?: number;
  currency?: string;
}

async function resolveGeoTargeting(
  accessToken: string,
  city: string
): Promise<Record<string, unknown>> {
  const trimmed = city.trim();
  if (!trimmed || trimmed.toLowerCase() === 'india') {
    return { countries: ['IN'] };
  }

  try {
    const params = new URLSearchParams({
      type: 'adgeolocation',
      location_types: JSON.stringify(['city']),
      q: trimmed,
      limit: '1',
      access_token: accessToken
    });

    const res = await fetch(
      `https://graph.facebook.com/${META_GRAPH_VERSION}/search?${params.toString()}`,
      { method: 'GET', signal: AbortSignal.timeout(8000) }
    );

    if (res.ok) {
      const json = (await res.json()) as {
        data?: Array<{ key?: string; name?: string; country_code?: string }>;
      };
      const match = json.data?.[0];
      if (match?.key) {
        return {
          cities: [
            {
              key: match.key,
              radius: 25,
              distance_unit: 'kilometer'
            }
          ]
        };
      }
    }
  } catch (err) {
    logger.warn({ err, city: trimmed }, 'Meta geo-location lookup failed; falling back to IN');
  }

  return { countries: ['IN'] };
}

async function postMetaForm<T>(
  path: string,
  fields: Record<string, string>,
  accessToken: string
): Promise<{ ok: true; data: T } | { ok: false; status: number; message: string; rawBody: string }> {
  const params = new URLSearchParams({
    ...fields,
    access_token: accessToken
  });

  const res = await fetch(
    `https://graph.facebook.com/${META_GRAPH_VERSION}${path}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
      signal: AbortSignal.timeout(15000)
    }
  );

  const rawBody = await res.text().catch(() => '');
  if (!res.ok) {
    return {
      ok: false,
      status: res.status,
      message: parseMetaErrorMessage(rawBody) ?? `Meta Graph API HTTP ${res.status}`,
      rawBody
    };
  }

  try {
    return { ok: true, data: JSON.parse(rawBody) as T };
  } catch {
    return {
      ok: false,
      status: 502,
      message: 'Invalid JSON response from Meta Marketing API',
      rawBody
    };
  }
}

export class MetaAdsService {
  private async generateDraftCopy(
    tenantId: string,
    input: CreateMetaAdInput
  ): Promise<MetaAdDraftDetails> {
    const [tenant, whatsappConn] = await Promise.all([
      prisma.tenant.findUnique({
        where: { id: tenantId },
        select: {
          businessName: true,
          businessCategory: true,
          businessDetails: true,
          city: true,
          businessPhone: true,
          owner: { select: { preferredLanguage: true } }
        }
      }),
      prisma.whatsAppConnection.findUnique({
        where: { tenantId },
        select: { displayPhoneNumber: true, status: true }
      })
    ]);

    const businessName = tenant?.businessName ?? 'Our Business';
    const industry = tenant?.businessCategory ?? 'Local Business';
    const city = input.city?.trim() || tenant?.city?.trim() || 'India';
    const dailyBudgetInr = Math.max(100, Math.round(input.dailyBudgetInr ?? 500));
    const objective: MetaAdObjective = input.objective ?? 'OUTCOME_TRAFFIC';

    const digitsPhone = (whatsappConn?.displayPhoneNumber || tenant?.businessPhone || '').replace(
      /\D/g,
      ''
    );
    const defaultUrl =
      input.destinationUrl?.trim() ||
      (digitsPhone.length >= 10
        ? `https://wa.me/${digitsPhone.startsWith('91') ? digitsPhone : `91${digitsPhone.slice(-10)}`}`
        : 'https://jeenora.com');

    if (input.campaignName && input.headline && input.primaryText) {
      return {
        campaignName: input.campaignName.trim(),
        objective,
        dailyBudgetInr,
        city,
        targetAudience: input.targetAudience?.trim() || `${industry} buyers in ${city}`,
        headline: input.headline.trim(),
        primaryText: input.primaryText.trim(),
        destinationUrl: defaultUrl
      };
    }

    try {
      const generated = await askDeepSeekJson({
        systemPrompt: [
          `You create high-converting Meta (Facebook/Instagram) Ad copy for "${businessName}" (${industry}).`,
          `Location focus: ${city}. Language style: ${tenant?.owner.preferredLanguage === 'ta' ? 'Tamil + English friendly' : 'Clear Indian business English'}.`,
          tenant?.businessDetails ? `Business profile: ${tenant.businessDetails}` : '',
          'Return strictly valid JSON: {"campaignName": string, "headline": string (<=60 chars), "primaryText": string (2 concise sentences, clear CTA), "targetAudience": string}.'
        ]
          .filter(Boolean)
          .join(' '),
        userPrompt: JSON.stringify({
          requestedName: input.campaignName ?? null,
          objective,
          city,
          dailyBudgetInr,
          audienceHint: input.targetAudience ?? null
        }),
        temperature: 0.4,
        maxTokens: 350,
        schema: generatedCopySchema,
        tenantId,
        operation: 'meta_ads.draft_copy'
      });

      return {
        campaignName: input.campaignName?.trim() || generated.campaignName,
        objective,
        dailyBudgetInr,
        city,
        targetAudience: input.targetAudience?.trim() || generated.targetAudience,
        headline: input.headline?.trim() || generated.headline,
        primaryText: input.primaryText?.trim() || generated.primaryText,
        destinationUrl: defaultUrl
      };
    } catch {
      return {
        campaignName: input.campaignName?.trim() || `${businessName} - ${city} Leads`,
        objective,
        dailyBudgetInr,
        city,
        targetAudience: input.targetAudience?.trim() || `Buyers interested in ${industry} in ${city}`,
        headline: input.headline?.trim() || `${businessName} · ${industry}`,
        primaryText:
          input.primaryText?.trim() ||
          `Looking for quality ${industry.toLowerCase()} in ${city}? Message ${businessName} directly for catalog & wholesale pricing.`,
        destinationUrl: defaultUrl
      };
    }
  }

  private async resolveConnection(tenantId: string): Promise<{
    connected: boolean;
    accessToken: string | null;
    adAccountId: string | null;
    adAccountName: string | null;
    currency: string;
    pageId: string | null;
  }> {
    const conn = await prisma.oAuthConnection.findUnique({
      where: {
        tenantId_provider: {
          tenantId,
          provider: OAuthProvider.META_ADS
        }
      }
    });

    if (!conn || conn.status !== OAuthStatus.CONNECTED || !conn.accessTokenEncrypted) {
      return {
        connected: false,
        accessToken: null,
        adAccountId: null,
        adAccountName: null,
        currency: 'INR',
        pageId: null
      };
    }

    const accessToken = decryptSecret(conn.accessTokenEncrypted);
    const meta =
      conn.metadataJson && typeof conn.metadataJson === 'object' && !Array.isArray(conn.metadataJson)
        ? (conn.metadataJson as Record<string, unknown>)
        : {};

    let adAccountId =
      typeof meta['adAccountId'] === 'string' && meta['adAccountId'].startsWith('act_')
        ? meta['adAccountId']
        : conn.externalAccountId.startsWith('act_')
          ? conn.externalAccountId
          : null;
    let adAccountName =
      typeof meta['adAccountName'] === 'string' ? meta['adAccountName'] : null;
    let currency =
      typeof meta['currency'] === 'string' ? meta['currency'] : 'INR';

    if (!adAccountId) {
      try {
        const res = await fetch(
          `https://graph.facebook.com/${META_GRAPH_VERSION}/me/adaccounts?fields=id,name,account_status,currency&access_token=${encodeURIComponent(accessToken)}`,
          { method: 'GET', signal: AbortSignal.timeout(10000) }
        );
        if (res.ok) {
          const json = (await res.json()) as { data?: MetaAdAccountNode[] };
          const accounts = json.data ?? [];
          const primary =
            accounts.find((item) => item.account_status === 1) ?? accounts[0];
          if (primary?.id) {
            adAccountId = primary.id;
            adAccountName = primary.name ?? null;
            currency = primary.currency ?? 'INR';
          }
        }
      } catch (err) {
        logger.warn({ err, tenantId }, 'Failed to fetch adaccounts during Meta Ads execution');
      }
    }

    let pageId: string | null = null;
    try {
      const pagesRes = await fetch(
        `https://graph.facebook.com/${META_GRAPH_VERSION}/me/accounts?fields=id,name&limit=1&access_token=${encodeURIComponent(accessToken)}`,
        { method: 'GET', signal: AbortSignal.timeout(8000) }
      );
      if (pagesRes.ok) {
        const pagesJson = (await pagesRes.json()) as {
          data?: Array<{ id?: string; name?: string }>;
        };
        pageId = pagesJson.data?.[0]?.id ?? null;
      }
    } catch {
      pageId = null;
    }

    return {
      connected: true,
      accessToken,
      adAccountId,
      adAccountName,
      currency,
      pageId
    };
  }

  async createMetaAdCampaign(
    tenantId: string,
    input: CreateMetaAdInput
  ): Promise<MetaAdCampaignResult> {
    const [draft, ctx] = await Promise.all([
      this.generateDraftCopy(tenantId, input),
      this.resolveConnection(tenantId)
    ]);

    if (!ctx.connected || !ctx.accessToken || !ctx.adAccountId) {
      return {
        mode: 'NEEDS_CONNECTION',
        connected: ctx.connected,
        adAccountId: ctx.adAccountId,
        adAccountName: ctx.adAccountName,
        currency: ctx.currency,
        campaignId: null,
        adSetId: null,
        adId: null,
        status: 'DRAFT',
        adsManagerUrl: null,
        draft,
        note: !ctx.connected
          ? 'Connect your Meta Ads account first, then tap Launch Campaign.'
          : 'No active Meta Ad Account (act_...) was found on the connected Facebook profile.'
      };
    }

    const targetStatus: 'PAUSED' | 'ACTIVE' = input.activateImmediately ? 'ACTIVE' : 'PAUSED';
    const actNumeric = ctx.adAccountId.replace(/^act_/, '');
    const adsManagerUrl = `https://adsmanager.facebook.com/adsmanager/manage/campaigns?act=${encodeURIComponent(actNumeric)}`;

    const campaignRes = await postMetaForm<{ id: string }>(
      `/${encodeURIComponent(ctx.adAccountId)}/campaigns`,
      {
        name: draft.campaignName,
        objective: draft.objective,
        status: targetStatus,
        special_ad_categories: '[]',
        is_adset_budget_sharing_enabled: 'false'
      },
      ctx.accessToken
    );

    if (!campaignRes.ok) {
      logger.error(
        { tenantId, adAccountId: ctx.adAccountId, status: campaignRes.status, body: campaignRes.rawBody },
        'Meta Campaign creation failed'
      );
      return {
        mode: 'ERROR',
        connected: true,
        adAccountId: ctx.adAccountId,
        adAccountName: ctx.adAccountName,
        currency: ctx.currency,
        campaignId: null,
        adSetId: null,
        adId: null,
        status: 'DRAFT',
        adsManagerUrl,
        draft,
        note: campaignRes.message
      };
    }

    const campaignId = campaignRes.data.id;
    const geoLocations = await resolveGeoTargeting(ctx.accessToken, draft.city);
    const budgetMinor = Math.max(100, draft.dailyBudgetInr) * 100;

    const adSetRes = await postMetaForm<{ id: string }>(
      `/${encodeURIComponent(ctx.adAccountId)}/adsets`,
      {
        name: `${draft.campaignName} · Ad Set`,
        campaign_id: campaignId,
        daily_budget: String(budgetMinor),
        billing_event: 'IMPRESSIONS',
        optimization_goal: draft.objective === 'OUTCOME_TRAFFIC' ? 'LINK_CLICKS' : 'REACH',
        bid_strategy: 'LOWEST_COST_WITHOUT_CAP',
        targeting: JSON.stringify({
          geo_locations: geoLocations,
          age_min: 21,
          age_max: 60
        }),
        status: targetStatus
      },
      ctx.accessToken
    );

    if (!adSetRes.ok) {
      logger.warn(
        { tenantId, campaignId, status: adSetRes.status, body: adSetRes.rawBody },
        'Meta Ad Set creation failed after Campaign creation'
      );
      return {
        mode: 'CREATED',
        connected: true,
        adAccountId: ctx.adAccountId,
        adAccountName: ctx.adAccountName,
        currency: ctx.currency,
        campaignId,
        adSetId: null,
        adId: null,
        status: targetStatus,
        adsManagerUrl,
        draft,
        note: `Campaign created in Meta Ads Manager, but Ad Set failed: ${adSetRes.message}`
      };
    }

    const adSetId = adSetRes.data.id;
    let adId: string | null = null;
    let note: string | null =
      targetStatus === 'PAUSED'
        ? 'Created as a paused draft in Meta Ads Manager. Tap Launch Live when ready.'
        : 'Campaign and Ad Set are live in Meta Ads Manager.';

    if (ctx.pageId) {
      const creativeRes = await postMetaForm<{ id: string }>(
        `/${encodeURIComponent(ctx.adAccountId)}/adcreatives`,
        {
          name: `${draft.campaignName} · Creative`,
          object_story_spec: JSON.stringify({
            page_id: ctx.pageId,
            link_data: {
              link: draft.destinationUrl,
              message: draft.primaryText,
              name: draft.headline,
              call_to_action: {
                type: 'LEARN_MORE',
                value: { link: draft.destinationUrl }
              }
            }
          })
        },
        ctx.accessToken
      );

      if (creativeRes.ok) {
        const adRes = await postMetaForm<{ id: string }>(
          `/${encodeURIComponent(ctx.adAccountId)}/ads`,
          {
            name: `${draft.campaignName} · Ad 1`,
            adset_id: adSetId,
            creative: JSON.stringify({ creative_id: creativeRes.data.id }),
            status: targetStatus
          },
          ctx.accessToken
        );

        if (adRes.ok) {
          adId = adRes.data.id;
        } else {
          logger.warn(
            { tenantId, campaignId, adSetId, body: adRes.rawBody },
            'Meta Ad creation failed after Ad Set'
          );
          note = `Campaign & Ad Set created in Meta Ads Manager; attach creative/image in Ads Manager (${adRes.message}).`;
        }
      } else {
        logger.warn(
          { tenantId, campaignId, adSetId, body: creativeRes.rawBody },
          'Meta AdCreative creation skipped'
        );
        note = `Campaign & Ad Set created in Meta Ads Manager; add your creative media in Ads Manager (${creativeRes.message}).`;
      }
    } else {
      note =
        'Campaign & Ad Set created in Meta Ads Manager. Link a Facebook Page to auto-attach ad creative.';
    }

    return {
      mode: 'CREATED',
      connected: true,
      adAccountId: ctx.adAccountId,
      adAccountName: ctx.adAccountName,
      currency: ctx.currency,
      campaignId,
      adSetId,
      adId,
      status: targetStatus,
      adsManagerUrl,
      draft,
      note
    };
  }

  async updateCampaignStatus(
    tenantId: string,
    campaignId: string,
    status: 'ACTIVE' | 'PAUSED'
  ): Promise<{ campaignId: string; status: 'ACTIVE' | 'PAUSED' }> {
    const ctx = await this.resolveConnection(tenantId);
    if (!ctx.connected || !ctx.accessToken) {
      throw AppError.badRequest('Meta Ads is not connected', 'META_ADS_NOT_CONNECTED');
    }

    const res = await postMetaForm<{ success?: boolean }>(
      `/${encodeURIComponent(campaignId)}`,
      { status },
      ctx.accessToken
    );

    if (!res.ok) {
      throw AppError.badGateway(res.message, 'META_CAMPAIGN_UPDATE_FAILED');
    }

    try {
      const adSetsRes = await fetch(
        `https://graph.facebook.com/${META_GRAPH_VERSION}/${encodeURIComponent(campaignId)}/adsets?fields=id&limit=10&access_token=${encodeURIComponent(ctx.accessToken)}`,
        { method: 'GET', signal: AbortSignal.timeout(8000) }
      );
      if (adSetsRes.ok) {
        const adSetsJson = (await adSetsRes.json()) as { data?: Array<{ id: string }> };
        for (const adSet of adSetsJson.data ?? []) {
          await postMetaForm(`/${encodeURIComponent(adSet.id)}`, { status }, ctx.accessToken);
        }
      }
    } catch (err) {
      logger.warn({ err, campaignId, status }, 'Child AdSet status sync failed');
    }

    return { campaignId, status };
  }

  async listCampaigns(tenantId: string): Promise<{
    connected: boolean;
    adAccountId: string | null;
    campaigns: MetaCampaignSummary[];
  }> {
    const ctx = await this.resolveConnection(tenantId);
    if (!ctx.connected || !ctx.accessToken || !ctx.adAccountId) {
      return {
        connected: ctx.connected,
        adAccountId: ctx.adAccountId,
        campaigns: []
      };
    }

    const res = await fetch(
      `https://graph.facebook.com/${META_GRAPH_VERSION}/${encodeURIComponent(ctx.adAccountId)}/campaigns?fields=id,name,objective,status,effective_status,daily_budget,created_time&limit=10&access_token=${encodeURIComponent(ctx.accessToken)}`,
      { method: 'GET', signal: AbortSignal.timeout(10000) }
    );

    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw AppError.badGateway(
        parseMetaErrorMessage(errBody) ?? 'Failed to fetch Meta Ad campaigns',
        'META_CAMPAIGNS_FETCH_FAILED'
      );
    }

    const json = (await res.json()) as {
      data?: Array<{
        id: string;
        name?: string;
        objective?: string;
        status?: string;
        effective_status?: string;
        daily_budget?: string;
        created_time?: string;
      }>;
    };

    return {
      connected: true,
      adAccountId: ctx.adAccountId,
      campaigns: (json.data ?? []).map((item) => ({
        id: item.id,
        name: item.name ?? 'Untitled Campaign',
        objective: item.objective ?? null,
        status: item.status ?? 'PAUSED',
        effectiveStatus: item.effective_status ?? null,
        dailyBudgetMinor: item.daily_budget ?? null,
        createdTime: item.created_time ?? null
      }))
    };
  }
}

export const metaAdsService = new MetaAdsService();
