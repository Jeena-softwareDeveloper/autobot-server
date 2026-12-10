import type { FastifyReply, FastifyRequest } from 'fastify';
import { sendSuccess } from '../../utils/apiResponse.js';
import { AppError } from '../../utils/appError.js';
import { jeenuService } from './jeenu.service.js';
import type {
  JeenuApproveInput,
  JeenuChatInput,
  JeenuHistoryQueryInput,
  JeenuMemoryParamsInput,
  JeenuRecordHistoryInput,
  JeenuSessionParamsInput
} from './jeenu.validation.js';

export class JeenuController {
  async quickActions(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const tenantId = request.tenant?.tenantId;
    if (!tenantId) {
      throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
    }
    const result = await jeenuService.getQuickActions(tenantId);
    return sendSuccess(reply, result, 200);
  }

  async history(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const profileId = request.auth?.profileId;
    const tenantId = request.tenant?.tenantId;
    if (!profileId || !tenantId) {
      throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
    }
    const query = request.query as JeenuHistoryQueryInput;
    const result = await jeenuService.getHistory(tenantId, profileId, {
      sessionId: query.sessionId,
      beforeId: query.beforeId,
      limit: query.limit,
      sessionsLimit: query.sessionsLimit
    });
    return sendSuccess(reply, result, 200);
  }

  async recordHistory(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const profileId = request.auth?.profileId;
    const tenantId = request.tenant?.tenantId;
    if (!profileId || !tenantId) {
      throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
    }
    const body = request.body as JeenuRecordHistoryInput;
    const result = await jeenuService.recordHistory(tenantId, profileId, body);
    return sendSuccess(reply, result, 200);
  }

  async clearChat(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const profileId = request.auth?.profileId;
    const tenantId = request.tenant?.tenantId;
    if (!profileId || !tenantId) {
      throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
    }
    const result = await jeenuService.clearChat(tenantId, profileId);
    return sendSuccess(reply, result, 200);
  }

  async deleteSession(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const profileId = request.auth?.profileId;
    const tenantId = request.tenant?.tenantId;
    if (!profileId || !tenantId) {
      throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
    }
    const params = request.params as JeenuSessionParamsInput;
    const result = await jeenuService.deleteSession(tenantId, profileId, params.sessionId);
    return sendSuccess(reply, result, 200);
  }

  async chat(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const profileId = request.auth?.profileId;
    const tenantId = request.tenant?.tenantId;
    if (!profileId || !tenantId) {
      throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
    }

    const body = request.body as JeenuChatInput;
    const result = await jeenuService.chat(tenantId, profileId, body);
    return sendSuccess(reply, result, 200);
  }

  async approve(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const profileId = request.auth?.profileId;
    const tenantId = request.tenant?.tenantId;
    if (!profileId || !tenantId) {
      throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
    }

    const body = request.body as JeenuApproveInput;
    const result = await jeenuService.approveAction(tenantId, profileId, body);
    return sendSuccess(reply, result, 200);
  }

  async tasksHub(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const tenantId = request.tenant?.tenantId;
    if (!tenantId) {
      throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
    }
    const result = await jeenuService.getTasksHub(tenantId);
    return sendSuccess(reply, result, 200);
  }

  async listMemories(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const tenantId = request.tenant?.tenantId;
    if (!tenantId) {
      throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
    }
    const result = await jeenuService.listMemories(tenantId);
    return sendSuccess(reply, result, 200);
  }

  async deleteMemory(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const tenantId = request.tenant?.tenantId;
    if (!tenantId) {
      throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
    }
    const params = request.params as JeenuMemoryParamsInput;
    const result = await jeenuService.deleteMemory(tenantId, params.id);
    return sendSuccess(reply, result, 200);
  }
}

export const jeenuController = new JeenuController();
