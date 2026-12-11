import { env } from '../../config/env.js';
import { AppError } from '../../utils/appError.js';
import { getPlatformConfig } from '../platform/platformSettings.js';
import type { VoiceCallContext } from './voiceCall.context.js';

export type VoiceProviderKey = 'BOLNA' | 'SARVAM_EXOTEL';

export interface BolnaConfig {
  provider: 'BOLNA';
  apiKey: string;
  agentId: string;
  fromNumber: string | null;
  baseUrl: string;
}

export interface SarvamExotelConfig {
  provider: 'SARVAM_EXOTEL';
  sarvamApiKey: string;
  exotelApiKey: string;
  exotelToken: string;
  exotelSid: string;
  exophone: string;
  subdomain: string;
  voicebotAppId: string | null;
}

export type VoiceProviderConfig = BolnaConfig | SarvamExotelConfig;

export interface VoiceDispatchRequest {
  callId: string;
  toPhone: string;
  context: VoiceCallContext;
  statusCallbackUrl: string;
}

export interface VoiceDispatchResult {
  providerCallId: string;
  raw: Record<string, unknown>;
}

export interface VoiceHttpRequest {
  url: string;
  method: 'POST';
  headers: Record<string, string>;
  body: string;
}

export interface VoiceHttpResponse {
  status: number;
  json: Record<string, unknown>;
}

async function defaultSend(request: VoiceHttpRequest): Promise<VoiceHttpResponse> {
  const res = await fetch(request.url, {
    method: request.method,
    headers: request.headers,
    body: request.body,
    signal: AbortSignal.timeout(15_000)
  });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    const parsed: unknown = text ? JSON.parse(text) : {};
    json = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : { value: parsed };
  } catch {
    json = { raw: text.slice(0, 500) };
  }
  return { status: res.status, json };
}

/** Swappable so scripts/tests can dispatch calls without touching the network. */
export const voiceTransport = {
  send: defaultSend
};

/** Platform-managed calling keys, set by the super admin in Platform Settings (env as fallback). */
export async function managedVoiceConfig(): Promise<VoiceProviderConfig | null> {
  const { voice } = await getPlatformConfig();
  const bolna: BolnaConfig | null =
    voice.bolnaApiKey && voice.bolnaAgentId
      ? {
          provider: 'BOLNA',
          apiKey: voice.bolnaApiKey,
          agentId: voice.bolnaAgentId,
          fromNumber: voice.bolnaFromNumber,
          baseUrl: env.BOLNA_API_BASE_URL
        }
      : null;
  const sarvam: SarvamExotelConfig | null =
    voice.sarvamApiKey && voice.exotelApiKey && voice.exotelToken && voice.exotelSid && voice.exophone
      ? {
          provider: 'SARVAM_EXOTEL',
          sarvamApiKey: voice.sarvamApiKey,
          exotelApiKey: voice.exotelApiKey,
          exotelToken: voice.exotelToken,
          exotelSid: voice.exotelSid,
          exophone: voice.exophone,
          subdomain: voice.exotelSubdomain,
          voicebotAppId: voice.exotelVoicebotAppId
        }
      : null;

  if (voice.provider === 'bolna') {
    return bolna;
  }
  if (voice.provider === 'sarvam_exotel') {
    return sarvam;
  }
  return bolna ?? sarvam;
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

/**
 * BYOK: non-secret ids live in integration metadata, secrets in the encrypted apiKey
 * (a raw Bolna key, or a JSON object of secrets for Sarvam + Exotel).
 */
export function byokVoiceConfig(
  apiKey: string | null,
  metadata: Record<string, unknown>
): VoiceProviderConfig | null {
  if (!apiKey) {
    return null;
  }
  let secrets: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(apiKey);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      secrets = parsed as Record<string, unknown>;
    }
  } catch {
    secrets = { bolnaApiKey: apiKey };
  }
  const provider = (str(metadata['provider']) ?? 'BOLNA').toUpperCase();

  if (provider === 'SARVAM_EXOTEL') {
    const sarvamApiKey = str(secrets['sarvamApiKey']);
    const exotelApiKey = str(secrets['exotelApiKey']) ?? str(metadata['exotelApiKey']);
    const exotelToken = str(secrets['exotelToken']);
    const exotelSid = str(metadata['exotelSid']) ?? str(secrets['exotelSid']);
    const exophone = str(metadata['exophone']) ?? str(secrets['exophone']);
    if (!sarvamApiKey || !exotelApiKey || !exotelToken || !exotelSid || !exophone) {
      return null;
    }
    return {
      provider: 'SARVAM_EXOTEL',
      sarvamApiKey,
      exotelApiKey,
      exotelToken,
      exotelSid,
      exophone,
      subdomain: str(metadata['exotelSubdomain']) ?? 'api.exotel.com',
      voicebotAppId: str(metadata['voicebotAppId'])
    };
  }

  const bolnaKey = str(secrets['bolnaApiKey']) ?? str(secrets['apiKey']);
  const agentId = str(metadata['agentId']) ?? str(secrets['agentId']);
  if (!bolnaKey || !agentId) {
    return null;
  }
  return {
    provider: 'BOLNA',
    apiKey: bolnaKey,
    agentId,
    fromNumber: str(metadata['fromNumber']),
    baseUrl: 'https://api.bolna.ai'
  };
}

function providerError(provider: VoiceProviderKey, res: VoiceHttpResponse): AppError {
  const message =
    str(res.json['message']) ?? str(res.json['error']) ?? str((res.json['RestException'] as Record<string, unknown> | undefined)?.['Message']) ?? `HTTP ${res.status}`;
  return new AppError(502, 'VOICE_PROVIDER_ERROR', `${provider === 'BOLNA' ? 'Bolna' : 'Exotel'} rejected the call: ${message}`, {
    hint: 'Check the voice provider keys and that the number can receive calls.',
    recovery: 'RETRY'
  });
}

export function buildBolnaRequest(config: BolnaConfig, req: VoiceDispatchRequest): VoiceHttpRequest {
  return {
    url: `${config.baseUrl.replace(/\/+$/, '')}/call`,
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.apiKey}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      agent_id: config.agentId,
      recipient_phone_number: req.toPhone,
      ...(config.fromNumber ? { from_phone_number: config.fromNumber } : {}),
      user_data: {
        ...req.context.variables,
        jeenu_call_id: req.callId,
        webhook_url: req.statusCallbackUrl
      }
    })
  };
}

export function buildExotelRequest(config: SarvamExotelConfig, req: VoiceDispatchRequest): VoiceHttpRequest {
  const flowUrl = config.voicebotAppId
    ? `http://my.exotel.com/${config.exotelSid}/exoml/start_voice/${config.voicebotAppId}`
    : null;
  const form = new URLSearchParams({
    From: req.toPhone,
    CallerId: config.exophone,
    CallType: 'trans',
    StatusCallback: req.statusCallbackUrl,
    'StatusCallbackEvents[0]': 'terminal',
    StatusCallbackContentType: 'application/json',
    CustomField: req.callId,
    TimeLimit: '600'
  });
  if (flowUrl) {
    form.set('Url', flowUrl);
  }
  const basic = Buffer.from(`${config.exotelApiKey}:${config.exotelToken}`).toString('base64');
  return {
    url: `https://${config.subdomain}/v1/Accounts/${config.exotelSid}/Calls/connect.json`,
    method: 'POST',
    headers: {
      Authorization: `Basic ${basic}`,
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    body: form.toString()
  };
}

export async function dispatchProviderCall(
  config: VoiceProviderConfig,
  req: VoiceDispatchRequest
): Promise<VoiceDispatchResult> {
  const httpRequest = config.provider === 'BOLNA' ? buildBolnaRequest(config, req) : buildExotelRequest(config, req);
  const res = await voiceTransport.send(httpRequest);
  if (res.status < 200 || res.status >= 300) {
    throw providerError(config.provider, res);
  }
  const providerCallId =
    config.provider === 'BOLNA'
      ? str(res.json['execution_id']) ?? str(res.json['id']) ?? str(res.json['call_id'])
      : str((res.json['Call'] as Record<string, unknown> | undefined)?.['Sid']) ?? str(res.json['Sid']);
  if (!providerCallId) {
    throw providerError(config.provider, { status: 502, json: { message: 'No call id returned' } });
  }
  return { providerCallId, raw: res.json };
}
