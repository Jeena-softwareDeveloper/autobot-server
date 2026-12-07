import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import { requestJson } from '../../integrations/httpClient.js';
import { parseMetaErrorMessage } from '../../integrations/metaError.js';
import { AppError } from '../../utils/appError.js';
import {
  decryptSecret,
  encryptSecret,
  signState,
  verifyState
} from '../../utils/crypto.js';
import { whatsappRepository } from './whatsapp.repository.js';
import type { WhatsAppCallbackQuery } from './whatsapp.validation.js';

interface WhatsAppEmbeddedState extends Record<string, unknown> {
  tenantId: string;
  profileId: string;
  provider: 'WHATSAPP_CLOUD';
}

interface DebugTokenResponse {
  data?: {
    granular_scopes?: Array<{
      scope?: string;
      target_ids?: string[];
    }>;
  };
}

interface BusinessesResponse {
  data?: Array<{
    id?: string;
    name?: string;
    owned_whatsapp_business_accounts?: {
      data?: Array<{
        id?: string;
        name?: string;
      }>;
    };
  }>;
}

interface PhoneNumbersResponse {
  data?: Array<{
    id?: string;
    display_phone_number?: string;
    verified_name?: string;
  }>;
}

export interface WhatsAppMessagePayload {
  type: 'text';
  text: {
    body: string;
    preview_url?: boolean;
  };
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function assertWhatsAppEmbeddedConfig(): {
  appId: string;
  appSecret: string;
  configId: string;
  redirectUri: string;
} {
  if (
    !env.META_APP_ID ||
    !/^\d+$/.test(env.META_APP_ID) ||
    !env.META_APP_SECRET ||
    !env.META_WA_CONFIG_ID ||
    !env.META_WA_REDIRECT_URI
  ) {
    throw AppError.internal(
      'WhatsApp Embedded Signup is not configured on server',
      'WHATSAPP_OAUTH_NOT_CONFIGURED'
    );
  }

  return {
    appId: env.META_APP_ID,
    appSecret: env.META_APP_SECRET,
    configId: env.META_WA_CONFIG_ID,
    redirectUri: env.META_WA_REDIRECT_URI
  };
}

export function renderWhatsAppCallbackHtml(params: {
  title: string;
  message: string;
  deepLinkUrl: string;
  isError?: boolean;
}): string {
  const accent = params.isError ? '#DC2626' : '#16A34A';
  const safeDeepLink = escapeHtml(params.deepLinkUrl);

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="refresh" content="0;url=${safeDeepLink}" />
  <title>Jeenora AI — WhatsApp Connection</title>
</head>
<body style="margin:0;padding:24px;background:#F8FAFC;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#0F172A;">
  <div style="max-width:420px;margin:48px auto;background:#FFFFFF;border:1px solid #E2E8F0;border-radius:16px;padding:24px;text-align:center;">
    <div style="width:44px;height:44px;margin:0 auto 14px;border-radius:12px;background:${accent};color:#FFFFFF;font-size:20px;font-weight:700;line-height:44px;">${params.isError ? '!' : '✓'}</div>
    <h1 style="margin:0 0 8px;font-size:18px;font-weight:700;color:#0F172A;">${escapeHtml(params.title)}</h1>
    <p style="margin:0 0 18px;font-size:13.5px;color:#64748B;">${escapeHtml(params.message)}</p>
    <a href="${safeDeepLink}" style="display:inline-block;background:#0052CC;color:#FFFFFF;text-decoration:none;font-size:14px;font-weight:600;padding:10px 20px;border-radius:999px;">Return to Jeenora AI</a>
  </div>
  <script>window.location.replace(${JSON.stringify(params.deepLinkUrl)});</script>
</body>
</html>`;
}

function buildWhatsAppErrorResult(title: string, reason: string): {
  deepLinkUrl: string;
  html: string;
  isError: boolean;
} {
  const deepLinkUrl = `${env.APP_DEEP_LINK_SCHEME}://oauth/whatsapp?status=error&reason=${encodeURIComponent(reason)}`;
  return {
    deepLinkUrl,
    html: renderWhatsAppCallbackHtml({
      title,
      message: reason,
      deepLinkUrl,
      isError: true
    }),
    isError: true
  };
}

export class WhatsAppService {
  async getStatus(tenantId: string) {
    const conn = await whatsappRepository.findSafeByTenantId(tenantId);
    if (!conn) {
      return {
        status: 'DISCONNECTED' as const,
        wabaId: null,
        phoneNumberId: null,
        displayPhoneNumber: null,
        verifiedName: null,
        connectedAt: null
      };
    }

    return {
      status: conn.status,
      wabaId: conn.wabaId,
      phoneNumberId: conn.phoneNumberId,
      displayPhoneNumber: conn.displayPhoneNumber,
      verifiedName: conn.verifiedName,
      connectedAt: conn.connectedAt
    };
  }

  buildConnectUrl(
    tenantId: string,
    profileId: string
  ): { authUrl: string; authorizationUrl: string } {
    const cfg = assertWhatsAppEmbeddedConfig();

    const state = signState<WhatsAppEmbeddedState>({
      tenantId,
      profileId,
      provider: 'WHATSAPP_CLOUD'
    });

    const params = new URLSearchParams({
      client_id: cfg.appId,
      redirect_uri: cfg.redirectUri,
      config_id: cfg.configId,
      response_type: 'code',
      override_default_response_type: 'true',
      state
    });

    const authUrl = `https://www.facebook.com/v21.0/dialog/oauth?${params.toString()}`;
    return { authUrl, authorizationUrl: authUrl };
  }

  async handleCallback(query: WhatsAppCallbackQuery): Promise<{
    deepLinkUrl: string;
    html: string;
    isError: boolean;
  }> {
    const state = verifyState<WhatsAppEmbeddedState>(query.state);
    if (state.provider !== 'WHATSAPP_CLOUD' || !state.tenantId || !state.profileId) {
      throw AppError.badRequest('Invalid WhatsApp OAuth state', 'INVALID_OAUTH_STATE');
    }

    if (query.error || !query.code) {
      const reason = query.error_description ?? query.error ?? 'missing_code';
      return buildWhatsAppErrorResult('WhatsApp Connection Cancelled', reason);
    }

    try {
      const cfg = assertWhatsAppEmbeddedConfig();

      const tokenParams = new URLSearchParams({
        client_id: cfg.appId,
        client_secret: cfg.appSecret,
        redirect_uri: cfg.redirectUri,
        code: query.code
      });

      const tokenRes = await fetch(
        `https://graph.facebook.com/v21.0/oauth/access_token?${tokenParams.toString()}`,
        { method: 'GET', signal: AbortSignal.timeout(12000) }
      );

      if (!tokenRes.ok) {
        const errBody = await tokenRes.text().catch(() => '');
        logger.error(
          { status: tokenRes.status, body: errBody },
          'WhatsApp OAuth code exchange failed'
        );
        throw AppError.badGateway(
          parseMetaErrorMessage(errBody) ?? 'Failed to exchange WhatsApp Embedded Signup code',
          'WHATSAPP_OAUTH_EXCHANGE_FAILED'
        );
      }

      const tokenJson = (await tokenRes.json()) as { access_token?: string };
      const accessToken = tokenJson.access_token;
      if (!accessToken) {
        throw AppError.badGateway(
          'Meta response missing WhatsApp access token',
          'WHATSAPP_OAUTH_INVALID'
        );
      }

      const wabaId = await this.resolveGrantedWabaId(
        accessToken,
        cfg.appId,
        cfg.appSecret
      );

      const phoneRes = await fetch(
        `https://graph.facebook.com/v21.0/${encodeURIComponent(wabaId)}/phone_numbers?fields=id,display_phone_number,verified_name&access_token=${encodeURIComponent(accessToken)}`,
        { method: 'GET', signal: AbortSignal.timeout(12000) }
      );

      if (!phoneRes.ok) {
        const errBody = await phoneRes.text().catch(() => '');
        logger.error(
          { status: phoneRes.status, body: errBody, wabaId },
          'WhatsApp phone_numbers fetch failed'
        );
        throw AppError.badGateway(
          parseMetaErrorMessage(errBody) ?? 'Failed to fetch WhatsApp Business phone numbers',
          'WHATSAPP_PHONE_FETCH_FAILED'
        );
      }

      const phoneJson = (await phoneRes.json()) as PhoneNumbersResponse;
      const primaryPhone = phoneJson.data?.[0];
      if (!primaryPhone?.id || !primaryPhone.display_phone_number) {
        throw AppError.badGateway(
          'No active WhatsApp phone number found in selected WABA',
          'WHATSAPP_PHONE_NOT_FOUND'
        );
      }

      const subRes = await fetch(
        `https://graph.facebook.com/v21.0/${encodeURIComponent(wabaId)}/subscribed_apps`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`
          },
          signal: AbortSignal.timeout(10000)
        }
      );

      if (!subRes.ok) {
        const subErr = await subRes.text().catch(() => '');
        logger.warn(
          { status: subRes.status, body: subErr, wabaId },
          'WhatsApp subscribed_apps registration returned non-OK status'
        );
      }

      const accessTokenEncrypted = encryptSecret(accessToken);

      await whatsappRepository.upsertConnection({
        tenantId: state.tenantId,
        connectedByProfileId: state.profileId,
        wabaId,
        phoneNumberId: primaryPhone.id,
        displayPhoneNumber: primaryPhone.display_phone_number,
        verifiedName: primaryPhone.verified_name ?? null,
        accessTokenEncrypted
      });

      const deepLinkUrl = `${env.APP_DEEP_LINK_SCHEME}://oauth/whatsapp?status=connected&phone=${encodeURIComponent(primaryPhone.display_phone_number)}`;
      return {
        deepLinkUrl,
        html: renderWhatsAppCallbackHtml({
          title: 'WhatsApp Connected',
          message: `Connected ${primaryPhone.display_phone_number} — Returning to Jeenora AI...`,
          deepLinkUrl,
          isError: false
        }),
        isError: false
      };
    } catch (err) {
      const reason =
        err instanceof Error ? err.message : 'Failed to complete WhatsApp connection';
      logger.error({ err, tenantId: state.tenantId }, 'WhatsApp OAuth callback failed');
      return buildWhatsAppErrorResult('WhatsApp Connection Failed', reason);
    }
  }

  private async resolveGrantedWabaId(
    accessToken: string,
    appId: string,
    appSecret: string
  ): Promise<string> {
    const debugRes = await fetch(
      `https://graph.facebook.com/v21.0/debug_token?input_token=${encodeURIComponent(accessToken)}&access_token=${encodeURIComponent(`${appId}|${appSecret}`)}`,
      { method: 'GET', signal: AbortSignal.timeout(10000) }
    );

    if (debugRes.ok) {
      const debugJson = (await debugRes.json()) as DebugTokenResponse;
      const scopes = debugJson.data?.granular_scopes ?? [];
      for (const item of scopes) {
        if (
          (item.scope === 'whatsapp_business_management' ||
            item.scope === 'whatsapp_business_messaging') &&
          item.target_ids &&
          item.target_ids[0]
        ) {
          return item.target_ids[0];
        }
      }
    } else {
      const errBody = await debugRes.text().catch(() => '');
      logger.warn(
        { status: debugRes.status, body: errBody },
        'WhatsApp debug_token check failed'
      );
    }

    const bizRes = await fetch(
      `https://graph.facebook.com/v21.0/me/businesses?fields=id,name,owned_whatsapp_business_accounts{id,name}&access_token=${encodeURIComponent(accessToken)}`,
      { method: 'GET', signal: AbortSignal.timeout(10000) }
    );

    if (bizRes.ok) {
      const bizJson = (await bizRes.json()) as BusinessesResponse;
      for (const biz of bizJson.data ?? []) {
        const waba = biz.owned_whatsapp_business_accounts?.data?.[0]?.id;
        if (waba) {
          return waba;
        }
      }
    } else {
      const errBody = await bizRes.text().catch(() => '');
      logger.warn(
        { status: bizRes.status, body: errBody },
        'WhatsApp me/businesses fallback lookup failed'
      );
    }

    throw AppError.badGateway(
      'Unable to resolve WhatsApp Business Account ID from Meta grant',
      'WHATSAPP_WABA_NOT_FOUND'
    );
  }

  async disconnect(tenantId: string): Promise<{ disconnected: true }> {
    const disconnected = await whatsappRepository.disconnectByTenantId(tenantId);
    if (!disconnected) {
      throw AppError.notFound('WhatsApp connection not found', 'WHATSAPP_NOT_CONNECTED');
    }
    return { disconnected: true };
  }

  async sendWhatsAppMessage(
    tenantId: string,
    to: string,
    payload: WhatsAppMessagePayload
  ): Promise<{ externalMessageId: string }> {
    const conn = await whatsappRepository.findConnectedWithSecretByTenantId(tenantId);
    if (!conn || !conn.accessTokenEncrypted) {
      throw AppError.badRequest(
        'WhatsApp Business is not connected for this workspace',
        'WHATSAPP_NOT_CONNECTED'
      );
    }

    const accessToken = decryptSecret(conn.accessTokenEncrypted);
    const recipientDigits = to.replace(/^\+/, '');
    const endpoint = `https://graph.facebook.com/v21.0/${encodeURIComponent(conn.phoneNumberId)}/messages`;

    const response = await requestJson<{ messages?: Array<{ id?: string }> }>(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`
      },
      body: {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: recipientDigits,
        ...payload
      },
      timeoutMs: 15000
    });

    const externalMessageId = response.messages?.[0]?.id;
    if (!externalMessageId) {
      throw AppError.badGateway(
        'WhatsApp Cloud API response missing message id',
        'WHATSAPP_SEND_FAILED'
      );
    }

    return { externalMessageId };
  }
}

export const whatsappService = new WhatsAppService();
