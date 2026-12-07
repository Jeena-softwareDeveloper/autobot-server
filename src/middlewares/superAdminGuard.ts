import type { FastifyRequest } from 'fastify';
import { AppError } from '../utils/appError.js';

export async function superAdminGuard(request: FastifyRequest): Promise<void> {
  if (!request.auth) {
    throw AppError.unauthorized('Authentication required', 'UNAUTHORIZED');
  }

  if (request.auth.platformRole !== 'SUPER_ADMIN') {
    throw new AppError(
      403,
      'FORBIDDEN_SUPER_ADMIN_ONLY',
      'Super Admin privileges are required'
    );
  }
}
