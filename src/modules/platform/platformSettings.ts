import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import { pgPool, prisma } from '../../config/prisma.js';
import { AppError } from '../../utils/appError.js';
import { decryptSecret, encryptSecret } from '../../utils/crypto.js';
import { ensureWorkflowTablesOnce } from '../workflows/workflow.schema.js';

type SettingType = 'string' | 'secret' | 'number' | 'boolean' | 'model' | 'host' | 'path' | 'select';

interface SettingDef {
  key: string;
  group: 'gemini' | 'storage' | 'voice';
  label: string;
  type: SettingType;
  help?: string;
  min?: number;
  max?: number;
  options?: readonly string[];
}

export const PLATFORM_SETTING_DEFS = [
  { key: 'GEMINI_API_KEY', group: 'gemini', label: 'Gemini API key', type: 'secret' },
  {
    key: 'GEMINI_VISION_MODEL',
    group: 'gemini',
    label: 'Read model (photos & documents)',
    type: 'model',
    help: 'Low-cost model, e.g. gemini-3.5-flash-lite'
  },
  {
    key: 'GEMINI_IMAGE_MODEL',
    group: 'gemini',
    label: 'Image generation model',
    type: 'model',
    help: 'e.g. gemini-3.1-flash-lite-image'
  },
  { key: 'FTP_HOST', group: 'storage', label: 'FTP host', type: 'host' },
  { key: 'FTP_PORT', group: 'storage', label: 'FTP port', type: 'number', min: 1, max: 65535 },
  { key: 'FTP_USER', group: 'storage', label: 'FTP username', type: 'string' },
  { key: 'FTP_PASSWORD', group: 'storage', label: 'FTP password', type: 'secret' },
  {
    key: 'FTP_SECURE',
    group: 'storage',
    label: 'Use FTPS (TLS)',
    type: 'boolean',
    help: 'Turn on after enabling TLS in Pure-FTPd'
  },
  {
    key: 'FTP_BASE_DIR',
    group: 'storage',
    label: 'Base folder',
    type: 'path',
    help: 'Folder inside the FTP account, e.g. /jeenora-files'
  },
  {
    key: 'TENANT_STORAGE_LIMIT_MB',
    group: 'storage',
    label: 'Storage per business (MB)',
    type: 'number',
    min: 10,
    max: 100000
  },
  {
    key: 'VOICE_PROVIDER',
    group: 'voice',
    label: 'Calling provider',
    type: 'select',
    options: ['bolna', 'sarvam_exotel'],
    help: 'Leave empty to use whichever provider has complete keys'
  },
  { key: 'BOLNA_API_KEY', group: 'voice', label: 'Bolna API key', type: 'secret' },
  { key: 'BOLNA_AGENT_ID', group: 'voice', label: 'Bolna agent ID', type: 'string' },
  {
    key: 'BOLNA_FROM_NUMBER',
    group: 'voice',
    label: 'Bolna caller ID',
    type: 'string',
    help: 'Optional, e.g. +9180XXXXXXXX'
  },
  { key: 'SARVAM_API_KEY', group: 'voice', label: 'Sarvam API key', type: 'secret' },
  { key: 'EXOTEL_API_KEY', group: 'voice', label: 'Exotel API key', type: 'string' },
  { key: 'EXOTEL_TOKEN', group: 'voice', label: 'Exotel API token', type: 'secret' },
  { key: 'EXOTEL_SID', group: 'voice', label: 'Exotel account SID', type: 'string' },
  { key: 'EXOTEL_EXOPHONE', group: 'voice', label: 'Exotel ExoPhone', type: 'string' },
  {
    key: 'EXOTEL_SUBDOMAIN',
    group: 'voice',
    label: 'Exotel API host',
    type: 'host',
    help: 'api.exotel.com or api.in.exotel.com'
  },
  {
    key: 'EXOTEL_VOICEBOT_APP_ID',
    group: 'voice',
    label: 'Exotel voicebot app ID',
    type: 'string',
    help: 'Call flow that hands the call to the Sarvam agent'
  },
  {
    key: 'VOICE_WEBHOOK_SECRET',
    group: 'voice',
    label: 'Call webhook secret',
    type: 'secret',
    help: 'At least 16 characters; same value in the provider webhook settings'
  }
] as const satisfies readonly SettingDef[];

export type PlatformSettingKey = (typeof PLATFORM_SETTING_DEFS)[number]['key'];

const DEF_BY_KEY = new Map<string, SettingDef>(PLATFORM_SETTING_DEFS.map((d) => [d.key, d]));

export interface PlatformConfig {
  geminiApiKey: string | null;
  geminiVisionModel: string;
  geminiImageModel: string;
  ftp: {
    host: string | null;
    port: number;
    user: string | null;
    password: string | null;
    secure: boolean;
    baseDir: string;
  };
  storageLimitMb: number;
  voice: {
    provider: 'bolna' | 'sarvam_exotel' | null;
    bolnaApiKey: string | null;
    bolnaAgentId: string | null;
    bolnaFromNumber: string | null;
    sarvamApiKey: string | null;
    exotelApiKey: string | null;
    exotelToken: string | null;
    exotelSid: string | null;
    exophone: string | null;
    exotelSubdomain: string;
    exotelVoicebotAppId: string | null;
    webhookSecret: string | null;
  };
}

// Other server processes (workers) pick up admin changes within this window.
const CACHE_TTL_MS = 30_000;
let cache: { loadedAt: number; values: Map<string, string> } | null = null;
let loading: Promise<Map<string, string>> | null = null;

async function loadOverrides(): Promise<Map<string, string>> {
  if (cache && Date.now() - cache.loadedAt < CACHE_TTL_MS) {
    return cache.values;
  }
  if (!loading) {
    loading = (async () => {
      await ensureWorkflowTablesOnce();
      const result = await pgPool.query<{ key: string; valueEncrypted: string }>(
        'SELECT "key", "valueEncrypted" FROM "PlatformSetting"'
      );
      const values = new Map<string, string>();
      for (const row of result.rows) {
        try {
          values.set(row.key, decryptSecret(row.valueEncrypted));
        } catch (err) {
          logger.error({ err, key: row.key }, 'Platform setting could not be decrypted; using env fallback');
        }
      }
      cache = { loadedAt: Date.now(), values };
      return values;
    })().finally(() => {
      loading = null;
    });
  }
  return loading;
}

function envValue(key: PlatformSettingKey): string {
  const raw = (env as Record<string, unknown>)[key];
  return raw === undefined || raw === null ? '' : String(raw);
}

function effective(overrides: Map<string, string>, key: PlatformSettingKey): string {
  const override = overrides.get(key);
  return override !== undefined && override !== '' ? override : envValue(key);
}

export async function getPlatformConfig(): Promise<PlatformConfig> {
  let overrides: Map<string, string>;
  try {
    overrides = await loadOverrides();
  } catch (err) {
    logger.warn({ err }, 'Platform settings unavailable; using env values');
    overrides = new Map();
  }
  const get = (key: PlatformSettingKey): string => effective(overrides, key);
  return {
    geminiApiKey: get('GEMINI_API_KEY') || null,
    geminiVisionModel: get('GEMINI_VISION_MODEL') || 'gemini-3.5-flash-lite',
    geminiImageModel: get('GEMINI_IMAGE_MODEL') || 'gemini-3.1-flash-lite-image',
    ftp: {
      host: get('FTP_HOST') || null,
      port: Number(get('FTP_PORT')) || 21,
      user: get('FTP_USER') || null,
      password: get('FTP_PASSWORD') || null,
      secure: get('FTP_SECURE') === 'true',
      baseDir: get('FTP_BASE_DIR') || '/jeenora-files'
    },
    storageLimitMb: Number(get('TENANT_STORAGE_LIMIT_MB')) || 200,
    voice: {
      provider:
        get('VOICE_PROVIDER') === 'bolna' || get('VOICE_PROVIDER') === 'sarvam_exotel'
          ? (get('VOICE_PROVIDER') as 'bolna' | 'sarvam_exotel')
          : null,
      bolnaApiKey: get('BOLNA_API_KEY') || null,
      bolnaAgentId: get('BOLNA_AGENT_ID') || null,
      bolnaFromNumber: get('BOLNA_FROM_NUMBER') || null,
      sarvamApiKey: get('SARVAM_API_KEY') || null,
      exotelApiKey: get('EXOTEL_API_KEY') || null,
      exotelToken: get('EXOTEL_TOKEN') || null,
      exotelSid: get('EXOTEL_SID') || null,
      exophone: get('EXOTEL_EXOPHONE') || null,
      exotelSubdomain: get('EXOTEL_SUBDOMAIN') || 'api.exotel.com',
      exotelVoicebotAppId: get('EXOTEL_VOICEBOT_APP_ID') || null,
      webhookSecret: get('VOICE_WEBHOOK_SECRET') || null
    }
  };
}

function maskSecret(value: string): string {
  return value.length <= 4 ? '••••' : `••••${value.slice(-4)}`;
}

export interface AdminPlatformSettingDto {
  key: PlatformSettingKey;
  group: SettingDef['group'];
  label: string;
  type: SettingType;
  help: string | null;
  options: string[] | null;
  source: 'admin' | 'env' | 'unset';
  hasValue: boolean;
  /** Plain value for non-secret settings; secrets are never returned. */
  value: string | null;
  maskedValue: string | null;
}

export async function listPlatformSettingsForAdmin(): Promise<AdminPlatformSettingDto[]> {
  cache = null;
  const overrides = await loadOverrides();
  return PLATFORM_SETTING_DEFS.map((def: SettingDef) => {
    const key = def.key as PlatformSettingKey;
    const value = effective(overrides, key);
    const fromAdmin = Boolean(overrides.get(key));
    const isSecret = def.type === 'secret';
    return {
      key,
      group: def.group,
      label: def.label,
      type: def.type,
      help: def.help ?? null,
      options: def.options ? [...def.options] : null,
      source: fromAdmin ? 'admin' : value ? 'env' : 'unset',
      hasValue: Boolean(value),
      value: isSecret ? null : value || null,
      maskedValue: isSecret && value ? maskSecret(value) : null
    };
  });
}

function normalizeValue(def: SettingDef, raw: string): string {
  const value = raw.trim();
  const invalid = (reason: string): AppError =>
    AppError.badRequest(`${def.label}: ${reason}`, 'INVALID_PLATFORM_SETTING', { key: def.key });
  if (value.length > 500) {
    throw invalid('value is too long');
  }
  switch (def.type) {
    case 'number': {
      const n = Number(value);
      if (!Number.isInteger(n) || (def.min !== undefined && n < def.min) || (def.max !== undefined && n > def.max)) {
        throw invalid(`must be a whole number between ${def.min} and ${def.max}`);
      }
      return String(n);
    }
    case 'boolean':
      if (value !== 'true' && value !== 'false') {
        throw invalid('must be true or false');
      }
      return value;
    case 'select':
      if (!def.options?.includes(value)) {
        throw invalid(`must be one of ${def.options?.join(', ')}`);
      }
      return value;
    case 'secret':
      if (def.key === 'VOICE_WEBHOOK_SECRET' && value.length < 16) {
        throw invalid('must be at least 16 characters');
      }
      return value;
    case 'model':
      if (!/^[a-zA-Z0-9._-]{3,80}$/.test(value)) {
        throw invalid('use a model id like gemini-3.5-flash-lite');
      }
      return value;
    case 'host':
      if (!/^[a-zA-Z0-9.-]{1,253}$/.test(value)) {
        throw invalid('use a hostname or IP address without ftp://');
      }
      return value;
    case 'path':
      if (!value.startsWith('/') || value.split('/').includes('..') || !/^[a-zA-Z0-9/_.-]+$/.test(value)) {
        throw invalid('must start with / and contain only letters, numbers, - _ . and /');
      }
      return value.replace(/\/+$/, '') || '/';
    default:
      return value;
  }
}

/** Saves admin overrides. `null` or empty string removes the override so the env value applies again. */
export async function updatePlatformSettings(
  adminProfileId: string,
  values: Record<string, string | null>
): Promise<AdminPlatformSettingDto[]> {
  await ensureWorkflowTablesOnce();
  const updates: Array<{ key: string; value: string | null }> = [];
  for (const [key, raw] of Object.entries(values)) {
    const def = DEF_BY_KEY.get(key);
    if (!def) {
      throw AppError.badRequest(`Unknown setting ${key}`, 'INVALID_PLATFORM_SETTING', { key });
    }
    updates.push({ key, value: raw === null || raw.trim() === '' ? null : normalizeValue(def, raw) });
  }
  if (updates.length === 0) {
    return listPlatformSettingsForAdmin();
  }

  const db = await pgPool.connect();
  try {
    await db.query('BEGIN');
    for (const update of updates) {
      if (update.value === null) {
        await db.query('DELETE FROM "PlatformSetting" WHERE "key" = $1', [update.key]);
      } else {
        await db.query(
          `INSERT INTO "PlatformSetting" ("key", "valueEncrypted", "updatedByProfileId", "updatedAt")
           VALUES ($1, $2, $3, CURRENT_TIMESTAMP)
           ON CONFLICT ("key") DO UPDATE
             SET "valueEncrypted" = EXCLUDED."valueEncrypted",
                 "updatedByProfileId" = EXCLUDED."updatedByProfileId",
                 "updatedAt" = CURRENT_TIMESTAMP`,
          [update.key, encryptSecret(update.value), adminProfileId]
        );
      }
    }
    await db.query('COMMIT');
  } catch (err) {
    await db.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    db.release();
  }
  cache = null;

  await prisma.adminAuditLog
    .create({
      data: {
        adminProfileId,
        targetTenantId: null,
        action: 'PLATFORM_SETTINGS_UPDATED',
        payloadJson: {
          set: updates.filter((u) => u.value !== null).map((u) => u.key),
          cleared: updates.filter((u) => u.value === null).map((u) => u.key)
        }
      }
    })
    .catch((err) => logger.warn({ err }, 'Platform settings audit log failed'));

  return listPlatformSettingsForAdmin();
}
