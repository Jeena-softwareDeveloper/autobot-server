import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import { AppError } from '../../utils/appError.js';

const UPLOAD_ROOT_DIR = path.join(os.tmpdir(), 'jeenora-uploaded-files');
const FILE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_FILE_BYTES = 50 * 1024 * 1024;

export interface UploadedTenantFileResult {
  fileId: string;
  url: string;
  mimeType: string;
  fileName: string;
  extension: string;
  mediaType: 'IMAGE' | 'VIDEO' | 'DOCUMENT';
  sizeBytes: number;
}

interface StoredFileManifest extends UploadedTenantFileResult {
  tenantId: string;
  createdAt: string;
  expiresAtMs: number;
}

function sanitizeFileId(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, '');
}

function detectExtension(filename: string, mimeType: string): string {
  const extFromName = path.extname(filename).replace(/^\./, '').toLowerCase();
  if (extFromName) {
    return extFromName;
  }
  const map: Record<string, string> = {
    'image/jpeg': 'jpg',
    'image/png': 'png',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'video/mp4': 'mp4',
    'video/quicktime': 'mov',
    'application/pdf': 'pdf',
    'text/csv': 'csv',
    'text/plain': 'txt'
  };
  return map[mimeType.toLowerCase()] ?? 'bin';
}

function classifyMediaType(mimeType: string): 'IMAGE' | 'VIDEO' | 'DOCUMENT' {
  const lower = mimeType.toLowerCase();
  if (lower.startsWith('image/')) {
    return 'IMAGE';
  }
  if (lower.startsWith('video/')) {
    return 'VIDEO';
  }
  return 'DOCUMENT';
}

function signFileToken(fileId: string, expMs: number): string {
  return crypto
    .createHmac('sha256', env.ENCRYPTION_KEY_HEX)
    .update(`${fileId}:${expMs}`)
    .digest('hex')
    .slice(0, 32);
}

export function buildSignedFileUrl(fileId: string, expMs: number): string {
  const base = env.SERVER_PUBLIC_BASE_URL.replace(/\/+$/, '');
  const sig = signFileToken(fileId, expMs);
  return `${base}/api/v1/tenants/files/${encodeURIComponent(fileId)}?exp=${expMs}&sig=${sig}`;
}

export class TenantFilesService {
  private lastCleanupAtMs = 0;

  async saveUploadedFile(
    tenantId: string,
    params: {
      buffer: Buffer;
      filename: string;
      mimeType: string;
    }
  ): Promise<UploadedTenantFileResult> {
    if (params.buffer.length === 0) {
      throw AppError.badRequest('Uploaded file cannot be empty', 'EMPTY_FILE');
    }

    const mimeType = params.mimeType?.trim() || 'application/octet-stream';
    const mediaType = classifyMediaType(mimeType);
    if (mediaType === 'IMAGE' && params.buffer.length > MAX_IMAGE_BYTES) {
      throw AppError.badRequest('Images must be 10 MB or smaller', 'FILE_TOO_LARGE');
    }
    if (params.buffer.length > MAX_FILE_BYTES) {
      throw AppError.badRequest('Files must be 50 MB or smaller', 'FILE_TOO_LARGE');
    }

    fs.mkdirSync(UPLOAD_ROOT_DIR, { recursive: true });
    const fileId = crypto.randomUUID();
    const safeName = (params.filename || `upload.${detectExtension('', mimeType)}`)
      .replace(/[^a-zA-Z0-9._-]/g, '_')
      .slice(0, 120);
    const extension = detectExtension(safeName, mimeType);
    const expiresAtMs = Date.now() + FILE_TTL_MS;
    const url = buildSignedFileUrl(fileId, expiresAtMs);

    const manifest: StoredFileManifest = {
      fileId,
      tenantId,
      url,
      mimeType,
      fileName: safeName,
      extension,
      mediaType,
      sizeBytes: params.buffer.length,
      createdAt: new Date().toISOString(),
      expiresAtMs
    };

    fs.writeFileSync(path.join(UPLOAD_ROOT_DIR, `${fileId}.bin`), params.buffer);
    fs.writeFileSync(
      path.join(UPLOAD_ROOT_DIR, `${fileId}.json`),
      JSON.stringify(manifest),
      'utf8'
    );

    if (Date.now() - this.lastCleanupAtMs > 60 * 60 * 1000) {
      this.cleanupExpiredFiles();
    }

    return {
      fileId,
      url,
      mimeType,
      fileName: safeName,
      extension,
      mediaType,
      sizeBytes: params.buffer.length
    };
  }

  readUploadedFile(
    rawFileId: string,
    expectedTenantId?: string
  ): {
    manifest: StoredFileManifest;
    buffer: Buffer;
  } | null {
    const fileId = sanitizeFileId(rawFileId);
    if (!fileId) {
      return null;
    }
    try {
      const manifestPath = path.join(UPLOAD_ROOT_DIR, `${fileId}.json`);
      const binPath = path.join(UPLOAD_ROOT_DIR, `${fileId}.bin`);
      if (!fs.existsSync(manifestPath) || !fs.existsSync(binPath)) {
        return null;
      }
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as StoredFileManifest;
      if (manifest.expiresAtMs < Date.now()) {
        this.deleteFileSilently(fileId);
        return null;
      }
      if (expectedTenantId && manifest.tenantId !== expectedTenantId) {
        return null;
      }
      return {
        manifest,
        buffer: fs.readFileSync(binPath)
      };
    } catch {
      return null;
    }
  }

  verifySignedFileAccess(fileId: string, expRaw?: string, sigRaw?: string): boolean {
    const cleanId = sanitizeFileId(fileId);
    const expMs = Number(expRaw);
    if (!cleanId || !sigRaw || !Number.isFinite(expMs) || expMs < Date.now()) {
      return false;
    }
    const expectedSig = signFileToken(cleanId, expMs);
    const a = Buffer.from(expectedSig, 'utf8');
    const b = Buffer.from(sigRaw.trim(), 'utf8');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  extractFileIdFromValue(value: unknown): string | null {
    if (typeof value === 'string') {
      const trimmed = value.trim();
      const prefixMatch = /^(?:IMAGE|VIDEO|DOCUMENT|FILE):([a-f0-9-]{36})$/i.exec(trimmed);
      if (prefixMatch?.[1]) {
        return prefixMatch[1];
      }
      const urlMatch = /\/tenants\/files\/([a-f0-9-]{36})\b/i.exec(trimmed);
      if (urlMatch?.[1]) {
        return urlMatch[1];
      }
      if (/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(trimmed)) {
        return trimmed;
      }
      return null;
    }
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const rec = value as Record<string, unknown>;
      if (typeof rec['fileId'] === 'string') {
        return this.extractFileIdFromValue(rec['fileId']);
      }
      if (typeof rec['url'] === 'string') {
        return this.extractFileIdFromValue(rec['url']);
      }
    }
    return null;
  }

  private deleteFileSilently(fileId: string): void {
    for (const ext of ['.bin', '.json']) {
      try {
        const target = path.join(UPLOAD_ROOT_DIR, `${fileId}${ext}`);
        if (fs.existsSync(target)) {
          fs.unlinkSync(target);
        }
      } catch {
        // Ignore deletion race
      }
    }
  }

  cleanupExpiredFiles(): number {
    this.lastCleanupAtMs = Date.now();
    if (!fs.existsSync(UPLOAD_ROOT_DIR)) {
      return 0;
    }
    let removed = 0;
    try {
      const entries = fs.readdirSync(UPLOAD_ROOT_DIR);
      for (const file of entries) {
        if (!file.endsWith('.json')) {
          continue;
        }
        const fileId = file.replace(/\.json$/, '');
        try {
          const manifest = JSON.parse(
            fs.readFileSync(path.join(UPLOAD_ROOT_DIR, file), 'utf8')
          ) as Partial<StoredFileManifest>;
          if (!manifest.expiresAtMs || manifest.expiresAtMs < Date.now()) {
            this.deleteFileSilently(fileId);
            removed += 1;
          }
        } catch {
          this.deleteFileSilently(fileId);
          removed += 1;
        }
      }
    } catch (err) {
      logger.warn({ err }, 'Universal file cleanup sweep failed');
    }
    return removed;
  }
}

export const tenantFilesService = new TenantFilesService();
