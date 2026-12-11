import type { FastifyReply, FastifyRequest } from 'fastify';
import { sendSuccess } from '../../utils/apiResponse.js';
import { AppError } from '../../utils/appError.js';
import { voiceCallService } from '../voice/voiceCall.service.js';
import { leadService } from './lead.service.js';
import type {
  AiCallInput,
  CaptureLeadInput,
  CreateLeadInput,
  DiscoverLeadsInput,
  LeadIdParams,
  ListLeadsQuery,
  LogLeadActivityInput,
  MetaWebhookVerifyQuery,
  OutreachInput,
  UpdateLeadInput
} from './lead.validation.js';

export class LeadController {
  async discover(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const profileId = request.auth?.profileId;
    const tenantId = request.tenant?.tenantId;
    if (!profileId || !tenantId) {
      throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
    }
    const body = request.body as DiscoverLeadsInput;
    const result = await leadService.discoverLeadsNow(tenantId, body);
    return sendSuccess(reply, result, 200);
  }

  async capture(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const tenantId = request.tenant?.tenantId;
    if (!tenantId) {
      throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
    }
    const body = request.body as CaptureLeadInput;
    const result = await leadService.captureLead(tenantId, body);
    return sendSuccess(reply, result, result.isNew ? 201 : 200);
  }

  async create(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const tenantId = request.tenant?.tenantId;
    if (!tenantId) {
      throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
    }
    const body = request.body as CreateLeadInput;
    const result = await leadService.createManualLead(tenantId, body);
    return sendSuccess(reply, result, 201);
  }

  async list(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const tenantId = request.tenant?.tenantId;
    if (!tenantId) {
      throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
    }
    const query = request.query as ListLeadsQuery;
    const result = await leadService.listLeads(tenantId, query);
    return sendSuccess(reply, result, 200);
  }

  async getById(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const tenantId = request.tenant?.tenantId;
    if (!tenantId) {
      throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
    }
    const params = request.params as LeadIdParams;
    const result = await leadService.getLeadById(tenantId, params.leadId);
    return sendSuccess(reply, result, 200);
  }

  async update(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const tenantId = request.tenant?.tenantId;
    if (!tenantId) {
      throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
    }
    const params = request.params as LeadIdParams;
    const body = request.body as UpdateLeadInput;
    const result = await leadService.updateLead(tenantId, params.leadId, body);
    return sendSuccess(reply, result, 200);
  }

  async logActivity(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const profileId = request.auth?.profileId;
    const tenantId = request.tenant?.tenantId;
    if (!profileId || !tenantId) {
      throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
    }
    const params = request.params as LeadIdParams;
    const body = request.body as LogLeadActivityInput;
    const result = await leadService.logLeadActivity(tenantId, profileId, params.leadId, body);
    return sendSuccess(reply, result, 200);
  }

  async aiCall(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const tenantId = request.tenant?.tenantId;
    if (!tenantId) {
      throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
    }
    const params = request.params as LeadIdParams;
    const body = (request.body ?? {}) as AiCallInput;
    const result = await voiceCallService.dispatchAiLeadCall({
      tenantId,
      leadId: params.leadId,
      customObjective: body.objective ?? null,
      source: 'DASHBOARD'
    });
    return sendSuccess(reply, result, 202);
  }

  async listAiCalls(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const tenantId = request.tenant?.tenantId;
    if (!tenantId) {
      throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
    }
    const params = request.params as LeadIdParams;
    const calls = await voiceCallService.listCallsForLead(tenantId, params.leadId, 10);
    return sendSuccess(reply, { calls }, 200);
  }

  async outreach(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const tenantId = request.tenant?.tenantId;
    if (!tenantId) {
      throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
    }
    const body = request.body as OutreachInput;
    const result = await leadService.enqueueOutreach(tenantId, body);
    return sendSuccess(reply, result, 202);
  }

  async verifyMetaWebhook(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const query = request.query as MetaWebhookVerifyQuery;
    const challenge = leadService.verifyMetaWebhook(query);
    return reply.code(200).type('text/plain').send(challenge);
  }

  async handleMetaWebhook(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const rawSig = request.headers['x-hub-signature-256'];
    const signatureHeader = Array.isArray(rawSig) ? rawSig[0] : rawSig;
    const result = await leadService.handleMetaWebhookEvent(
      request.rawBody,
      signatureHeader,
      request.body
    );
    return reply.code(200).send(result);
  }
}

export const leadController = new LeadController();
