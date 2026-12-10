import type { BotConfig } from '@prisma/client';
import { LRUCache } from 'lru-cache';
import { z } from 'zod';
import {
  botConfigCache,
  invalidateBotConfigCache,
  invalidateProfileCache,
  invalidateTenantCache,
  tenantCache,
  tenantMemberCache,
  tenantMemberCacheKey
} from '../../config/cache.js';
import { logger } from '../../config/logger.js';
import { prisma } from '../../config/prisma.js';
import { askDeepSeekJson } from '../../lib/deepseek.js';
import { AppError } from '../../utils/appError.js';
import { getIstDateWindow } from '../recovery/recovery.repository.js';
import {
  brandToneToAiSystemTone,
  buildDeterministicPlaybook,
  computePlaybookFingerprint,
  intakeToTenantData,
  resolveBusinessIntake,
  salesPlaybookSchema
} from './businessProfile.js';
import { tenantRepository } from './tenant.repository.js';
import type {
  CreateTenantInput,
  OnboardingDraftInput,
  PolishBusinessDetailsInput,
  TenantOnboardingInput,
  UpdateBotConfigInput,
  UpdateBusinessProfileInput,
  UpdateSalesPlaybookInput,
  UpdateUpiConfigInput
} from './tenant.validation.js';

/** Never blocks or fails the caller; workflows import tenant helpers, so load lazily. */
async function runAutoSetup(
  tenantId: string,
  options: { ai: 'await' | 'background' | 'off'; forceBlueprint?: boolean }
) {
  const { autoSetupTenantBusinessSafe } = await import('./autoSetup.service.js');
  return autoSetupTenantBusinessSafe(tenantId, options);
}

const BUSINESS_PROFILE_SELECT = {
  id: true,
  businessName: true,
  businessCategory: true,
  businessDetails: true,
  city: true,
  state: true,
  upiId: true,
  productsOrServices: true,
  priceRange: true,
  customerType: true,
  serviceArea: true,
  targetCustomers: true,
  primaryGoal: true,
  customerLanguages: true,
  brandTone: true,
  workingHoursJson: true,
  paymentLink: true,
  owner: { select: { preferredLanguage: true } }
} as const;

type BusinessProfileRow = NonNullable<
  Awaited<ReturnType<typeof prisma.tenant.findUnique<{ where: { id: string }; select: typeof BUSINESS_PROFILE_SELECT }>>>
>;

function toBusinessProfileDto(row: BusinessProfileRow) {
  const intake = resolveBusinessIntake(row, row.owner?.preferredLanguage ?? 'auto');
  return {
    tenantId: row.id,
    businessName: row.businessName,
    industry: row.businessCategory,
    industryKey: intake.industryKey,
    businessDetails: row.businessDetails ?? '',
    city: row.city ?? '',
    state: row.state ?? '',
    upiId: row.upiId ?? '',
    stored: {
      productsOrServices: row.productsOrServices,
      priceRange: row.priceRange,
      customerType: row.customerType,
      serviceArea: row.serviceArea,
      targetCustomers: row.targetCustomers,
      primaryGoal: row.primaryGoal,
      customerLanguages: row.customerLanguages,
      brandTone: row.brandTone,
      workingHours: row.workingHoursJson ?? null,
      paymentLink: row.paymentLink
    },
    effective: {
      productsOrServices: intake.productsOrServices,
      priceRange: intake.priceRange,
      customerType: intake.customerType,
      serviceArea: intake.serviceArea,
      targetCustomers: intake.targetCustomers,
      primaryGoal: intake.primaryGoal,
      customerLanguages: intake.customerLanguages,
      brandTone: intake.brandTone,
      workingHours: intake.workingHours,
      paymentLink: intake.paymentLink
    },
    defaultedFields: intake.defaultedFields
  };
}

async function refreshWorkflowGating(tenantId: string): Promise<void> {
  try {
    const { workflowEngine } = await import('../workflows/workflowEngine.js');
    await workflowEngine.refreshGating(tenantId);
  } catch (err) {
    logger.warn({ err, tenantId }, 'Workflow gating refresh failed');
  }
}

const polishedBusinessDetailsSchema = z.object({
  polishedText: z.string().trim().min(1).max(2000)
});

export interface TenantDashboardSummary {
  totalLeads: number;
  hotLeads: number;
  unreadConversations: number;
  collectedTodayPaise: bigint;
  unpaidTotalPaise: bigint;
  unpaidInvoicesCount: number;
  overdueTotalPaise: bigint;
  overdueInvoicesCount: number;
  botConfig: BotConfig | null;
}

const dashboardSummaryCache = new LRUCache<string, TenantDashboardSummary>({
  max: 5000,
  ttl: 15000
});

export function invalidateDashboardSummaryCache(tenantId: string): void {
  dashboardSummaryCache.delete(tenantId);
}

export class TenantService {
  async createTenant(ownerProfileId: string, input: CreateTenantInput) {
    const bundle = await tenantRepository.createTenantWithOwnerAndBotConfig(
      ownerProfileId,
      input
    );

    tenantCache.set(bundle.tenant.id, bundle.tenant);
    tenantMemberCache.set(tenantMemberCacheKey(bundle.tenant.id, ownerProfileId), {
      tenantId: bundle.tenant.id,
      profileId: ownerProfileId,
      role: bundle.membership.role
    });
    botConfigCache.set(bundle.tenant.id, bundle.botConfig);

    // Deterministic only: AI profile, playbook, chips, blueprint and gated workflows exist from the start.
    const setup = await runAutoSetup(bundle.tenant.id, { ai: 'off' });

    return {
      tenant: bundle.tenant,
      role: bundle.membership.role,
      botConfig: bundle.botConfig,
      quota: bundle.quota,
      setup
    };
  }

  async listMyTenants(profileId: string) {
    const memberships = await tenantRepository.listTenantsByMemberProfile(profileId);
    return memberships.map((item) => ({
      id: item.tenant.id,
      businessName: item.tenant.businessName,
      gstin: item.tenant.gstin,
      businessAddress: item.tenant.businessAddress,
      country: item.tenant.country,
      city: item.tenant.city,
      state: item.tenant.state,
      businessPhone: item.tenant.businessPhone,
      currencyCode: item.tenant.currencyCode,
      businessCategory: item.tenant.businessCategory,
      businessDetails: item.tenant.businessDetails,
      upiId: item.tenant.upiId,
      upiPayeeName: item.tenant.upiPayeeName,
      bankName: item.tenant.bankName,
      bankAccountHolder: item.tenant.bankAccountHolder,
      bankAccountNumber: item.tenant.bankAccountNumber,
      bankIfscCode: item.tenant.bankIfscCode,
      onboardingStep: item.tenant.onboardingStep,
      onboardingCompleted: item.tenant.onboardingCompleted,
      planStatus: item.tenant.planStatus,
      role: item.role,
      joinedAt: item.createdAt,
      createdAt: item.tenant.createdAt,
      updatedAt: item.tenant.updatedAt,
      owner: item.tenant.owner
    }));
  }

  async getBotConfig(tenantId: string): Promise<BotConfig> {
    const cached = botConfigCache.get(tenantId);
    if (cached) {
      return cached;
    }

    const config = await tenantRepository.findBotConfigByTenantId(tenantId);
    if (!config) {
      throw AppError.notFound('Bot configuration not found for tenant', 'BOT_CONFIG_NOT_FOUND');
    }

    botConfigCache.set(tenantId, config);
    return config;
  }

  async updateBotConfig(
    tenantId: string,
    updatedByProfileId: string,
    input: UpdateBotConfigInput
  ): Promise<BotConfig> {
    const existing = await tenantRepository.findBotConfigByTenantId(tenantId);
    if (!existing) {
      throw AppError.notFound('Bot configuration not found for tenant', 'BOT_CONFIG_NOT_FOUND');
    }

    const updated = await tenantRepository.updateBotConfig(tenantId, updatedByProfileId, input);
    if (input.autoOutreachEnabled !== undefined) {
      await prisma.tenantSkill.upsert({
        where: {
          tenantId_skillKey: {
            tenantId,
            skillKey: 'leadOutreach'
          }
        },
        update: {
          isEnabled: input.autoOutreachEnabled
        },
        create: {
          tenantId,
          skillKey: 'leadOutreach',
          isEnabled: input.autoOutreachEnabled,
          customPrompt:
            'Send a warm, human-like WhatsApp introduction when new leads or phone numbers are saved.',
          configJson: {
            title: 'Auto Lead Outreach (WhatsApp)',
            category: 'WORKFLOW'
          }
        }
      });
    }
    invalidateBotConfigCache(tenantId);
    invalidateDashboardSummaryCache(tenantId);
    botConfigCache.set(tenantId, updated);
    return updated;
  }

  async getDashboardSummary(tenantId: string): Promise<TenantDashboardSummary> {
    const cached = dashboardSummaryCache.get(tenantId);
    if (cached) {
      return cached;
    }

    const { todayDate, istDayStartUtc, istDayEndUtc } = getIstDateWindow();
    const summary = await tenantRepository.getDashboardSummaryAggregates(
      tenantId,
      todayDate,
      istDayStartUtc,
      istDayEndUtc
    );

    dashboardSummaryCache.set(tenantId, summary);
    return summary;
  }

  async getUpiConfig(tenantId: string) {
    const tenant = await tenantRepository.findTenantUpiConfig(tenantId);
    if (!tenant) {
      throw AppError.notFound('Tenant not found', 'TENANT_NOT_FOUND');
    }
    return {
      upiId: tenant.upiId,
      upiPayeeName: tenant.upiPayeeName ?? tenant.businessName,
      bankName: tenant.bankName,
      bankAccountHolder: tenant.bankAccountHolder,
      bankAccountNumber: tenant.bankAccountNumber,
      bankIfscCode: tenant.bankIfscCode,
      isConfigured: Boolean(tenant.upiId || (tenant.bankAccountNumber && tenant.bankIfscCode))
    };
  }

  async updateUpiConfig(tenantId: string, input: UpdateUpiConfigInput) {
    const existing = await tenantRepository.findTenantUpiConfig(tenantId);
    if (!existing) {
      throw AppError.notFound('Tenant not found', 'TENANT_NOT_FOUND');
    }

    const cleanOptional = (val?: string): string | null | undefined => {
      if (val === undefined) return undefined;
      const trimmed = val.trim();
      return trimmed ? trimmed : null;
    };

    const nextUpiId = cleanOptional(input.upiId);
    const payeeName =
      input.upiPayeeName !== undefined
        ? input.upiPayeeName.trim() || existing.businessName
        : existing.upiPayeeName ?? existing.businessName;

    const updated = await tenantRepository.updateTenantUpiConfig(tenantId, {
      upiId: nextUpiId,
      upiPayeeName: payeeName,
      bankName: cleanOptional(input.bankName),
      bankAccountHolder: cleanOptional(input.bankAccountHolder),
      bankAccountNumber: cleanOptional(input.bankAccountNumber),
      bankIfscCode: cleanOptional(input.bankIfscCode)
    });
    invalidateTenantCache(tenantId);
    invalidateDashboardSummaryCache(tenantId);
    void refreshWorkflowGating(tenantId);

    return {
      upiId: updated.upiId,
      upiPayeeName: updated.upiPayeeName ?? updated.businessName,
      bankName: updated.bankName,
      bankAccountHolder: updated.bankAccountHolder,
      bankAccountNumber: updated.bankAccountNumber,
      bankIfscCode: updated.bankIfscCode,
      isConfigured: Boolean(
        updated.upiId || (updated.bankAccountNumber && updated.bankIfscCode)
      )
    };
  }

  private async resolveOnboardingTenantId(
    profileId: string,
    headerTenantId?: string
  ): Promise<string | null> {
    if (headerTenantId) {
      const membership = await prisma.tenantMember.findUnique({
        where: {
          tenantId_profileId: {
            tenantId: headerTenantId,
            profileId
          }
        },
        select: { tenantId: true }
      });

      if (!membership) {
        throw AppError.forbidden('You do not belong to this workspace', 'TENANT_FORBIDDEN');
      }
      return membership.tenantId;
    }

    const ownedTenant = await prisma.tenant.findFirst({
      where: { ownerProfileId: profileId },
      orderBy: { createdAt: 'asc' },
      select: { id: true }
    });
    return ownedTenant?.id ?? null;
  }

  async getOnboardingDraft(params: { profileId: string; headerTenantId?: string }) {
    const targetTenantId = await this.resolveOnboardingTenantId(
      params.profileId,
      params.headerTenantId
    );

    const [profile, tenant] = await Promise.all([
      prisma.profile.findUnique({
        where: { id: params.profileId },
        select: { fullName: true, preferredLanguage: true }
      }),
      targetTenantId
        ? prisma.tenant.findUnique({
            where: { id: targetTenantId },
            select: {
              id: true,
              businessName: true,
              businessCategory: true,
              businessDetails: true,
              gstin: true,
              businessAddress: true,
              country: true,
              city: true,
              state: true,
              businessPhone: true,
              currencyCode: true,
              upiId: true,
              bankName: true,
              bankAccountHolder: true,
              bankAccountNumber: true,
              bankIfscCode: true,
              onboardingStep: true,
              onboardingCompleted: true,
              productsOrServices: true,
              priceRange: true,
              customerType: true,
              serviceArea: true,
              targetCustomers: true,
              primaryGoal: true,
              customerLanguages: true,
              brandTone: true,
              workingHoursJson: true,
              paymentLink: true
            }
          })
        : Promise.resolve(null)
    ]);

    const isDefaultPlaceholderName =
      Boolean(tenant) &&
      !tenant?.onboardingCompleted &&
      tenant?.onboardingStep === 1 &&
      tenant?.businessCategory === 'General' &&
      !tenant?.businessDetails &&
      Boolean(tenant?.businessName.endsWith("'s Business"));

    const rawOwnerName = profile?.fullName?.trim() ?? '';

    return {
      tenantId: tenant?.id ?? null,
      onboardingCompleted: tenant?.onboardingCompleted ?? false,
      onboardingStep: tenant?.onboardingStep ?? 1,
      ownerName: rawOwnerName === 'User' ? '' : rawOwnerName,
      businessName: isDefaultPlaceholderName ? '' : (tenant?.businessName ?? ''),
      industry:
        tenant?.businessCategory && tenant.businessCategory !== 'General'
          ? tenant.businessCategory
          : '',
      businessDetails: tenant?.businessDetails ?? '',
      country: tenant?.country ?? 'India',
      city: tenant?.city ?? '',
      state: tenant?.state ?? '',
      businessPhone: tenant?.businessPhone ?? '',
      currencyCode: tenant?.currencyCode ?? 'INR',
      preferredLanguage: profile?.preferredLanguage ?? 'auto',
      businessAddress: tenant?.businessAddress ?? '',
      gstin: tenant?.gstin ?? '',
      upiId: tenant?.upiId ?? '',
      bankName: tenant?.bankName ?? '',
      bankAccountHolder: tenant?.bankAccountHolder ?? '',
      bankAccountNumber: tenant?.bankAccountNumber ?? '',
      bankIfscCode: tenant?.bankIfscCode ?? '',
      productsOrServices: tenant?.productsOrServices ?? '',
      priceRange: tenant?.priceRange ?? '',
      customerType: tenant?.customerType ?? null,
      serviceArea: tenant?.serviceArea ?? null,
      targetCustomers: tenant?.targetCustomers ?? '',
      primaryGoal: tenant?.primaryGoal ?? null,
      customerLanguages: tenant?.customerLanguages ?? [],
      brandTone: tenant?.brandTone ?? null,
      workingHours: tenant?.workingHoursJson ?? null,
      paymentLink: tenant?.paymentLink ?? ''
    };
  }

  async saveOnboardingDraft(params: {
    profileId: string;
    headerTenantId?: string;
    input: OnboardingDraftInput;
  }) {
    const { profileId, headerTenantId, input } = params;
    const targetTenantId = await this.resolveOnboardingTenantId(profileId, headerTenantId);

    const cleanNullable = (value?: string): string | null | undefined => {
      if (value === undefined) return undefined;
      const trimmed = value.trim();
      return trimmed ? trimmed : null;
    };

    const nextUpiId = cleanNullable(input.upiId);
    const nextBusinessName =
      input.businessName !== undefined ? input.businessName.trim() : undefined;
    const nextIndustry =
      input.industry !== undefined ? input.industry.trim() || 'General' : undefined;
    const nextGstin =
      input.gstin !== undefined ? cleanNullable(input.gstin.toUpperCase()) : undefined;
    const nextIfsc =
      input.bankIfscCode !== undefined
        ? cleanNullable(input.bankIfscCode.toUpperCase())
        : undefined;
    const intakeData = intakeToTenantData(input);

    const saved = await prisma.$transaction(async (tx) => {
      if (input.preferredLanguage !== undefined || input.ownerName !== undefined) {
        const trimmedOwner = input.ownerName?.trim();
        await tx.profile.update({
          where: { id: profileId },
          data: {
            ...(input.preferredLanguage !== undefined
              ? { preferredLanguage: input.preferredLanguage }
              : {}),
            ...(trimmedOwner ? { fullName: trimmedOwner } : {})
          }
        });
      }

      if (targetTenantId) {
        return tx.tenant.update({
          where: { id: targetTenantId },
          data: {
            ...(nextBusinessName !== undefined ? { businessName: nextBusinessName } : {}),
            ...(nextIndustry !== undefined ? { businessCategory: nextIndustry } : {}),
            ...(input.businessDetails !== undefined
              ? { businessDetails: cleanNullable(input.businessDetails) }
              : {}),
            ...(nextGstin !== undefined ? { gstin: nextGstin } : {}),
            ...(input.businessAddress !== undefined
              ? { businessAddress: cleanNullable(input.businessAddress) }
              : {}),
            ...(input.country !== undefined
              ? { country: cleanNullable(input.country) }
              : {}),
            ...(input.city !== undefined ? { city: cleanNullable(input.city) } : {}),
            ...(input.state !== undefined ? { state: cleanNullable(input.state) } : {}),
            ...(input.businessPhone !== undefined
              ? { businessPhone: cleanNullable(input.businessPhone) }
              : {}),
            ...(input.currencyCode !== undefined
              ? { currencyCode: cleanNullable(input.currencyCode) }
              : {}),
            ...(nextUpiId !== undefined
              ? {
                  upiId: nextUpiId,
                  ...(nextUpiId && nextBusinessName
                    ? { upiPayeeName: nextBusinessName }
                    : {})
                }
              : {}),
            ...(input.bankName !== undefined
              ? { bankName: cleanNullable(input.bankName) }
              : {}),
            ...(input.bankAccountHolder !== undefined
              ? { bankAccountHolder: cleanNullable(input.bankAccountHolder) }
              : {}),
            ...(input.bankAccountNumber !== undefined
              ? { bankAccountNumber: cleanNullable(input.bankAccountNumber) }
              : {}),
            ...(nextIfsc !== undefined ? { bankIfscCode: nextIfsc } : {}),
            ...intakeData,
            ...(input.onboardingStep !== undefined
              ? { onboardingStep: input.onboardingStep }
              : {})
          },
          select: {
            id: true,
            onboardingStep: true,
            onboardingCompleted: true,
            updatedAt: true
          }
        });
      }

      const trialExpiresAt = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000);
      const created = await tx.tenant.create({
        data: {
          ownerProfileId: profileId,
          businessName: nextBusinessName ?? '',
          businessCategory: nextIndustry ?? 'General',
          businessDetails: cleanNullable(input.businessDetails) ?? null,
          gstin: nextGstin ?? null,
          businessAddress: cleanNullable(input.businessAddress) ?? null,
          country: cleanNullable(input.country) ?? 'India',
          city: cleanNullable(input.city) ?? null,
          state: cleanNullable(input.state) ?? null,
          businessPhone: cleanNullable(input.businessPhone) ?? null,
          currencyCode: cleanNullable(input.currencyCode) ?? 'INR',
          upiId: nextUpiId ?? null,
          upiPayeeName: nextUpiId && nextBusinessName ? nextBusinessName : null,
          bankName: cleanNullable(input.bankName) ?? null,
          bankAccountHolder: cleanNullable(input.bankAccountHolder) ?? null,
          bankAccountNumber: cleanNullable(input.bankAccountNumber) ?? null,
          bankIfscCode: nextIfsc ?? null,
          ...intakeData,
          onboardingStep: input.onboardingStep ?? 1,
          onboardingCompleted: false
        },
        select: {
          id: true,
          onboardingStep: true,
          onboardingCompleted: true,
          updatedAt: true
        }
      });

      await tx.tenantMember.create({
        data: {
          tenantId: created.id,
          profileId,
          role: 'OWNER'
        }
      });

      await tx.botConfig.create({
        data: {
          tenantId: created.id,
          aiSystemTone: 'auto_match',
          updatedByProfileId: profileId
        }
      });

      await tx.tenantQuota.create({
        data: {
          tenantId: created.id,
          planExpiresAt: trialExpiresAt,
          updatedByProfileId: profileId
        }
      });

      return created;
    });

    invalidateProfileCache(profileId);
    invalidateTenantCache(saved.id);
    invalidateDashboardSummaryCache(saved.id);

    const businessChanged =
      nextBusinessName !== undefined ||
      nextIndustry !== undefined ||
      input.businessDetails !== undefined ||
      input.preferredLanguage !== undefined ||
      nextUpiId !== undefined ||
      Object.keys(intakeData).length > 0;
    if (saved.onboardingCompleted && businessChanged) {
      void runAutoSetup(saved.id, { ai: 'background' }).then(() =>
        nextUpiId !== undefined ? refreshWorkflowGating(saved.id) : undefined
      );
    }

    return {
      tenantId: saved.id,
      onboardingStep: saved.onboardingStep,
      onboardingCompleted: saved.onboardingCompleted,
      savedAt: saved.updatedAt.toISOString()
    };
  }

  async completeOnboarding(params: {
    profileId: string;
    headerTenantId?: string;
    input: TenantOnboardingInput;
  }) {
    const { profileId, headerTenantId, input } = params;
    const targetTenantId = await this.resolveOnboardingTenantId(profileId, headerTenantId);

    const intakeData = intakeToTenantData(input);
    const aiTone =
      input.brandTone || (input.customerLanguages && input.customerLanguages.length > 0)
        ? brandToneToAiSystemTone(
            input.brandTone ?? 'FRIENDLY_LOCAL',
            input.customerLanguages && input.customerLanguages.length > 0 ? input.customerLanguages : ['en']
          )
        : input.preferredLanguage === 'en'
          ? 'formal_english'
          : input.preferredLanguage === 'ta' || input.preferredLanguage === 'hi'
            ? 'friendly_local'
            : 'auto_match';

    const resolvedAddress =
      input.businessAddress?.trim() ||
      [input.city?.trim(), input.state?.trim(), input.country?.trim()]
        .filter(Boolean)
        .join(', ') ||
      undefined;

    const result = await prisma.$transaction(async (tx) => {
      const user = await tx.profile.update({
        where: { id: profileId },
        data: {
          preferredLanguage: input.preferredLanguage,
          ...(input.ownerName?.trim() ? { fullName: input.ownerName.trim() } : {})
        },
        select: {
          id: true,
          fullName: true,
          phone: true,
          email: true,
          emailVerified: true,
          avatarUrl: true,
          preferredLanguage: true,
          preferredTheme: true,
          platformRole: true,
          isActive: true,
          createdAt: true,
          updatedAt: true
        }
      });

      let tenant;
      if (targetTenantId) {
        tenant = await tx.tenant.update({
          where: { id: targetTenantId },
          data: {
            businessName: input.businessName,
            businessCategory: input.industry,
            businessDetails: input.businessDetails ?? null,
            country: input.country,
            currencyCode: input.currencyCode,
            ...(input.city !== undefined ? { city: input.city } : {}),
            ...(input.state !== undefined ? { state: input.state } : {}),
            ...(input.businessPhone !== undefined
              ? { businessPhone: input.businessPhone }
              : {}),
            ...(input.gstin !== undefined ? { gstin: input.gstin } : {}),
            ...(resolvedAddress !== undefined ? { businessAddress: resolvedAddress } : {}),
            ...(input.upiId !== undefined
              ? { upiId: input.upiId, upiPayeeName: input.businessName }
              : {}),
            ...(input.bankName !== undefined ? { bankName: input.bankName } : {}),
            ...(input.bankAccountHolder !== undefined
              ? { bankAccountHolder: input.bankAccountHolder }
              : {}),
            ...(input.bankAccountNumber !== undefined
              ? { bankAccountNumber: input.bankAccountNumber }
              : {}),
            ...(input.bankIfscCode !== undefined ? { bankIfscCode: input.bankIfscCode } : {}),
            ...intakeData,
            onboardingStep: 3,
            onboardingCompleted: true
          }
        });

        await tx.botConfig.upsert({
          where: { tenantId: tenant.id },
          update: {
            aiSystemTone: aiTone,
            updatedByProfileId: profileId
          },
          create: {
            tenantId: tenant.id,
            aiSystemTone: aiTone,
            updatedByProfileId: profileId
          }
        });
      } else {
        const trialExpiresAt = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000);
        tenant = await tx.tenant.create({
          data: {
            ownerProfileId: profileId,
            businessName: input.businessName,
            businessCategory: input.industry,
            businessDetails: input.businessDetails ?? null,
            country: input.country,
            city: input.city ?? null,
            state: input.state ?? null,
            businessPhone: input.businessPhone ?? null,
            currencyCode: input.currencyCode,
            gstin: input.gstin ?? null,
            businessAddress: resolvedAddress ?? null,
            upiId: input.upiId ?? null,
            upiPayeeName: input.upiId ? input.businessName : null,
            bankName: input.bankName ?? null,
            bankAccountHolder: input.bankAccountHolder ?? null,
            bankAccountNumber: input.bankAccountNumber ?? null,
            bankIfscCode: input.bankIfscCode ?? null,
            ...intakeData,
            onboardingStep: 3,
            onboardingCompleted: true
          }
        });

        await tx.tenantMember.create({
          data: {
            tenantId: tenant.id,
            profileId,
            role: 'OWNER'
          }
        });

        await tx.botConfig.create({
          data: {
            tenantId: tenant.id,
            aiSystemTone: aiTone,
            updatedByProfileId: profileId
          }
        });

        await tx.tenantQuota.create({
          data: {
            tenantId: tenant.id,
            planExpiresAt: trialExpiresAt,
            updatedByProfileId: profileId
          }
        });
      }

      return { user, tenant };
    });

    const setup = await runAutoSetup(result.tenant.id, { ai: 'await', forceBlueprint: true });
    const skills = await prisma.tenantSkill.findMany({
      where: { tenantId: result.tenant.id },
      orderBy: { skillKey: 'asc' }
    });

    invalidateProfileCache(profileId);
    invalidateTenantCache(result.tenant.id);
    invalidateBotConfigCache(result.tenant.id);
    invalidateDashboardSummaryCache(result.tenant.id);

    return {
      user: result.user,
      tenant: result.tenant,
      skills,
      setup
    };
  }

  async getBusinessProfile(tenantId: string) {
    const row = await prisma.tenant.findUnique({ where: { id: tenantId }, select: BUSINESS_PROFILE_SELECT });
    if (!row) {
      throw AppError.notFound('Tenant not found', 'TENANT_NOT_FOUND');
    }
    return toBusinessProfileDto(row);
  }

  async updateBusinessProfile(tenantId: string, input: UpdateBusinessProfileInput) {
    const existing = await prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { businessName: true, upiPayeeName: true }
    });
    if (!existing) {
      throw AppError.notFound('Tenant not found', 'TENANT_NOT_FOUND');
    }
    const nextUpiId = input.upiId === undefined ? undefined : input.upiId.trim() || null;
    await prisma.tenant.update({
      where: { id: tenantId },
      data: {
        ...(input.businessName !== undefined ? { businessName: input.businessName } : {}),
        ...(input.industry !== undefined ? { businessCategory: input.industry } : {}),
        ...(input.businessDetails !== undefined ? { businessDetails: input.businessDetails || null } : {}),
        ...(input.city !== undefined ? { city: input.city } : {}),
        ...(input.state !== undefined ? { state: input.state } : {}),
        ...(nextUpiId !== undefined
          ? {
              upiId: nextUpiId,
              ...(nextUpiId && !existing.upiPayeeName
                ? { upiPayeeName: input.businessName ?? existing.businessName }
                : {})
            }
          : {}),
        ...intakeToTenantData(input)
      }
    });
    invalidateTenantCache(tenantId);
    invalidateDashboardSummaryCache(tenantId);

    const setup = await runAutoSetup(tenantId, { ai: 'background' });
    if (nextUpiId !== undefined) {
      await refreshWorkflowGating(tenantId);
    }
    return { profile: await this.getBusinessProfile(tenantId), setup };
  }

  async getAutoSetupSummary(tenantId: string) {
    const { getAutoSetupSummary } = await import('./autoSetup.service.js');
    const summary = await getAutoSetupSummary(tenantId);
    if (!summary) {
      throw AppError.notFound('Tenant not found', 'TENANT_NOT_FOUND');
    }
    return summary;
  }

  async rerunAutoSetup(tenantId: string) {
    const setup = await runAutoSetup(tenantId, { ai: 'background', forceBlueprint: true });
    if (!setup) {
      throw AppError.internal('Auto-setup could not run. Please try again.', 'AUTO_SETUP_FAILED');
    }
    return setup;
  }

  async getSalesPlaybook(tenantId: string) {
    const row = await prisma.tenantAiProfile.findUnique({
      where: { tenantId },
      select: { salesPlaybookJson: true, playbookSource: true, playbookUserEdited: true, updatedAt: true }
    });
    const parsed = salesPlaybookSchema.safeParse(row?.salesPlaybookJson);
    if (parsed.success && row) {
      return {
        playbook: parsed.data,
        source: row.playbookUserEdited ? 'owner' : row.playbookSource,
        userEdited: row.playbookUserEdited,
        updatedAt: row.updatedAt.toISOString()
      };
    }
    const tenant = await prisma.tenant.findUnique({ where: { id: tenantId }, select: BUSINESS_PROFILE_SELECT });
    if (!tenant) {
      throw AppError.notFound('Tenant not found', 'TENANT_NOT_FOUND');
    }
    return {
      playbook: buildDeterministicPlaybook(resolveBusinessIntake(tenant, tenant.owner?.preferredLanguage ?? 'auto')),
      source: 'defaults',
      userEdited: false,
      updatedAt: null
    };
  }

  async updateSalesPlaybook(tenantId: string, input: UpdateSalesPlaybookInput) {
    if ('resetToAuto' in input) {
      await prisma.tenantAiProfile.updateMany({
        where: { tenantId },
        data: { playbookUserEdited: false, playbookFingerprint: null }
      });
      await runAutoSetup(tenantId, { ai: 'background' });
      return this.getSalesPlaybook(tenantId);
    }

    const tenant = await prisma.tenant.findUnique({ where: { id: tenantId }, select: BUSINESS_PROFILE_SELECT });
    if (!tenant) {
      throw AppError.notFound('Tenant not found', 'TENANT_NOT_FOUND');
    }
    const playbook = { ...input.playbook, persona: { ...input.playbook.persona, name: 'Jeenu' } };
    const fingerprint = computePlaybookFingerprint(tenant, tenant.owner?.preferredLanguage ?? 'auto');
    const existingProfile = await prisma.tenantAiProfile.findUnique({ where: { tenantId }, select: { id: true } });
    if (!existingProfile) {
      await runAutoSetup(tenantId, { ai: 'off' });
    }
    await prisma.tenantAiProfile.update({
      where: { tenantId },
      data: {
        salesPlaybookJson: playbook,
        playbookFingerprint: fingerprint,
        playbookSource: 'owner',
        playbookUserEdited: true
      }
    });
    return this.getSalesPlaybook(tenantId);
  }

  async polishBusinessDetails(params: {
    profileId: string;
    headerTenantId?: string;
    input: PolishBusinessDetailsInput;
  }): Promise<{ polishedText: string }> {
    const tenantId = await this.resolveOnboardingTenantId(params.profileId, params.headerTenantId);
    const languageLabel =
      params.input.preferredLanguage === 'auto'
        ? 'the same language used in rawText (English, Tamil, Tanglish, Hindi, or regional Indian language)'
        : params.input.preferredLanguage === 'ta'
          ? 'clear Tamil/Tanglish or natural Indian English'
          : params.input.preferredLanguage === 'hi'
            ? 'clear Hinglish or natural Indian English'
            : 'clear Indian Business English';

    const systemPrompt = [
      'You clean up raw voice-dictated business notes for an Indian SMB CRM.',
      `Rewrite rawText into crisp, accurate ${languageLabel} (1 to 3 short sentences, under 70 words) suitable for a business profile.`,
      'Understand Tamil, Tanglish, Hindi, or phonetically misspelled Indian business/city words from speech recognition.',
      'Keep every product, service, city, credit period, and customer type mentioned.',
      'Do NOT invent prices, GST numbers, cities, or facts that were not stated.',
      'Respond strictly as valid JSON: {"polishedText": string}.'
    ].join(' ');

    const userPrompt = JSON.stringify({
      businessName: params.input.businessName ?? '',
      industry: params.input.industry ?? '',
      rawText: params.input.rawText
    });

    return askDeepSeekJson({
      systemPrompt,
      userPrompt,
      temperature: 0.2,
      maxTokens: 350,
      schema: polishedBusinessDetailsSchema,
      tenantId: tenantId ?? undefined,
      operation: 'polish_business_details'
    });
  }
}

export const tenantService = new TenantService();
