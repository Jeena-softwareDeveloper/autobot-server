import jwt from 'jsonwebtoken';
import { env } from '../config/env';
import { AppError } from './errors';

// Token shape matches the previous server so existing app sessions keep working.
type TokenType = 'access' | 'refresh';

const secrets: Record<TokenType, string> = {
  access: env.JWT_ACCESS_SECRET,
  refresh: env.JWT_REFRESH_SECRET
};
const ttl: Record<TokenType, jwt.SignOptions['expiresIn']> = { access: '15m', refresh: '30d' };

export function signToken(type: TokenType, profileId: string): string {
  return jwt.sign({ type }, secrets[type], { subject: profileId, expiresIn: ttl[type] });
}

export function verifyToken(type: TokenType, token: string): string {
  try {
    const decoded = jwt.verify(token, secrets[type]);
    if (typeof decoded === 'string' || typeof decoded.sub !== 'string' || decoded['type'] !== type) {
      throw new Error('bad payload');
    }
    return decoded.sub;
  } catch {
    throw AppError.unauthorized(
      `Invalid or expired ${type} token`,
      type === 'access' ? 'INVALID_ACCESS_TOKEN' : 'INVALID_REFRESH_TOKEN'
    );
  }
}
