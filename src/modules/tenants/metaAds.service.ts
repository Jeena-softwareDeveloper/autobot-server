import { z } from 'zod';
import { logger } from '../../config/logger.js';
import { prisma } from '../../config/prisma.js';
import { parseMetaErrorMessage } from '../../integrations/metaError.js';
import { askDeepSeekJson } from '../../lib/deepseek.js';
import { AppError } from '../../utils/appError.js';
import { tenantFilesService } from '../engine/tenantFiles.service.js';
import { universalIntegrations } from '../engine/universalIntegrations.js';

const META_GRAPH_VERSION = 'v21.0';

export type MetaAdObjective =
  | 'OUTCOME_TRAFFIC'
  | 'OUTCOME_ENGAGEMENT'
  | 'OUTCOME_LEADS'
  | 'OUTCOME_AWARENESS';

export type MetaCallToActionType =
  | 'CALL_NOW'
  | 'WHATSAPP_MESSAGE'
  | 'LEARN_MORE'
  | 'SIGN_UP';

export type MetaAdMediaType = 'NONE' | 'IMAGE' | 'VIDEO';
export type MetaAdGender = 'ALL' | 'MALE' | 'FEMALE';

export interface CreateMetaAdInput {
  campaignName?: string;
  objective?: MetaAdObjective;
  dailyBudgetInr?: number;
  city?: string;
  targetAudience?: string;
  audienceSegments?: string[];
  ageMin?: number;
  ageMax?: number;
  gender?: MetaAdGender;
  callToActionType?: MetaCallToActionType;
  ctaPhoneNumber?: string;
  startDate?: string;
  endDate?: string;
  mediaType?: MetaAdMediaType;
  mediaAssetId?: string;
  mediaUrl?: string;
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
  audienceSegments: string[];
  ageMin: number;
  ageMax: number;
  gender: MetaAdGender;
  callToActionType: MetaCallToActionType;
  ctaPhoneNumber: string | null;
  startDate: string;
  endDate: string | null;
  mediaType: MetaAdMediaType;
  mediaLabel: string | null;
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
  lifetimeBudgetMinor: string | null;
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

function normalizePhoneForDial(raw?: string | null): string | null {
  if (!raw) {
    return null;
  }
  const digits = raw.replace(/\D/g, '');
  if (digits.length < 10) {
    return null;
  }
  const normalized = digits.startsWith('91') && digits.length === 12 ? digits : `91${digits.slice(-10)}`;
  return `+${normalized}`;
}

function normalizeStartDateIso(raw?: string): { display: string; metaStartTime?: string } {
  const val = (raw ?? '').trim();
  const now = new Date();
  const lower = val.toLowerCase();

  if (!val || lower === 'today' || lower === 'now' || lower === 'immediately') {
    const startSoon = new Date(now.getTime() + 5 * 60 * 1000);
    return {
      display: 'Today (Immediate)',
      metaStartTime: startSoon.toISOString()
    };
  }

  if (lower === 'tomorrow') {
    const tmr = new Date(now.getTime() + 24 * 60 * 60 * 1000);
    tmr.setHours(9, 0, 0, 0);
    return {
      display: tmr.toISOString().slice(0, 10),
      metaStartTime: tmr.toISOString()
    };
  }

  const plusDaysMatch = /\+\s*(\d+)\s*d/i.exec(lower);
  if (plusDaysMatch?.[1]) {
    const days = Math.max(1, Math.min(60, Number(plusDaysMatch[1])));
    const future = new Date(now.getTime() + days * 24 * 60 * 60 * 1000);
    future.setHours(9, 0, 0, 0);
    return {
      display: future.toISOString().slice(0, 10),
      metaStartTime: future.toISOString()
    };
  }

  const parsed = new Date(val);
  if (!Number.isNaN(parsed.getTime())) {
    const safeStart = parsed.getTime() < now.getTime() ? new Date(now.getTime() + 5 * 60 * 1000) : parsed;
    return {
      display: val.slice(0, 10),
      metaStartTime: safeStart.toISOString()
    };
  }

  return { display: 'Today (Immediate)' };
}

function normalizeEndDateIso(
  rawEnd?: string,
  metaStartTime?: string
): { display: string | null; metaEndTime?: string } {
  const val = (rawEnd ?? '').trim();
  const lower = val.toLowerCase();
  if (!val || lower === 'ongoing' || lower === 'continuous' || lower === 'none') {
    return { display: null };
  }

  const baseMs = metaStartTime ? new Date(metaStartTime).getTime() : Date.now();
  const daysMatch = /(\d+)\s*day/i.exec(lower);
  if (daysMatch?.[1]) {
    const days = Math.max(1, Math.min(180, Number(daysMatch[1])));
    const endDt = new Date(baseMs + days * 24 * 60 * 60 * 1000);
    return {
      display: `${days} days (${endDt.toISOString().slice(0, 10)})`,
      metaEndTime: endDt.toISOString()
    };
  }

  const parsed = new Date(val);
  if (!Number.isNaN(parsed.getTime()) && parsed.getTime() > baseMs) {
    return {
      display: val.slice(0, 10),
      metaEndTime: parsed.toISOString()
    };
  }

  return { display: val };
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
  pathUrl: string,
  fields: Record<string, string>,
  accessToken: string
): Promise<{ ok: true; data: T } | { ok: false; status: number; message: string; rawBody: string }> {
  const params = new URLSearchParams({
    ...fields,
    access_token: accessToken
  });

  const res = await fetch(
    `https://graph.facebook.com/${META_GRAPH_VERSION}${pathUrl}`,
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
  private readUploadedMedia(
    tenantId: string,
    rawFileRef?: string
  ) {
    if (!rawFileRef) {
      return null;
    }
    const fileId = tenantFilesService.extractFileIdFromValue(rawFileRef) ?? rawFileRef;
    return tenantFilesService.readUploadedFile(fileId, tenantId);
  }

  private async uploadStagedMediaToMeta(params: {
    tenantId: string;
    adAccountId: string;
    accessToken: string;
    mediaAssetId: string;
    title: string;
  }): Promise<{ imageHash?: string; videoId?: string; note?: string }> {
    const staged = this.readUploadedMedia(params.tenantId, params.mediaAssetId);
    if (!staged) {
      return {};
    }

    const { manifest, buffer } = staged;
    const form = new FormData();
    form.append('access_token', params.accessToken);
    const blob = new Blob([new Uint8Array(buffer)], { type: manifest.mimeType });

    try {
      if (manifest.mediaType === 'IMAGE') {
        form.append('filename', blob, manifest.fileName);
        const res = await fetch(
          `https://graph.facebook.com/${META_GRAPH_VERSION}/${encodeURIComponent(params.adAccountId)}/adimages`,
          { method: 'POST', body: form, signal: AbortSignal.timeout(30000) }
        );
        const raw = await res.text().catch(() => '');
        if (!res.ok) {
          return {
            note: `Image upload skipped (${parseMetaErrorMessage(raw) ?? `HTTP ${res.status}`}).`
          };
        }
        const json = JSON.parse(raw) as {
          images?: Record<string, { hash?: string }>;
        };
        const firstHash = json.images ? Object.values(json.images)[0]?.hash : undefined;
        return firstHash ? { imageHash: firstHash } : {};
      }

      form.append('source', blob, manifest.fileName);
      form.append('title', params.title.slice(0, 120));
      const res = await fetch(
        `https://graph.facebook.com/${META_GRAPH_VERSION}/${encodeURIComponent(params.adAccountId)}/advideos`,
        { method: 'POST', body: form, signal: AbortSignal.timeout(60000) }
      );
      const raw = await res.text().catch(() => '');
      if (!res.ok) {
        return {
          note: `Video upload skipped (${parseMetaErrorMessage(raw) ?? `HTTP ${res.status}`}).`
        };
      }
      const json = JSON.parse(raw) as { id?: string };
      return json.id ? { videoId: json.id } : {};
    } catch (err) {
      logger.warn({ err, mediaAssetId: params.mediaAssetId }, 'Meta media upload failed');
      return {
        note: 'Media saved locally; Meta asset upload timed out and can be attached in Ads Manager.'
      };
    }
  }

  private async generateDraftCopy(
    tenantId: string,
    input: CreateMetaAdInput
  ): Promise<MetaAdDraftDetails> {
    const [tenant, waCreds] = await Promise.all([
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
      universalIntegrations.getTenantCredentials(tenantId, 'whatsapp')
    ]);

    const waDisplayPhone =
      typeof waCreds?.metadata['displayPhoneNumber'] === 'string'
        ? waCreds.metadata['displayPhoneNumber']
        : null;
    const businessName = tenant?.businessName ?? 'Our Business';
    const industry = tenant?.businessCategory ?? 'Local Business';
    const city = input.city?.trim() || tenant?.city?.trim() || 'India';
    const dailyBudgetInr = Math.max(100, Math.round(input.dailyBudgetInr ?? 500));
    const objective: MetaAdObjective = input.objective ?? 'OUTCOME_TRAFFIC';

    const audienceSegments = Array.isArray(input.audienceSegments)
      ? input.audienceSegments.map((s) => s.trim()).filter(Boolean)
      : [];
    const ageMin = Math.max(18, Math.min(64, Math.round(input.ageMin ?? 21)));
    const ageMax = Math.max(ageMin, Math.min(65, Math.round(input.ageMax ?? 55)));
    const gender: MetaAdGender = input.gender ?? 'ALL';

    const callToActionType: MetaCallToActionType =
      input.callToActionType ??
      (objective === 'OUTCOME_ENGAGEMENT' ? 'WHATSAPP_MESSAGE' : 'LEARN_MORE');

    const ctaPhoneNumber =
      normalizePhoneForDial(input.ctaPhoneNumber) ||
      normalizePhoneForDial(waDisplayPhone) ||
      normalizePhoneForDial(tenant?.businessPhone);

    const startSched = normalizeStartDateIso(input.startDate);
    const endSched = normalizeEndDateIso(input.endDate, startSched.metaStartTime);

    const stagedManifest =
      input.mediaAssetId || input.mediaUrl
        ? this.readUploadedMedia(tenantId, input.mediaAssetId || input.mediaUrl)?.manifest ?? null
        : null;
    const rawMediaType = input.mediaType ?? stagedManifest?.mediaType;
    const mediaType: MetaAdMediaType =
      rawMediaType === 'IMAGE' || rawMediaType === 'VIDEO'
        ? rawMediaType
        : input.mediaUrl
          ? 'IMAGE'
          : 'NONE';
    const mediaLabel =
      stagedManifest?.fileName ??
      (mediaType !== 'NONE' ? `${mediaType.toLowerCase()} creative attached` : null);

    const digitsPhone = (ctaPhoneNumber || '').replace(/\D/g, '');
    const waUrl = digitsPhone
      ? `https://wa.me/${digitsPhone}`
      : 'https://jeenora.com';
    const defaultUrl =
      input.destinationUrl?.trim() ||
      (callToActionType === 'CALL_NOW' && ctaPhoneNumber
        ? `tel:${ctaPhoneNumber}`
        : waUrl);

    const formattedAudience =
      input.targetAudience?.trim() ||
      [
        audienceSegments.length > 0 ? audienceSegments.join(', ') : `${industry} buyers`,
        `Age ${ageMin}-${ageMax}`,
        gender !== 'ALL' ? gender.toLowerCase() : null
      ]
        .filter(Boolean)
        .join(' · ');

    if (input.campaignName && input.headline && input.primaryText) {
      return {
        campaignName: input.campaignName.trim(),
        objective,
        dailyBudgetInr,
        city,
        targetAudience: formattedAudience,
        audienceSegments,
        ageMin,
        ageMax,
        gender,
        callToActionType,
        ctaPhoneNumber,
        startDate: startSched.display,
        endDate: endSched.display,
        mediaType,
        mediaLabel,
        headline: input.headline.trim(),
        primaryText: input.primaryText.trim(),
        destinationUrl: defaultUrl
      };
    }

    try {
      const generated = await askDeepSeekJson({
        systemPrompt: [
          `You create high-converting Meta (Facebook/Instagram) Ad copy for "${businessName}" (${industry}).`,
          `Location focus: ${city}. Language style: ${tenant?.owner.preferredLanguage === 'ta'
            ? 'Tamil + English friendly'
            : tenant?.owner.preferredLanguage === 'hi'
              ? 'Hindi + English friendly'
              : 'Clear Indian business English (or match local audience language)'
          }.`,
          tenant?.businessDetails ? `Business profile: ${tenant.businessDetails}` : '',
          'Return strictly valid JSON: {"campaignName": string, "headline": string (<=45 chars), "primaryText": string (2 concise sentences with hook and clear CTA), "targetAudience": string}.'
        ]
          .filter(Boolean)
          .join(' '),
        userPrompt: JSON.stringify({
          requestedName: input.campaignName ?? null,
          objective,
          city,
          dailyBudgetInr,
          audienceHint: formattedAudience,
          callToActionType,
          offerOrDraftText: input.primaryText ?? null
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
        targetAudience:
          audienceSegments.length > 0 || input.targetAudience
            ? formattedAudience
            : generated.targetAudience,
        audienceSegments,
        ageMin,
        ageMax,
        gender,
        callToActionType,
        ctaPhoneNumber,
        startDate: startSched.display,
        endDate: endSched.display,
        mediaType,
        mediaLabel,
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
        targetAudience: formattedAudience,
        audienceSegments,
        ageMin,
        ageMax,
        gender,
        callToActionType,
        ctaPhoneNumber,
        startDate: startSched.display,
        endDate: endSched.display,
        mediaType,
        mediaLabel,
        headline: input.headline?.trim() || `${businessName} · ${industry}`,
        primaryText:
          input.primaryText?.trim() ||
          `Looking for ${industry.toLowerCase()} in ${city}? Contact ${businessName} now for full details.`,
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
    const creds = await universalIntegrations.getTenantCredentials(tenantId, 'meta_ads');

    if (!creds?.accessToken) {
      return {
        connected: false,
        accessToken: null,
        adAccountId: null,
        adAccountName: null,
        currency: 'INR',
        pageId: null
      };
    }

    const accessToken = creds.accessToken;
    const meta = creds.metadata;
    const extId = creds.externalAccountId ?? '';

    let adAccountId =
      typeof meta['adAccountId'] === 'string' && meta['adAccountId'].startsWith('act_')
        ? meta['adAccountId']
        : extId.startsWith('act_')
          ? extId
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

    const startSched = normalizeStartDateIso(input.startDate);
    const endSched = normalizeEndDateIso(input.endDate, startSched.metaStartTime);

    const targetingObj: Record<string, unknown> = {
      geo_locations: geoLocations,
      age_min: draft.ageMin,
      age_max: draft.ageMax,
      targeting_automation: {
        advantage_audience: 0
      }
    };
    if (draft.gender === 'MALE') {
      targetingObj['genders'] = [1];
    } else if (draft.gender === 'FEMALE') {
      targetingObj['genders'] = [2];
    }

    const adSetFields: Record<string, string> = {
      name: `${draft.campaignName} · Ad Set`,
      campaign_id: campaignId,
      daily_budget: String(budgetMinor),
      billing_event: 'IMPRESSIONS',
      optimization_goal:
        draft.objective === 'OUTCOME_TRAFFIC' || draft.callToActionType === 'CALL_NOW'
          ? 'LINK_CLICKS'
          : 'REACH',
      bid_strategy: 'LOWEST_COST_WITHOUT_CAP',
      targeting: JSON.stringify(targetingObj),
      status: targetStatus
    };
    if (startSched.metaStartTime) {
      adSetFields['start_time'] = startSched.metaStartTime;
    }
    if (endSched.metaEndTime) {
      adSetFields['end_time'] = endSched.metaEndTime;
    }

    const adSetRes = await postMetaForm<{ id: string }>(
      `/${encodeURIComponent(ctx.adAccountId)}/adsets`,
      adSetFields,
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
        ? 'Created as a paused draft in Meta Ads Manager. Tap Approve & Launch when ready.'
        : 'Campaign, Ad Set, and Creative are LIVE in Meta Ads Manager!';

    if (ctx.pageId) {
      const uploadedMedia = input.mediaAssetId
        ? await this.uploadStagedMediaToMeta({
          tenantId,
          adAccountId: ctx.adAccountId,
          accessToken: ctx.accessToken,
          mediaAssetId: input.mediaAssetId,
          title: draft.headline
        })
        : {};

      const webFallbackLink = draft.destinationUrl.startsWith('http')
        ? draft.destinationUrl
        : draft.ctaPhoneNumber
          ? `https://wa.me/${draft.ctaPhoneNumber.replace(/\D/g, '')}`
          : 'https://jeenora.com';

      const ctaSpec =
        draft.callToActionType === 'CALL_NOW'
          ? {
            type: 'CALL_NOW',
            value: { link: draft.destinationUrl }
          }
          : draft.callToActionType === 'WHATSAPP_MESSAGE'
            ? {
              type: 'WHATSAPP_MESSAGE',
              value: { link: webFallbackLink }
            }
            : {
              type: draft.callToActionType,
              value: { link: webFallbackLink }
            };

      const objectStorySpec: Record<string, unknown> = uploadedMedia.videoId
        ? {
          page_id: ctx.pageId,
          video_data: {
            video_id: uploadedMedia.videoId,
            message: draft.primaryText,
            title: draft.headline,
            call_to_action: ctaSpec
          }
        }
        : {
          page_id: ctx.pageId,
          link_data: {
            link: webFallbackLink,
            message: draft.primaryText,
            name: draft.headline,
            ...(uploadedMedia.imageHash ? { image_hash: uploadedMedia.imageHash } : {}),
            call_to_action: ctaSpec
          }
        };

      const creativeRes = await postMetaForm<{ id: string }>(
        `/${encodeURIComponent(ctx.adAccountId)}/adcreatives`,
        {
          name: `${draft.campaignName} · Creative`,
          object_story_spec: JSON.stringify(objectStorySpec)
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
          if (uploadedMedia.note) {
            note = `${note} ${uploadedMedia.note}`;
          }
        } else {
          logger.warn(
            { tenantId, campaignId, adSetId, body: adRes.rawBody },
            'Meta Ad creation failed after Ad Set'
          );
          note = `Campaign & Ad Set created in Meta Ads Manager; attach creative in Ads Manager (${adRes.message}).`;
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
      `https://graph.facebook.com/${META_GRAPH_VERSION}/${encodeURIComponent(ctx.adAccountId)}/campaigns?fields=id,name,objective,status,effective_status,daily_budget,lifetime_budget,created_time&limit=25&access_token=${encodeURIComponent(ctx.accessToken)}`,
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
        lifetime_budget?: string;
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
        lifetimeBudgetMinor: item.lifetime_budget ?? null,
        createdTime: item.created_time ?? null
      }))
    };
  }
}

export const metaAdsService = new MetaAdsService();
