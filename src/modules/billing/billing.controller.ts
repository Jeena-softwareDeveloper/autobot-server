import type { FastifyReply, FastifyRequest } from 'fastify';
import { sendSuccess } from '../../utils/apiResponse.js';
import { AppError } from '../../utils/appError.js';
import { billingService } from './billing.service.js';
import {
  voiceParseBodySchema,
  type CreateInvoiceInput,
  type InvoiceIdParams,
  type ListInvoicesQuery
} from './billing.validation.js';

export class BillingController {
  async voiceParse(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const tenantId = request.tenant?.tenantId;
    if (!tenantId) {
      throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
    }

    if (request.isMultipart()) {
      const filePart = await request.file();
      if (!filePart) {
        throw AppError.badRequest('Audio file part is required', 'MISSING_AUDIO_FILE');
      }

      const buffer = await filePart.toBuffer();
      if (buffer.length === 0) {
        throw AppError.badRequest('Uploaded audio file is empty', 'EMPTY_AUDIO_FILE');
      }

      const rawLanguageField = filePart.fields['language'];
      let language: 'ta' | 'en' | undefined;
      if (
        rawLanguageField &&
        !Array.isArray(rawLanguageField) &&
        rawLanguageField.type === 'field' &&
        (rawLanguageField.value === 'ta' || rawLanguageField.value === 'en')
      ) {
        language = rawLanguageField.value;
      }

      const result = await billingService.parseVoiceToInvoice(tenantId, {
        mode: 'audio',
        buffer,
        filename: filePart.filename,
        mimeType: filePart.mimetype,
        language
      });

      return sendSuccess(reply, result, 200);
    }

    const parsedBody = voiceParseBodySchema.safeParse(request.body);
    if (!parsedBody.success) {
      throw AppError.badRequest(
        'Invalid voice parse payload',
        'VALIDATION_ERROR',
        parsedBody.error.flatten()
      );
    }

    const result = await billingService.parseVoiceToInvoice(tenantId, {
      mode: 'text',
      textTranscript: parsedBody.data.textTranscript,
      language: parsedBody.data.language
    });

    return sendSuccess(reply, result, 200);
  }

  async createInvoice(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const profileId = request.auth?.profileId;
    const tenantId = request.tenant?.tenantId;
    if (!profileId || !tenantId) {
      throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
    }
    const body = request.body as CreateInvoiceInput;
    const result = await billingService.createInvoice(tenantId, profileId, body);
    return sendSuccess(reply, result, 201);
  }

  async listInvoices(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const tenantId = request.tenant?.tenantId;
    if (!tenantId) {
      throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
    }
    const query = request.query as ListInvoicesQuery;
    const result = await billingService.listInvoices(tenantId, query);
    return sendSuccess(reply, result, 200);
  }

  async getInvoice(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const tenantId = request.tenant?.tenantId;
    if (!tenantId) {
      throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
    }
    const params = request.params as InvoiceIdParams;
    const result = await billingService.getInvoiceDetails(tenantId, params.invoiceId);
    return sendSuccess(reply, result, 200);
  }

  async sendInvoice(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const tenantId = request.tenant?.tenantId;
    if (!tenantId) {
      throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
    }
    const params = request.params as InvoiceIdParams;
    const result = await billingService.sendInvoice(tenantId, params.invoiceId);
    return sendSuccess(reply, result, 202);
  }

  async downloadInvoicePdf(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const tenantId = request.tenant?.tenantId;
    if (!tenantId) {
      throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
    }
    const params = request.params as InvoiceIdParams;
    const pdf = await billingService.getOrGenerateInvoicePdf(tenantId, params.invoiceId);
    return reply
      .code(200)
      .header('Content-Type', 'application/pdf')
      .header('Content-Disposition', `inline; filename="${pdf.filename}"`)
      .send(pdf.buffer);
  }
}

export const billingController = new BillingController();
