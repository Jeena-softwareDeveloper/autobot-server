import type { KnowledgeDocType } from '@prisma/client';
import { prisma } from '../../config/prisma.js';
import { enqueueKnowledgeIngest } from '../../config/queue.js';
import { extractKnowledgeContentFromFile } from '../../integrations/knowledgeExtractor.js';
import { isFtpStorageConfigured } from '../../lib/ftpStorage.js';
import { storageService } from '../storage/storage.service.js';
import { AppError } from '../../utils/appError.js';
import {
  buildCursorPage,
  normalizeCursorPagination
} from '../../utils/cursorPagination.js';
import { jeenuRepository } from '../jeenu/jeenu.repository.js';
import {
  extractAndStoreSkillsFromKnowledge,
  type FormattedTenantSkill
} from '../jeenu/skillGenerator.service.js';
import { knowledgeRepository } from './knowledge.repository.js';
import type {
  CreateKnowledgeDocumentInput,
  ListKnowledgeDocumentsQuery
} from './knowledge.validation.js';

export class KnowledgeService {
  private async ingestAndExtractSkills(
    tenantId: string,
    document: { id: string; title: string; docType: KnowledgeDocType },
    rawContent: string
  ): Promise<FormattedTenantSkill[]> {
    const tenant = await prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { businessName: true, businessCategory: true }
    });

    return extractAndStoreSkillsFromKnowledge({
      tenantId,
      documentId: document.id,
      documentTitle: document.title,
      docType: document.docType,
      rawContent,
      businessName: tenant?.businessName ?? 'Business',
      businessCategory: tenant?.businessCategory ?? 'General'
    });
  }

  async createDocument(
    tenantId: string,
    uploadedByProfileId: string,
    input: CreateKnowledgeDocumentInput
  ) {
    let resolvedSkillId: string | null = null;

    if (input.skillId) {
      const skill = await jeenuRepository.findTenantSkillById(tenantId, input.skillId);
      if (!skill) {
        throw AppError.forbidden(
          'Skill does not belong to the active workspace',
          'SKILL_TENANT_MISMATCH'
        );
      }
      resolvedSkillId = skill.id;
    } else if (input.skillKey) {
      const skill = await jeenuRepository.upsertTenantSkill(tenantId, input.skillKey, {});
      resolvedSkillId = skill.id;
    }

    const document = await knowledgeRepository.createDocument(
      tenantId,
      uploadedByProfileId,
      {
        ...input,
        resolvedSkillId
      }
    );

    const [jobId, extractedSkills] = await Promise.all([
      enqueueKnowledgeIngest({
        tenantId,
        documentId: document.id
      }),
      this.ingestAndExtractSkills(tenantId, document, input.rawContent)
    ]);

    return {
      document: {
        id: document.id,
        tenantId: document.tenantId,
        skillId: document.skillId,
        title: document.title,
        fileName: document.fileName,
        mimeType: document.mimeType,
        docType: document.docType,
        status: document.status,
        createdAt: document.createdAt,
        updatedAt: document.updatedAt
      },
      jobId,
      extractedSkills
    };
  }

  async uploadFileDocument(
    tenantId: string,
    uploadedByProfileId: string,
    file: {
      buffer: Buffer;
      fileName: string;
      mimeType: string;
      title?: string;
      docType: KnowledgeDocType;
    }
  ) {
    const tenant = await prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { businessName: true, businessCategory: true }
    });

    // Photos are read once and discarded; only documents keep their original in tenant storage.
    const storedFile =
      !file.mimeType.toLowerCase().startsWith('image/') && (await isFtpStorageConfigured())
        ? await storageService.saveFile(tenantId, {
          buffer: file.buffer,
          fileName: file.fileName,
          mimeType: file.mimeType,
          source: 'KNOWLEDGE'
        })
        : null;

    let extracted: Awaited<ReturnType<typeof extractKnowledgeContentFromFile>>;
    try {
      extracted = await extractKnowledgeContentFromFile({
        buffer: file.buffer,
        fileName: file.fileName,
        mimeType: file.mimeType,
        titleHint: file.title,
        businessName: tenant?.businessName
      });
    } catch (error) {
      if (storedFile) {
        await storageService.deleteFiles(tenantId, { fileId: storedFile.id }).catch(() => undefined);
      }
      throw error;
    }

    const cleanFileBase = file.fileName.replace(/\.[^.]+$/, '').trim();
    const resolvedTitle = (file.title?.trim() || cleanFileBase || 'Uploaded File').slice(0, 190);
    const boundedContent = extracted.rawContent.slice(0, 450000);

    const document = await knowledgeRepository.createDocument(
      tenantId,
      uploadedByProfileId,
      {
        title: resolvedTitle,
        docType: file.docType,
        rawContent: boundedContent,
        fileName: file.fileName.slice(0, 250),
        mimeType: file.mimeType.slice(0, 115),
        resolvedSkillId: null
      }
    );
    if (storedFile) {
      await storageService.linkKnowledgeDocument(tenantId, storedFile.id, document.id);
    }

    const [jobId, extractedSkills] = await Promise.all([
      enqueueKnowledgeIngest({
        tenantId,
        documentId: document.id
      }),
      extractAndStoreSkillsFromKnowledge({
        tenantId,
        documentId: document.id,
        documentTitle: resolvedTitle,
        docType: file.docType,
        rawContent: boundedContent,
        businessName: tenant?.businessName ?? 'Business',
        businessCategory: tenant?.businessCategory ?? 'General'
      })
    ]);

    return {
      document: {
        id: document.id,
        tenantId: document.tenantId,
        skillId: document.skillId,
        title: document.title,
        fileName: document.fileName,
        mimeType: document.mimeType,
        docType: document.docType,
        status: document.status,
        createdAt: document.createdAt,
        updatedAt: document.updatedAt
      },
      jobId,
      detectedKind: extracted.detectedKind,
      extractedTextPreview: boundedContent.slice(0, 320),
      extractedSkills
    };
  }

  async listDocuments(tenantId: string, query: ListKnowledgeDocumentsQuery) {
    const pagination = normalizeCursorPagination(query.cursor, query.limit);
    const rows = await knowledgeRepository.listDocumentsCursor(tenantId, {
      cursor: pagination.cursor,
      limit: pagination.limit,
      status: query.status,
      docType: query.docType,
      skillId: query.skillId
    });
    return buildCursorPage(rows, pagination.limit);
  }

  async deleteDocument(tenantId: string, documentId: string): Promise<{ deleted: true }> {
    const deletedCount = await knowledgeRepository.deleteDocumentScoped(tenantId, documentId);
    if (deletedCount === 0) {
      throw AppError.notFound('Knowledge document not found', 'DOCUMENT_NOT_FOUND');
    }
    await storageService
      .deleteFiles(tenantId, { knowledgeDocumentId: documentId })
      .catch(() => undefined);
    return { deleted: true };
  }
}

export const knowledgeService = new KnowledgeService();
