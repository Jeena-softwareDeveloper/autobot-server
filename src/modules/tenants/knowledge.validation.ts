import { KnowledgeDocType, KnowledgeStatus } from '@prisma/client';
import { z } from 'zod';

export const createKnowledgeDocumentBodySchema = z.object({
  title: z.string().trim().min(2).max(200),
  docType: z.nativeEnum(KnowledgeDocType),
  rawContent: z.string().trim().min(10).max(500000),
  skillId: z.string().uuid().optional(),
  skillKey: z.string().trim().min(2).max(64).optional(),
  fileName: z.string().trim().min(1).max(255).optional(),
  mimeType: z.string().trim().min(1).max(120).optional()
});

export const listKnowledgeDocumentsQuerySchema = z.object({
  cursor: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  status: z.nativeEnum(KnowledgeStatus).optional(),
  docType: z.nativeEnum(KnowledgeDocType).optional(),
  skillId: z.string().uuid().optional()
});

export const knowledgeDocumentParamsSchema = z.object({
  documentId: z.string().uuid()
});

export type CreateKnowledgeDocumentInput = z.infer<typeof createKnowledgeDocumentBodySchema>;
export type ListKnowledgeDocumentsQuery = z.infer<typeof listKnowledgeDocumentsQuerySchema>;
export type KnowledgeDocumentParams = z.infer<typeof knowledgeDocumentParamsSchema>;
