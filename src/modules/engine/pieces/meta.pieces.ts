import { z } from 'zod';
import { parseMetaErrorMessage } from '../../../integrations/metaError.js';
import { metaAdsService } from '../../tenants/metaAds.service.js';
import { whatsappService } from '../../whatsapp/whatsapp.service.js';
import type { EnginePieceDefinition } from './types.js';

const GRAPH_BASE = 'https://graph.facebook.com/v21.0';

async function fetchMetaJson<T>(
  path: string,
  accessToken: string,
  options?: { method?: 'GET' | 'POST'; body?: Record<string, string> }
): Promise<T> {
  const isPost = options?.method === 'POST';
  const res = await fetch(`${GRAPH_BASE}${path}`, {
    method: options?.method ?? 'GET',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      ...(isPost ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {})
    },
    ...(isPost && options?.body
      ? { body: new URLSearchParams(options.body).toString() }
      : {}),
    signal: AbortSignal.timeout(12000)
  });

  const raw = await res.text().catch(() => '');
  if (!res.ok) {
    throw new Error(parseMetaErrorMessage(raw) ?? `Meta Graph HTTP ${res.status}`);
  }
  return JSON.parse(raw) as T;
}

async function resolveMetaProfile(accessToken: string) {
  const me = await fetchMetaJson<{ id?: string; name?: string }>(
    '/me?fields=id,name',
    accessToken
  );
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
        targetAudience: z.string().trim().min(2).max(160).optional(),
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

export const facebookPagesPiece: EnginePieceDefinition = {
  appKey: 'facebook_pages',
  displayName: 'Facebook Pages',
  description: 'Manage Facebook Pages, list pages, and publish posts for your business.',
  category: 'MARKETING',
  authType: 'OAUTH2',
  authUrl: 'https://www.facebook.com/v21.0/dialog/oauth',
  tokenUrl: 'https://graph.facebook.com/oauth/access_token',
  scopes: ['pages_show_list', 'pages_manage_posts', 'business_management', 'pages_read_engagement'],
  resolveAccountInfo: resolveMetaProfile,
  actions: [
    {
      key: 'list_managed_pages',
      name: 'List Managed Pages',
      description: 'List Facebook Pages managed by the connected account.',
      inputSchema: z.object({}),
      execute: async (_input, credentials) => {
        if (!credentials.accessToken) throw new Error('Missing Facebook Pages access token');
        return fetchMetaJson<{ data: Array<{ id: string; name: string }> }>(
          '/me/accounts?fields=id,name,category',
          credentials.accessToken
        );
      }
    },
    {
      key: 'create_page_post',
      name: 'Publish Facebook Page Post',
      description: 'Publish a text/link post to a connected Facebook Page.',
      requiresApproval: true,
      previewType: 'SOCIAL_POST_PREVIEW',
      inputSchema: z.object({
        pageId: z.string().trim().min(2).optional(),
        message: z.string().trim().min(3).max(2000),
        link: z.string().url().optional()
      }),
      execute: async (input, credentials) => {
        if (!credentials.accessToken) throw new Error('Missing Facebook Pages access token');
        const pagesRes = await fetchMetaJson<{
          data?: Array<{ id: string; name: string; access_token?: string }>;
        }>('/me/accounts?fields=id,name,access_token', credentials.accessToken);
        const requestedId = typeof input['pageId'] === 'string' ? input['pageId'] : undefined;
        const page =
          (requestedId ? pagesRes.data?.find((p) => p.id === requestedId) : undefined) ??
          pagesRes.data?.[0];
        if (!page?.id || !page.access_token) {
          throw new Error('No managed Facebook Page found on connected account');
        }
        const postBody: Record<string, string> = {
          message: String(input['message'])
        };
        if (typeof input['link'] === 'string') {
          postBody['link'] = input['link'];
        }
        const posted = await fetchMetaJson<{ id: string }>(
          `/${encodeURIComponent(page.id)}/feed`,
          page.access_token,
          { method: 'POST', body: postBody }
        );
        return { postId: posted.id, pageId: page.id, pageName: page.name };
      }
    }
  ]
};

export const facebookLeadsPiece: EnginePieceDefinition = {
  appKey: 'facebook_leads',
  displayName: 'Facebook Leads',
  description: 'Capture and fetch Meta Lead Ad forms and instant lead submissions.',
  category: 'MARKETING',
  authType: 'OAUTH2',
  authUrl: 'https://www.facebook.com/v21.0/dialog/oauth',
  tokenUrl: 'https://graph.facebook.com/oauth/access_token',
  scopes: ['pages_show_list', 'leads_retrieval', 'pages_manage_ads', 'pages_read_engagement'],
  resolveAccountInfo: resolveMetaProfile,
  actions: [
    {
      key: 'list_lead_forms',
      name: 'List Page Lead Forms',
      description: 'Fetch Facebook Lead Generation forms on managed pages.',
      inputSchema: z.object({
        pageId: z.string().trim().optional()
      }),
      execute: async (input, credentials) => {
        if (!credentials.accessToken) throw new Error('Missing Facebook Leads access token');
        const pagesRes = await fetchMetaJson<{
          data?: Array<{ id: string; name: string; access_token?: string }>;
        }>('/me/accounts?fields=id,name,access_token', credentials.accessToken);
        const requestedId = typeof input['pageId'] === 'string' ? input['pageId'] : undefined;
        const page =
          (requestedId ? pagesRes.data?.find((p) => p.id === requestedId) : undefined) ??
          pagesRes.data?.[0];
        if (!page?.id || !page.access_token) {
          return { forms: [] };
        }
        const forms = await fetchMetaJson<{ data?: Array<{ id: string; name: string; status?: string }> }>(
          `/${encodeURIComponent(page.id)}/leadgen_forms?fields=id,name,status`,
          page.access_token
        );
        return { pageId: page.id, pageName: page.name, forms: forms.data ?? [] };
      }
    }
  ]
};

export const instagramBusinessPiece: EnginePieceDefinition = {
  appKey: 'instagram_business',
  displayName: 'Instagram Business',
  description: 'Publish Instagram Business posts, list media, and check profile insights.',
  category: 'MARKETING',
  authType: 'OAUTH2',
  authUrl: 'https://www.facebook.com/v21.0/dialog/oauth',
  tokenUrl: 'https://graph.facebook.com/oauth/access_token',
  scopes: [
    'instagram_basic',
    'instagram_content_publish',
    'instagram_manage_comments',
    'instagram_manage_insights',
    'business_management',
    'pages_show_list',
    'pages_read_engagement'
  ],
  resolveAccountInfo: resolveMetaProfile,
  actions: [
    {
      key: 'list_recent_media',
      name: 'List Instagram Media',
      description: 'Fetch recent Instagram posts and engagement metrics.',
      inputSchema: z.object({}),
      execute: async (_input, credentials) => {
        if (!credentials.accessToken) throw new Error('Missing Instagram access token');
        const pages = await fetchMetaJson<{
          data?: Array<{ id: string; instagram_business_account?: { id: string; username?: string } }>;
        }>('/me/accounts?fields=id,instagram_business_account{id,username}', credentials.accessToken);
        const igAccount = pages.data?.find((p) => p.instagram_business_account?.id)?.instagram_business_account;
        if (!igAccount?.id) {
          throw new Error('No Instagram Business account linked to your Facebook Page');
        }
        const media = await fetchMetaJson<{ data?: Array<Record<string, unknown>> }>(
          `/${encodeURIComponent(igAccount.id)}/media?fields=id,caption,media_type,permalink,timestamp,like_count,comments_count&limit=10`,
          credentials.accessToken
        );
        return { igAccountId: igAccount.id, username: igAccount.username, media: media.data ?? [] };
      }
    },
    {
      key: 'publish_photo_post',
      name: 'Publish Instagram Post',
      description: 'Publish an image post with caption to connected Instagram Business account.',
      requiresApproval: true,
      previewType: 'SOCIAL_POST_PREVIEW',
      inputSchema: z.object({
        imageUrl: z.string().url(),
        caption: z.string().trim().min(1).max(2200)
      }),
      execute: async (input, credentials) => {
        if (!credentials.accessToken) throw new Error('Missing Instagram access token');
        const pages = await fetchMetaJson<{
          data?: Array<{ id: string; instagram_business_account?: { id: string } }>;
        }>('/me/accounts?fields=id,instagram_business_account{id}', credentials.accessToken);
        const igAccountId = pages.data?.find((p) => p.instagram_business_account?.id)?.instagram_business_account?.id;
        if (!igAccountId) {
          throw new Error('No linked Instagram Business account found');
        }
        const container = await fetchMetaJson<{ id: string }>(
          `/${encodeURIComponent(igAccountId)}/media`,
          credentials.accessToken,
          {
            method: 'POST',
            body: {
              image_url: String(input['imageUrl']),
              caption: String(input['caption'])
            }
          }
        );
        const published = await fetchMetaJson<{ id: string }>(
          `/${encodeURIComponent(igAccountId)}/media_publish`,
          credentials.accessToken,
          {
            method: 'POST',
            body: { creation_id: container.id }
          }
        );
        return { igAccountId, mediaId: published.id };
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
