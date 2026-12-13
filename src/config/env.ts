import { config } from 'dotenv';
import { z } from 'zod';

// Explicit call: the Mastra bundler drops side-effect-only `import 'dotenv/config'`.
config({ quiet: true });

/**
 * Normalize Gemini/Google keys early so Mastra's model router and @ai-sdk/google
 * both see the same credentials. Never rely on GEMINI_API_KEY alone.
 */
export function resolveGoogleApiKey(): string | undefined {
  const key =
    process.env.GOOGLE_GENERATIVE_AI_API_KEY?.trim() ||
    process.env.GOOGLE_API_KEY?.trim() ||
    process.env.GEMINI_API_KEY?.trim() ||
    '';
  return key || undefined;
}

const bootstrappedGoogleKey = resolveGoogleApiKey();
if (bootstrappedGoogleKey) {
  if (!process.env.GOOGLE_API_KEY?.trim()) {
    process.env.GOOGLE_API_KEY = bootstrappedGoogleKey;
  }
  if (!process.env.GOOGLE_GENERATIVE_AI_API_KEY?.trim()) {
    process.env.GOOGLE_GENERATIVE_AI_API_KEY = bootstrappedGoogleKey;
  }
}

const optional = z
  .string()
  .trim()
  .optional()
  .transform((v) => (v ? v : undefined));

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  DATABASE_URL: z.string().min(1),
  JWT_ACCESS_SECRET: z.string().min(16),
  JWT_REFRESH_SECRET: z.string().min(16),
  ENCRYPTION_KEY_HEX: z.string().regex(/^[0-9a-fA-F]{64}$/, 'must be 32 bytes hex'),
  DEEPSEEK_API_KEY: z.string().min(1),
  DEEPSEEK_BASE_URL: z.string().url().default('https://api.deepseek.com/v1'),
  DEEPSEEK_MODEL: z.string().default('deepseek-chat'),
  GOOGLE_API_KEY: optional,
  GOOGLE_GENERATIVE_AI_API_KEY: optional,
  GEMINI_API_KEY: optional,
  JEENU_PROVIDER: optional,
  JEENU_MODEL: optional,
  JEENU_VISION_MODEL: optional,
  SERVER_PUBLIC_BASE_URL: z.string().url().default('http://localhost:4000'),
  APP_DEEP_LINK_SCHEME: z.string().default('jeenora'),
  META_APP_SECRET: optional,
  META_WEBHOOK_VERIFY_TOKEN: optional,
  WHATSAPP_WEBHOOK_VERIFY_TOKEN: optional,
  VOICE_WEBHOOK_SECRET: optional,
  SARVAM_API_KEY: optional,
  SARVAM_ORG_ID: optional,
  SARVAM_WORKSPACE_ID: optional,
  SARVAM_CONNECTION_ID: optional,
  SARVAM_WEBHOOK_SECRET: optional,
  DEV_FIXED_OTP: optional,
  /** Meta App Review only — remove both vars after approval. */
  REVIEWER_DEMO_EMAIL: optional,
  REVIEWER_DEMO_PASSWORD: optional,
  /** Never-expiry System User token for Meta Ads (paste on VPS; do not commit). */
  META_SYSTEM_USER_TOKEN: optional,
  DEMO_MODE: z
    .string()
    .optional()
    .transform((v) => v === 'true' || v === '1'),
  REGISTRY_DIR: optional,
  SCHEDULER_ENABLED: z
    .string()
    .optional()
    .transform((v) => v !== 'false')
});

export const env = schema.parse(process.env);

/** Reads any variable by name; registry metadata references env keys indirectly. */
export function readEnv(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value ? value : undefined;
}
