import jwt, { type JwtPayload } from 'jsonwebtoken';
import { env } from '../config/env.js';
import { AppError } from './appError.js';

export interface AuthTokenPayload {
  sub: string;
  type: 'access' | 'refresh';
}

const ACCESS_TTL = '15m';
const REFRESH_TTL = '30d';

export function signAccessToken(profileId: string): string {
  return jwt.sign({ type: 'access' }, env.JWT_ACCESS_SECRET, {
    subject: profileId,
    expiresIn: ACCESS_TTL
  });
}

export function signRefreshToken(profileId: string): string {
  return jwt.sign({ type: 'refresh' }, env.JWT_REFRESH_SECRET, {
    subject: profileId,
    expiresIn: REFRESH_TTL
  });
}

function parseVerifiedPayload(
  decoded: string | JwtPayload,
  expectedType: 'access' | 'refresh'
): AuthTokenPayload {
  if (
    typeof decoded === 'string' ||
    typeof decoded.sub !== 'string' ||
    decoded['type'] !== expectedType
  ) {
    throw AppError.unauthorized('Invalid token payload', 'INVALID_TOKEN');
  }
  return {
    sub: decoded.sub,
    type: expectedType
  };
}

export function verifyAccessToken(token: string): AuthTokenPayload {
  try {
    const decoded = jwt.verify(token, env.JWT_ACCESS_SECRET);
    return parseVerifiedPayload(decoded, 'access');
  } catch (error) {
    if (error instanceof AppError) {
      throw error;
    }
    throw AppError.unauthorized('Invalid or expired access token', 'INVALID_ACCESS_TOKEN');
  }
}

export function verifyRefreshToken(token: string): AuthTokenPayload {
  try {
    const decoded = jwt.verify(token, env.JWT_REFRESH_SECRET);
    return parseVerifiedPayload(decoded, 'refresh');
  } catch (error) {
    if (error instanceof AppError) {
      throw error;
    }
    throw AppError.unauthorized('Invalid or expired refresh token', 'INVALID_REFRESH_TOKEN');
  }
}
