import type { FastifyReply, FastifyRequest } from 'fastify';
import { sendSuccess } from '../../utils/apiResponse.js';
import { AppError } from '../../utils/appError.js';
import { activitiesService } from './activities.service.js';
import type { LiveActivitiesQuery } from './activities.validation.js';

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
}

export const activitiesController = new ActivitiesController();
