import type { Context, MiddlewareHandler } from 'hono';
import { ZodError } from 'zod';
import { queryOne } from '../db/pool';
import { AppError, errorMessage } from '../lib/errors';
import { verifyToken } from '../lib/jwt';

export type AppEnv = {
  Variables: {
    profileId: string;
    tenantId: string;
    tenantRole: string;
  };
};

export const ok = <T>(c: Context, data: T, status: 200 | 201 = 200) => c.json({ success: true, data }, status);

export function errorResponse(c: Context, error: unknown) {
  if (error instanceof AppError) {
    return c.json(
      { success: false, error: { code: error.code, message: error.message, ...(error.details !== undefined ? { details: error.details } : {}) } },
      error.statusCode as 400
    );
  }
  if (error instanceof ZodError) {
    return c.json({ success: false, error: { code: 'VALIDATION_ERROR', message: error.issues[0]?.message ?? 'Invalid request', details: error.issues } }, 400);
  }
  if (error instanceof SyntaxError) {
    return c.json({ success: false, error: { code: 'INVALID_JSON', message: 'Request body must be valid JSON' } }, 400);
  }
  console.error('[http] unhandled error:', error);
  return c.json({ success: false, error: { code: 'INTERNAL_ERROR', message: 'Something went wrong. Please try again.' } }, 500);
}

export async function body<T = Record<string, any>>(c: Context): Promise<T> {
  const text = await c.req.text();
  if (!text.trim()) return {} as T;
  return JSON.parse(text) as T;
}

export const requireAuth: MiddlewareHandler<AppEnv> = async (c, next) => {
  const header = c.req.header('authorization') ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!token) throw AppError.unauthorized('Missing access token', 'MISSING_ACCESS_TOKEN');
  const profileId = verifyToken('access', token);
  const profile = await queryOne<{ isActive: boolean }>(`select "isActive" from "Profile" where id = $1`, [profileId]);
  if (!profile?.isActive) throw AppError.unauthorized('Account not found or disabled', 'PROFILE_INACTIVE');
  c.set('profileId', profileId);
  await next();
};

/** Requires `x-tenant-id`, checks membership and that the plan is not suspended. */
export const requireTenant: MiddlewareHandler<AppEnv> = async (c, next) => {
  const tenantId = c.req.header('x-tenant-id')?.trim();
  if (!tenantId) throw AppError.badRequest('Select a business first', 'TENANT_REQUIRED');
  const member = await queryOne<{ role: string; planStatus: string }>(
    `select m.role, t."planStatus" from "TenantMember" m join "Tenant" t on t.id = m."tenantId"
     where m."tenantId" = $1::uuid and m."profileId" = $2`,
    [tenantId, c.get('profileId')]
  ).catch(() => null);
  if (!member) throw AppError.forbidden('You are not a member of this business', 'TENANT_ACCESS_DENIED');
  if (member.planStatus === 'SUSPENDED') throw new AppError(402, 'TENANT_PLAN_INACTIVE', 'Your plan is inactive. Please renew to continue.');
  c.set('tenantId', tenantId);
  c.set('tenantRole', member.role);
  await next();
};

export { errorMessage };
