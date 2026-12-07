import type { KnowledgeDocType, KnowledgeDocument, KnowledgeStatus } from '@prisma/client';
import { prisma } from '../../config/prisma.js';
import { AppError } from '../../utils/appError.js';
import type { CreateKnowledgeDocumentInput } from './knowledge.validation.js';

const EMBEDDING_DIMENSION = 1536;

export interface KnowledgeDocumentListItem {
  id: string;
  tenantId: string;
  skillId: string | null;
  title: string;
  fileName: string | null;
  mimeType: string | null;
  docType: KnowledgeDocType;
  status: KnowledgeStatus;
  createdAt: Date;
  updatedAt: Date;
  uploadedBy: {
    id: string;
    fullName: string;
  };
}

export interface SimilarKnowledgeChunk {
  id: string;
  documentId: string;
  skillId: string | null;
  content: string;
  tokenCount: number;
  similarity: number;
}

function formatPgVectorLiteral(vector: number[]): string {
  if (vector.length !== EMBEDDING_DIMENSION) {
    throw AppError.badRequest(
      `Embedding vector must contain exactly ${EMBEDDING_DIMENSION} dimensions`,
      'INVALID_VECTOR_DIMENSION'
    );
  }
  for (let i = 0; i < vector.length; i += 1) {
    const val = vector[i];
    if (typeof val !== 'number' || !Number.isFinite(val)) {
      throw AppError.badRequest('Embedding vector contains invalid numeric value', 'INVALID_VECTOR');
    }
  }
  return `[${vector.join(',')}]`;
}

export class KnowledgeRepository {
  async createDocument(
    tenantId: string,
    uploadedByProfileId: string,
    input: CreateKnowledgeDocumentInput & { resolvedSkillId?: string | null }
  ): Promise<KnowledgeDocument> {
    return prisma.knowledgeDocument.create({
      data: {
        tenantId,
        skillId: input.resolvedSkillId ?? null,
        uploadedByProfileId,
        title: input.title,
        fileName: input.fileName ?? null,
        mimeType: input.mimeType ?? null,
        docType: input.docType,
        rawContent: input.rawContent,
        status: 'PROCESSING'
      }
    });
  }

  async listDocumentsCursor(
    tenantId: string,
    options: {
      cursor?: string;
      limit: number;
      status?: KnowledgeStatus;
      docType?: KnowledgeDocType;
      skillId?: string;
    }
  ): Promise<KnowledgeDocumentListItem[]> {
    return prisma.knowledgeDocument.findMany({
      where: {
        tenantId,
        ...(options.status ? { status: options.status } : {}),
        ...(options.docType ? { docType: options.docType } : {}),
        ...(options.skillId ? { skillId: options.skillId } : {})
      },
      take: options.limit + 1,
      ...(options.cursor
        ? {
            cursor: { id: options.cursor },
            skip: 1
          }
        : {}),
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: {
        id: true,
        tenantId: true,
        skillId: true,
        title: true,
        fileName: true,
        mimeType: true,
        docType: true,
        status: true,
        createdAt: true,
        updatedAt: true,
        uploadedBy: {
          select: {
            id: true,
            fullName: true
          }
        }
      }
    });
  }

  async deleteDocumentScoped(tenantId: string, documentId: string): Promise<number> {
    const result = await prisma.knowledgeDocument.deleteMany({
      where: {
        id: documentId,
        tenantId
      }
    });
    return result.count;
  }

  async insertChunkWithVector(
    tenantId: string,
    documentId: string,
    content: string,
    vectorArray: number[],
    tokenCount: number,
    skillId: string | null = null
  ): Promise<string> {
    const vectorLiteral = formatPgVectorLiteral(vectorArray);
    const rows = await prisma.$queryRaw<Array<{ id: string }>>`
      INSERT INTO "KnowledgeChunk" ("id", "tenant_id", "document_id", "skill_id", "content", "embedding", "token_count", "created_at")
      VALUES (gen_random_uuid(), ${tenantId}::uuid, ${documentId}::uuid, ${skillId}::uuid, ${content}, ${vectorLiteral}::vector, ${tokenCount}, NOW())
      RETURNING "id"
    `;
    const inserted = rows[0];
    if (!inserted) {
      throw AppError.internal('Failed to insert knowledge chunk', 'CHUNK_INSERT_FAILED');
    }
    return inserted.id;
  }

  async searchSimilarChunks(
    tenantId: string,
    queryVectorArray: number[],
    topK = 5,
    skillId?: string | null
  ): Promise<SimilarKnowledgeChunk[]> {
    const vectorLiteral = formatPgVectorLiteral(queryVectorArray);
    const safeTopK = Math.min(Math.max(Math.trunc(topK), 1), 50);

    if (skillId) {
      return prisma.$queryRaw<SimilarKnowledgeChunk[]>`
        SELECT
          "id",
          "document_id" AS "documentId",
          "skill_id" AS "skillId",
          "content",
          "token_count" AS "tokenCount",
          1 - ("embedding" <=> ${vectorLiteral}::vector) AS "similarity"
        FROM "KnowledgeChunk"
        WHERE "tenant_id" = ${tenantId}::uuid
          AND ("skill_id" = ${skillId}::uuid OR "skill_id" IS NULL)
        ORDER BY "embedding" <=> ${vectorLiteral}::vector
        LIMIT ${safeTopK}
      `;
    }

    return prisma.$queryRaw<SimilarKnowledgeChunk[]>`
      SELECT
        "id",
        "document_id" AS "documentId",
        "skill_id" AS "skillId",
        "content",
        "token_count" AS "tokenCount",
        1 - ("embedding" <=> ${vectorLiteral}::vector) AS "similarity"
      FROM "KnowledgeChunk"
      WHERE "tenant_id" = ${tenantId}::uuid
      ORDER BY "embedding" <=> ${vectorLiteral}::vector
      LIMIT ${safeTopK}
    `;
  }
}

export const knowledgeRepository = new KnowledgeRepository();
