import { vi } from 'vitest';

// Tests must never pick up the developer's real server/.env.
vi.mock('dotenv/config', () => ({}));

// Placeholder values so src/config/env.ts validates without a real .env.
const testEnv: Record<string, string> = {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://test:test@localhost:5432/jeenora_test',
  JWT_ACCESS_SECRET: 'test_access_secret_test_access_secret_123',
  JWT_REFRESH_SECRET: 'test_refresh_secret_test_refresh_secret_12',
  ENCRYPTION_KEY_HEX: 'a'.repeat(64),
  APP_DEEP_LINK_SCHEME: 'jeenora',
  META_APP_ID: '1234567890',
  META_APP_SECRET: 'test_meta_secret',
  META_REDIRECT_URI: 'http://localhost:4000/api/v1/tenants/oauth/META_ADS/callback',
  DEEPSEEK_API_KEY: 'test',
  EMBEDDING_API_KEY: 'test',
  SERPER_API_KEY: 'test',
  FAST2SMS_API_KEY: 'test',
  FAST2SMS_SENDER_ID: 'TEST',
  FAST2SMS_OTP_TEMPLATE_ID: 'test',
  FAST2SMS_RECOVERY_TEMPLATE_ID: 'test',
  META_WEBHOOK_VERIFY_TOKEN: 'test',
  WHATSAPP_WEBHOOK_VERIFY_TOKEN: 'test',
  SPEECH_API_KEY: 'test',
  CORS_ALLOWED_ORIGINS: 'http://localhost:3000'
};

for (const [key, value] of Object.entries(testEnv)) {
  process.env[key] = value;
}
delete process.env['DEV_FIXED_OTP'];
