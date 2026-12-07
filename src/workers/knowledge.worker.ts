import type PgBoss from 'pg-boss';
import { env } from '../config/env.js';
import { logger } from '../config/logger.js';
import { prisma } from '../config/prisma.js';
import type { KnowledgeIngestJob } from '../config/queue.js';
import { chunkText, createEmbeddings } from '../integrations/embeddingClient.js';
import { knowledgeRepository } from '../modules/tenants/knowledge.repository.js';

const EMBEDDING_BATCH_SIZE = 50;

function estimateTokenCount(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

export async function processKnowledgeIngestJobs(
  jobs: PgBoss.Job<KnowledgeIngestJob>[]
): Promise<void> {
  for (const job of jobs) {
    const { tenantId, documentId } = job.data;

    const document = await prisma.knowledgeDocument.findFirst({
      where: {
        id: documentId,
        tenantId
      }
    });

    if (!document) {
      logger.warn({ jobId: job.id, tenantId, documentId }, 'Knowledge document missing for ingest');
      continue;
    }

    try {
      const chunks = chunkText(document.rawContent);
      if (chunks.length === 0) {
        await prisma.knowledgeDocument.updateMany({
          where: { id: documentId, tenantId },
          data: { status: 'FAILED' }
        });
        continue;
      }

      if (!env.EMBEDDING_API_KEY || env.EMBEDDING_API_KEY.startsWith('test_')) {
        await prisma.knowledgeDocument.updateMany({
          where: { id: documentId, tenantId },
          data: { status: 'READY' }
        });
        logger.info(
          { jobId: job.id, tenantId, documentId },
          'Knowledge document marked READY (embeddings skipped in placeholder key mode)'
        );
        continue;
      }

      const vectors: number[][] = [];
      for (let i = 0; i < chunks.length; i += EMBEDDING_BATCH_SIZE) {
        const batch = chunks.slice(i, i + EMBEDDING_BATCH_SIZE);
        const batchVectors = await createEmbeddings(batch);
        vectors.push(...batchVectors);
      }

      await prisma.knowledgeChunk.deleteMany({
        where: {
          tenantId,
          documentId
        }
      });

      for (let i = 0; i < chunks.length; i += 1) {
        const content = chunks[i];
        const vector = vectors[i];
        if (!content || !vector) {
          throw new Error('Chunk and vector index mismatch during knowledge ingest');
        }
        await knowledgeRepository.insertChunkWithVector(
          tenantId,
          documentId,
          content,
          vector,
          estimateTokenCount(content),
          document.skillId
        );
      }

      await prisma.knowledgeDocument.updateMany({
        where: {
          id: documentId,
          tenantId
        },
        data: { status: 'READY' }
      });

      logger.info(
        { jobId: job.id, tenantId, documentId, chunkCount: chunks.length },
        'Knowledge document ingested'
      );
    } catch (error) {
      await prisma.knowledgeDocument.updateMany({
        where: {
          id: documentId,
          tenantId
        },
        data: { status: 'FAILED' }
      });
      logger.error(
        { err: error, jobId: job.id, tenantId, documentId },
        'Knowledge document ingest failed'
      );
      throw error;
    }
  }
}
