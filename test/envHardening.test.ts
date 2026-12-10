import { afterEach, describe, expect, it, vi } from 'vitest';

const ORIGINAL_ENV = { ...process.env };

async function loadEnv(overrides: Record<string, string | undefined>) {
  vi.resetModules();
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  return import('../src/config/env.js');
}

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
  vi.resetModules();
});

describe('DEV_FIXED_OTP guard', () => {
  it('is disabled when NODE_ENV is not set, even though it defaults to development', async () => {
    const mod = await loadEnv({ NODE_ENV: undefined, DEV_FIXED_OTP: '123456' });
    expect(mod.env.NODE_ENV).toBe('development');
    expect(mod.devFixedOtp).toBeUndefined();
  });

  it('is disabled in production', async () => {
    const mod = await loadEnv({ NODE_ENV: 'production', DEV_FIXED_OTP: '123456' });
    expect(mod.devFixedOtp).toBeUndefined();
  });

  it('is enabled only when NODE_ENV is explicitly development', async () => {
    const mod = await loadEnv({ NODE_ENV: 'development', DEV_FIXED_OTP: '123456' });
    expect(mod.devFixedOtp).toBe('123456');
  });
});

describe('CORS_ALLOWED_ORIGINS parsing', () => {
  it('splits, trims and strips trailing slashes', async () => {
    const mod = await loadEnv({
      CORS_ALLOWED_ORIGINS: ' https://admin.jeenora.cloud/ , http://localhost:3000,,'
    });
    expect(mod.corsAllowedOrigins).toEqual(['https://admin.jeenora.cloud', 'http://localhost:3000']);
  });

  it('is empty when unset', async () => {
    const mod = await loadEnv({ CORS_ALLOWED_ORIGINS: undefined });
    expect(mod.corsAllowedOrigins).toEqual([]);
  });
});
