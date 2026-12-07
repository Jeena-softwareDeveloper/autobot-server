import type { PlatformRole } from '@prisma/client';
import type { FastifyRequest } from 'fastify';
import { profileCache } from '../config/cache.js';
import { prisma } from '../config/prisma.js';
import { AppError } from '../utils/appError.js';
import { verifyAccessToken } from '../utils/jwt.js';

export interface AuthContext {
  profileId: string;
  platformRole: PlatformRole;
}

declare module 'fastify' {
  interface FastifyRequest {
    auth?: AuthContext;
  }
}

export async function authMiddleware(request: FastifyRequest): Promise<void> {
  const header = request.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) {
    throw AppError.unauthorized('Missing Bearer token', 'MISSING_TOKEN');
  }

  const token = header.slice(7).trim();
  if (!token) {
    throw AppError.unauthorized('Empty Bearer token', 'MISSING_TOKEN');
  }

  const payload = verifyAccessToken(token);

  let profile = profileCache.get(payload.sub);
  if (!profile) {
    const dbProfile = await prisma.profile.findUnique({
      where: { id: payload.sub }
    });
    if (!dbProfile) {
      throw AppError.unauthorized('Profile not found', 'INVALID_SESSION');
    }
    profile = dbProfile;
    profileCache.set(profile.id, profile);
  }

  if (!profile.isActive) {
    throw AppError.forbidden('Account is deactivated', 'ACCOUNT_INACTIVE');
  }

  request.auth = {
    profileId: profile.id,
    platformRole: profile.platformRole
  };
}
