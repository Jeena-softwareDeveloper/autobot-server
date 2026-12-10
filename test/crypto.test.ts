import { describe, expect, it } from 'vitest';
import {
  decryptSecret,
  encryptSecret,
  hashOtp,
  signState,
  verifyOtpHash,
  verifyState
} from '../src/utils/crypto.js';

describe('token encryption', () => {
  it('round-trips secrets with a fresh IV each time', () => {
    const a = encryptSecret('oauth-access-token');
    const b = encryptSecret('oauth-access-token');
    expect(a).not.toBe(b);
    expect(decryptSecret(a)).toBe('oauth-access-token');
  });

  it('rejects tampered ciphertext', () => {
    const [iv, tag, data] = encryptSecret('secret').split(':');
    const flipped = (data?.[0] === '0' ? '1' : '0') + (data ?? '').slice(1);
    expect(() => decryptSecret(`${iv}:${tag}:${flipped}`)).toThrow();
  });
});

describe('OTP hashing', () => {
  it('verifies only the matching code', () => {
    const hash = hashOtp('482913');
    expect(verifyOtpHash('482913', hash)).toBe(true);
    expect(verifyOtpHash('482914', hash)).toBe(false);
  });
});

describe('OAuth state signing', () => {
  it('accepts its own signed state', () => {
    const token = signState({ tenantId: 't1' });
    expect(verifyState<{ tenantId: string }>(token).tenantId).toBe('t1');
  });

  it('rejects a state whose payload was changed', () => {
    const [, sig] = signState({ tenantId: 't1' }).split('.');
    const forged = Buffer.from(JSON.stringify({ tenantId: 't2', exp: Date.now() + 60_000 })).toString(
      'base64url'
    );
    expect(() => verifyState(`${forged}.${sig}`)).toThrow(/signature/i);
  });
});
