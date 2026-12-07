import 'dotenv/config';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Client, Pool } from 'pg';

interface CheckResult {
  check: string;
  status: 'PASS' | 'FAIL';
  httpStatuses: string;
  detail: string;
}

const BASE_URL = `http://127.0.0.1:${process.env['PORT'] ?? '4000'}`;
const SUPER_ADMIN_PHONE = process.env['SUPER_ADMIN_PHONE'] ?? '+919999999999';
const ORIGINAL_ADMIN_NAME = process.env['SUPER_ADMIN_NAME'] ?? 'Platform Admin';

async function requestJson(
  path: string,
  options: RequestInit = {}
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${BASE_URL}${path}`, {
    ...options,
    headers: {
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers ?? {})
    }
  });
  const text = await response.text();
  const body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  return { status: response.status, body };
}

async function main(): Promise<void> {
  const results: CheckResult[] = [];
  const directUrl = process.env['DIRECT_URL'] ?? process.env['DATABASE_URL'];
  assert.ok(directUrl, 'DIRECT_URL or DATABASE_URL must be set');

  const sslConfig = directUrl.includes('sslmode=require')
    ? { rejectUnauthorized: false }
    : undefined;

  const pgClient = new Client({ connectionString: directUrl, ssl: sslConfig });
  await pgClient.connect();

  const pool = new Pool({ connectionString: directUrl, ssl: sslConfig });
  const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });

  try {
    const health = await requestJson('/health');
    const healthData = health.body['data'] as { database?: string; queue?: string } | undefined;
    assert.equal(health.status, 200);
    assert.equal(healthData?.database, 'up');
    assert.equal(healthData?.queue, 'up');
    results.push({
      check: '1. Health Check',
      status: 'PASS',
      httpStatuses: `${health.status}`,
      detail: `database=${healthData?.database}, queue=${healthData?.queue}`
    });

    const reqOtp = await requestJson('/api/v1/auth/request-otp', {
      method: 'POST',
      body: JSON.stringify({ phone: SUPER_ADMIN_PHONE })
    });
    assert.equal(reqOtp.status, 200);

    const badVerify = await requestJson('/api/v1/auth/verify-otp', {
      method: 'POST',
      body: JSON.stringify({ phone: SUPER_ADMIN_PHONE, otp: '000000' })
    });
    assert.ok(badVerify.status === 400 || badVerify.status === 401);
    results.push({
      check: '2. OTP Request & Wrong OTP Rejection',
      status: 'PASS',
      httpStatuses: `${reqOtp.status} / ${badVerify.status}`,
      detail: 'OTP requested and invalid code rejected'
    });

    const jobRows = await pgClient.query<{ data: { otp?: string } }>(
      "SELECT data FROM pgboss.job WHERE name = 'otp.dispatch' ORDER BY created_on DESC LIMIT 1"
    );
    const otp = jobRows.rows[0]?.data?.otp;
    assert.ok(otp && /^\d{6}$/.test(otp), 'OTP not found in pgboss.job');

    const goodVerify = await requestJson('/api/v1/auth/verify-otp', {
      method: 'POST',
      body: JSON.stringify({ phone: SUPER_ADMIN_PHONE, otp })
    });
    assert.equal(goodVerify.status, 200);
    const verifyData = goodVerify.body['data'] as {
      accessToken: string;
      refreshToken: string;
      profile: { id: string; platformRole: string };
    };
    assert.ok(verifyData.accessToken);
    assert.ok(verifyData.refreshToken);
    assert.equal(verifyData.profile.platformRole, 'SUPER_ADMIN');
    results.push({
      check: '3. Valid OTP Verification',
      status: 'PASS',
      httpStatuses: `${goodVerify.status}`,
      detail: `platformRole=${verifyData.profile.platformRole}`
    });

    const authHeaders = { Authorization: `Bearer ${verifyData.accessToken}` };

    const getMe1 = await requestJson('/api/v1/profiles/me', { headers: authHeaders });
    assert.equal(getMe1.status, 200);

    const updatedName = `Verified Admin ${Date.now()}`;
    const patchMe = await requestJson('/api/v1/profiles/me', {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({ fullName: updatedName })
    });
    assert.equal(patchMe.status, 200);

    const getMe2 = await requestJson('/api/v1/profiles/me', { headers: authHeaders });
    assert.equal(getMe2.status, 200);
    const me2Data = getMe2.body['data'] as { fullName: string };
    assert.equal(me2Data.fullName, updatedName);

    await requestJson('/api/v1/profiles/me', {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({ fullName: ORIGINAL_ADMIN_NAME })
    });

    results.push({
      check: '4. Profile Read + Update + LRU Invalidation',
      status: 'PASS',
      httpStatuses: `${getMe1.status} / ${patchMe.status} / ${getMe2.status}`,
      detail: 'Updated fullName reflected immediately on subsequent GET /me'
    });

    const createTenant = await requestJson('/api/v1/tenants', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        businessName: `Stage1 Verification ${Date.now()}`,
        businessCategory: 'Wholesale Trade'
      })
    });
    assert.equal(createTenant.status, 201);
    const tenantBundle = createTenant.body['data'] as {
      tenant: { id: string };
    };
    const tenantId = tenantBundle.tenant.id;

    const [dbTenant, dbMember, dbBotConfig, dbQuota] = await Promise.all([
      prisma.tenant.findUnique({ where: { id: tenantId } }),
      prisma.tenantMember.findUnique({
        where: {
          tenantId_profileId: {
            tenantId,
            profileId: verifyData.profile.id
          }
        }
      }),
      prisma.botConfig.findUnique({ where: { tenantId } }),
      prisma.tenantQuota.findUnique({ where: { tenantId } })
    ]);

    assert.ok(dbTenant);
    assert.equal(dbMember?.role, 'OWNER');
    assert.ok(dbBotConfig);
    assert.ok(dbQuota?.planExpiresAt);
    const daysUntilExpiry =
      (dbQuota.planExpiresAt.getTime() - Date.now()) / (24 * 60 * 60 * 1000);
    assert.ok(daysUntilExpiry > 13 && daysUntilExpiry <= 14.1);
    assert.equal('fullName' in dbTenant, false);
    assert.equal('phone' in dbTenant, false);
    assert.equal('email' in dbTenant, false);

    results.push({
      check: '5. Transactional Tenant Creation (3NF + Quota)',
      status: 'PASS',
      httpStatuses: `${createTenant.status}`,
      detail: 'Tenant, OWNER member, BotConfig & 14d TenantQuota created atomically'
    });

    const ownBotConfig = await requestJson('/api/v1/tenants/bot-config', {
      headers: {
        ...authHeaders,
        'x-tenant-id': tenantId
      }
    });
    assert.equal(ownBotConfig.status, 200);

    const crossTenantBotConfig = await requestJson('/api/v1/tenants/bot-config', {
      headers: {
        ...authHeaders,
        'x-tenant-id': crypto.randomUUID()
      }
    });
    assert.equal(crossTenantBotConfig.status, 403);

    results.push({
      check: '6. Cross-Tenant Isolation Guard',
      status: 'PASS',
      httpStatuses: `${ownBotConfig.status} / ${crossTenantBotConfig.status}`,
      detail: 'Authorized tenant allowed (200); random tenant rejected (403)'
    });

    const refreshRes = await requestJson('/api/v1/auth/refresh', {
      method: 'POST',
      body: JSON.stringify({ refreshToken: verifyData.refreshToken })
    });
    assert.equal(refreshRes.status, 200);
    const refreshData = refreshRes.body['data'] as { accessToken: string };
    assert.ok(refreshData.accessToken);

    const refreshedMe = await requestJson('/api/v1/profiles/me', {
      headers: { Authorization: `Bearer ${refreshData.accessToken}` }
    });
    assert.equal(refreshedMe.status, 200);

    results.push({
      check: '7. JWT Refresh Rotation',
      status: 'PASS',
      httpStatuses: `${refreshRes.status} / ${refreshedMe.status}`,
      detail: 'Fresh accessToken authenticated GET /profiles/me'
    });

    await prisma.tenant.delete({ where: { id: tenantId } });

    process.stdout.write(`${JSON.stringify(results, null, 2)}\n`);
  } finally {
    await prisma.$disconnect();
    await pool.end();
    await pgClient.end();
  }
}

main().catch((error: unknown) => {
  process.stderr.write(
    `${error instanceof Error ? error.stack ?? error.message : String(error)}\n`
  );
  process.exit(1);
});
