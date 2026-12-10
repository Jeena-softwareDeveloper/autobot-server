import type { BotConfig, Tenant, TenantMember, TenantQuota } from '@prisma/client';
import { prisma } from '../../config/prisma.js';
import type { CreateTenantInput, UpdateBotConfigInput } from './tenant.validation.js';

export interface CreatedTenantBundle {
  tenant: Tenant;
  membership: TenantMember;
  botConfig: BotConfig;
  quota: TenantQuota;
}

const TRIAL_DURATION_MS = 14 * 24 * 60 * 60 * 1000;

export class TenantRepository {
  async createTenantWithOwnerAndBotConfig(
    ownerProfileId: string,
    input: CreateTenantInput
  ): Promise<CreatedTenantBundle> {
    const trialExpiresAt = new Date(Date.now() + TRIAL_DURATION_MS);

    return prisma.$transaction(async (tx) => {
      const tenant = await tx.tenant.create({
        data: {
          ownerProfileId,
          businessName: input.businessName,
          gstin: input.gstin ?? null,
          businessAddress: input.businessAddress ?? null,
          businessCategory: input.businessCategory
        }
      });

      const membership = await tx.tenantMember.create({
        data: {
          tenantId: tenant.id,
          profileId: ownerProfileId,
          role: 'OWNER'
        }
      });

      const botConfig = await tx.botConfig.create({
        data: {
          tenantId: tenant.id,
          updatedByProfileId: ownerProfileId
        }
      });

      const quota = await tx.tenantQuota.create({
        data: {
          tenantId: tenant.id,
          planExpiresAt: trialExpiresAt,
          updatedByProfileId: ownerProfileId
        }
      });

      return { tenant, membership, botConfig, quota };
    });
  }

  async listTenantsByMemberProfile(profileId: string) {
    return prisma.tenantMember.findMany({
      where: { profileId },
      orderBy: { createdAt: 'asc' },
      select: {
        role: true,
        createdAt: true,
        tenant: {
          select: {
            id: true,
            businessName: true,
            gstin: true,
            businessAddress: true,
            country: true,
            city: true,
            state: true,
            businessPhone: true,
            currencyCode: true,
            businessCategory: true,
            businessDetails: true,
            upiId: true,
            upiPayeeName: true,
            bankName: true,
            bankAccountHolder: true,
            bankAccountNumber: true,
            bankIfscCode: true,
            onboardingStep: true,
            onboardingCompleted: true,
            planStatus: true,
            createdAt: true,
            updatedAt: true,
            owner: {
              select: {
                id: true,
                fullName: true
              }
            }
          }
        }
      }
    });
  }

  async findBotConfigByTenantId(tenantId: string): Promise<BotConfig | null> {
    return prisma.botConfig.findUnique({
      where: { tenantId }
    });
  }

  async updateBotConfig(
    tenantId: string,
    updatedByProfileId: string,
    input: UpdateBotConfigInput
  ): Promise<BotConfig> {
    return prisma.botConfig.update({
      where: { tenantId },
      data: {
        ...(input.autoOutreachEnabled !== undefined
          ? { autoOutreachEnabled: input.autoOutreachEnabled }
          : {}),
        ...(input.aiCloserEnabled !== undefined
          ? { aiCloserEnabled: input.aiCloserEnabled }
          : {}),
        ...(input.autoRecoveryEnabled !== undefined
          ? { autoRecoveryEnabled: input.autoRecoveryEnabled }
          : {}),
        ...(input.aiSystemTone !== undefined ? { aiSystemTone: input.aiSystemTone } : {}),
        ...(input.reminderDaysBefore !== undefined
          ? { reminderDaysBefore: input.reminderDaysBefore }
          : {}),
        updatedByProfileId
      }
    });
  }

  async getDashboardSummaryAggregates(tenantId: string, todayDate: Date, istDayStartUtc: Date, istDayEndUtc: Date) {
    const [
      totalLeads,
      hotLeads,
      unreadConversations,
      collectedTodayAgg,
      unpaidAgg,
      overdueAgg,
      botConfig
    ] = await Promise.all([
      prisma.lead.count({ where: { tenantId } }),
      prisma.lead.count({ where: { tenantId, status: { in: ['HOT', 'QUALIFIED'] } } }),
      prisma.conversation.count({
        where: { tenantId, unreadCount: { gt: 0 } }
      }),
      prisma.invoice.aggregate({
        where: {
          tenantId,
          status: 'PAID',
          updatedAt: {
            gte: istDayStartUtc,
            lt: istDayEndUtc
          }
        },
        _sum: { totalPaise: true }
      }),
      prisma.invoice.aggregate({
        where: {
          tenantId,
          status: { in: ['SENT', 'OVERDUE', 'PARTIALLY_PAID'] }
        },
        _sum: { totalPaise: true },
        _count: { id: true }
      }),
      prisma.invoice.aggregate({
        where: {
          tenantId,
          OR: [
            { status: 'OVERDUE' },
            {
              status: { in: ['SENT', 'PARTIALLY_PAID'] },
              dueDate: { lt: todayDate }
            }
          ]
        },
        _sum: { totalPaise: true },
        _count: { id: true }
      }),
      prisma.botConfig.findUnique({
        where: { tenantId }
      })
    ]);

    return {
      totalLeads,
      hotLeads,
      unreadConversations,
      collectedTodayPaise: collectedTodayAgg._sum.totalPaise ?? 0n,
      unpaidTotalPaise: unpaidAgg._sum.totalPaise ?? 0n,
      unpaidInvoicesCount: unpaidAgg._count.id,
      overdueTotalPaise: overdueAgg._sum.totalPaise ?? 0n,
      overdueInvoicesCount: overdueAgg._count.id,
      botConfig
    };
  }

  async findTenantUpiConfig(tenantId: string) {
    return prisma.tenant.findUnique({
      where: { id: tenantId },
      select: {
        id: true,
        businessName: true,
        upiId: true,
        upiPayeeName: true,
        bankName: true,
        bankAccountHolder: true,
        bankAccountNumber: true,
        bankIfscCode: true
      }
    });
  }

  async updateTenantUpiConfig(
    tenantId: string,
    data: {
      upiId?: string | null;
      upiPayeeName?: string | null;
      bankName?: string | null;
      bankAccountHolder?: string | null;
      bankAccountNumber?: string | null;
      bankIfscCode?: string | null;
    }
  ) {
    return prisma.tenant.update({
      where: { id: tenantId },
      data: {
        ...(data.upiId !== undefined ? { upiId: data.upiId } : {}),
        ...(data.upiPayeeName !== undefined ? { upiPayeeName: data.upiPayeeName } : {}),
        ...(data.bankName !== undefined ? { bankName: data.bankName } : {}),
        ...(data.bankAccountHolder !== undefined
          ? { bankAccountHolder: data.bankAccountHolder }
          : {}),
        ...(data.bankAccountNumber !== undefined
          ? { bankAccountNumber: data.bankAccountNumber }
          : {}),
        ...(data.bankIfscCode !== undefined ? { bankIfscCode: data.bankIfscCode } : {})
      },
      select: {
        id: true,
        businessName: true,
        upiId: true,
        upiPayeeName: true,
        bankName: true,
        bankAccountHolder: true,
        bankAccountNumber: true,
        bankIfscCode: true
      }
    });
  }
}

export const tenantRepository = new TenantRepository();
