import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { authMiddleware } from '../../middlewares/authMiddleware.js';
import { tenantGuard } from '../../middlewares/tenantGuard.js';
import { validateRequest } from '../../middlewares/validateRequest.js';
import { sendSuccess } from '../../utils/apiResponse.js';
import { AppError } from '../../utils/appError.js';
import { storageService, type StoredFileRow } from './storage.service.js';

const fileParamsSchema = z.object({ fileId: z.string().uuid() });

function requireTenant(request: FastifyRequest): string {
  const tenantId = request.tenant?.tenantId;
  if (!tenantId) {
    throw AppError.forbidden('Tenant context required', 'TENANT_CONTEXT_REQUIRED');
  }
  return tenantId;
}

function toDto(file: StoredFileRow) {
  return {
    id: file.id,
    source: file.source,
    fileName: file.fileName,
    mimeType: file.mimeType,
    sizeBytes: Number(file.sizeBytes),
    knowledgeDocumentId: file.knowledgeDocumentId,
    createdAt: file.createdAt
  };
}

export async function storageRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', authMiddleware);
  app.addHook('preHandler', tenantGuard);

  app.get('/', async (request: FastifyRequest, reply: FastifyReply) => {
    const { usage, files } = await storageService.listFiles(requireTenant(request));
    return sendSuccess(reply, { usage, files: files.map(toDto) }, 200);
  });

  app.post('/upload', async (request: FastifyRequest, reply: FastifyReply) => {
    const tenantId = requireTenant(request);
    if (!request.isMultipart()) {
      throw AppError.badRequest('Upload requires multipart/form-data', 'MULTIPART_REQUIRED');
    }
    const part = await request.file();
    if (!part) {
      throw AppError.badRequest('File is required', 'MISSING_FILE');
    }
    if (/^(image|video|audio)\//i.test(part.mimetype ?? '')) {
      throw AppError.badRequest(
        'Only documents are stored. Send photos with the Take Photo or Gallery option instead.',
        'STORAGE_DOCUMENTS_ONLY'
      );
    }
    const buffer = await part.toBuffer();
    if (buffer.length === 0) {
      throw AppError.badRequest('Uploaded file is empty', 'EMPTY_FILE');
    }
    const file = await storageService.saveFile(tenantId, {
      buffer,
      fileName: part.filename || 'document',
      mimeType: part.mimetype || 'application/octet-stream',
      source: 'CHAT_DOCUMENT'
    });
    const usage = await storageService.getUsage(tenantId);
    return sendSuccess(reply, { file: toDto(file), usage }, 201);
  });

  app.get(
    '/files/:fileId/download',
    { preHandler: [validateRequest({ params: fileParamsSchema })] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { fileId } = request.params as z.infer<typeof fileParamsSchema>;
      const { file, buffer } = await storageService.readFile(requireTenant(request), fileId);
      const asciiName = file.fileName.replace(/[^\x20-\x7E]+/g, '_').replace(/"/g, '');
      return reply
        .header('Content-Type', file.mimeType || 'application/octet-stream')
        .header('Content-Disposition', `attachment; filename="${asciiName}"`)
        .header('X-Content-Type-Options', 'nosniff')
        .send(buffer);
    }
  );

  app.delete(
    '/files/:fileId',
    { preHandler: [validateRequest({ params: fileParamsSchema })] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const tenantId = requireTenant(request);
      const { fileId } = request.params as z.infer<typeof fileParamsSchema>;
      const result = await storageService.deleteFiles(tenantId, { fileId });
      if (result.deletedCount === 0) {
        throw AppError.notFound('File not found', 'FILE_NOT_FOUND');
      }
      return sendSuccess(reply, { ...result, usage: await storageService.getUsage(tenantId) }, 200);
    }
  );

  app.post('/clear', async (request: FastifyRequest, reply: FastifyReply) => {
    const tenantId = requireTenant(request);
    const result = await storageService.deleteFiles(tenantId);
    return sendSuccess(reply, { ...result, usage: await storageService.getUsage(tenantId) }, 200);
  });
}
