import { Prisma } from '@prisma/client';
import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';
import { ZodError } from 'zod';
import { env } from '../config/env.js';
import type { ApiErrorEnvelope } from '../utils/apiResponse.js';
import { AppError } from '../utils/appError.js';

export function errorHandler(
  error: FastifyError | Error,
  request: FastifyRequest,
  reply: FastifyReply
): FastifyReply {
  if (error instanceof AppError) {
    const body: ApiErrorEnvelope = {
      success: false,
      error: {
        code: error.code,
        message: error.message,
        ...(error.details !== undefined ? { details: error.details } : {})
      }
    };
    return reply.code(error.statusCode).send(body);
  }

  if (error instanceof ZodError) {
    const body: ApiErrorEnvelope = {
      success: false,
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Request validation failed',
        details: error.flatten()
      }
    };
    return reply.code(400).send(body);
  }

  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    if (error.code === 'P2002') {
      return reply.code(409).send({
        success: false,
        error: {
          code: 'UNIQUE_CONSTRAINT_VIOLATION',
          message: 'A record with the given unique value already exists'
        }
      } satisfies ApiErrorEnvelope);
    }
    if (error.code === 'P2025') {
      return reply.code(404).send({
        success: false,
        error: {
          code: 'RECORD_NOT_FOUND',
          message: 'Requested record was not found'
        }
      } satisfies ApiErrorEnvelope);
    }
  }

  const statusCode =
    'statusCode' in error && typeof error.statusCode === 'number' && error.statusCode >= 400
      ? error.statusCode
      : 500;

  if (statusCode >= 500) {
    request.log.error({ err: error, reqId: request.id }, 'Unhandled server error');
  }

  const body: ApiErrorEnvelope = {
    success: false,
    error: {
      code:
        'code' in error && typeof error.code === 'string'
          ? error.code
          : statusCode >= 500
            ? 'INTERNAL_ERROR'
            : 'REQUEST_ERROR',
      message:
        statusCode >= 500 && env.NODE_ENV === 'production'
          ? 'Internal server error'
          : error.message
    }
  };

  return reply.code(statusCode).send(body);
}
