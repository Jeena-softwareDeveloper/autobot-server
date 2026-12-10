import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

let app: FastifyInstance;

beforeAll(async () => {
  process.env['CORS_ALLOWED_ORIGINS'] = 'https://admin.example.com';
  const { buildApp } = await import('../src/app.js');
  app = await buildApp();
  await app.ready();
});

afterAll(async () => {
  await app?.close();
});

function preflight(origin: string) {
  return app.inject({
    method: 'OPTIONS',
    url: '/api/v1/profiles/me',
    headers: {
      origin,
      'access-control-request-method': 'GET',
      'access-control-request-headers': 'authorization'
    }
  });
}

describe('CORS allowlist', () => {
  it('allows the configured admin origin', async () => {
    const res = await preflight('https://admin.example.com');
    expect(res.headers['access-control-allow-origin']).toBe('https://admin.example.com');
    expect(res.headers['access-control-allow-credentials']).toBeUndefined();
  });

  it('does not grant CORS to other websites', async () => {
    const res = await preflight('https://evil.example.net');
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('still serves requests without an Origin header (mobile app, webhooks)', async () => {
    const res = await app.inject({ method: 'GET', url: '/privacy-policy' });
    expect(res.statusCode).toBe(200);
  });
});
