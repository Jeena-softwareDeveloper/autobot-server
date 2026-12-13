import { randomBytes } from 'node:crypto';
import nodemailer from 'nodemailer';
import { env, readEnv } from '../config/env';
import { query, queryOne, transaction } from '../db/pool';
import { randomOtp, safeEqual, sha256 } from '../lib/crypto';
import { AppError } from '../lib/errors';
import { signToken, verifyToken } from '../lib/jwt';
import { saveConnection } from '../registry/connections';
import { listTenantsForProfile } from './tenants';

const OTP_TTL_MS = 10 * 60_000;
const OTP_MAX_ATTEMPTS = 5;
const DEVICE_TTL_MS = 180 * 24 * 3600_000;

export function serializeProfile(p: Record<string, any>) {
  return {
    id: p.id,
    fullName: p.fullName,
    phone: p.phone,
    email: p.email,
    emailVerified: p.emailVerified,
    avatarUrl: p.avatarUrl,
    preferredLanguage: p.preferredLanguage,
    preferredTheme: p.preferredTheme,
    platformRole: p.platformRole,
    isActive: p.isActive,
    createdAt: p.createdAt.toISOString(),
    updatedAt: p.updatedAt.toISOString()
  };
}

export async function getProfile(profileId: string) {
  const row = await queryOne(`select * from "Profile" where id = $1`, [profileId]);
  if (!row) throw AppError.notFound('Profile not found', 'PROFILE_NOT_FOUND');
  return serializeProfile(row);
}

async function trustDevice(profileId: string, email: string, deviceId: string, provider: 'google' | 'email'): Promise<string> {
  const token = randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + DEVICE_TTL_MS);
  const updated = await query(
    `update "DeviceSession" set "profileId" = $1, provider = $4, "deviceTokenHash" = $5, "expiresAt" = $6, "isTrusted" = true,
       "lastUsedAt" = now(), "updatedAt" = now()
     where "deviceId" = $2 and lower(email) = lower($3) returning id`,
    [profileId, deviceId, email, provider, sha256(token), expiresAt]
  );
  if (updated.length === 0) {
    await query(
      `insert into "DeviceSession" ("profileId", "deviceId", provider, "deviceTokenHash", email, "expiresAt", "isTrusted", "updatedAt")
       values ($1, $2, $3, $4, $5, $6, true, now())`,
      [profileId, deviceId, provider, sha256(token), email.toLowerCase(), expiresAt]
    );
  }
  return token;
}

async function issueSession(profileId: string, device?: { deviceId?: string; email: string; provider: 'google' | 'email' }) {
  const [profile, tenants] = await Promise.all([getProfile(profileId), listTenantsForProfile(profileId)]);
  if (!profile.isActive) throw AppError.forbidden('This account is disabled', 'PROFILE_INACTIVE');
  const deviceToken = device?.deviceId ? await trustDevice(profileId, device.email, device.deviceId, device.provider) : undefined;
  return {
    accessToken: signToken('access', profileId),
    refreshToken: signToken('refresh', profileId),
    ...(deviceToken ? { deviceToken } : {}),
    profile,
    tenants
  };
}

async function findOrCreateProfile(params: { email: string; fullName: string; avatarUrl?: string | null; googleId?: string | null }) {
  const email = params.email.trim().toLowerCase();
  const existing = await queryOne<{ id: string }>(
    `select id from "Profile" where ($2::text is not null and "googleId" = $2) or lower(email) = $1 order by ("googleId" = $2) desc nulls last limit 1`,
    [email, params.googleId ?? null]
  );
  if (existing) {
    await query(
      `update "Profile" set "emailVerified" = true, "googleId" = coalesce("googleId", $2),
         "avatarUrl" = coalesce("avatarUrl", $3), "updatedAt" = now() where id = $1`,
      [existing.id, params.googleId ?? null, params.avatarUrl ?? null]
    );
    return existing.id;
  }
  const created = await queryOne<{ id: string }>(
    `insert into "Profile" ("fullName", email, "emailVerified", "avatarUrl", "googleId", "updatedAt") values ($1, $2, true, $3, $4, now()) returning id`,
    [params.fullName.slice(0, 120) || email.split('@')[0], email, params.avatarUrl ?? null, params.googleId ?? null]
  );
  return created!.id;
}

export async function googleLogin(idToken: string, deviceId?: string) {
  if (!idToken) throw AppError.badRequest('Missing Google token', 'MISSING_ID_TOKEN');
  const res = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken)}`, { signal: AbortSignal.timeout(10_000) });
  const info = (await res.json().catch(() => ({}))) as Record<string, string>;
  const audiences = (readEnv('GOOGLE_CLIENT_ID') ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!res.ok || !info['email'] || (audiences.length > 0 && !audiences.includes(info['aud'] ?? ''))) {
    throw AppError.unauthorized('Google sign-in failed. Please try again.', 'GOOGLE_TOKEN_INVALID');
  }
  if (info['email_verified'] !== 'true') throw AppError.unauthorized('Google email is not verified', 'GOOGLE_EMAIL_UNVERIFIED');
  const profileId = await findOrCreateProfile({ email: info['email'], fullName: info['name'] ?? '', avatarUrl: info['picture'] ?? null, googleId: info['sub'] ?? null });
  return issueSession(profileId, { deviceId, email: info['email'], provider: 'google' });
}

let mailer: nodemailer.Transporter | null = null;
function getMailer(): nodemailer.Transporter | null {
  const host = readEnv('SMTP_HOST');
  if (!host) return null;
  mailer ??= nodemailer.createTransport({
    host,
    port: Number(readEnv('SMTP_PORT') ?? 587),
    secure: readEnv('SMTP_SECURE') === 'true',
    auth: readEnv('SMTP_USER') ? { user: readEnv('SMTP_USER')!, pass: readEnv('SMTP_PASS') ?? '' } : undefined
  });
  return mailer;
}

const otpHash = (email: string, code: string) => sha256(`${email.toLowerCase()}:${code}`);

function loginCodeMessage(code: string): { text: string; html: string } {
  const text = ['Your Jeenora login code', '', code, '', 'This code expires in 10 minutes.', 'If you did not request it, you can ignore this email.'].join('\n');
  const html = `<!DOCTYPE html>
<html>
  <body style="margin:0;padding:0;background:#f4f7fb;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f7fb;padding:32px 16px;">
      <tr>
        <td align="center">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background:#ffffff;border-radius:16px;padding:32px 28px;">
            <tr><td style="font-family:Arial,Helvetica,sans-serif;font-size:18px;font-weight:700;color:#0f172a;">Jeenora AI</td></tr>
            <tr><td style="padding-top:12px;font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:22px;color:#334155;">Copy this code to sign in. It expires in 10 minutes.</td></tr>
            <tr>
              <td align="center" style="padding:28px 0 6px;">
                <div style="display:inline-block;background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;padding:16px 28px;font-family:Consolas,Menlo,monospace;font-size:32px;font-weight:700;letter-spacing:8px;color:#0f172a;user-select:all;-webkit-user-select:all;">${code}</div>
              </td>
            </tr>
            <tr><td align="center" style="font-family:Arial,Helvetica,sans-serif;font-size:13px;color:#64748b;">Select the code to copy it</td></tr>
            <tr><td style="padding-top:24px;font-family:Arial,Helvetica,sans-serif;font-size:13px;line-height:20px;color:#94a3b8;">If you did not request this code, you can ignore this email.</td></tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>`;
  return { text, html };
}

export async function sendEmailOtp(rawEmail: string, deviceId?: string) {
  const email = rawEmail?.trim().toLowerCase();
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw AppError.badRequest('Enter a valid email address', 'INVALID_EMAIL');
  const recent = await queryOne<{ n: number }>(
    `select count(*)::int as n from "EmailOtpSession" where email = $1 and "createdAt" > now() - interval '10 minutes'`,
    [email]
  );
  if ((recent?.n ?? 0) >= 5) throw new AppError(429, 'OTP_RATE_LIMITED', 'Too many codes requested. Please wait a few minutes.');

  const transport = getMailer();
  // A pinned code is only for local login when no mail server is configured.
  // Every real email gets a new 6-digit code.
  const devFallback = !transport && env.NODE_ENV !== 'production' ? env.DEV_FIXED_OTP : undefined;
  const code = devFallback ?? randomOtp(6);
  const expiresAt = new Date(Date.now() + OTP_TTL_MS);
  await query(`insert into "EmailOtpSession" (email, "deviceId", "otpHash", "expiresAt") values ($1, $2, $3, $4)`, [email, deviceId ?? null, otpHash(email, code), expiresAt]);

  if (transport) {
    const message = loginCodeMessage(code);
    await transport.sendMail({
      from: readEnv('MAIL_FROM') ?? readEnv('SMTP_USER'),
      to: email,
      subject: `${code} is your Jeenora login code`,
      text: message.text,
      html: message.html
    });
  } else if (!devFallback) {
    throw AppError.unavailable('Email login is not configured on this server.', 'EMAIL_NOT_CONFIGURED');
  }
  return { sent: true, expiresAt: expiresAt.toISOString() };
}

export async function verifyEmailOtp(rawEmail: string, code: string, deviceId?: string) {
  const email = rawEmail?.trim().toLowerCase();
  if (!email || !code) throw AppError.badRequest('Email and code are required', 'OTP_REQUIRED');
  const session = await queryOne<{ id: string; otpHash: string; attempts: number }>(
    `select id, "otpHash", attempts from "EmailOtpSession" where email = $1 and "verifiedAt" is null and "expiresAt" > now()
     order by "createdAt" desc limit 1`,
    [email]
  );
  if (!session) throw AppError.badRequest('Code expired. Please request a new one.', 'OTP_EXPIRED');
  if (session.attempts >= OTP_MAX_ATTEMPTS) throw new AppError(429, 'OTP_TOO_MANY_ATTEMPTS', 'Too many wrong attempts. Request a new code.');
  if (!safeEqual(session.otpHash, otpHash(email, code.trim()))) {
    await query(`update "EmailOtpSession" set attempts = attempts + 1 where id = $1`, [session.id]);
    throw AppError.badRequest('Incorrect code', 'OTP_INVALID');
  }
  await query(`update "EmailOtpSession" set "verifiedAt" = now() where id = $1`, [session.id]);
  const profileId = await findOrCreateProfile({ email, fullName: email.split('@')[0]! });
  return issueSession(profileId, { deviceId, email, provider: 'email' });
}

export async function deviceLookup(deviceId: string) {
  if (!deviceId) return { hasTrustedAccount: false as const };
  const row = await queryOne<{ email: string; provider: string; fullName: string }>(
    `select d.email, d.provider, p."fullName" from "DeviceSession" d join "Profile" p on p.id = d."profileId"
     where d."deviceId" = $1 and d."isTrusted" and d."expiresAt" > now() and p."isActive" order by d."lastUsedAt" desc limit 1`,
    [deviceId]
  );
  if (!row) return { hasTrustedAccount: false as const };
  return { hasTrustedAccount: true as const, email: row.email, name: row.fullName, provider: row.provider === 'google' ? ('google' as const) : ('email' as const) };
}

export async function deviceLogin(payload: { deviceId?: string; email?: string; deviceToken?: string }) {
  if (!payload.deviceId || !payload.email || !payload.deviceToken) throw AppError.badRequest('Missing device credentials', 'DEVICE_LOGIN_INVALID');
  const row = await queryOne<{ id: string; profileId: string; deviceTokenHash: string }>(
    `select id, "profileId", "deviceTokenHash" from "DeviceSession"
     where "deviceId" = $1 and lower(email) = lower($2) and "isTrusted" and "expiresAt" > now() limit 1`,
    [payload.deviceId, payload.email]
  );
  if (!row || !safeEqual(row.deviceTokenHash, sha256(payload.deviceToken))) {
    throw AppError.unauthorized('This device is no longer trusted. Please sign in again.', 'DEVICE_NOT_TRUSTED');
  }
  await query(`update "DeviceSession" set "lastUsedAt" = now(), "updatedAt" = now() where id = $1`, [row.id]);
  return issueSession(row.profileId);
}

export async function forgetDevice(payload: { deviceId?: string; email?: string }) {
  if (!payload.deviceId) throw AppError.badRequest('Missing device id', 'DEVICE_ID_REQUIRED');
  await query(`delete from "DeviceSession" where "deviceId" = $1 and ($2::text is null or lower(email) = lower($2))`, [payload.deviceId, payload.email ?? null]);
  return { removed: true as const };
}

export async function refreshAccessToken(refreshToken: string) {
  if (!refreshToken) throw AppError.unauthorized('Missing refresh token', 'INVALID_REFRESH_TOKEN');
  const profileId = verifyToken('refresh', refreshToken);
  const profile = await queryOne<{ isActive: boolean }>(`select "isActive" from "Profile" where id = $1`, [profileId]);
  if (!profile?.isActive) throw AppError.unauthorized('Account not found or disabled', 'INVALID_REFRESH_TOKEN');
  return { accessToken: signToken('access', profileId) };
}

/** True only when both Meta App Review demo env vars are configured. */
export function isReviewerDemoEnabled(): boolean {
  return Boolean(env.REVIEWER_DEMO_EMAIL && env.REVIEWER_DEMO_PASSWORD);
}

/**
 * Seeds (or repairs) a paywall-free, onboarding-complete workspace for the Meta reviewer.
 * Optionally attaches META_SYSTEM_USER_TOKEN as the Meta Ads connection so Apps works without OAuth.
 */
async function ensureReviewerDemoWorkspace(profileId: string): Promise<void> {
  const existing = await queryOne<{ tenantId: string }>(
    `select m."tenantId" from "TenantMember" m
     join "Tenant" t on t.id = m."tenantId"
     where m."profileId" = $1
     order by (m.role = 'OWNER') desc, m."createdAt" asc
     limit 1`,
    [profileId]
  );

  let tenantId = existing?.tenantId;
  if (!tenantId) {
    tenantId = await transaction(async (client) => {
      const { rows } = await client.query(
        `insert into "Tenant" (
           "ownerProfileId", "businessName", "businessCategory", "businessDetails",
           "productsOrServices", city, country, "currencyCode", "primaryGoal",
           "onboardingCompleted", "onboardingStep", "planStatus", "updatedAt"
         ) values (
           $1, 'Jeenora Meta Review Demo', 'Marketing',
           'Demo workspace for Meta Marketing API App Review.',
           'Meta Ads campaigns, lead ads, insights', 'Coimbatore', 'IN', 'INR', 'MORE_LEADS',
           true, 99, 'ACTIVE', now()
         ) returning id`,
        [profileId]
      );
      const id = rows[0].id as string;
      await client.query(`insert into "TenantMember" ("tenantId", "profileId", role) values ($1, $2, 'OWNER')`, [id, profileId]);
      await client.query(
        `insert into "BotConfig" ("tenantId", "updatedByProfileId", "updatedAt") values ($1, $2, now()) on conflict do nothing`,
        [id, profileId]
      );
      await client.query(
        `insert into "TenantQuota" ("tenantId", "updatedByProfileId", "updatedAt") values ($1, $2, now()) on conflict do nothing`,
        [id, profileId]
      );
      await client.query(
        `insert into "TenantAiProfile" ("tenantId", "businessFingerprint", greeting, "assistantName", "updatedAt")
         values ($1, 'meta-review-demo', 'Hi — I am Jeenu, ready to help with Meta Ads.', 'Jeenu', now())
         on conflict ("tenantId") do nothing`,
        [id]
      );
      return id;
    });
  } else {
    await query(
      `update "Tenant" set
         "planStatus" = 'ACTIVE',
         "onboardingCompleted" = true,
         "onboardingStep" = greatest("onboardingStep", 99),
         "productsOrServices" = coalesce(nullif("productsOrServices", ''), 'Meta Ads campaigns, lead ads, insights'),
         "businessDetails" = coalesce(nullif("businessDetails", ''), 'Demo workspace for Meta Marketing API App Review.'),
         "updatedAt" = now()
       where id = $1`,
      [tenantId]
    );
  }

  const systemToken = env.META_SYSTEM_USER_TOKEN;
  if (systemToken && tenantId) {
    try {
      await saveConnection({
        tenantId,
        profileId,
        appKey: 'meta_ads',
        accessToken: systemToken,
        accountLabel: 'Jeenora Automation Bot',
        metadata: { seededFrom: 'META_SYSTEM_USER_TOKEN', reviewDemo: true },
        expiresAt: null
      });
    } catch (error) {
      console.warn('[auth] reviewer demo: could not seed Meta Ads connection', error);
    }
  }
}

/**
 * Env-gated Meta App Review login: exact REVIEWER_DEMO_EMAIL + REVIEWER_DEMO_PASSWORD only.
 * Skips OTP and billing; returns the same session envelope as Google / email OTP.
 */
export async function reviewerDemoLogin(rawEmail: string, rawPassword: string, deviceId?: string) {
  if (!isReviewerDemoEnabled()) {
    throw new AppError(410, 'PASSWORD_AUTH_DISABLED', 'Please continue with Google or an email code.');
  }
  const email = rawEmail?.trim().toLowerCase() ?? '';
  const password = rawPassword ?? '';
  const expectedEmail = env.REVIEWER_DEMO_EMAIL!.trim().toLowerCase();
  const expectedPassword = env.REVIEWER_DEMO_PASSWORD!;
  if (!email || !password) throw AppError.badRequest('Email and password are required', 'REVIEWER_LOGIN_REQUIRED');
  if (!safeEqual(email, expectedEmail) || !safeEqual(password, expectedPassword)) {
    throw AppError.unauthorized('Invalid reviewer credentials', 'REVIEWER_LOGIN_INVALID');
  }
  const profileId = await findOrCreateProfile({ email, fullName: 'Meta App Reviewer' });
  await ensureReviewerDemoWorkspace(profileId);
  return issueSession(profileId, { deviceId, email, provider: 'email' });
}

export async function updateProfile(profileId: string, patch: Record<string, unknown>) {
  const allowed = ['fullName', 'email', 'avatarUrl', 'preferredLanguage', 'preferredTheme', 'phone'];
  const entries = Object.entries(patch).filter(([k, v]) => allowed.includes(k) && v !== undefined);
  if (entries.length) {
    await query(`update "Profile" set ${entries.map(([k], i) => `"${k}" = $${i + 2}`).join(', ')}, "updatedAt" = now() where id = $1`, [
      profileId,
      ...entries.map(([, v]) => v)
    ]);
  }
  return getProfile(profileId);
}
