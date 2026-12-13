import { Hono } from 'hono';
import { AppError } from '../../lib/errors';
import {
  deviceLogin,
  deviceLookup,
  forgetDevice,
  getProfile,
  googleLogin,
  isReviewerDemoEnabled,
  refreshAccessToken,
  reviewerDemoLogin,
  sendEmailOtp,
  updateProfile,
  verifyEmailOtp
} from '../../domain/auth';
import { generateText } from '../../lib/llm';
import { createTenant, completeOnboarding, getOnboardingDraft, saveOnboardingDraft } from '../../domain/tenantAdmin';
import { listTenantsForProfile } from '../../domain/tenants';
import { body, ok, type AppEnv } from '../core';

export const authRoutes = new Hono<AppEnv>()
  .post('/auth/google', async (c) => {
    const b = await body<{ idToken?: string; deviceId?: string }>(c);
    return ok(c, await googleLogin(b.idToken ?? '', b.deviceId));
  })
  .post('/auth/email-otp/send', async (c) => {
    const b = await body<{ email?: string; deviceId?: string }>(c);
    return ok(c, await sendEmailOtp(b.email ?? '', b.deviceId));
  })
  .post('/auth/email-otp/verify', async (c) => {
    const b = await body<{ email?: string; code?: string; deviceId?: string }>(c);
    return ok(c, await verifyEmailOtp(b.email ?? '', b.code ?? '', b.deviceId));
  })
  .post('/auth/device-lookup', async (c) => ok(c, await deviceLookup((await body<{ deviceId?: string }>(c)).deviceId ?? '')))
  .post('/auth/device-login', async (c) => ok(c, await deviceLogin(await body(c))))
  .post('/auth/device-forget', async (c) => ok(c, await forgetDevice(await body(c))))
  .post('/auth/refresh', async (c) => ok(c, await refreshAccessToken((await body<{ refreshToken?: string }>(c)).refreshToken ?? '')))
  .post('/auth/logout', (c) => ok(c, { loggedOut: true as const }))
  .post('/auth/signup', () => {
    throw new AppError(410, 'PASSWORD_AUTH_DISABLED', 'Please continue with Google or an email code.');
  })
  /** Env-gated Meta App Review password login (same envelope as OTP / Google). */
  .post('/auth/login', async (c) => {
    if (!isReviewerDemoEnabled()) {
      throw new AppError(410, 'PASSWORD_AUTH_DISABLED', 'Please continue with Google or an email code.');
    }
    const b = await body<{ email?: string; password?: string; deviceId?: string }>(c);
    return ok(c, await reviewerDemoLogin(b.email ?? '', b.password ?? '', b.deviceId));
  })
  .post('/auth/reviewer-demo', async (c) => {
    if (!isReviewerDemoEnabled()) {
      throw new AppError(410, 'PASSWORD_AUTH_DISABLED', 'Please continue with Google or an email code.');
    }
    const b = await body<{ email?: string; password?: string; deviceId?: string }>(c);
    return ok(c, await reviewerDemoLogin(b.email ?? '', b.password ?? '', b.deviceId));
  });

export const profileRoutes = new Hono<AppEnv>()
  .get('/profiles/me', async (c) => ok(c, await getProfile(c.get('profileId'))))
  .patch('/profiles/me', async (c) => ok(c, await updateProfile(c.get('profileId'), await body(c))))
  .get('/tenants/mine', async (c) => ok(c, await listTenantsForProfile(c.get('profileId'))))
  .post('/tenants', async (c) => ok(c, await createTenant(c.get('profileId'), await body(c)), 201))
  .get('/tenant/onboarding-draft', async (c) => ok(c, await getOnboardingDraft(c.get('profileId'), c.req.header('x-tenant-id'))))
  .patch('/tenant/onboarding-draft', async (c) => ok(c, await saveOnboardingDraft(c.get('profileId'), c.req.header('x-tenant-id'), await body(c))))
  .post('/tenant/onboarding', async (c) => ok(c, await completeOnboarding(c.get('profileId'), c.req.header('x-tenant-id'), await body(c))))
  .post('/tenant/polish-business-details', async (c) => {
    const b = await body<{ businessName?: string; industry?: string; rawText?: string }>(c);
    if (!b.rawText?.trim()) throw AppError.badRequest('Describe your business first', 'RAW_TEXT_REQUIRED');
    const polished = await generateText(
      'Rewrite the business description as 2-3 clear sentences a customer would understand. Keep facts, prices and places. No marketing fluff.',
      `Business: ${b.businessName ?? ''} (${b.industry ?? ''})\n${b.rawText}`
    );
    return ok(c, { polishedText: polished ?? b.rawText.trim() });
  });
