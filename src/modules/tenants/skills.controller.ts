import type { FastifyReply, FastifyRequest } from 'fastify';
import { sendSuccess } from '../../utils/apiResponse.js';
import { AppError } from '../../utils/appError.js';
import { tenantSkillsService } from './skills.service.js';
import type {
  CreateTenantSkillInput,
  TenantSkillParams,
  UpdateTenantSkillInput
} from './skills.validation.js';

export class TenantSkillsController {
  async listSkills(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const tenantId = request.tenant?.tenantId;
    if (!tenantId) {
      throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
    }

    const skills = await tenantSkillsService.listSkills(tenantId);
    return sendSuccess(reply, { skills }, 200);
  }

  async getSkillDetail(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const tenantId = request.tenant?.tenantId;
    if (!tenantId) {
      throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
    }

    const params = request.params as TenantSkillParams;
    const detail = await tenantSkillsService.getSkillDetail(tenantId, params.skillId);
    return sendSuccess(reply, detail, 200);
  }

  async createSkill(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const tenantId = request.tenant?.tenantId;
    if (!tenantId) {
      throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
    }

    const body = request.body as CreateTenantSkillInput;
    const skill = await tenantSkillsService.createSkill(tenantId, body);
    return sendSuccess(reply, { skill }, 201);
  }

  async updateSkill(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const tenantId = request.tenant?.tenantId;
    if (!tenantId) {
      throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
    }

    const params = request.params as TenantSkillParams;
    const body = request.body as UpdateTenantSkillInput;
    const skill = await tenantSkillsService.updateSkill(tenantId, params.skillId, body);
    return sendSuccess(reply, { skill }, 200);
  }

  async deleteSkill(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const tenantId = request.tenant?.tenantId;
    if (!tenantId) {
      throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
    }

    const params = request.params as TenantSkillParams;
    const result = await tenantSkillsService.deleteSkill(tenantId, params.skillId);
    return sendSuccess(reply, result, 200);
  }
}

export const tenantSkillsController = new TenantSkillsController();
