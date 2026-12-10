import type { FastifyRequest } from 'fastify';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const prismaMock = vi.hoisted(() => ({
  tenantMember: { findUnique: vi.fn() },
  tenant: { findUnique: vi.fn() }
}));

vi.mock('../src/config/prisma.js', () => ({ prisma: prismaMock }));

const { tenantGuard, tenantMembershipGuard } = await import('../src/middlewares/tenantGuard.js');
const { superAdminGuard } = await import('../src/middlewares/superAdminGuard.js');

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const PROFILE_A = 'profile-a';

let profileCounter = 0;

function uniqueProfile(): string {
  profileCounter += 1;
  return `${PROFILE_A}-${profileCounter}`;
}

function buildRequest(options: {
  profileId?: string;
  tenantId?: string;
  platformRole?: 'USER' | 'SUPER_ADMIN';
}): FastifyRequest {
  return {
    headers: options.tenantId ? { 'x-tenant-id': options.tenantId } : {},
    auth: options.profileId
      ? { profileId: options.profileId, platformRole: options.platformRole ?? 'USER' }
      : undefined
  } as unknown as FastifyRequest;
}

function membershipsFor(memberships: Array<{ tenantId: string; profileId: string }>) {
  prismaMock.tenantMember.findUnique.mockImplementation(
    async (args: { where: { tenantId_profileId: { tenantId: string; profileId: string } } }) => {
      const { tenantId, profileId } = args.where.tenantId_profileId;
      const found = memberships.find((m) => m.tenantId === tenantId && m.profileId === profileId);
      return found ? { ...found, role: 'OWNER' } : null;
    }
  );
}

function tenantPlan(planStatus: string, planExpiresAt: Date | null = null) {
  prismaMock.tenant.findUnique.mockResolvedValue({ planStatus, quota: { planExpiresAt } });
}

describe('tenant isolation', () => {
  beforeEach(() => {
    prismaMock.tenantMember.findUnique.mockReset();
    prismaMock.tenant.findUnique.mockReset();
  });

  it('rejects unauthenticated requests', async () => {
    await expect(tenantMembershipGuard(buildRequest({ tenantId: TENANT_A }))).rejects.toMatchObject({
      statusCode: 401
    });
  });

  it('requires the x-tenant-id header', async () => {
    await expect(
      tenantMembershipGuard(buildRequest({ profileId: uniqueProfile() }))
    ).rejects.toMatchObject({ statusCode: 403, code: 'TENANT_HEADER_REQUIRED' });
  });

  it('rejects malformed tenant IDs before querying the database', async () => {
    await expect(
      tenantMembershipGuard(buildRequest({ profileId: uniqueProfile(), tenantId: "1' OR '1'='1" }))
    ).rejects.toMatchObject({ statusCode: 403, code: 'INVALID_TENANT_ID' });
    expect(prismaMock.tenantMember.findUnique).not.toHaveBeenCalled();
  });

  it("blocks a member of tenant A from reading tenant B's data", async () => {
    const profileId = uniqueProfile();
    membershipsFor([{ tenantId: TENANT_A, profileId }]);

    const ownRequest = buildRequest({ profileId, tenantId: TENANT_A });
    await tenantMembershipGuard(ownRequest);
    expect(ownRequest.tenant).toEqual({ tenantId: TENANT_A, role: 'OWNER' });

    const crossRequest = buildRequest({ profileId, tenantId: TENANT_B });
    await expect(tenantMembershipGuard(crossRequest)).rejects.toMatchObject({
      statusCode: 403,
      code: 'TENANT_ACCESS_DENIED'
    });
    expect(crossRequest.tenant).toBeUndefined();
  });

  it('does not let a cached membership leak across profiles', async () => {
    const owner = uniqueProfile();
    const stranger = uniqueProfile();
    membershipsFor([{ tenantId: TENANT_A, profileId: owner }]);

    await tenantMembershipGuard(buildRequest({ profileId: owner, tenantId: TENANT_A }));
    await expect(
      tenantMembershipGuard(buildRequest({ profileId: stranger, tenantId: TENANT_A }))
    ).rejects.toMatchObject({ code: 'TENANT_ACCESS_DENIED' });
  });

  it('blocks suspended tenants with 402', async () => {
    const profileId = uniqueProfile();
    const tenantId = '33333333-3333-4333-8333-333333333333';
    membershipsFor([{ tenantId, profileId }]);
    tenantPlan('SUSPENDED');

    await expect(tenantGuard(buildRequest({ profileId, tenantId }))).rejects.toMatchObject({
      statusCode: 402,
      code: 'TENANT_PLAN_INACTIVE'
    });
  });

  it('blocks tenants whose plan has expired', async () => {
    const profileId = uniqueProfile();
    const tenantId = '44444444-4444-4444-8444-444444444444';
    membershipsFor([{ tenantId, profileId }]);
    tenantPlan('ACTIVE', new Date(Date.now() - 60_000));

    await expect(tenantGuard(buildRequest({ profileId, tenantId }))).rejects.toMatchObject({
      statusCode: 402
    });
  });

  it('allows active tenants through', async () => {
    const profileId = uniqueProfile();
    const tenantId = '55555555-5555-4555-8555-555555555555';
    membershipsFor([{ tenantId, profileId }]);
    tenantPlan('ACTIVE', new Date(Date.now() + 86_400_000));

    const request = buildRequest({ profileId, tenantId });
    await tenantGuard(request);
    expect(request.tenant).toEqual({ tenantId, role: 'OWNER' });
  });
});

describe('superAdminGuard', () => {
  it('rejects regular users', async () => {
    await expect(
      superAdminGuard(buildRequest({ profileId: 'u1', platformRole: 'USER' }))
    ).rejects.toMatchObject({ statusCode: 403, code: 'FORBIDDEN_SUPER_ADMIN_ONLY' });
  });

  it('rejects unauthenticated requests', async () => {
    await expect(superAdminGuard(buildRequest({}))).rejects.toMatchObject({ statusCode: 401 });
  });

  it('allows super admins', async () => {
    await expect(
      superAdminGuard(buildRequest({ profileId: 'admin', platformRole: 'SUPER_ADMIN' }))
    ).resolves.toBeUndefined();
  });
});
