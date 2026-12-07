import { PlanStatus, Prisma } from '@prisma/client';
import { prisma } from '../../config/prisma.js';
import type {
  UpdateTenantQuotaInput
} from './admin.validation.js';
import { getCurrentPeriodKey } from './quota.service.js';

export interface PgBossJobRow {
  id: string;
  name: string;
  state: string;
  retryCount: number;
  createdOn: Date;
  completedOn: Date | null;
  output: unknown;
}

interface PgBossStateCountRow {
  state: string;
  count: bigint;
}

const SAFE_OAUTH_SELECT = {
  provider: true,
  status: true,
  externalAccountId: true,
  expiresAt: true
} as const;

export class AdminRepository {
  async getOverviewMetrics() {
    const periodKey = getCurrentPeriodKey();

    const [
      tenantCounts,
      totalLeads,
      totalInvoices,
      collectedAgg,
      usageAgg,
      queueCounts
    ] = await Promise.all([
      prisma.tenant.groupBy({
        by: ['planStatus'],
        _count: { id: true }
      }),
      prisma.lead.count(),
      prisma.invoice.count(),
      prisma.invoice.aggregate({
        where: { status: 'PAID' },
        _sum: { totalPaise: true }
      }),
      prisma.tenantUsage.aggregate({
        where: { periodKey },
        _sum: {
          leadScrapesUsed: true,
          aiRepliesUsed: true,
          voiceBillsUsed: true,
          smsSentUsed: true
        }
      }),
      prisma.$queryRaw<PgBossStateCountRow[]>`
        SELECT "state"::text AS "state", COUNT(*)::bigint AS "count"
        FROM "pgboss"."job"
        WHERE "state"::text IN ('active', 'failed', 'retry')
        GROUP BY "state"
      `.catch(() => [] as PgBossStateCountRow[])
    ]);

    const tenantsByStatus = new Map<PlanStatus, number>();
    let totalTenants = 0;
    for (const row of tenantCounts) {
      tenantsByStatus.set(row.planStatus, row._count.id);
      totalTenants += row._count.id;
    }

    const queueByState = new Map<string, number>();
    for (const row of queueCounts) {
      queueByState.set(row.state, Number(row.count));
    }

    return {
      tenants: {
        total: totalTenants,
        active: tenantsByStatus.get('ACTIVE') ?? 0,
        trial: tenantsByStatus.get('TRIAL') ?? 0,
        suspended: tenantsByStatus.get('SUSPENDED') ?? 0
      },
      bots: {
        totalLeads,
        totalInvoices,
        totalCollectedPaise: collectedAgg._sum.totalPaise ?? 0n
      },
      currentMonthUsage: {
        leadScrapes: usageAgg._sum.leadScrapesUsed ?? 0,
        aiReplies: usageAgg._sum.aiRepliesUsed ?? 0,
        voiceBills: usageAgg._sum.voiceBillsUsed ?? 0,
        smsSent: usageAgg._sum.smsSentUsed ?? 0
      },
      queue: {
        activeJobs: queueByState.get('active') ?? 0,
        failedJobs: queueByState.get('failed') ?? 0,
        retryJobs: queueByState.get('retry') ?? 0
      }
    };
  }

  async listTenantsCursor(options: {
    cursor?: string;
    limit: number;
    planStatus?: PlanStatus;
    search?: string;
  }) {
    const periodKey = getCurrentPeriodKey();

    const rows = await prisma.tenant.findMany({
      where: {
        ...(options.planStatus ? { planStatus: options.planStatus } : {}),
        ...(options.search
          ? {
              OR: [
                { businessName: { contains: options.search, mode: 'insensitive' } },
                { owner: { phone: { contains: options.search } } }
              ]
            }
          : {})
      },
      take: options.limit + 1,
      ...(options.cursor
        ? {
            cursor: { id: options.cursor },
            skip: 1
          }
        : {}),
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: {
        id: true,
        businessName: true,
        gstin: true,
        businessAddress: true,
        businessCategory: true,
        currentPlanId: true,
        planStatus: true,
        createdAt: true,
        updatedAt: true,
        currentPlan: {
          select: {
            id: true,
            code: true,
            name: true,
            pricePaise: true,
            billingCycleDays: true
          }
        },
        owner: {
          select: {
            id: true,
            fullName: true,
            phone: true,
            email: true
          }
        },
        quota: true,
        usages: {
          where: { periodKey },
          take: 1
        },
        _count: {
          select: {
            leads: true,
            invoices: true
          }
        },
        oauthConnections: {
          select: SAFE_OAUTH_SELECT
        }
      }
    });

    return rows.map((row) => ({
      id: row.id,
      businessName: row.businessName,
      gstin: row.gstin,
      businessAddress: row.businessAddress,
      businessCategory: row.businessCategory,
      currentPlanId: row.currentPlanId,
      currentPlan: row.currentPlan,
      planStatus: row.planStatus,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      ownerProfile: row.owner,
      quota: row.quota,
      currentMonthUsage: row.usages[0] ?? null,
      _count: row._count,
      oauthConnections: row.oauthConnections
    }));
  }

  async findTenantDetail(tenantId: string) {
    const tenant = await prisma.tenant.findUnique({
      where: { id: tenantId },
      select: {
        id: true,
        businessName: true,
        gstin: true,
        businessAddress: true,
        businessCategory: true,
        currentPlanId: true,
        planStatus: true,
        createdAt: true,
        updatedAt: true,
        currentPlan: {
          select: {
            id: true,
            code: true,
            name: true,
            pricePaise: true,
            billingCycleDays: true
          }
        },
        owner: {
          select: {
            id: true,
            fullName: true,
            phone: true,
            email: true,
            avatarUrl: true
          }
        },
        members: {
          orderBy: { createdAt: 'asc' },
          select: {
            id: true,
            role: true,
            createdAt: true,
            profile: {
              select: {
                id: true,
                fullName: true,
                phone: true,
                email: true,
                avatarUrl: true,
                platformRole: true
              }
            }
          }
        },
        botConfig: true,
        quota: true,
        usages: {
          orderBy: { periodKey: 'desc' },
          take: 6
        },
        oauthConnections: {
          select: SAFE_OAUTH_SELECT
        },
        auditLogs: {
          orderBy: { createdAt: 'desc' },
          take: 20,
          select: {
            id: true,
            action: true,
            payloadJson: true,
            createdAt: true,
            adminProfile: {
              select: {
                id: true,
                fullName: true
              }
            }
          }
        }
      }
    });

    if (!tenant) {
      return null;
    }

    return {
      id: tenant.id,
      businessName: tenant.businessName,
      gstin: tenant.gstin,
      businessAddress: tenant.businessAddress,
      businessCategory: tenant.businessCategory,
      currentPlanId: tenant.currentPlanId,
      currentPlan: tenant.currentPlan,
      planStatus: tenant.planStatus,
      createdAt: tenant.createdAt,
      updatedAt: tenant.updatedAt,
      ownerProfile: tenant.owner,
      members: tenant.members,
      botConfig: tenant.botConfig,
      quota: tenant.quota,
      usages: tenant.usages,
      oauthConnections: tenant.oauthConnections,
      recentAuditLogs: tenant.auditLogs
    };
  }

  async updateTenantPlanAtomic(params: {
    tenantId: string;
    adminProfileId: string;
    planStatus: PlanStatus;
    planExpiresAt: Date | null;
  }) {
    return prisma.$transaction(async (tx) => {
      const existing = await tx.tenant.findUnique({
        where: { id: params.tenantId },
        select: { id: true }
      });
      if (!existing) {
        return null;
      }

      const tenant = await tx.tenant.update({
        where: { id: params.tenantId },
        data: { planStatus: params.planStatus },
        select: {
          id: true,
          businessName: true,
          planStatus: true,
          updatedAt: true
        }
      });

      const quota = await tx.tenantQuota.upsert({
        where: { tenantId: params.tenantId },
        update: {
          planExpiresAt: params.planExpiresAt,
          updatedByProfileId: params.adminProfileId
        },
        create: {
          tenantId: params.tenantId,
          planExpiresAt: params.planExpiresAt,
          updatedByProfileId: params.adminProfileId
        }
      });

      await tx.adminAuditLog.create({
        data: {
          adminProfileId: params.adminProfileId,
          targetTenantId: params.tenantId,
          action: 'TENANT_PLAN_UPDATED',
          payloadJson: {
            planStatus: params.planStatus,
            planExpiresAt: params.planExpiresAt ? params.planExpiresAt.toISOString() : null
          }
        }
      });

      return { tenant, quota };
    });
  }

  async createTenantAdminAtomic(params: {
    adminProfileId: string;
    ownerFullName: string;
    ownerPhone: string;
    businessName: string;
    businessCategory: string;
    gstin: string | null;
    businessAddress: string | null;
    planId?: string | null;
    planStatus: PlanStatus;
    planExpiresAt: Date | null;
    monthlyLeadScrapeLimit?: number;
    monthlyAiReplyLimit?: number;
    monthlyVoiceBillLimit?: number;
    monthlySmsLimit?: number;
  }) {
    return prisma.$transaction(async (tx) => {
      const existingOwner = await tx.profile.findUnique({
        where: { phone: params.ownerPhone }
      });

      const ownerProfile = existingOwner
        ? existingOwner.fullName.trim().length === 0
          ? await tx.profile.update({
              where: { id: existingOwner.id },
              data: { fullName: params.ownerFullName }
            })
          : existingOwner
        : await tx.profile.create({
            data: {
              phone: params.ownerPhone,
              fullName: params.ownerFullName
            }
          });

      const tenant = await tx.tenant.create({
        data: {
          ownerProfileId: ownerProfile.id,
          businessName: params.businessName,
          businessCategory: params.businessCategory,
          gstin: params.gstin,
          businessAddress: params.businessAddress,
          ...(params.planId !== undefined ? { currentPlanId: params.planId } : {}),
          planStatus: params.planStatus
        }
      });

      await tx.tenantMember.create({
        data: {
          tenantId: tenant.id,
          profileId: ownerProfile.id,
          role: 'OWNER'
        }
      });

      await tx.botConfig.create({
        data: {
          tenantId: tenant.id,
          updatedByProfileId: params.adminProfileId
        }
      });

      const quota = await tx.tenantQuota.create({
        data: {
          tenantId: tenant.id,
          planExpiresAt: params.planExpiresAt,
          ...(params.monthlyLeadScrapeLimit !== undefined
            ? { monthlyLeadScrapeLimit: params.monthlyLeadScrapeLimit }
            : {}),
          ...(params.monthlyAiReplyLimit !== undefined
            ? { monthlyAiReplyLimit: params.monthlyAiReplyLimit }
            : {}),
          ...(params.monthlyVoiceBillLimit !== undefined
            ? { monthlyVoiceBillLimit: params.monthlyVoiceBillLimit }
            : {}),
          ...(params.monthlySmsLimit !== undefined
            ? { monthlySmsLimit: params.monthlySmsLimit }
            : {}),
          updatedByProfileId: params.adminProfileId
        }
      });

      await tx.adminAuditLog.create({
        data: {
          adminProfileId: params.adminProfileId,
          targetTenantId: tenant.id,
          action: 'TENANT_CREATED',
          payloadJson: {
            businessName: params.businessName,
            businessCategory: params.businessCategory,
            planStatus: params.planStatus,
            planExpiresAt: params.planExpiresAt ? params.planExpiresAt.toISOString() : null,
            ownerProfileId: ownerProfile.id
          }
        }
      });

      return {
        tenant,
        ownerProfile: {
          id: ownerProfile.id,
          fullName: ownerProfile.fullName,
          phone: ownerProfile.phone,
          email: ownerProfile.email
        },
        quota
      };
    });
  }

  async updateTenantFullAtomic(params: {
    tenantId: string;
    adminProfileId: string;
    businessName?: string;
    businessCategory?: string;
    gstin?: string | null;
    businessAddress?: string | null;
    planId?: string | null;
    planStatus?: PlanStatus;
    planExpiresAt?: Date | null;
    monthlyLeadScrapeLimit?: number;
    monthlyAiReplyLimit?: number;
    monthlyVoiceBillLimit?: number;
    monthlySmsLimit?: number;
  }) {
    return prisma.$transaction(async (tx) => {
      const existing = await tx.tenant.findUnique({
        where: { id: params.tenantId },
        select: { id: true }
      });
      if (!existing) {
        return null;
      }

      const tenantUpdateData: Prisma.TenantUpdateInput = {
        ...(params.businessName !== undefined ? { businessName: params.businessName } : {}),
        ...(params.businessCategory !== undefined
          ? { businessCategory: params.businessCategory }
          : {}),
        ...(params.gstin !== undefined ? { gstin: params.gstin } : {}),
        ...(params.businessAddress !== undefined
          ? { businessAddress: params.businessAddress }
          : {}),
        ...(params.planId !== undefined
          ? params.planId === null
            ? { currentPlan: { disconnect: true } }
            : { currentPlan: { connect: { id: params.planId } } }
          : {}),
        ...(params.planStatus !== undefined ? { planStatus: params.planStatus } : {})
      };

      const tenant =
        Object.keys(tenantUpdateData).length > 0
          ? await tx.tenant.update({
              where: { id: params.tenantId },
              data: tenantUpdateData
            })
          : await tx.tenant.findUniqueOrThrow({ where: { id: params.tenantId } });

      const quotaUpdateFields = {
        ...(params.planExpiresAt !== undefined ? { planExpiresAt: params.planExpiresAt } : {}),
        ...(params.monthlyLeadScrapeLimit !== undefined
          ? { monthlyLeadScrapeLimit: params.monthlyLeadScrapeLimit }
          : {}),
        ...(params.monthlyAiReplyLimit !== undefined
          ? { monthlyAiReplyLimit: params.monthlyAiReplyLimit }
          : {}),
        ...(params.monthlyVoiceBillLimit !== undefined
          ? { monthlyVoiceBillLimit: params.monthlyVoiceBillLimit }
          : {}),
        ...(params.monthlySmsLimit !== undefined
          ? { monthlySmsLimit: params.monthlySmsLimit }
          : {})
      };

      const quota = await tx.tenantQuota.upsert({
        where: { tenantId: params.tenantId },
        update: {
          ...quotaUpdateFields,
          updatedByProfileId: params.adminProfileId
        },
        create: {
          tenantId: params.tenantId,
          ...quotaUpdateFields,
          updatedByProfileId: params.adminProfileId
        }
      });

      const auditPayload: Record<string, unknown> = {
        ...(params.businessName !== undefined ? { businessName: params.businessName } : {}),
        ...(params.businessCategory !== undefined
          ? { businessCategory: params.businessCategory }
          : {}),
        ...(params.gstin !== undefined ? { gstin: params.gstin } : {}),
        ...(params.businessAddress !== undefined
          ? { businessAddress: params.businessAddress }
          : {}),
        ...(params.planStatus !== undefined ? { planStatus: params.planStatus } : {}),
        ...(params.planId !== undefined ? { currentPlanId: params.planId } : {}),
        ...(params.planExpiresAt !== undefined
          ? {
              planExpiresAt: params.planExpiresAt ? params.planExpiresAt.toISOString() : null
            }
          : {}),
        ...(params.monthlyLeadScrapeLimit !== undefined
          ? { monthlyLeadScrapeLimit: params.monthlyLeadScrapeLimit }
          : {}),
        ...(params.monthlyAiReplyLimit !== undefined
          ? { monthlyAiReplyLimit: params.monthlyAiReplyLimit }
          : {}),
        ...(params.monthlyVoiceBillLimit !== undefined
          ? { monthlyVoiceBillLimit: params.monthlyVoiceBillLimit }
          : {}),
        ...(params.monthlySmsLimit !== undefined
          ? { monthlySmsLimit: params.monthlySmsLimit }
          : {})
      };

      await tx.adminAuditLog.create({
        data: {
          adminProfileId: params.adminProfileId,
          targetTenantId: params.tenantId,
          action: 'TENANT_UPDATED',
          payloadJson: auditPayload as Prisma.InputJsonValue
        }
      });

      return { tenant, quota };
    });
  }

  async updateTenantQuotaAtomic(params: {
    tenantId: string;
    adminProfileId: string;
    input: UpdateTenantQuotaInput;
  }) {
    return prisma.$transaction(async (tx) => {
      const existing = await tx.tenant.findUnique({
        where: { id: params.tenantId },
        select: { id: true }
      });
      if (!existing) {
        return null;
      }

      const quota = await tx.tenantQuota.upsert({
        where: { tenantId: params.tenantId },
        update: {
          ...(params.input.monthlyLeadScrapeLimit !== undefined
            ? { monthlyLeadScrapeLimit: params.input.monthlyLeadScrapeLimit }
            : {}),
          ...(params.input.monthlyAiReplyLimit !== undefined
            ? { monthlyAiReplyLimit: params.input.monthlyAiReplyLimit }
            : {}),
          ...(params.input.monthlyVoiceBillLimit !== undefined
            ? { monthlyVoiceBillLimit: params.input.monthlyVoiceBillLimit }
            : {}),
          ...(params.input.monthlySmsLimit !== undefined
            ? { monthlySmsLimit: params.input.monthlySmsLimit }
            : {}),
          updatedByProfileId: params.adminProfileId
        },
        create: {
          tenantId: params.tenantId,
          ...(params.input.monthlyLeadScrapeLimit !== undefined
            ? { monthlyLeadScrapeLimit: params.input.monthlyLeadScrapeLimit }
            : {}),
          ...(params.input.monthlyAiReplyLimit !== undefined
            ? { monthlyAiReplyLimit: params.input.monthlyAiReplyLimit }
            : {}),
          ...(params.input.monthlyVoiceBillLimit !== undefined
            ? { monthlyVoiceBillLimit: params.input.monthlyVoiceBillLimit }
            : {}),
          ...(params.input.monthlySmsLimit !== undefined
            ? { monthlySmsLimit: params.input.monthlySmsLimit }
            : {}),
          updatedByProfileId: params.adminProfileId
        }
      });

      await tx.adminAuditLog.create({
        data: {
          adminProfileId: params.adminProfileId,
          targetTenantId: params.tenantId,
          action: 'TENANT_QUOTA_UPDATED',
          payloadJson: params.input as Prisma.InputJsonValue
        }
      });

      return quota;
    });
  }

  async listPgBossJobsCursor(options: {
    cursor?: string;
    limit: number;
    state?: string;
    name?: string;
  }): Promise<PgBossJobRow[]> {
    let cursorCreatedOn: Date | null = null;
    if (options.cursor) {
      const cursorRows = await prisma.$queryRaw<Array<{ created_on: Date }>>`
        SELECT "created_on"
        FROM "pgboss"."job"
        WHERE "id" = ${options.cursor}::uuid
        LIMIT 1
      `;
      cursorCreatedOn = cursorRows[0]?.created_on ?? null;
    }

    const conditions: Prisma.Sql[] = [];
    if (options.state) {
      conditions.push(Prisma.sql`"state"::text = ${options.state}`);
    }
    if (options.name) {
      conditions.push(Prisma.sql`"name" = ${options.name}`);
    }
    if (options.cursor && cursorCreatedOn) {
      conditions.push(
        Prisma.sql`("created_on" < ${cursorCreatedOn} OR ("created_on" = ${cursorCreatedOn} AND "id" < ${options.cursor}::uuid))`
      );
    }

    const whereClause =
      conditions.length > 0
        ? Prisma.sql`WHERE ${Prisma.join(conditions, ' AND ')}`
        : Prisma.empty;

    return prisma.$queryRaw<PgBossJobRow[]>`
      SELECT
        "id"::text AS "id",
        "name",
        "state"::text AS "state",
        "retry_count" AS "retryCount",
        "created_on" AS "createdOn",
        "completed_on" AS "completedOn",
        "output"
      FROM "pgboss"."job"
      ${whereClause}
      ORDER BY "created_on" DESC, "id" DESC
      LIMIT ${options.limit + 1}
    `;
  }

  async findPgBossJobById(jobId: string): Promise<{
    id: string;
    name: string;
    state: string;
  } | null> {
    const rows = await prisma.$queryRaw<Array<{ id: string; name: string; state: string }>>`
      SELECT "id"::text AS "id", "name", "state"::text AS "state"
      FROM "pgboss"."job"
      WHERE "id" = ${jobId}::uuid
      LIMIT 1
    `;
    return rows[0] ?? null;
  }

  async recordAuditLog(params: {
    adminProfileId: string;
    targetTenantId?: string | null;
    action: string;
    payloadJson?: Prisma.InputJsonValue;
  }): Promise<void> {
    await prisma.adminAuditLog.create({
      data: {
        adminProfileId: params.adminProfileId,
        targetTenantId: params.targetTenantId ?? null,
        action: params.action,
        payloadJson: params.payloadJson
      }
    });
  }

  async listAuditLogsCursor(options: {
    cursor?: string;
    limit: number;
    targetTenantId?: string;
  }) {
    return prisma.adminAuditLog.findMany({
      where: {
        ...(options.targetTenantId ? { targetTenantId: options.targetTenantId } : {})
      },
      take: options.limit + 1,
      ...(options.cursor
        ? {
            cursor: { id: options.cursor },
            skip: 1
          }
        : {}),
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: {
        id: true,
        action: true,
        payloadJson: true,
        createdAt: true,
        adminProfile: {
          select: {
            id: true,
            fullName: true
          }
        },
        targetTenant: {
          select: {
            id: true,
            businessName: true
          }
        }
      }
    });
  }
}

export const adminRepository = new AdminRepository();
