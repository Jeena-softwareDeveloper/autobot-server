import { config } from 'dotenv';
import { z } from 'zod';

// Explicit call: the Mastra bundler drops side-effect-only `import 'dotenv/config'`.
config({ quiet: true });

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
  SERVER_PUBLIC_BASE_URL: z.string().url().default('http://localhost:4000'),
  APP_DEEP_LINK_SCHEME: z.string().default('jeenora'),
  META_APP_SECRET: optional,
  META_WEBHOOK_VERIFY_TOKEN: optional,
  WHATSAPP_WEBHOOK_VERIFY_TOKEN: optional,
  VOICE_WEBHOOK_SECRET: optional,
  DEV_FIXED_OTP: optional,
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
