import type {
  BillingCycle,
  PaymentProvider,
  Prisma,
  SubscriptionOrderStatus,
  SubscriptionPlan
} from '@prisma/client';
import { prisma } from '../../config/prisma.js';
import { getCurrentPeriodKey } from '../admin/quota.service.js';
import type { CreatePlanInput, UpdatePlanInput } from './subscription.validation.js';

function inferBillingCycleFromDays(days: number): BillingCycle {
  if (days >= 360) {
    return 'YEARLY';
  }
  if (days >= 85) {
    return 'QUARTERLY';
  }
  return 'MONTHLY';
}

function resolvePricePair(
  priceInr?: number,
  pricePaise?: bigint
): { priceInr: number; pricePaise: bigint } | undefined {
  if (priceInr !== undefined) {
    return {
      priceInr,
      pricePaise: BigInt(priceInr) * 100n
    };
  }
  if (pricePaise !== undefined) {
    return {
      priceInr: Number(pricePaise / 100n),
      pricePaise
    };
  }
  return undefined;
}

export class SubscriptionRepository {
  async listAllPlans() {
    return prisma.subscriptionPlan.findMany({
      orderBy: [{ sortOrder: 'asc' }, { priceInr: 'asc' }, { pricePaise: 'asc' }],
      include: {
        _count: {
          select: {
            tenants: true,
            orders: true
          }
        }
      }
    });
  }

  async listActivePlans(): Promise<SubscriptionPlan[]> {
    return prisma.subscriptionPlan.findMany({
      where: { isActive: true },
      orderBy: [{ sortOrder: 'asc' }, { priceInr: 'asc' }, { pricePaise: 'asc' }]
    });
  }

  async findPlanById(planId: string): Promise<SubscriptionPlan | null> {
    return prisma.subscriptionPlan.findUnique({
      where: { id: planId }
    });
  }

  async findPlanByCode(code: string): Promise<SubscriptionPlan | null> {
    return prisma.subscriptionPlan.findUnique({
      where: { code }
    });
  }

  async createPlanAtomic(adminProfileId: string, input: CreatePlanInput) {
    const resolvedPrice = resolvePricePair(input.priceInr, input.pricePaise) ?? {
      priceInr: 499,
      pricePaise: 49900n
    };
    const resolvedDays = input.durationDays ?? input.billingCycleDays ?? 30;
    const resolvedCycle = input.billingCycle ?? inferBillingCycleFromDays(resolvedDays);
    const resolvedFeatures = input.features ?? input.featuresJson ?? [];
    const leads = input.quotasJson?.leads ?? input.monthlyLeadScrapeLimit ?? 500;
    const aiReplies = input.quotasJson?.aiReplies ?? input.monthlyAiReplyLimit ?? 1500;
    const invoices = input.quotasJson?.invoices ?? input.monthlyVoiceBillLimit ?? 150;
    const reminders = input.quotasJson?.reminders ?? input.monthlySmsLimit ?? 300;
    const badgeText =
      input.badgeText !== undefined
        ? input.badgeText?.trim() || null
        : input.isPopular
          ? 'Popular'
          : null;
    const isPopular =
      input.isPopular ||
      Boolean(badgeText && badgeText.toLowerCase().includes('popular'));

    return prisma.$transaction(async (tx) => {
      const plan = await tx.subscriptionPlan.create({
        data: {
          code: input.code,
          name: input.name,
          description: input.description ?? null,
          billingCycle: resolvedCycle,
          durationDays: resolvedDays,
          priceInr: resolvedPrice.priceInr,
          priceUsd: input.priceUsd ?? null,
          pricePaise: resolvedPrice.pricePaise,
          billingCycleDays: resolvedDays,
          badgeText,
          features: resolvedFeatures,
          quotasJson: { leads, aiReplies, invoices, reminders },
          monthlyLeadScrapeLimit: leads,
          monthlyAiReplyLimit: aiReplies,
          monthlyVoiceBillLimit: invoices,
          monthlySmsLimit: reminders,
          featuresJson: resolvedFeatures as Prisma.InputJsonValue,
          isPopular,
          isActive: input.isActive,
          sortOrder: input.sortOrder,
          updatedByProfileId: adminProfileId
        },
        include: {
          _count: {
            select: {
              tenants: true,
              orders: true
            }
          }
        }
      });

      await tx.adminAuditLog.create({
        data: {
          adminProfileId,
          targetTenantId: null,
          action: 'PLAN_CREATED',
          payloadJson: {
            planId: plan.id,
            code: plan.code,
            name: plan.name,
            pricePaise: plan.pricePaise.toString()
          }
        }
      });

      return plan;
    });
  }

  async updatePlanAtomic(
    adminProfileId: string,
    planId: string,
    input: UpdatePlanInput
  ) {
    return prisma.$transaction(async (tx) => {
      const existing = await tx.subscriptionPlan.findUnique({
        where: { id: planId },
        select: {
          id: true,
          monthlyLeadScrapeLimit: true,
          monthlyAiReplyLimit: true,
          monthlyVoiceBillLimit: true,
          monthlySmsLimit: true
        }
      });
      if (!existing) {
        return null;
      }

      const resolvedPrice = resolvePricePair(input.priceInr, input.pricePaise);
      const resolvedDays = input.durationDays ?? input.billingCycleDays;
      const resolvedCycle =
        input.billingCycle ??
        (resolvedDays !== undefined ? inferBillingCycleFromDays(resolvedDays) : undefined);
      const resolvedFeatures = input.features ?? input.featuresJson;
      const hasQuotaChange =
        input.quotasJson !== undefined ||
        input.monthlyLeadScrapeLimit !== undefined ||
        input.monthlyAiReplyLimit !== undefined ||
        input.monthlyVoiceBillLimit !== undefined ||
        input.monthlySmsLimit !== undefined;
      const leads =
        input.quotasJson?.leads ??
        input.monthlyLeadScrapeLimit ??
        existing.monthlyLeadScrapeLimit;
      const aiReplies =
        input.quotasJson?.aiReplies ??
        input.monthlyAiReplyLimit ??
        existing.monthlyAiReplyLimit;
      const invoices =
        input.quotasJson?.invoices ??
        input.monthlyVoiceBillLimit ??
        existing.monthlyVoiceBillLimit;
      const reminders =
        input.quotasJson?.reminders ??
        input.monthlySmsLimit ??
        existing.monthlySmsLimit;
      const resolvedBadge =
        input.badgeText !== undefined
          ? input.badgeText?.trim() || null
          : undefined;
      const resolvedIsPopular =
        input.isPopular !== undefined
          ? input.isPopular
          : resolvedBadge !== undefined
            ? Boolean(resolvedBadge && resolvedBadge.toLowerCase().includes('popular'))
            : undefined;

      const plan = await tx.subscriptionPlan.update({
        where: { id: planId },
        data: {
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.description !== undefined ? { description: input.description } : {}),
          ...(resolvedCycle !== undefined ? { billingCycle: resolvedCycle } : {}),
          ...(resolvedDays !== undefined
            ? { durationDays: resolvedDays, billingCycleDays: resolvedDays }
            : {}),
          ...(resolvedPrice !== undefined
            ? { priceInr: resolvedPrice.priceInr, pricePaise: resolvedPrice.pricePaise }
            : {}),
          ...(input.priceUsd !== undefined ? { priceUsd: input.priceUsd } : {}),
          ...(resolvedBadge !== undefined ? { badgeText: resolvedBadge } : {}),
          ...(resolvedFeatures !== undefined
            ? {
                features: resolvedFeatures,
                featuresJson: resolvedFeatures as Prisma.InputJsonValue
              }
            : {}),
          ...(hasQuotaChange
            ? {
                quotasJson: { leads, aiReplies, invoices, reminders },
                monthlyLeadScrapeLimit: leads,
                monthlyAiReplyLimit: aiReplies,
                monthlyVoiceBillLimit: invoices,
                monthlySmsLimit: reminders
              }
            : {}),
          ...(resolvedIsPopular !== undefined ? { isPopular: resolvedIsPopular } : {}),
          ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
          ...(input.sortOrder !== undefined ? { sortOrder: input.sortOrder } : {}),
          updatedByProfileId: adminProfileId
        },
        include: {
          _count: {
            select: {
              tenants: true,
              orders: true
            }
          }
        }
      });

      await tx.adminAuditLog.create({
        data: {
          adminProfileId,
          targetTenantId: null,
          action: 'PLAN_UPDATED',
          payloadJson: {
            planId: plan.id,
            code: plan.code,
            name: plan.name,
            pricePaise: plan.pricePaise.toString(),
            isActive: plan.isActive
          }
        }
      });

      return plan;
    });
  }

  async deleteOrDisablePlanAtomic(adminProfileId: string, planId: string) {
    return prisma.$transaction(async (tx) => {
      const existing = await tx.subscriptionPlan.findUnique({
        where: { id: planId },
        include: {
          _count: {
            select: {
              tenants: true,
              orders: true
            }
          }
        }
      });

      if (!existing) {
        return null;
      }

      const inUse = existing._count.tenants > 0 || existing._count.orders > 0;
      if (inUse) {
        const disabled = await tx.subscriptionPlan.update({
          where: { id: planId },
          data: {
            isActive: false,
            updatedByProfileId: adminProfileId
          },
          include: {
            _count: {
              select: {
                tenants: true,
                orders: true
              }
            }
          }
        });

        await tx.adminAuditLog.create({
          data: {
            adminProfileId,
            targetTenantId: null,
            action: 'PLAN_DISABLED',
            payloadJson: {
              planId,
              code: existing.code,
              reason: 'referenced_by_tenants_or_orders'
            }
          }
        });

        return { mode: 'disabled' as const, plan: disabled };
      }

      await tx.subscriptionPlan.delete({
        where: { id: planId }
      });

      await tx.adminAuditLog.create({
        data: {
          adminProfileId,
          targetTenantId: null,
          action: 'PLAN_DELETED',
          payloadJson: {
            planId,
            code: existing.code,
            name: existing.name
          }
        }
      });

      return { mode: 'deleted' as const, plan: existing };
    });
  }

  async getTenantSubscriptionState(tenantId: string) {
    const periodKey = getCurrentPeriodKey();

    const [tenant, recentOrders] = await Promise.all([
      prisma.tenant.findUnique({
        where: { id: tenantId },
        select: {
          id: true,
          businessName: true,
          planStatus: true,
          currentPlanId: true,
          currentPlan: true,
          quota: true,
          usages: {
            where: { periodKey },
            take: 1
          }
        }
      }),
      prisma.platformSubscriptionOrder.findMany({
        where: { tenantId },
        orderBy: { createdAt: 'desc' },
        take: 15,
        include: {
          plan: {
            select: {
              id: true,
              code: true,
              name: true,
              billingCycleDays: true
            }
          }
        }
      })
    ]);

    if (!tenant) {
      return null;
    }

    return {
      planStatus: tenant.planStatus,
      planExpiresAt: tenant.quota?.planExpiresAt ?? null,
      currentPlan: tenant.currentPlan,
      quota: tenant.quota,
      currentUsage: tenant.usages[0] ?? {
        periodKey,
        leadScrapesUsed: 0,
        aiRepliesUsed: 0,
        voiceBillsUsed: 0,
        smsSentUsed: 0
      },
      recentOrders
    };
  }

  async findTenantAndProfileForCheckout(tenantId: string, profileId: string) {
    const [tenant, profile] = await Promise.all([
      prisma.tenant.findUnique({
        where: { id: tenantId },
        select: {
          id: true,
          businessName: true
        }
      }),
      prisma.profile.findUnique({
        where: { id: profileId },
        select: {
          id: true,
          fullName: true,
          phone: true,
          email: true
        }
      })
    ]);
    return { tenant, profile };
  }

  async createOrder(params: {
    id?: string;
    tenantId: string;
    planId: string;
    initiatedByProfileId: string;
    provider: PaymentProvider;
    providerOrderId: string;
    checkoutUrl: string;
    amountPaise: bigint;
  }) {
    return prisma.platformSubscriptionOrder.create({
      data: {
        ...(params.id ? { id: params.id } : {}),
        tenantId: params.tenantId,
        planId: params.planId,
        initiatedByProfileId: params.initiatedByProfileId,
        provider: params.provider,
        providerOrderId: params.providerOrderId,
        checkoutUrl: params.checkoutUrl,
        amountPaise: params.amountPaise,
        status: 'CREATED'
      }
    });
  }

  async findOrderWithDetails(orderId: string) {
    return prisma.platformSubscriptionOrder.findUnique({
      where: { id: orderId },
      include: {
        plan: true,
        tenant: {
          select: {
            id: true,
            businessName: true
          }
        }
      }
    });
  }

  async markOrderStatusIfCreated(
    orderId: string,
    status: Extract<SubscriptionOrderStatus, 'FAILED' | 'EXPIRED'>
  ): Promise<boolean> {
    const res = await prisma.platformSubscriptionOrder.updateMany({
      where: {
        id: orderId,
        status: 'CREATED'
      },
      data: { status }
    });
    return res.count > 0;
  }

  async activateOrderAtomic(params: {
    orderId?: string;
    providerOrderId?: string;
    providerPaymentId?: string;
  }) {
    return prisma.$transaction(async (tx) => {
      const order = params.orderId
        ? await tx.platformSubscriptionOrder.findUnique({
            where: { id: params.orderId },
            include: {
              plan: true,
              tenant: {
                select: {
                  id: true,
                  quota: {
                    select: {
                      planExpiresAt: true
                    }
                  }
                }
              }
            }
          })
        : params.providerOrderId
          ? await tx.platformSubscriptionOrder.findUnique({
              where: { providerOrderId: params.providerOrderId },
              include: {
                plan: true,
                tenant: {
                  select: {
                    id: true,
                    quota: {
                      select: {
                        planExpiresAt: true
                      }
                    }
                  }
                }
              }
            })
          : null;

      if (!order) {
        return { found: false as const, alreadyPaid: false as const };
      }

      if (order.status === 'PAID') {
        return {
          found: true as const,
          alreadyPaid: true as const,
          tenantId: order.tenantId,
          orderId: order.id
        };
      }

      const now = new Date();
      const existingExpiry = order.tenant.quota?.planExpiresAt ?? null;
      const baseMs =
        existingExpiry && existingExpiry.getTime() > now.getTime()
          ? existingExpiry.getTime()
          : now.getTime();
      const newExpiry = new Date(
        baseMs + order.plan.billingCycleDays * 24 * 60 * 60 * 1000
      );

      await tx.platformSubscriptionOrder.update({
        where: { id: order.id },
        data: {
          status: 'PAID',
          paidAt: now,
          ...(params.providerPaymentId
            ? { providerPaymentId: params.providerPaymentId }
            : {})
        }
      });

      await tx.tenant.update({
        where: { id: order.tenantId },
        data: {
          planStatus: 'ACTIVE',
          currentPlanId: order.planId
        }
      });

      await tx.tenantQuota.upsert({
        where: { tenantId: order.tenantId },
        update: {
          planExpiresAt: newExpiry,
          monthlyLeadScrapeLimit: order.plan.monthlyLeadScrapeLimit,
          monthlyAiReplyLimit: order.plan.monthlyAiReplyLimit,
          monthlyVoiceBillLimit: order.plan.monthlyVoiceBillLimit,
          monthlySmsLimit: order.plan.monthlySmsLimit,
          updatedByProfileId: order.initiatedByProfileId
        },
        create: {
          tenantId: order.tenantId,
          planExpiresAt: newExpiry,
          monthlyLeadScrapeLimit: order.plan.monthlyLeadScrapeLimit,
          monthlyAiReplyLimit: order.plan.monthlyAiReplyLimit,
          monthlyVoiceBillLimit: order.plan.monthlyVoiceBillLimit,
          monthlySmsLimit: order.plan.monthlySmsLimit,
          updatedByProfileId: order.initiatedByProfileId
        }
      });

      return {
        found: true as const,
        alreadyPaid: false as const,
        tenantId: order.tenantId,
        orderId: order.id,
        planExpiresAt: newExpiry
      };
    });
  }
}

export const subscriptionRepository = new SubscriptionRepository();
