import type { FastifyReply, FastifyRequest } from 'fastify';
import { sendSuccess } from '../../utils/apiResponse.js';
import { AppError } from '../../utils/appError.js';
import { recoveryService } from './recovery.service.js';
import type {
  CreatePaymentLinkInput,
  ListDuesQuery,
  MarkPaidInput,
  RecoveryInvoiceIdParams
} from './recovery.validation.js';

export class RecoveryController {
  async getSummary(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const tenantId = request.tenant?.tenantId;
    if (!tenantId) {
      throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
    }
    const result = await recoveryService.getSummary(tenantId);
    return sendSuccess(reply, result, 200);
  }

  async listDues(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const tenantId = request.tenant?.tenantId;
    if (!tenantId) {
      throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
    }
    const query = request.query as ListDuesQuery;
    const result = await recoveryService.listDues(tenantId, query);
    return sendSuccess(reply, result, 200);
  }

  async createPaymentLink(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const tenantId = request.tenant?.tenantId;
    if (!tenantId) {
      throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
    }
    const params = request.params as RecoveryInvoiceIdParams;
    const body = request.body as CreatePaymentLinkInput;
    const result = await recoveryService.enqueuePaymentLink(tenantId, params.invoiceId, body);
    return sendSuccess(reply, result, 202);
  }

  async markPaid(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const tenantId = request.tenant?.tenantId;
    if (!tenantId) {
      throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
    }
    const params = request.params as RecoveryInvoiceIdParams;
    const body = (request.body as MarkPaidInput | undefined) ?? { sendReceipt: true };
    const result = await recoveryService.markPaidManually(tenantId, params.invoiceId, body);
    return sendSuccess(reply, result, 200);
  }
}

export const recoveryController = new RecoveryController();
