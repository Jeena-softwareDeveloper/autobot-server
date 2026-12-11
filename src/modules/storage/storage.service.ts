import { randomUUID } from 'node:crypto';
import { logger } from '../../config/logger.js';
import { pgPool } from '../../config/prisma.js';
import { ftpDownload, ftpRemove, ftpUpload } from '../../lib/ftpStorage.js';
import { AppError } from '../../utils/appError.js';
import { getPlatformConfig } from '../platform/platformSettings.js';
import { ensureWorkflowTablesOnce } from '../workflows/workflow.schema.js';

export type StoredFileSource = 'KNOWLEDGE' | 'CHAT_DOCUMENT';

export interface StoredFileRow {
  id: string;
  tenantId: string;
  source: StoredFileSource;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  remotePath: string;
  knowledgeDocumentId: string | null;
  createdAt: Date;
}

export interface StorageUsage {
  usedBytes: number;
  limitBytes: number;
  fileCount: number;
}

export async function getStorageLimitBytes(): Promise<number> {
  return (await getPlatformConfig()).storageLimitMb * 1024 * 1024;
}

function formatMb(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  return `${mb >= 10 ? Math.round(mb) : mb.toFixed(1)} MB`;
}

function storageFullError(usedBytes: number, incomingBytes: number, limitBytes: number): AppError {
  return AppError.badRequest(
    `Storage full: ${formatMb(usedBytes)} of ${formatMb(limitBytes)} used and this file needs ${formatMb(
      incomingBytes
    )}. Delete some files in Storage and upload again.`,
    'STORAGE_FULL',
    { usedBytes, limitBytes, incomingBytes }
  );
}

function safeFileName(fileName: string): string {
  const cleaned = fileName
    .normalize('NFKD')
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[._]+/, '')
    .slice(-100);
  return cleaned || 'file';
}

export const storageService = {
  async getUsage(tenantId: string): Promise<StorageUsage> {
    await ensureWorkflowTablesOnce();
    const result = await pgPool.query<{ used: string | null; count: string }>(
      `SELECT COALESCE(SUM("sizeBytes"), 0)::bigint AS used, COUNT(*)::bigint AS count
         FROM "StoredFile" WHERE "tenantId" = $1`,
      [tenantId]
    );
    const row = result.rows[0];
    return {
      usedBytes: Number(row?.used ?? 0),
      limitBytes: await getStorageLimitBytes(),
      fileCount: Number(row?.count ?? 0)
    };
  },

  async listFiles(tenantId: string): Promise<{ usage: StorageUsage; files: StoredFileRow[] }> {
    const usage = await this.getUsage(tenantId);
    const result = await pgPool.query<StoredFileRow>(
      `SELECT * FROM "StoredFile" WHERE "tenantId" = $1 ORDER BY "createdAt" DESC LIMIT 500`,
      [tenantId]
    );
    return { usage, files: result.rows };
  },

  /** Reserves quota and uploads to FTP; throws STORAGE_FULL when the tenant is over its limit. */
  async saveFile(
    tenantId: string,
    file: {
      buffer: Buffer;
      fileName: string;
      mimeType: string;
      source: StoredFileSource;
      knowledgeDocumentId?: string | null;
    }
  ): Promise<StoredFileRow> {
    await ensureWorkflowTablesOnce();
    const sizeBytes = file.buffer.length;
    const limitBytes = await getStorageLimitBytes();
    if (sizeBytes > limitBytes) {
      throw storageFullError(0, sizeBytes, limitBytes);
    }

    const id = randomUUID();
    const month = new Date().toISOString().slice(0, 7);
    const remotePath = `tenants/${tenantId}/${month}/${id}-${safeFileName(file.fileName)}`;

    const db = await pgPool.connect();
    let row: StoredFileRow;
    try {
      await db.query('BEGIN');
      await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`storage:${tenantId}`]);
      const usage = await db.query<{ used: string | null }>(
        `SELECT COALESCE(SUM("sizeBytes"), 0)::bigint AS used FROM "StoredFile" WHERE "tenantId" = $1`,
        [tenantId]
      );
      const usedBytes = Number(usage.rows[0]?.used ?? 0);
      if (usedBytes + sizeBytes > limitBytes) {
        throw storageFullError(usedBytes, sizeBytes, limitBytes);
      }
      const inserted = await db.query<StoredFileRow>(
        `INSERT INTO "StoredFile" ("id", "tenantId", "source", "fileName", "mimeType", "sizeBytes", "remotePath", "knowledgeDocumentId")
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
        [
          id,
          tenantId,
          file.source,
          file.fileName.slice(0, 250),
          file.mimeType.slice(0, 120),
          sizeBytes,
          remotePath,
          file.knowledgeDocumentId ?? null
        ]
      );
      await db.query('COMMIT');
      row = inserted.rows[0] as StoredFileRow;
    } catch (error) {
      await db.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      db.release();
    }

    try {
      await ftpUpload(remotePath, file.buffer);
    } catch (error) {
      await pgPool.query(`DELETE FROM "StoredFile" WHERE "id" = $1`, [id]).catch(() => undefined);
      throw error;
    }
    return row;
  },

  async linkKnowledgeDocument(tenantId: string, fileId: string, knowledgeDocumentId: string): Promise<void> {
    await pgPool.query(
      `UPDATE "StoredFile" SET "knowledgeDocumentId" = $3 WHERE "id" = $1 AND "tenantId" = $2`,
      [fileId, tenantId, knowledgeDocumentId]
    );
  },

  async getFile(tenantId: string, fileId: string): Promise<StoredFileRow> {
    await ensureWorkflowTablesOnce();
    const result = await pgPool.query<StoredFileRow>(
      `SELECT * FROM "StoredFile" WHERE "id" = $1 AND "tenantId" = $2`,
      [fileId, tenantId]
    );
    const row = result.rows[0];
    if (!row) {
      throw AppError.notFound('File not found. It may have been deleted to free up storage.', 'FILE_NOT_FOUND');
    }
    return row;
  },

  async readFile(tenantId: string, fileId: string): Promise<{ file: StoredFileRow; buffer: Buffer }> {
    const file = await this.getFile(tenantId, fileId);
    const buffer = await ftpDownload(file.remotePath);
    return { file, buffer };
  },

  async deleteFiles(tenantId: string, where: { fileId?: string; knowledgeDocumentId?: string } = {}): Promise<{
    deletedCount: number;
    freedBytes: number;
  }> {
    await ensureWorkflowTablesOnce();
    const conditions = ['"tenantId" = $1'];
    const params: unknown[] = [tenantId];
    if (where.fileId) {
      params.push(where.fileId);
      conditions.push(`"id" = $${params.length}`);
    }
    if (where.knowledgeDocumentId) {
      params.push(where.knowledgeDocumentId);
      conditions.push(`"knowledgeDocumentId" = $${params.length}`);
    }
    const result = await pgPool.query<StoredFileRow>(
      `DELETE FROM "StoredFile" WHERE ${conditions.join(' AND ')} RETURNING *`,
      params
    );
    const rows = result.rows;
    if (rows.length > 0) {
      // Quota is released immediately; a failed FTP delete only leaves an orphan file on disk.
      await ftpRemove(rows.map((r) => r.remotePath)).catch((err) =>
        logger.warn({ err, tenantId, count: rows.length }, 'FTP delete failed; files orphaned')
      );
    }
    return {
      deletedCount: rows.length,
      freedBytes: rows.reduce((sum, r) => sum + Number(r.sizeBytes), 0)
    };
  }
};
