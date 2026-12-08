import { invalidateTenantCache } from '../../config/cache.js';
import { pgPool, prisma } from '../../config/prisma.js';
import { boss } from '../../config/queue.js';
import { invalidateTenantPlanCache } from '../../middlewares/tenantGuard.js';
import { AppError } from '../../utils/appError.js';
import {
  buildCursorPage,
  normalizeCursorPagination
} from '../../utils/cursorPagination.js';
import { getSystemTelemetry } from '../../utils/systemMetrics.js';
import { syncTenantAiWorkspaceFromBusiness } from '../jeenu/skillGenerator.service.js';
import { invalidateDashboardSummaryCache } from '../tenants/tenant.service.js';
import { adminRepository } from './admin.repository.js';
import type {
  CreateTenantAdminInput,
  ListAdminJobsQuery,
  ListAdminTenantsQuery,
  ListAuditLogsQuery,
  UpdateTenantFullInput,
  UpdateTenantPlanInput,
  UpdateTenantQuotaInput
} from './admin.validation.js';

const DEFAULT_TRIAL_MS = 14 * 24 * 60 * 60 * 1000;

export class AdminService {
  async getOverview() {
    const metrics = await adminRepository.getOverviewMetrics();
    const telemetry = getSystemTelemetry();

    return {
      ...metrics,
      runtime: {
        host: telemetry.host,
        process: telemetry.process,
        dbPoolTotal: pgPool.totalCount,
        dbPoolIdle: pgPool.idleCount,
        dbPoolWaiting: pgPool.waitingCount
      }
    };
  }

  async listTenants(query: ListAdminTenantsQuery) {
    const pagination = normalizeCursorPagination(query.cursor, query.limit);
    const rows = await adminRepository.listTenantsCursor({
      cursor: pagination.cursor,
      limit: pagination.limit,
      planStatus: query.planStatus,
      search: query.search
    });
    return buildCursorPage(rows, pagination.limit);
  }

  async getTenantDetail(tenantId: string) {
    const tenant = await adminRepository.findTenantDetail(tenantId);
    if (!tenant) {
      throw AppError.notFound('Tenant not found', 'TENANT_NOT_FOUND');
    }
    return tenant;
  }

  async createTenant(adminProfileId: string, input: CreateTenantAdminInput) {
    let planExpiresAt: Date | null;
    if (input.planExpiresAt === undefined) {
      planExpiresAt =
        input.planStatus === 'TRIAL' ? new Date(Date.now() + DEFAULT_TRIAL_MS) : null;
    } else if (input.planExpiresAt === null) {
      planExpiresAt = null;
    } else {
      planExpiresAt = new Date(input.planExpiresAt);
      if (Number.isNaN(planExpiresAt.getTime())) {
        throw AppError.badRequest('Invalid planExpiresAt timestamp', 'INVALID_DATE');
      }
    }

    if (input.planId) {
      const planExists = await prisma.subscriptionPlan.findUnique({
        where: { id: input.planId },
        select: { id: true }
      });
      if (!planExists) {
        throw AppError.notFound('Subscription plan not found', 'PLAN_NOT_FOUND');
      }
    }

    const created = await adminRepository.createTenantAdminAtomic({
      adminProfileId,
      ownerFullName: input.ownerFullName,
      ownerPhone: input.ownerPhone,
      businessName: input.businessName,
      businessCategory: input.businessCategory,
      gstin: input.gstin ?? null,
      businessAddress: input.businessAddress ?? null,
      planId: input.planId ?? null,
      planStatus: input.planStatus,
      planExpiresAt,
      monthlyLeadScrapeLimit: input.monthlyLeadScrapeLimit,
      monthlyAiReplyLimit: input.monthlyAiReplyLimit,
      monthlyVoiceBillLimit: input.monthlyVoiceBillLimit,
      monthlySmsLimit: input.monthlySmsLimit
    });

    void syncTenantAiWorkspaceFromBusiness(created.tenant.id, { force: true }).catch(() => {});
    return created;
  }

  async updateTenant(
    adminProfileId: string,
    tenantId: string,
    input: UpdateTenantFullInput
  ) {
    let parsedPlanExpiresAt: Date | null | undefined;
    if (input.planExpiresAt === undefined) {
      parsedPlanExpiresAt = undefined;
    } else if (input.planExpiresAt === null) {
      parsedPlanExpiresAt = null;
    } else {
      parsedPlanExpiresAt = new Date(input.planExpiresAt);
      if (Number.isNaN(parsedPlanExpiresAt.getTime())) {
        throw AppError.badRequest('Invalid planExpiresAt timestamp', 'INVALID_DATE');
      }
    }

    if (input.planId) {
      const planExists = await prisma.subscriptionPlan.findUnique({
        where: { id: input.planId },
        select: { id: true }
      });
      if (!planExists) {
        throw AppError.notFound('Subscription plan not found', 'PLAN_NOT_FOUND');
      }
    }

    const updated = await adminRepository.updateTenantFullAtomic({
      tenantId,
      adminProfileId,
      businessName: input.businessName,
      businessCategory: input.businessCategory,
      gstin: input.gstin,
      businessAddress: input.businessAddress,
      planId: input.planId,
      planStatus: input.planStatus,
      planExpiresAt: parsedPlanExpiresAt,
      monthlyLeadScrapeLimit: input.monthlyLeadScrapeLimit,
      monthlyAiReplyLimit: input.monthlyAiReplyLimit,
      monthlyVoiceBillLimit: input.monthlyVoiceBillLimit,
      monthlySmsLimit: input.monthlySmsLimit
    });

    if (!updated) {
      throw AppError.notFound('Tenant not found', 'TENANT_NOT_FOUND');
    }

    invalidateTenantCache(tenantId);
    invalidateTenantPlanCache(tenantId);
    invalidateDashboardSummaryCache(tenantId);

    if (
      input.businessName !== undefined ||
      input.businessCategory !== undefined ||
      input.businessAddress !== undefined
    ) {
      void syncTenantAiWorkspaceFromBusiness(tenantId, { force: true }).catch(() => {});
    }

    return updated;
  }

  async updateTenantPlan(
    adminProfileId: string,
    tenantId: string,
    input: UpdateTenantPlanInput
  ) {
    const planExpiresAt =
      input.planExpiresAt === null ? null : new Date(input.planExpiresAt);

    if (planExpiresAt && Number.isNaN(planExpiresAt.getTime())) {
      throw AppError.badRequest('Invalid planExpiresAt timestamp', 'INVALID_DATE');
    }

    const updated = await adminRepository.updateTenantPlanAtomic({
      tenantId,
      adminProfileId,
      planStatus: input.planStatus,
      planExpiresAt
    });

    if (!updated) {
      throw AppError.notFound('Tenant not found', 'TENANT_NOT_FOUND');
    }

    invalidateTenantCache(tenantId);
    invalidateTenantPlanCache(tenantId);
    invalidateDashboardSummaryCache(tenantId);

    return updated;
  }

  async updateTenantQuota(
    adminProfileId: string,
    tenantId: string,
    input: UpdateTenantQuotaInput
  ) {
    const quota = await adminRepository.updateTenantQuotaAtomic({
      tenantId,
      adminProfileId,
      input
    });

    if (!quota) {
      throw AppError.notFound('Tenant not found', 'TENANT_NOT_FOUND');
    }

    invalidateTenantCache(tenantId);
    invalidateTenantPlanCache(tenantId);

    return quota;
  }

  async listJobs(query: ListAdminJobsQuery) {
    const pagination = normalizeCursorPagination(query.cursor, query.limit);
    const rows = await adminRepository.listPgBossJobsCursor({
      cursor: pagination.cursor,
      limit: pagination.limit,
      state: query.state,
      name: query.name
    });
    return buildCursorPage(rows, pagination.limit);
  }

  async retryJob(adminProfileId: string, jobId: string) {
    const job = await adminRepository.findPgBossJobById(jobId);
    if (!job) {
      throw AppError.notFound('Background job not found', 'JOB_NOT_FOUND');
    }

    if (job.state !== 'failed' && job.state !== 'cancelled') {
      throw AppError.badRequest(
        `Cannot retry job in state ${job.state}`,
        'JOB_NOT_RETRYABLE'
      );
    }

    await boss.retry(job.name, job.id);

    await adminRepository.recordAuditLog({
      adminProfileId,
      targetTenantId: null,
      action: 'PG_BOSS_JOB_RETRIED',
      payloadJson: {
        jobId: job.id,
        queueName: job.name,
        previousState: job.state
      }
    });

    return {
      retried: true,
      jobId: job.id,
      queueName: job.name
    };
  }

  async listAuditLogs(query: ListAuditLogsQuery) {
    const pagination = normalizeCursorPagination(query.cursor, query.limit);
    const rows = await adminRepository.listAuditLogsCursor({
      cursor: pagination.cursor,
      limit: pagination.limit,
      targetTenantId: query.targetTenantId
    });
    return buildCursorPage(rows, pagination.limit);
  }
}

export const adminService = new AdminService();
