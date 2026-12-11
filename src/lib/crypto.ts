import crypto from 'node:crypto';
import { env } from '../config/env';
import { AppError } from './errors';

// Same AES-256-GCM `iv:tag:cipher` hex format the previous server wrote, so stored tokens stay readable.
const KEY = Buffer.from(env.ENCRYPTION_KEY_HEX, 'hex');
const STATE_TTL_MS = 10 * 60 * 1000;

export function encryptSecret(plain: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', KEY, iv);
  const encrypted = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return `${iv.toString('hex')}:${cipher.getAuthTag().toString('hex')}:${encrypted.toString('hex')}`;
}

export function decryptSecret(payload: string): string {
  const [ivHex, tagHex, dataHex] = payload.split(':');
  if (!ivHex || !tagHex || !dataHex) {
    throw new AppError(500, 'DECRYPTION_FAILED', 'Malformed encrypted payload');
  }
  const decipher = crypto.createDecipheriv('aes-256-gcm', KEY, Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
  return Buffer.concat([decipher.update(Buffer.from(dataHex, 'hex')), decipher.final()]).toString('utf8');
}

export function tryDecrypt(payload: string | null | undefined): string | null {
  if (!payload) return null;
  try {
    return decryptSecret(payload);
  } catch {
    return null;
  }
}

export function sha256(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

export function randomOtp(length = 6): string {
  return String(crypto.randomInt(10 ** (length - 1), 10 ** length));
}

export function signState(payload: Record<string, unknown>): string {
  const body = Buffer.from(
    JSON.stringify({ ...payload, nonce: crypto.randomBytes(8).toString('hex'), exp: Date.now() + STATE_TTL_MS })
  ).toString('base64url');
  const sig = crypto.createHmac('sha256', KEY).update(body).digest('base64url');
  return `${body}.${sig}`;
}

export function verifyState<T extends Record<string, unknown>>(token: string): T {
  const [body, sig] = token.split('.');
  if (!body || !sig) throw AppError.badRequest('Invalid OAuth state', 'INVALID_STATE');
  const expected = crypto.createHmac('sha256', KEY).update(body).digest('base64url');
  if (!safeEqual(sig, expected)) throw AppError.badRequest('Invalid OAuth state', 'INVALID_STATE');
  const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as T & { exp: number };
  if (typeof payload.exp !== 'number' || payload.exp < Date.now()) {
    throw AppError.badRequest('OAuth state expired, please try again', 'STATE_EXPIRED');
  }
  return payload;
}

export function verifyHmacSha256(rawBody: string, signatureHeader: string, secret: string): boolean {
  const expected = `sha256=${crypto.createHmac('sha256', secret).update(rawBody).digest('hex')}`;
  return safeEqual(signatureHeader, expected);
}
