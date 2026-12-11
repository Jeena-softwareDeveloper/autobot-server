import 'dotenv/config';
import { z } from 'zod';

const envSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  DATABASE_URL: z.string().min(1),
  DIRECT_URL: z.string().min(1).optional(),
  JWT_ACCESS_SECRET: z.string().min(32),
  JWT_REFRESH_SECRET: z.string().min(32),
  ENCRYPTION_KEY_HEX: z.string().regex(/^[0-9a-fA-F]{64}$/),
  APP_DEEP_LINK_SCHEME: z.string().min(1),
  META_APP_ID: z.string().regex(/^\d+$/, 'META_APP_ID must be a numeric Meta App ID'),
  META_APP_SECRET: z.string().min(1),
  META_REDIRECT_URI: z.string().url(),
  META_ADS_CONFIG_ID: z.string().min(1).optional(),
  META_ADS_SCOPES: z.string().trim().min(1).default('public_profile'),
  META_WA_CONFIG_ID: z.string().min(1).optional(),
  META_WA_REDIRECT_URI: z.string().url().optional(),
  DEEPSEEK_API_KEY: z.string().trim().min(1),
  DEEPSEEK_BASE_URL: z.string().url().default('https://api.deepseek.com'),
  DEEPSEEK_MODEL: z.string().trim().min(1).default('deepseek-flash'),
  GEMINI_API_KEY: z.string().trim().min(1).optional(),
  GEMINI_BASE_URL: z.string().url().default('https://generativelanguage.googleapis.com/v1beta'),
  GEMINI_VISION_MODEL: z.string().trim().min(1).default('gemini-3.5-flash-lite'),
  GEMINI_IMAGE_MODEL: z.string().trim().min(1).default('gemini-3.1-flash-lite-image'),
  FTP_HOST: z.string().trim().min(1).optional(),
  FTP_PORT: z.coerce.number().int().min(1).max(65535).default(21),
  FTP_USER: z.string().trim().min(1).optional(),
  FTP_PASSWORD: z.string().min(1).optional(),
  FTP_SECURE: z.enum(['true', 'false']).default('false'),
  FTP_BASE_DIR: z.string().trim().min(1).default('/jeenora-files'),
  TENANT_STORAGE_LIMIT_MB: z.coerce.number().int().min(10).max(100_000).default(200),
  EMBEDDING_API_KEY: z.string().min(1),
  EMBEDDING_BASE_URL: z.string().url().default('https://api.openai.com/v1'),
  EMBEDDING_MODEL: z.string().min(1).default('text-embedding-3-small'),
  SERPER_API_KEY: z.string().min(1),
  FAST2SMS_API_KEY: z.string().min(1),
  FAST2SMS_SENDER_ID: z.string().min(1),
  FAST2SMS_OTP_TEMPLATE_ID: z.string().min(1),
  FAST2SMS_RECOVERY_TEMPLATE_ID: z.string().min(1),
  META_WEBHOOK_VERIFY_TOKEN: z.string().min(1),
  WHATSAPP_WEBHOOK_VERIFY_TOKEN: z.string().min(1),
  SPEECH_API_KEY: z.string().min(1),
  SPEECH_BASE_URL: z.string().url().default('https://api.groq.com/openai/v1'),
  SPEECH_MODEL: z.string().min(1).default('whisper-large-v3'),
  INVOICE_STORAGE_DIR: z.string().min(1).default('./storage/invoices'),
  SERVER_PUBLIC_BASE_URL: z.string().url().default('http://localhost:4000'),
  GOOGLE_CLIENT_ID: z.string().min(1).optional(),
  GOOGLE_OAUTH_CLIENT_ID: z.string().min(1).optional(),
  GOOGLE_CLIENT_SECRET: z.string().min(1).optional(),
  SMTP_HOST: z.string().min(1).optional(),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(587),
  SMTP_SECURE: z.enum(['true', 'false']).optional(),
  SMTP_USER: z.string().min(1).optional(),
  SMTP_PASS: z.string().min(1).optional(),
  MAIL_FROM: z.string().min(1).optional(),
  DEMO_MODE: z.enum(['true', 'false']).default('false'),
  SUPER_ADMIN_PHONE: z
    .string()
    .trim()
    .regex(/^\+91[6-9]\d{9}$/)
    .optional(),
  SUPER_ADMIN_NAME: z.string().trim().min(1).max(120).optional(),
  DEV_FIXED_OTP: z.string().regex(/^\d{6}$/).optional(),
  CORS_ALLOWED_ORIGINS: z.string().trim().optional(),
  VOICE_PROVIDER: z.enum(['bolna', 'sarvam_exotel']).optional(),
  VOICE_WEBHOOK_SECRET: z.string().trim().min(16).optional(),
  BOLNA_API_KEY: z.string().trim().min(1).optional(),
  BOLNA_AGENT_ID: z.string().trim().min(1).optional(),
  BOLNA_FROM_NUMBER: z.string().trim().min(1).optional(),
  BOLNA_API_BASE_URL: z.string().url().default('https://api.bolna.ai'),
  SARVAM_API_KEY: z.string().trim().min(1).optional(),
  EXOTEL_API_KEY: z.string().trim().min(1).optional(),
  EXOTEL_TOKEN: z.string().trim().min(1).optional(),
  EXOTEL_SID: z.string().trim().min(1).optional(),
  EXOTEL_EXOPHONE: z.string().trim().min(1).optional(),
  EXOTEL_SUBDOMAIN: z.string().trim().min(1).default('api.exotel.com'),
  /** Exotel call-flow (applet) that hands the call to the Sarvam voice agent. */
  EXOTEL_VOICEBOT_APP_ID: z.string().trim().min(1).optional()
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  const details = parsed.error.issues
    .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
    .join('; ');
  throw new Error(`Invalid environment configuration: ${details}`);
}

export const env = parsed.data;

// NODE_ENV defaults to 'development' when unset, so the fixed OTP additionally
// requires NODE_ENV to be set explicitly; a production box that forgot NODE_ENV
// must never accept a static login code.
const explicitNodeEnv = process.env['NODE_ENV']?.trim();
export const devFixedOtp: string | undefined =
  env.DEV_FIXED_OTP && (explicitNodeEnv === 'development' || explicitNodeEnv === 'test')
    ? env.DEV_FIXED_OTP
    : undefined;

export const corsAllowedOrigins: string[] = (env.CORS_ALLOWED_ORIGINS ?? '')
  .split(',')
  .map((origin) => origin.trim().replace(/\/+$/, ''))
  .filter((origin) => origin.length > 0);
