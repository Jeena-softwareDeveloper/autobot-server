import type { PlanStatus, TenantRole } from '@prisma/client';
import type { FastifyRequest } from 'fastify';
import { LRUCache } from 'lru-cache';
import { z } from 'zod';
import {
  tenantMemberCache,
  tenantMemberCacheKey,
  type CachedTenantMembership
} from '../config/cache.js';
import { prisma } from '../config/prisma.js';
import { AppError } from '../utils/appError.js';

export interface TenantContext {
  tenantId: string;
  role: TenantRole;
}

interface CachedTenantPlan {
  planStatus: PlanStatus;
  planExpiresAt: Date | null;
}

declare module 'fastify' {
  interface FastifyRequest {
    tenant?: TenantContext;
  }
}

const uuidSchema = z.string().uuid();

const tenantPlanCache = new LRUCache<string, CachedTenantPlan>({
  max: 5000,
  ttl: 60000
});

export function invalidateTenantPlanCache(tenantId: string): void {
  tenantPlanCache.delete(tenantId);
}

async function resolveMembership(
  request: FastifyRequest
): Promise<CachedTenantMembership> {
  const profileId = request.auth?.profileId;
  if (!profileId) {
    throw AppError.unauthorized('Authentication required', 'UNAUTHORIZED');
  }

  const rawTenantId = request.headers['x-tenant-id'];
  const tenantIdHeader = Array.isArray(rawTenantId) ? rawTenantId[0] : rawTenantId;

  if (!tenantIdHeader) {
    throw AppError.forbidden('Missing x-tenant-id header', 'TENANT_HEADER_REQUIRED');
  }

  const parsedTenantId = uuidSchema.safeParse(tenantIdHeader);
  if (!parsedTenantId.success) {
    throw AppError.forbidden('Invalid x-tenant-id format', 'INVALID_TENANT_ID');
  }

  const tenantId = parsedTenantId.data;
  const cacheKey = tenantMemberCacheKey(tenantId, profileId);

  let membership: CachedTenantMembership | undefined = tenantMemberCache.get(cacheKey);
  if (!membership) {
    const dbMembership = await prisma.tenantMember.findUnique({
      where: {
        tenantId_profileId: {
          tenantId,
          profileId
        }
      },
      select: {
        tenantId: true,
        profileId: true,
        role: true
      }
    });

    if (!dbMembership) {
      throw AppError.forbidden('Access to this tenant is denied', 'TENANT_ACCESS_DENIED');
    }

    membership = dbMembership;
    tenantMemberCache.set(cacheKey, membership);
  }

  return membership;
}

export async function tenantMembershipGuard(request: FastifyRequest): Promise<void> {
  const membership = await resolveMembership(request);
  request.tenant = {
    tenantId: membership.tenantId,
    role: membership.role
  };
}

export async function tenantGuard(request: FastifyRequest): Promise<void> {
  const membership = await resolveMembership(request);
  const { tenantId } = membership;

  let plan = tenantPlanCache.get(tenantId);
  if (!plan) {
    const dbTenant = await prisma.tenant.findUnique({
      where: { id: tenantId },
      select: {
        planStatus: true,
        quota: {
          select: {
            planExpiresAt: true
          }
        }
      }
    });

    if (!dbTenant) {
      throw AppError.forbidden('Tenant not found', 'TENANT_ACCESS_DENIED');
    }

    plan = {
      planStatus: dbTenant.planStatus,
      planExpiresAt: dbTenant.quota?.planExpiresAt ?? null
    };
    tenantPlanCache.set(tenantId, plan);
  }

  if (
    plan.planStatus === 'SUSPENDED' ||
    (plan.planExpiresAt !== null && plan.planExpiresAt.getTime() < Date.now())
  ) {
    throw new AppError(
      402,
      'TENANT_PLAN_INACTIVE',
      'Tenant subscription plan is inactive or expired'
    );
  }

  request.tenant = {
    tenantId: membership.tenantId,
    role: membership.role
  };
}
