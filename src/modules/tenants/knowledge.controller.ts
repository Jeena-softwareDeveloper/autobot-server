import { KnowledgeDocType } from '@prisma/client';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { sendSuccess } from '../../utils/apiResponse.js';
import { AppError } from '../../utils/appError.js';
import { knowledgeService } from './knowledge.service.js';
import type {
  CreateKnowledgeDocumentInput,
  KnowledgeDocumentParams,
  ListKnowledgeDocumentsQuery
} from './knowledge.validation.js';

function readStringField(
  fields: Record<string, unknown> | undefined,
  key: string
): string | undefined {
  if (!fields) {
    return undefined;
  }
  const raw = fields[key];
  if (
    raw &&
    typeof raw === 'object' &&
    !Array.isArray(raw) &&
    'type' in raw &&
    (raw as { type?: string }).type === 'field' &&
    'value' in raw
  ) {
    const val = (raw as { value?: unknown }).value;
    return typeof val === 'string' && val.trim().length > 0 ? val.trim() : undefined;
  }
  return undefined;
}

export class KnowledgeController {
  async createDocument(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const profileId = request.auth?.profileId;
    const tenantId = request.tenant?.tenantId;
    if (!profileId || !tenantId) {
      throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
    }

    const body = request.body as CreateKnowledgeDocumentInput;
    const result = await knowledgeService.createDocument(tenantId, profileId, body);
    return sendSuccess(reply, result, 202);
  }

  async uploadFileDocument(
    request: FastifyRequest,
    reply: FastifyReply
  ): Promise<FastifyReply> {
    const profileId = request.auth?.profileId;
    const tenantId = request.tenant?.tenantId;
    if (!profileId || !tenantId) {
      throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
    }

    if (!request.isMultipart()) {
      throw AppError.badRequest(
        'Upload requires multipart/form-data with a file or photo',
        'MULTIPART_REQUIRED'
      );
    }

    const filePart = await request.file();
    if (!filePart) {
      throw AppError.badRequest('Document or photo file is required', 'MISSING_FILE');
    }

    const buffer = await filePart.toBuffer();
    if (buffer.length === 0) {
      throw AppError.badRequest('Uploaded file is empty', 'EMPTY_FILE');
    }

    const fields = filePart.fields as Record<string, unknown> | undefined;
    const rawTitle = readStringField(fields, 'title');
    const rawDocType = readStringField(fields, 'docType');
    const validDocTypes = new Set<string>(Object.values(KnowledgeDocType));
    const docType: KnowledgeDocType =
      rawDocType && validDocTypes.has(rawDocType)
        ? (rawDocType as KnowledgeDocType)
        : KnowledgeDocType.PRICE_LIST;

    const result = await knowledgeService.uploadFileDocument(tenantId, profileId, {
      buffer,
      fileName: filePart.filename || 'upload',
      mimeType: filePart.mimetype || 'application/octet-stream',
      title: rawTitle,
      docType
    });

    return sendSuccess(reply, result, 201);
  }

  async listDocuments(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const tenantId = request.tenant?.tenantId;
    if (!tenantId) {
      throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
    }

    const query = request.query as ListKnowledgeDocumentsQuery;
    const result = await knowledgeService.listDocuments(tenantId, query);
    return sendSuccess(reply, result, 200);
  }

  async deleteDocument(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const tenantId = request.tenant?.tenantId;
    if (!tenantId) {
      throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
    }

    const params = request.params as KnowledgeDocumentParams;
    const result = await knowledgeService.deleteDocument(tenantId, params.documentId);
    return sendSuccess(reply, result, 200);
  }
}

export const knowledgeController = new KnowledgeController();
