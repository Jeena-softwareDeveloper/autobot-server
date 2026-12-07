import type { FastifyReply, FastifyRequest } from 'fastify';
import { sendSuccess } from '../../utils/apiResponse.js';
import { AppError } from '../../utils/appError.js';
import { activitiesService } from './activities.service.js';
import type {
  BotChannelParams,
  BotChannelQuery,
  LiveActivitiesQuery
} from './activities.validation.js';

export class ActivitiesController {
  async getLive(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const tenantId = request.tenant?.tenantId;
    if (!tenantId) {
      throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
    }
    const query = request.query as LiveActivitiesQuery;
    const result = await activitiesService.getLiveActivities(tenantId, query);
    return sendSuccess(reply, result, 200);
  }

  async getChannelDetail(
    request: FastifyRequest,
    reply: FastifyReply
  ): Promise<FastifyReply> {
    const tenantId = request.tenant?.tenantId;
    if (!tenantId) {
      throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
    }
    const params = request.params as BotChannelParams;
    const query = request.query as BotChannelQuery;
    const result = await activitiesService.getChannelActivities(
      tenantId,
      params.channel,
      query.range,
      query.limit
    );
    return sendSuccess(reply, result, 200);
  }
}

export const activitiesController = new ActivitiesController();
