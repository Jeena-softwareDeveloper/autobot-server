import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { OAuth2Client } from 'google-auth-library';
import type { Profile } from '@prisma/client';
import { invalidateProfileCache, profileCache } from '../../config/cache.js';
import { devFixedOtp, env } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import { AppError } from '../../utils/appError.js';
import { generateNumericOtp, hashOtp, verifyOtpHash } from '../../utils/crypto.js';
import { signAccessToken, signRefreshToken, verifyRefreshToken } from '../../utils/jwt.js';
import { sendVerificationCodeEmail } from '../../utils/mailer.js';
import { authRepository } from './auth.repository.js';
import type {
  DeviceForgetInput,
  DeviceLoginInput,
  DeviceLookupInput,
  GoogleAuthInput,
  LoginInput,
  RefreshTokenInput,
  SendEmailOtpInput,
  SignupInput,
  VerifyEmailInput,
  VerifyEmailOtpInput
} from './auth.validation.js';

const VERIFY_CODE_EXPIRY_MS = 15 * 60 * 1000;
const EMAIL_OTP_EXPIRY_MS = 10 * 60 * 1000;
const DEVICE_TRUST_DURATION_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_EMAIL_OTP_ATTEMPTS = 5;
const BCRYPT_ROUNDS = 12;

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function timingSafeHexMatch(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) {
    return false;
  }
  return crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

export function sanitizeProfile(profile: Profile) {
  return {
    id: profile.id,
    fullName: profile.fullName,
    phone: profile.phone,
    email: profile.email,
    emailVerified: profile.emailVerified,
    avatarUrl: profile.avatarUrl,
    preferredLanguage: profile.preferredLanguage,
    preferredTheme: profile.preferredTheme,
    platformRole: profile.platformRole,
    isActive: profile.isActive,
    createdAt: profile.createdAt,
    updatedAt: profile.updatedAt
  };
}

async function issueAuthSession(
  profile: Profile,
  trustParams?: { deviceId?: string; provider: 'google' | 'email' }
) {
  profileCache.set(profile.id, profile);

  const [accessToken, refreshToken, tenants] = await Promise.all([
    Promise.resolve(signAccessToken(profile.id)),
    Promise.resolve(signRefreshToken(profile.id)),
    authRepository.findTenantsForProfile(profile.id)
  ]);

  let deviceToken: string | undefined;
  if (trustParams?.deviceId && profile.email) {
    deviceToken = crypto.randomBytes(32).toString('hex');
    const deviceTokenHash = sha256Hex(deviceToken);
    const expiresAt = new Date(Date.now() + DEVICE_TRUST_DURATION_MS);

    await authRepository.upsertTrustedDeviceSession({
      profileId: profile.id,
      tenantId: tenants[0]?.tenantId ?? null,
      deviceId: trustParams.deviceId,
      email: profile.email,
      provider: trustParams.provider,
      deviceTokenHash,
      expiresAt
    });
  }

  return {
    accessToken,
    refreshToken,
    ...(deviceToken ? { deviceToken } : {}),
    profile: sanitizeProfile(profile),
    tenants
  };
}

export class AuthService {
  async googleAuth(input: GoogleAuthInput) {
    const clientIds = (env.GOOGLE_CLIENT_ID ?? '')
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean);

    if (clientIds.length === 0) {
      throw AppError.internal(
        'Google Sign-In is not configured on server',
        'GOOGLE_AUTH_NOT_CONFIGURED'
      );
    }

    const client = new OAuth2Client();
    const ticket = await client
      .verifyIdToken({
        idToken: input.idToken,
        audience: clientIds
      })
      .catch(() => {
        throw AppError.unauthorized('Invalid Google ID token', 'INVALID_GOOGLE_TOKEN');
      });

    const payload = ticket.getPayload();
    if (!payload?.sub || !payload.email) {
      throw AppError.unauthorized('Google token missing account identity', 'INVALID_GOOGLE_TOKEN');
    }

    const profile = await authRepository.upsertGoogleUserWithDefaultTenant({
      googleId: payload.sub,
      email: payload.email,
      fullName: payload.name?.trim() || payload.email.split('@')[0] || 'User',
      avatarUrl: payload.picture ?? null
    });

    if (!profile.isActive) {
      throw AppError.forbidden('Account is deactivated', 'ACCOUNT_INACTIVE');
    }

    return issueAuthSession(profile, {
      deviceId: input.deviceId,
      provider: 'google'
    });
  }

  async deviceLookup(input: DeviceLookupInput): Promise<
    | {
        hasTrustedAccount: true;
        email: string;
        name: string;
        provider: 'google' | 'email';
      }
    | { hasTrustedAccount: false }
  > {
    const record = await authRepository.findLatestTrustedDevice(input.deviceId);
    if (!record || !record.profile.isActive) {
      return { hasTrustedAccount: false };
    }

    return {
      hasTrustedAccount: true,
      email: record.email,
      name: record.profile.fullName || record.email.split('@')[0] || 'User',
      provider: record.provider === 'google' ? 'google' : 'email'
    };
  }

  async deviceLogin(input: DeviceLoginInput) {
    const record = await authRepository.findTrustedDeviceForEmail(
      input.deviceId,
      input.email
    );

    if (
      !record ||
      !record.isTrusted ||
      record.expiresAt.getTime() <= Date.now() ||
      !record.deviceTokenHash
    ) {
      throw AppError.unauthorized('Verification code required', 'OTP_REQUIRED');
    }

    const incomingHash = sha256Hex(input.deviceToken);
    if (!timingSafeHexMatch(incomingHash, record.deviceTokenHash)) {
      throw AppError.unauthorized('Verification code required', 'OTP_REQUIRED');
    }

    if (!record.profile.isActive) {
      throw AppError.forbidden('Account is deactivated', 'ACCOUNT_INACTIVE');
    }

    const rolledExpiry = new Date(Date.now() + DEVICE_TRUST_DURATION_MS);
    await authRepository.extendTrustedDeviceSession(record.id, rolledExpiry);

    return issueAuthSession(record.profile);
  }

  async forgetDevice(input: DeviceForgetInput): Promise<{ removed: true }> {
    await authRepository.revokeTrustedDevice(input.deviceId, input.email);
    return { removed: true };
  }

  async sendEmailOtp(input: SendEmailOtpInput): Promise<{
    sent: true;
    expiresAt: Date;
  }> {
    const smtpConfigured = Boolean(env.SMTP_HOST && env.SMTP_USER && env.SMTP_PASS);
    const code =
      !smtpConfigured && env.NODE_ENV !== 'production' && devFixedOtp
        ? devFixedOtp
        : generateNumericOtp(6);
    const otpHash = hashOtp(code);
    const expiresAt = new Date(Date.now() + EMAIL_OTP_EXPIRY_MS);

    await authRepository.createEmailOtpSession({
      email: input.email,
      deviceId: input.deviceId,
      otpHash,
      expiresAt
    });

    const recipientName = input.email.split('@')[0] || 'there';
    await sendVerificationCodeEmail({
      to: input.email,
      name: recipientName,
      code
    });

    return {
      sent: true,
      expiresAt
    };
  }

  async verifyEmailOtp(input: VerifyEmailOtpInput) {
    const session = await authRepository.findLatestPendingEmailOtpSession(input.email);
    if (!session) {
      throw AppError.unauthorized('No active verification code found', 'OTP_SESSION_NOT_FOUND');
    }

    if (session.expiresAt.getTime() <= Date.now()) {
      throw AppError.unauthorized('Verification code has expired', 'OTP_EXPIRED');
    }

    if (session.attempts >= MAX_EMAIL_OTP_ATTEMPTS) {
      throw AppError.tooManyRequests(
        'Maximum verification attempts exceeded',
        'OTP_MAX_ATTEMPTS'
      );
    }

    const isValid = verifyOtpHash(input.code, session.otpHash);
    if (!isValid) {
      await authRepository.incrementEmailOtpAttempts(session.id);
      throw AppError.unauthorized('Invalid 6-digit code', 'INVALID_OTP');
    }

    const updatedCount = await authRepository.markEmailOtpVerified(session.id);
    if (updatedCount === 0) {
      throw AppError.unauthorized('Verification code already used', 'OTP_ALREADY_USED');
    }

    const profile = await authRepository.upsertPasswordlessEmailUserWithDefaultTenant(
      input.email
    );

    if (!profile.isActive) {
      throw AppError.forbidden('Account is deactivated', 'ACCOUNT_INACTIVE');
    }

    const resolvedDeviceId = input.deviceId ?? session.deviceId ?? undefined;
    return issueAuthSession(profile, {
      deviceId: resolvedDeviceId,
      provider: 'email'
    });
  }

  async signup(input: SignupInput) {
    const existing = await authRepository.findProfileByEmail(input.email);
    if (existing) {
      throw AppError.conflict('An account with this email already exists', 'EMAIL_ALREADY_EXISTS');
    }

    const passwordHash = await bcrypt.hash(input.password, BCRYPT_ROUNDS);
    const code = generateNumericOtp(6);
    const verifyCodeHash = hashOtp(code);
    const verifyCodeExpiresAt = new Date(Date.now() + VERIFY_CODE_EXPIRY_MS);

    const profile = await authRepository.createEmailUserWithDefaultTenant({
      fullName: input.name,
      email: input.email,
      passwordHash,
      verifyCodeHash,
      verifyCodeExpiresAt
    });

    try {
      await sendVerificationCodeEmail({
        to: input.email,
        name: input.name,
        code
      });
    } catch (error) {
      logger.warn(
        { err: error, profileId: profile.id },
        'Failed to dispatch signup verification email'
      );
    }

    return issueAuthSession(profile);
  }

  async login(input: LoginInput) {
    const profile = await authRepository.findProfileByEmail(input.email);
    if (!profile || !profile.passwordHash) {
      throw AppError.unauthorized('Invalid email or password', 'INVALID_CREDENTIALS');
    }

    if (!profile.isActive) {
      throw AppError.forbidden('Account is deactivated', 'ACCOUNT_INACTIVE');
    }

    const passwordValid = await bcrypt.compare(input.password, profile.passwordHash);
    if (!passwordValid) {
      throw AppError.unauthorized('Invalid email or password', 'INVALID_CREDENTIALS');
    }

    return issueAuthSession(profile);
  }

  async verifyEmail(profileId: string, input: VerifyEmailInput) {
    const profile = await authRepository.findProfileById(profileId);
    if (!profile) {
      throw AppError.unauthorized('Profile not found', 'INVALID_SESSION');
    }

    if (profile.emailVerified) {
      return {
        emailVerified: true,
        profile: sanitizeProfile(profile)
      };
    }

    if (!profile.verifyCodeHash || !profile.verifyCodeExpiresAt) {
      throw AppError.badRequest(
        'No verification code pending. Request a new code.',
        'VERIFY_CODE_MISSING'
      );
    }

    if (profile.verifyCodeExpiresAt.getTime() <= Date.now()) {
      throw AppError.badRequest(
        'Verification code has expired. Please request a new code.',
        'VERIFY_CODE_EXPIRED'
      );
    }

    const isValid = verifyOtpHash(input.code, profile.verifyCodeHash);
    if (!isValid) {
      throw AppError.badRequest('Invalid 6-digit verification code', 'INVALID_VERIFY_CODE');
    }

    const updated = await authRepository.markEmailVerified(profile.id);
    invalidateProfileCache(profile.id);
    profileCache.set(profile.id, updated);

    return {
      emailVerified: true,
      profile: sanitizeProfile(updated)
    };
  }

  async resendVerifyCode(profileId: string) {
    const profile = await authRepository.findProfileById(profileId);
    if (!profile) {
      throw AppError.unauthorized('Profile not found', 'INVALID_SESSION');
    }

    if (!profile.email) {
      throw AppError.badRequest('No email address on account', 'EMAIL_REQUIRED');
    }

    if (profile.emailVerified) {
      return {
        sent: false,
        alreadyVerified: true
      };
    }

    const code = generateNumericOtp(6);
    const verifyCodeHash = hashOtp(code);
    const verifyCodeExpiresAt = new Date(Date.now() + VERIFY_CODE_EXPIRY_MS);

    const updated = await authRepository.setEmailVerifyCode(
      profile.id,
      verifyCodeHash,
      verifyCodeExpiresAt
    );
    invalidateProfileCache(profile.id);
    profileCache.set(profile.id, updated);

    await sendVerificationCodeEmail({
      to: profile.email,
      name: profile.fullName,
      code
    });

    return {
      sent: true,
      expiresAt: verifyCodeExpiresAt
    };
  }

  async refresh(input: RefreshTokenInput): Promise<{ accessToken: string }> {
    const payload = verifyRefreshToken(input.refreshToken);

    let profile = profileCache.get(payload.sub);
    if (!profile) {
      const dbProfile = await authRepository.findProfileById(payload.sub);
      if (!dbProfile) {
        throw AppError.unauthorized('Profile not found', 'INVALID_SESSION');
      }
      profile = dbProfile;
      profileCache.set(profile.id, profile);
    }

    if (!profile.isActive) {
      throw AppError.forbidden('Account is deactivated', 'ACCOUNT_INACTIVE');
    }

    return {
      accessToken: signAccessToken(profile.id)
    };
  }

  async logout(profileId: string): Promise<{ loggedOut: true }> {
    invalidateProfileCache(profileId);
    return { loggedOut: true };
  }
}

export const authService = new AuthService();
