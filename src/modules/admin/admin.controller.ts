import type { FastifyReply, FastifyRequest } from 'fastify';
import { sendSuccess } from '../../utils/apiResponse.js';
import { AppError } from '../../utils/appError.js';
import { adminService } from './admin.service.js';
import type {
  AdminJobIdParams,
  AdminTenantIdParams,
  CreateTenantAdminInput,
  ListAdminJobsQuery,
  ListAdminTenantsQuery,
  ListAuditLogsQuery,
  UpdateTenantFullInput,
  UpdateTenantPlanInput,
  UpdateTenantQuotaInput
} from './admin.validation.js';

export class AdminController {
  async getOverview(_request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const result = await adminService.getOverview();
    return sendSuccess(reply, result, 200);
  }

  async listTenants(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const query = request.query as ListAdminTenantsQuery;
    const result = await adminService.listTenants(query);
    return sendSuccess(reply, result, 200);
  }

  async getTenantDetail(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const params = request.params as AdminTenantIdParams;
    const result = await adminService.getTenantDetail(params.tenantId);
    return sendSuccess(reply, result, 200);
  }

  async createTenant(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const adminProfileId = request.auth?.profileId;
    if (!adminProfileId) {
      throw AppError.unauthorized('Authentication required', 'UNAUTHORIZED');
    }
    const body = request.body as CreateTenantAdminInput;
    const result = await adminService.createTenant(adminProfileId, body);
    return sendSuccess(reply, result, 201);
  }

  async updateTenant(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const adminProfileId = request.auth?.profileId;
    if (!adminProfileId) {
      throw AppError.unauthorized('Authentication required', 'UNAUTHORIZED');
    }
    const params = request.params as AdminTenantIdParams;
    const body = request.body as UpdateTenantFullInput;
    const result = await adminService.updateTenant(adminProfileId, params.tenantId, body);
    return sendSuccess(reply, result, 200);
  }

  async updateTenantPlan(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const adminProfileId = request.auth?.profileId;
    if (!adminProfileId) {
      throw AppError.unauthorized('Authentication required', 'UNAUTHORIZED');
    }
    const params = request.params as AdminTenantIdParams;
    const body = request.body as UpdateTenantPlanInput;
    const result = await adminService.updateTenantPlan(adminProfileId, params.tenantId, body);
    return sendSuccess(reply, result, 200);
  }

  async updateTenantQuota(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const adminProfileId = request.auth?.profileId;
    if (!adminProfileId) {
      throw AppError.unauthorized('Authentication required', 'UNAUTHORIZED');
    }
    const params = request.params as AdminTenantIdParams;
    const body = request.body as UpdateTenantQuotaInput;
    const result = await adminService.updateTenantQuota(adminProfileId, params.tenantId, body);
    return sendSuccess(reply, result, 200);
  }

  async listJobs(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const query = request.query as ListAdminJobsQuery;
    const result = await adminService.listJobs(query);
    return sendSuccess(reply, result, 200);
  }

  async retryJob(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const adminProfileId = request.auth?.profileId;
    if (!adminProfileId) {
      throw AppError.unauthorized('Authentication required', 'UNAUTHORIZED');
    }
    const params = request.params as AdminJobIdParams;
    const result = await adminService.retryJob(adminProfileId, params.jobId);
    return sendSuccess(reply, result, 200);
  }

  async listAuditLogs(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const query = request.query as ListAuditLogsQuery;
    const result = await adminService.listAuditLogs(query);
    return sendSuccess(reply, result, 200);
  }
}

export const adminController = new AdminController();
