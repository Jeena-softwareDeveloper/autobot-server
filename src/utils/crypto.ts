import crypto from 'node:crypto';
import { env } from '../config/env.js';
import { AppError } from './appError.js';

const AES_ALGORITHM = 'aes-256-gcm';
const IV_BYTE_LENGTH = 12;
const AUTH_TAG_BYTE_LENGTH = 16;
const ENCRYPTION_KEY = Buffer.from(env.ENCRYPTION_KEY_HEX, 'hex');
const STATE_TTL_MS = 10 * 60 * 1000;

export function encryptSecret(plain: string): string {
  const iv = crypto.randomBytes(IV_BYTE_LENGTH);
  const cipher = crypto.createCipheriv(AES_ALGORITHM, ENCRYPTION_KEY, iv);
  const encrypted = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`;
}

export function decryptSecret(payload: string): string {
  const parts = payload.split(':');
  if (parts.length !== 3) {
    throw AppError.internal('Invalid encrypted payload format', 'DECRYPTION_FAILED');
  }
  const [ivHex, authTagHex, encryptedHex] = parts;
  if (!ivHex || !authTagHex || !encryptedHex) {
    throw AppError.internal('Malformed encrypted payload', 'DECRYPTION_FAILED');
  }

  const iv = Buffer.from(ivHex, 'hex');
  const authTag = Buffer.from(authTagHex, 'hex');
  const encrypted = Buffer.from(encryptedHex, 'hex');

  if (iv.length !== IV_BYTE_LENGTH || authTag.length !== AUTH_TAG_BYTE_LENGTH) {
    throw AppError.internal('Invalid encrypted metadata length', 'DECRYPTION_FAILED');
  }

  const decipher = crypto.createDecipheriv(AES_ALGORITHM, ENCRYPTION_KEY, iv);
  decipher.setAuthTag(authTag);
  const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]);
  return decrypted.toString('utf8');
}

export function generateNumericOtp(length = 6): string {
  const min = 10 ** (length - 1);
  const max = 10 ** length;
  return String(crypto.randomInt(min, max));
}

export function hashOtp(otp: string): string {
  return crypto.createHash('sha256').update(otp, 'utf8').digest('hex');
}

export function verifyOtpHash(otp: string, expectedHash: string): boolean {
  const actualBuf = Buffer.from(hashOtp(otp), 'hex');
  const expectedBuf = Buffer.from(expectedHash, 'hex');
  if (actualBuf.length !== expectedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

export function signState<T extends Record<string, unknown>>(payload: T): string {
  const envelope = {
    ...payload,
    nonce: crypto.randomBytes(12).toString('hex'),
    exp: Date.now() + STATE_TTL_MS
  };
  const encodedPayload = Buffer.from(JSON.stringify(envelope), 'utf8').toString('base64url');
  const signature = crypto
    .createHmac('sha256', ENCRYPTION_KEY)
    .update(encodedPayload)
    .digest('base64url');
  return `${encodedPayload}.${signature}`;
}

export function verifyState<T extends Record<string, unknown>>(stateToken: string): T {
  const parts = stateToken.split('.');
  if (parts.length !== 2) {
    throw AppError.badRequest('Invalid OAuth state parameter', 'INVALID_OAUTH_STATE');
  }
  const [encodedPayload, providedSig] = parts;
  if (!encodedPayload || !providedSig) {
    throw AppError.badRequest('Invalid OAuth state parameter', 'INVALID_OAUTH_STATE');
  }

  const expectedSig = crypto
    .createHmac('sha256', ENCRYPTION_KEY)
    .update(encodedPayload)
    .digest('base64url');

  const providedBuf = Buffer.from(providedSig, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (providedBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(providedBuf, expectedBuf)) {
    throw AppError.badRequest('OAuth state signature mismatch', 'INVALID_OAUTH_STATE');
  }

  let parsed: T & { exp?: unknown };
  try {
    parsed = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8')) as T & {
      exp?: unknown;
    };
  } catch {
    throw AppError.badRequest('Malformed OAuth state payload', 'INVALID_OAUTH_STATE');
  }

  if (typeof parsed.exp !== 'number' || Date.now() > parsed.exp) {
    throw AppError.badRequest('OAuth state has expired', 'EXPIRED_OAUTH_STATE');
  }

  return parsed;
}
