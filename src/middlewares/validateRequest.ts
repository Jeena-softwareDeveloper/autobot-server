import type { FastifyRequest, preHandlerHookHandler } from 'fastify';
import { type ZodTypeAny } from 'zod';
import { AppError } from '../utils/appError.js';

export interface RequestValidationSchemas {
  body?: ZodTypeAny;
  query?: ZodTypeAny;
  params?: ZodTypeAny;
}

export function validateRequest(schemas: RequestValidationSchemas): preHandlerHookHandler {
  return async (request: FastifyRequest): Promise<void> => {
    if (schemas.params) {
      const result = schemas.params.safeParse(request.params);
      if (!result.success) {
        throw AppError.badRequest(
          'Invalid route parameters',
          'VALIDATION_ERROR',
          result.error.flatten()
        );
      }
      request.params = result.data;
    }

    if (schemas.query) {
      const result = schemas.query.safeParse(request.query);
      if (!result.success) {
        throw AppError.badRequest(
          'Invalid query parameters',
          'VALIDATION_ERROR',
          result.error.flatten()
        );
      }
      request.query = result.data;
    }

    if (schemas.body) {
      const result = schemas.body.safeParse(request.body);
      if (!result.success) {
        throw AppError.badRequest(
          'Invalid request body',
          'VALIDATION_ERROR',
          result.error.flatten()
        );
      }
      request.body = result.data;
    }
  };
}
