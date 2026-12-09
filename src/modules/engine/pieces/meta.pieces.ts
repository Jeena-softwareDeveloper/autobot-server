import { whatsappService } from '../../whatsapp/whatsapp.service.js';
import { metaAdsService } from '../../tenants/metaAds.service.js';
import { z } from 'zod';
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
  const me = await fetchMetaJson<{ id?: string; name?: string }>('/me?fields=id,name', accessToken);
  return {
    externalAccountId: me.id ?? 'meta_user',
    accountLabel: me.name ?? 'Meta Business Account'
  };
}

export const metaAdsPiece: EnginePieceDefinition = {
  appKey: 'meta_ads',
  displayName: 'Meta Ads',
  description: 'Create, launch, pause, and monitor Facebook & Instagram Ad campaigns.',
  category: 'MARKETING',
  authType: 'OAUTH2',
  authUrl: 'https://www.facebook.com/v21.0/dialog/oauth',
  tokenUrl: 'https://graph.facebook.com/v21.0/oauth/access_token',
  scopes: ['ads_read', 'ads_management', 'business_management'],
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
      key: 'list_campaigns',
      name: 'List Meta Ad Campaigns',
      description: 'Fetch active and paused Meta Ad campaigns from the connected Ad Account.',
      inputSchema: z.object({}),
      execute: async (_input, credentials) => {
        return metaAdsService.listCampaigns(credentials.tenantId);
      }
    },
    {
      key: 'toggle_campaign_status',
      name: 'Update Campaign Status',
      description: 'Activate or pause an existing Meta Ad campaign by ID.',
      inputSchema: z.object({
        campaignId: z.string().trim().min(3),
        status: z.enum(['ACTIVE', 'PAUSED'])
      }),
      execute: async (input, credentials) => {
        return metaAdsService.updateCampaignStatus(
          credentials.tenantId,
          String(input['campaignId']),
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
  category: 'COMMUNICATION',
  authType: 'OAUTH2',
  authUrl: 'https://www.facebook.com/v21.0/dialog/oauth',
  tokenUrl: 'https://graph.facebook.com/v21.0/oauth/access_token',
  scopes: ['whatsapp_business_management', 'whatsapp_business_messaging'],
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
    }
  ]
};
