import { json, query, queryOne, transaction } from '../db/pool';
import { AppError } from '../lib/errors';
import { getProfile, updateProfile } from './auth';
import { getBotConfig } from './insights';
import { autoSetupTenant } from './onboarding';
import { getTenant } from './tenants';

const TENANT_FIELDS: Record<string, string> = {
  businessName: 'businessName',
  industry: 'businessCategory',
  businessCategory: 'businessCategory',
  businessDetails: 'businessDetails',
  country: 'country',
  city: 'city',
  state: 'state',
  businessPhone: 'businessPhone',
  currencyCode: 'currencyCode',
  gstin: 'gstin',
  businessAddress: 'businessAddress',
  upiId: 'upiId',
  bankName: 'bankName',
  bankAccountHolder: 'bankAccountHolder',
  bankAccountNumber: 'bankAccountNumber',
  bankIfscCode: 'bankIfscCode',
  productsOrServices: 'productsOrServices',
  priceRange: 'priceRange',
  customerType: 'customerType',
  serviceArea: 'serviceArea',
  targetCustomers: 'targetCustomers',
  primaryGoal: 'primaryGoal',
  brandTone: 'brandTone',
  paymentLink: 'paymentLink'
};

export async function createTenant(profileId: string, payload: { businessName?: string; businessCategory?: string; gstin?: string; businessAddress?: string }) {
  const businessName = payload.businessName?.trim();
  if (!businessName) throw AppError.badRequest('Business name is required', 'BUSINESS_NAME_REQUIRED');
  const tenantId = await transaction(async (client) => {
    const { rows } = await client.query(
      `insert into "Tenant" ("ownerProfileId", "businessName", "businessCategory", gstin, "businessAddress", "updatedAt")
       values ($1, $2, $3, $4, $5, now()) returning id`,
      [profileId, businessName, payload.businessCategory?.trim() || 'General', payload.gstin ?? null, payload.businessAddress ?? null]
    );
    const id = rows[0].id as string;
    await client.query(`insert into "TenantMember" ("tenantId", "profileId", role) values ($1, $2, 'OWNER')`, [id, profileId]);
    await client.query(`insert into "BotConfig" ("tenantId", "updatedByProfileId", "updatedAt") values ($1, $2, now()) on conflict do nothing`, [id, profileId]);
    await client.query(`insert into "TenantQuota" ("tenantId", "updatedByProfileId", "updatedAt") values ($1, $2, now())`, [id, profileId]);
    return id;
  });
  const [tenant, quota, botConfig] = await Promise.all([
    getTenant(tenantId),
    queryOne(`select * from "TenantQuota" where "tenantId" = $1`, [tenantId]),
    getBotConfig(tenantId)
  ]);
  return {
    tenant: {
      id: tenant!.id,
      businessName: tenant!.businessName,
      gstin: tenant!.gstin,
      businessAddress: tenant!.businessAddress,
      businessCategory: tenant!.businessCategory,
      planStatus: tenant!.planStatus,
      createdAt: tenant!.createdAt.toISOString(),
      updatedAt: tenant!.updatedAt.toISOString()
    },
    role: 'OWNER',
    botConfig,
    quota: {
      id: quota!.id,
      tenantId,
      planExpiresAt: quota!.planExpiresAt?.toISOString() ?? null,
      monthlyLeadScrapeLimit: quota!.monthlyLeadScrapeLimit,
      monthlyAiReplyLimit: quota!.monthlyAiReplyLimit,
      monthlyVoiceBillLimit: quota!.monthlyVoiceBillLimit,
      monthlySmsLimit: quota!.monthlySmsLimit,
      updatedAt: quota!.updatedAt.toISOString()
    }
  };
}

/** Onboarding works before a business exists: use the header tenant if a member, else the profile's own business. */
async function resolveOwnTenant(profileId: string, headerTenantId?: string): Promise<string | null> {
  const row = await queryOne<{ tenantId: string }>(
    `select m."tenantId" from "TenantMember" m where m."profileId" = $1 and ($2::uuid is null or m."tenantId" = $2::uuid)
     order by (m.role = 'OWNER') desc, m."createdAt" asc limit 1`,
    [profileId, headerTenantId || null]
  ).catch(() => null);
  return row?.tenantId ?? null;
}

export async function getOnboardingDraft(profileId: string, headerTenantId?: string) {
  const tenantId = await resolveOwnTenant(profileId, headerTenantId);
  const [profile, t] = await Promise.all([getProfile(profileId), tenantId ? queryOne(`select * from "Tenant" where id = $1`, [tenantId]) : null]);
  const hours = (t?.workingHoursJson ?? null) as Record<string, unknown> | null;
  return {
    tenantId,
    onboardingCompleted: t?.onboardingCompleted ?? false,
    onboardingStep: t?.onboardingStep ?? 1,
    ownerName: profile.fullName,
    businessName: t?.businessName ?? '',
    industry: t?.businessCategory ?? '',
    businessDetails: t?.businessDetails ?? '',
    country: t?.country ?? 'IN',
    city: t?.city ?? '',
    state: t?.state ?? '',
    businessPhone: t?.businessPhone ?? profile.phone ?? '',
    currencyCode: t?.currencyCode ?? 'INR',
    preferredLanguage: profile.preferredLanguage,
    businessAddress: t?.businessAddress ?? '',
    gstin: t?.gstin ?? '',
    upiId: t?.upiId ?? '',
    bankName: t?.bankName ?? '',
    bankAccountHolder: t?.bankAccountHolder ?? '',
    bankAccountNumber: t?.bankAccountNumber ?? '',
    bankIfscCode: t?.bankIfscCode ?? '',
    productsOrServices: t?.productsOrServices ?? '',
    priceRange: t?.priceRange ?? '',
    customerType: t?.customerType ?? null,
    serviceArea: t?.serviceArea ?? null,
    targetCustomers: t?.targetCustomers ?? '',
    primaryGoal: t?.primaryGoal ?? null,
    customerLanguages: t?.customerLanguages ?? [],
    brandTone: t?.brandTone ?? null,
    workingHours: hours && 'open' in hours ? hours : null,
    paymentLink: t?.paymentLink ?? ''
  };
}

export async function saveOnboardingDraft(profileId: string, headerTenantId: string | undefined, payload: Record<string, any>) {
  let tenantId = await resolveOwnTenant(profileId, headerTenantId);
  if (!tenantId) {
    tenantId = (await createTenant(profileId, { businessName: payload['businessName'] || 'My Business', businessCategory: payload['industry'] })).tenant.id;
  }
  const entries = Object.entries(TENANT_FIELDS)
    .filter(([key]) => typeof payload[key] === 'string')
    .map(([key, column]) => [column, (payload[key] as string).trim() || null] as const)
    .filter(([column, value]) => value !== null || !['businessName', 'businessCategory'].includes(column));
  const sets = entries.map(([column], i) => `"${column}" = $${i + 2}`);
  const values: unknown[] = [tenantId, ...entries.map(([, v]) => v)];
  if (Array.isArray(payload['customerLanguages'])) {
    values.push(payload['customerLanguages'].map(String));
    sets.push(`"customerLanguages" = $${values.length}::text[]`);
  }
  if (payload['workingHours'] && typeof payload['workingHours'] === 'object') {
    const wh = payload['workingHours'] as { days?: string; open?: string; close?: string };
    values.push(json({ ...wh, text: `${wh.open ?? ''} – ${wh.close ?? ''}, ${String(wh.days ?? '').replace(/_/g, ' ').toLowerCase()}` }));
    sets.push(`"workingHoursJson" = $${values.length}::jsonb`);
  }
  if (typeof payload['onboardingStep'] === 'number') {
    values.push(payload['onboardingStep']);
    sets.push(`"onboardingStep" = greatest("onboardingStep", $${values.length})`);
  }
  if (sets.length) await query(`update "Tenant" set ${sets.join(', ')}, "updatedAt" = now() where id = $1`, values);

  const profilePatch: Record<string, unknown> = {};
  if (typeof payload['ownerName'] === 'string' && payload['ownerName'].trim()) profilePatch['fullName'] = payload['ownerName'].trim();
  if (typeof payload['preferredLanguage'] === 'string') profilePatch['preferredLanguage'] = payload['preferredLanguage'];
  if (Object.keys(profilePatch).length) await updateProfile(profileId, profilePatch);

  const t = (await getTenant(tenantId))!;
  return { tenantId, onboardingStep: t.onboardingStep, onboardingCompleted: t.onboardingCompleted, savedAt: new Date().toISOString() };
}

export async function completeOnboarding(profileId: string, headerTenantId: string | undefined, payload: Record<string, any>) {
  if (!payload['businessName']?.trim()) throw AppError.badRequest('Business name is required', 'BUSINESS_NAME_REQUIRED');
  const { tenantId } = await saveOnboardingDraft(profileId, headerTenantId, payload);
  await query(`update "Tenant" set "onboardingCompleted" = true, "updatedAt" = now() where id = $1`, [tenantId]);
  const setup = await autoSetupTenant(tenantId, profileId);
  const [user, t] = await Promise.all([getProfile(profileId), queryOne(`select * from "Tenant" where id = $1`, [tenantId])]);
  return {
    user,
    tenant: {
      id: t!.id,
      businessName: t!.businessName,
      gstin: t!.gstin,
      businessAddress: t!.businessAddress,
      country: t!.country,
      city: t!.city,
      state: t!.state,
      businessPhone: t!.businessPhone,
      currencyCode: t!.currencyCode,
      businessCategory: t!.businessCategory,
      businessDetails: t!.businessDetails,
      upiId: t!.upiId,
      upiPayeeName: t!.upiPayeeName,
      bankName: t!.bankName,
      bankAccountHolder: t!.bankAccountHolder,
      bankAccountNumber: t!.bankAccountNumber,
      bankIfscCode: t!.bankIfscCode,
      onboardingStep: t!.onboardingStep,
      onboardingCompleted: t!.onboardingCompleted,
      planStatus: t!.planStatus,
      createdAt: t!.createdAt.toISOString(),
      updatedAt: t!.updatedAt.toISOString()
    },
    skills: [],
    setup: {
      tenantId,
      industryKey: setup.industryKey,
      industryLabel: setup.industryLabel,
      aiSystemTone: setup.persona.tone,
      playbookSource: setup.playbookSource,
      quickActions: setup.quickActions.map(({ key, label, prompt }) => ({ key, label, prompt })),
      workflows: setup.workflows,
      dailyBriefing: setup.dailyBriefing,
      defaultedFields: ['productsOrServices', 'priceRange', 'primaryGoal'].filter((k) => !payload[k]),
      aiPhase: setup.playbookSource === 'ai' ? ('completed' as const) : ('skipped' as const)
    }
  };
}
