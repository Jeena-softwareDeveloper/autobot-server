import type { FastifyReply } from 'fastify';

export interface ApiSuccessEnvelope<T> {
  success: true;
  data: T;
  meta?: Record<string, unknown>;
}

export interface ApiErrorEnvelope {
  success: false;
  error: {
    code: string;
    message: string;
    details?: unknown;
  };
}

export function serializeJsonWithBigInt(payload: unknown): string {
  return JSON.stringify(payload, (_key, value: unknown) => {
    if (typeof value === 'bigint') {
      return value.toString();
    }
    return value;
  });
}

export function sendSuccess<T>(
  reply: FastifyReply,
  data: T,
  statusCode = 200,
  meta?: Record<string, unknown>
): FastifyReply {
  const body: ApiSuccessEnvelope<T> = meta ? { success: true, data, meta } : { success: true, data };
  return reply.code(statusCode).send(body);
}
