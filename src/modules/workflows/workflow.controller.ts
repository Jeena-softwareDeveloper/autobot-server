import type { FastifyReply, FastifyRequest } from 'fastify';
import { sendSuccess } from '../../utils/apiResponse.js';
import { AppError } from '../../utils/appError.js';
import { blueprintService } from './blueprint.service.js';
import { workflowService } from './workflow.service.js';
import type {
  ListWorkflowRunsQuery,
  UpdateWorkflowInput,
  WorkflowParamsInput
} from './workflow.validation.js';

function requireTenantId(request: FastifyRequest): string {
  const tenantId = request.tenant?.tenantId;
  if (!tenantId) {
    throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
  }
  return tenantId;
}

export class WorkflowController {
  async list(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const result = await workflowService.listWorkflows(requireTenantId(request));
    return sendSuccess(reply, result, 200);
  }

  async detail(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const params = request.params as WorkflowParamsInput;
    const result = await workflowService.getWorkflow(requireTenantId(request), params.id);
    return sendSuccess(reply, result, 200);
  }

  async update(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const params = request.params as WorkflowParamsInput;
    const body = request.body as UpdateWorkflowInput;
    const result = await workflowService.updateWorkflow(requireTenantId(request), params.id, body);
    return sendSuccess(reply, result, 200);
  }

  async runs(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const params = request.params as WorkflowParamsInput;
    const query = request.query as ListWorkflowRunsQuery;
    const result = await workflowService.listRuns(requireTenantId(request), params.id, query.limit);
    return sendSuccess(reply, result, 200);
  }

  async getBlueprint(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const result = await blueprintService.getBlueprint(requireTenantId(request));
    if (!result) {
      throw AppError.notFound('Blueprint not available yet', 'BLUEPRINT_NOT_FOUND');
    }
    return sendSuccess(reply, result, 200);
  }

  async regenerateBlueprint(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const tenantId = requireTenantId(request);
    await blueprintService.generateAndInstall(tenantId, { personalize: 'background' });
    const result = await blueprintService.getBlueprint(tenantId);
    return sendSuccess(reply, result, 200);
  }

  async acknowledgeBlueprint(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    await blueprintService.acknowledgeReveal(requireTenantId(request));
    return sendSuccess(reply, { acknowledged: true }, 200);
  }
}

export const workflowController = new WorkflowController();
