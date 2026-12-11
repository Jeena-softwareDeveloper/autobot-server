import path from 'node:path';
import mammoth from 'mammoth';
import { PDFParse } from 'pdf-parse';
import { createWorker } from 'tesseract.js';
import * as XLSX from 'xlsx';
import { logger } from '../config/logger.js';
import { isGeminiConfigured, transcribeFileWithGemini } from '../lib/gemini.js';
import { AppError } from '../utils/appError.js';

export interface ExtractKnowledgeFileInput {
  buffer: Buffer;
  fileName: string;
  mimeType: string;
  titleHint?: string;
  businessName?: string;
}

export interface ExtractedKnowledgeFileResult {
  rawContent: string;
  detectedKind: 'image' | 'pdf' | 'spreadsheet' | 'docx' | 'text';
}

const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp', '.heic']);
const SPREADSHEET_EXTS = new Set(['.xlsx', '.xls', '.csv', '.tsv', '.ods']);
const PDF_EXTS = new Set(['.pdf']);
const DOCX_EXTS = new Set(['.docx']);
const TEXT_EXTS = new Set(['.txt', '.md', '.markdown', '.json', '.xml', '.html', '.htm', '.log']);

function getLowerExtension(fileName: string): string {
  const idx = fileName.lastIndexOf('.');
  if (idx < 0) {
    return '';
  }
  return fileName.slice(idx).toLowerCase();
}

function normalizeExtractedText(raw: string): string {
  return raw
    .replace(/\u0000/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

async function extractTextWithTesseract(buffer: Buffer): Promise<string | null> {
  const cachePath = path.resolve(process.cwd(), '.tesseract-cache');
  const worker = await createWorker('eng', 1, {
    cachePath
  });
  try {
    const result = await worker.recognize(buffer);
    const cleaned = normalizeExtractedText(result.data.text ?? '');
    return cleaned.length >= 4 ? cleaned : null;
  } finally {
    await worker.terminate().catch(() => undefined);
  }
}

async function transcribeWithGeminiSafe(
  buffer: Buffer,
  mimeType: string,
  fileName: string
): Promise<string | null> {
  if (!(await isGeminiConfigured())) {
    return null;
  }
  try {
    const text = await transcribeFileWithGemini({ buffer, mimeType });
    return text ? normalizeExtractedText(text) : null;
  } catch (error) {
    logger.warn({ err: error, fileName }, 'Gemini transcription failed');
    return null;
  }
}

async function extractTextFromImage(input: ExtractKnowledgeFileInput): Promise<string> {
  const mimeType = input.mimeType.toLowerCase().startsWith('image/') ? input.mimeType : 'image/jpeg';
  const geminiText = await transcribeWithGeminiSafe(input.buffer, mimeType, input.fileName);
  if (geminiText && geminiText.length >= 4) {
    return geminiText;
  }
  try {
    const ocrText = await extractTextWithTesseract(input.buffer);
    if (ocrText) {
      return ocrText;
    }
  } catch (error) {
    logger.warn(
      { err: error, fileName: input.fileName },
      'Local Tesseract OCR extraction failed'
    );
  }

  throw AppError.badRequest(
    'Could not detect readable text in this photo. Please try a clearer, well-lit photo or upload a PDF/Excel/Text file.',
    'IMAGE_READ_FAILED'
  );
}

async function extractTextFromPdf(buffer: Buffer, fileName: string): Promise<string> {
  const parser = new PDFParse({ data: buffer });
  try {
    const result = await parser.getText();
    const cleaned = normalizeExtractedText(result.text ?? '');
    if (cleaned.length < 10) {
      const scannedText = await transcribeWithGeminiSafe(buffer, 'application/pdf', fileName);
      if (scannedText && scannedText.length >= 10) {
        return scannedText;
      }
      throw AppError.badRequest(
        'This PDF appears to be a scanned image without selectable text. Please take a photo or upload screenshots of the pages so AI can read it.',
        'PDF_EMPTY_TEXT'
      );
    }
    return cleaned;
  } finally {
    await parser.destroy().catch(() => undefined);
  }
}

function extractTextFromSpreadsheet(buffer: Buffer): string {
  const workbook = XLSX.read(buffer, { type: 'buffer' });
  const parts: string[] = [];

  for (const sheetName of workbook.SheetNames) {
    const sheet = workbook.Sheets[sheetName];
    if (!sheet) {
      continue;
    }
    const csv = XLSX.utils.sheet_to_csv(sheet, { blankrows: false }).trim();
    if (csv) {
      parts.push(`Sheet: ${sheetName}\n${csv}`);
    }
  }

  const combined = normalizeExtractedText(parts.join('\n\n'));
  if (combined.length < 5) {
    throw AppError.badRequest(
      'Uploaded spreadsheet does not contain readable rows.',
      'SPREADSHEET_EMPTY'
    );
  }
  return combined;
}

async function extractTextFromDocx(buffer: Buffer): Promise<string> {
  const result = await mammoth.extractRawText({ buffer });
  const cleaned = normalizeExtractedText(result.value ?? '');
  if (cleaned.length < 5) {
    throw AppError.badRequest(
      'Uploaded Word document does not contain readable text.',
      'DOCX_EMPTY'
    );
  }
  return cleaned;
}

function isLikelyPlainText(buffer: Buffer): boolean {
  const sample = buffer.subarray(0, Math.min(buffer.length, 4096));
  if (sample.length === 0) {
    return false;
  }
  let printable = 0;
  for (let i = 0; i < sample.length; i += 1) {
    const byte = sample[i] ?? 0;
    if (byte === 9 || byte === 10 || byte === 13 || (byte >= 32 && byte <= 126) || byte >= 128) {
      printable += 1;
    }
  }
  return printable / sample.length > 0.85;
}

export async function extractKnowledgeContentFromFile(
  input: ExtractKnowledgeFileInput
): Promise<ExtractedKnowledgeFileResult> {
  const ext = getLowerExtension(input.fileName);
  const mime = input.mimeType.toLowerCase();

  if (mime.startsWith('image/') || IMAGE_EXTS.has(ext)) {
    const rawContent = await extractTextFromImage(input);
    return { rawContent, detectedKind: 'image' };
  }

  if (mime === 'application/pdf' || PDF_EXTS.has(ext)) {
    const rawContent = await extractTextFromPdf(input.buffer, input.fileName);
    return { rawContent, detectedKind: 'pdf' };
  }

  if (
    SPREADSHEET_EXTS.has(ext) ||
    mime.includes('spreadsheet') ||
    mime.includes('excel') ||
    mime === 'text/csv'
  ) {
    const rawContent = extractTextFromSpreadsheet(input.buffer);
    return { rawContent, detectedKind: 'spreadsheet' };
  }

  if (
    DOCX_EXTS.has(ext) ||
    mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  ) {
    const rawContent = await extractTextFromDocx(input.buffer);
    return { rawContent, detectedKind: 'docx' };
  }

  if (
    mime.startsWith('text/') ||
    TEXT_EXTS.has(ext) ||
    isLikelyPlainText(input.buffer)
  ) {
    const rawContent = normalizeExtractedText(input.buffer.toString('utf8'));
    if (rawContent.length < 10) {
      throw AppError.badRequest(
        'Uploaded file has too little readable text (minimum 10 characters).',
        'FILE_TOO_SHORT'
      );
    }
    return { rawContent, detectedKind: 'text' };
  }

  throw AppError.badRequest(
    'Unsupported file format. Please upload a Photo (JPG/PNG), PDF, Excel/CSV, Word (.docx), or Text document.',
    'UNSUPPORTED_FILE_TYPE'
  );
}
