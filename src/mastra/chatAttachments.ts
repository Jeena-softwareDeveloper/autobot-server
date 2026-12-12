import { PDFParse } from 'pdf-parse';
import { AppError } from '../lib/errors';

export interface ChatAttachmentInput {
  url?: string;
  data?: string;
  mimeType: string;
  name?: string;
}

export type MultimodalPart =
  | { type: 'text'; text: string }
  | { type: 'image'; image: string | Uint8Array; mimeType?: string }
  | { type: 'file'; data: string | Uint8Array | URL; mimeType: string; filename?: string };

const MAX_ATTACHMENTS = 4;
/** Decoded binary size cap per attachment (~6 MB). */
const MAX_ATTACHMENT_BYTES = 6 * 1024 * 1024;
/** Cap extracted PDF text so token usage stays reasonable but resumes stay useful. */
const MAX_PDF_TEXT_CHARS = 48_000;
/** Below this, treat PDF as scanned / empty and fall back to Gemini vision. */
const MIN_PDF_TEXT_CHARS = 40;

export const ALLOWED_IMAGE_PREFIX = 'image/';
export const ALLOWED_PDF = 'application/pdf';

export function stripDataUrlPrefix(value: string): string {
  const match = /^data:[^;]+;base64,(.+)$/i.exec(value.trim());
  return match?.[1] ?? value.trim();
}

export function decodeBase64(data: string): Uint8Array {
  return Uint8Array.from(Buffer.from(stripDataUrlPrefix(data), 'base64'));
}

export function estimateBase64Bytes(data: string): number {
  const raw = stripDataUrlPrefix(data);
  const padding = raw.endsWith('==') ? 2 : raw.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((raw.length * 3) / 4) - padding);
}

/** Android DocumentPicker often sends application/octet-stream for PDFs — infer from name. */
export function normalizeChatMimeType(raw: string, name?: string): string {
  let mime = (raw || '').trim().toLowerCase();
  if (mime === 'image/jpg') mime = 'image/jpeg';

  const lowerName = (name ?? '').trim().toLowerCase();
  const needsInfer = !mime || mime === 'application/octet-stream' || mime === 'binary/octet-stream';
  if (needsInfer) {
    if (lowerName.endsWith('.pdf')) return ALLOWED_PDF;
    if (lowerName.endsWith('.png')) return 'image/png';
    if (lowerName.endsWith('.jpg') || lowerName.endsWith('.jpeg')) return 'image/jpeg';
    if (lowerName.endsWith('.webp')) return 'image/webp';
    if (lowerName.endsWith('.gif')) return 'image/gif';
    if (lowerName.endsWith('.heic') || lowerName.endsWith('.heif')) return 'image/heic';
  }
  return mime;
}

export function parseChatAttachments(raw: unknown): ChatAttachmentInput[] {
  if (!Array.isArray(raw)) {
    return [];
  }

  const parsed: ChatAttachmentInput[] = [];
  for (const item of raw.slice(0, MAX_ATTACHMENTS)) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const row = item as Record<string, unknown>;
    const name =
      (typeof row['name'] === 'string' ? row['name'].trim() : '') ||
      (typeof row['filename'] === 'string' ? row['filename'].trim() : '') ||
      undefined;
    const rawMime =
      (typeof row['mimeType'] === 'string' ? row['mimeType'] : '') ||
      (typeof row['mediaType'] === 'string' ? row['mediaType'] : '') ||
      '';
    const mimeType = normalizeChatMimeType(rawMime, name);
    if (!mimeType) {
      continue;
    }
    const isImage = mimeType.startsWith(ALLOWED_IMAGE_PREFIX);
    const isPdf = mimeType === ALLOWED_PDF;
    if (!isImage && !isPdf) {
      continue;
    }

    const url = typeof row['url'] === 'string' ? row['url'].trim() : '';
    const data = typeof row['data'] === 'string' ? row['data'].trim() : '';
    if (!url && !data) {
      continue;
    }
    if (data && estimateBase64Bytes(data) > MAX_ATTACHMENT_BYTES) {
      throw AppError.badRequest(
        `Attachment "${name || 'file'}" is too large. Keep each file under 6 MB.`,
        'ATTACHMENT_TOO_LARGE'
      );
    }

    parsed.push({
      mimeType,
      ...(url ? { url } : {}),
      ...(data ? { data } : {}),
      ...(name ? { name } : {})
    });
  }
  return parsed;
}

export function logChatAttachments(attachments: ChatAttachmentInput[]): void {
  if (attachments.length === 0) return;
  const names = attachments.map((item, index) => item.name?.trim() || `file-${index + 1}`).join(',');
  const bytes = attachments.reduce((sum, item) => sum + (item.data ? estimateBase64Bytes(item.data) : 0), 0);
  console.log(`[chat-attachment] received=${attachments.length} names=${names} bytes=${bytes}`);
}

export function attachmentSummary(attachments: ChatAttachmentInput[]): string {
  if (attachments.length === 0) {
    return '';
  }
  const labels = attachments.map((item, index) => item.name?.trim() || `file-${index + 1}`);
  return `[Attached: ${labels.join(', ')}]`;
}

async function loadAttachmentBytes(attachment: ChatAttachmentInput): Promise<Uint8Array | null> {
  if (attachment.data) {
    // Copy — PDFParse may transfer ownership of TypedArrays to a worker.
    return new Uint8Array(decodeBase64(attachment.data));
  }
  if (attachment.url) {
    const res = await fetch(attachment.url);
    if (!res.ok) {
      throw new Error(`Failed to fetch attachment URL (${res.status})`);
    }
    return new Uint8Array(await res.arrayBuffer());
  }
  return null;
}

/** Extract readable text from a PDF; empty string means scanned/unreadable. */
export async function extractPdfText(attachment: ChatAttachmentInput): Promise<string> {
  const bytes = await loadAttachmentBytes(attachment);
  if (!bytes || bytes.byteLength === 0) {
    return '';
  }

  const parser = new PDFParse({ data: bytes });
  try {
    const result = await parser.getText();
    return (result.text || '')
      .replace(/\u0000/g, '')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  } finally {
    await parser.destroy().catch(() => undefined);
  }
}

export interface AttachmentEnrichment {
  /** User message with extracted document text prepended. */
  enrichedMessage: string;
  /** Attachments that still need Gemini multimodal (images / scanned PDFs). */
  visionAttachments: ChatAttachmentInput[];
  /** Extracted document blocks retained for Postgres / follow-up memory. */
  documentBlocks: string[];
  needsVision: boolean;
}

/**
 * Extract PDF text so Gemini (and later DeepSeek/memory) see content.
 * Route scanned/empty PDFs and images to Gemini multimodal parts.
 */
export async function enrichChatAttachments(
  message: string,
  attachments: ChatAttachmentInput[]
): Promise<AttachmentEnrichment> {
  const documentBlocks: string[] = [];
  const visionAttachments: ChatAttachmentInput[] = [];

  for (const attachment of attachments) {
    const label = attachment.name?.trim() || 'document';
    if (attachment.mimeType === ALLOWED_PDF) {
      try {
        const text = await extractPdfText(attachment);
        const capped = text.slice(0, MAX_PDF_TEXT_CHARS);
        if (capped.length >= MIN_PDF_TEXT_CHARS) {
          documentBlocks.push(`[Attached PDF: ${label}]\n${capped}`);
          console.log(
            `[chat-attachment] pdf-text name=${label} chars=${capped.length}${text.length > capped.length ? '+truncated' : ''}`
          );
          continue;
        }
        console.log(`[chat-attachment] pdf-empty-text name=${label} → vision`);
      } catch (error) {
        console.warn(`[chat-attachment] pdf-extract-failed name=${label}:`, error);
      }
      visionAttachments.push(attachment);
      continue;
    }

    if (attachment.mimeType.startsWith(ALLOWED_IMAGE_PREFIX)) {
      visionAttachments.push(attachment);
    }
  }

  const enrichedMessage = [...documentBlocks, message.trim()].filter(Boolean).join('\n\n');

  return {
    enrichedMessage,
    visionAttachments,
    documentBlocks,
    needsVision: visionAttachments.length > 0
  };
}

export function buildMultimodalParts(message: string, attachments: ChatAttachmentInput[]): MultimodalPart[] {
  const parts: MultimodalPart[] = [
    {
      type: 'text',
      text:
        message.trim() ||
        'Please review the attached file(s). Extract useful business details (prices, products, invoice totals, contact info, resume facts) and help me act on them.'
    }
  ];

  for (const attachment of attachments) {
    const mimeType = attachment.mimeType;
    if (mimeType.startsWith(ALLOWED_IMAGE_PREFIX)) {
      if (attachment.url) {
        parts.push({ type: 'image', image: attachment.url, mimeType });
      } else if (attachment.data) {
        const raw = stripDataUrlPrefix(attachment.data);
        parts.push({
          type: 'image',
          image: `data:${mimeType};base64,${raw}`,
          mimeType
        });
      }
      continue;
    }

    if (mimeType === ALLOWED_PDF) {
      if (attachment.url) {
        parts.push({
          type: 'file',
          data: attachment.url,
          mimeType,
          ...(attachment.name ? { filename: attachment.name } : {})
        });
      } else if (attachment.data) {
        parts.push({
          type: 'file',
          data: decodeBase64(attachment.data),
          mimeType,
          ...(attachment.name ? { filename: attachment.name } : {})
        });
      }
    }
  }

  return parts;
}

/** Concise note so follow-up DeepSeek turns still know what Gemini saw. */
export function buildVisionMemoryNote(attachments: ChatAttachmentInput[], replyText: string): string {
  if (attachments.length === 0) {
    return '';
  }
  const labels = attachments.map((item, index) => item.name?.trim() || `file-${index + 1}`);
  const snippet = replyText
    .trim()
    .replace(/\s+/g, ' ')
    .slice(0, 900);
  if (!snippet) {
    return `[Vision reviewed: ${labels.join(', ')}]`;
  }
  return `[Vision summary for ${labels.join(', ')}]: ${snippet}`;
}

/** Text persisted into Postgres + useful for UI history / follow-ups. */
export function buildPersistedUserText(params: {
  message: string;
  attachments: ChatAttachmentInput[];
  documentBlocks: string[];
  visionNote?: string;
}): string {
  const parts = [
    attachmentSummary(params.attachments),
    ...params.documentBlocks,
    params.visionNote?.trim() || '',
    params.message.trim()
  ].filter(Boolean);
  return parts.join('\n\n').trim() || attachmentSummary(params.attachments);
}
