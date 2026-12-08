import type { FastifyReply, FastifyRequest } from 'fastify';
import { sendSuccess } from '../../utils/apiResponse.js';
import { AppError } from '../../utils/appError.js';
import { jeenuService } from './jeenu.service.js';
import type { JeenuApproveInput, JeenuChatInput } from './jeenu.validation.js';

export class JeenuController {
  async quickActions(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const tenantId = request.tenant?.tenantId;
    if (!tenantId) {
      throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
    }
    const result = await jeenuService.getQuickActions(tenantId);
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
}

export const jeenuController = new JeenuController();
