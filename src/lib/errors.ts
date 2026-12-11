export class AppError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown
  ) {
    super(message);
    this.name = 'AppError';
  }

  static badRequest(message: string, code = 'BAD_REQUEST', details?: unknown) {
    return new AppError(400, code, message, details);
  }
  static unauthorized(message: string, code = 'UNAUTHORIZED') {
    return new AppError(401, code, message);
  }
  static forbidden(message: string, code = 'FORBIDDEN') {
    return new AppError(403, code, message);
  }
  static notFound(message: string, code = 'NOT_FOUND') {
    return new AppError(404, code, message);
  }
  static conflict(message: string, code = 'CONFLICT') {
    return new AppError(409, code, message);
  }
  static unavailable(message: string, code = 'SERVICE_UNAVAILABLE') {
    return new AppError(503, code, message);
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
