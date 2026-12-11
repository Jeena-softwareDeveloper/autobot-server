import { env } from '../config/env.js';
import { logger } from '../config/logger.js';
import { getPlatformConfig } from '../modules/platform/platformSettings.js';
import { AppError } from '../utils/appError.js';

// The chat agent loop gets its own ~50s budget after a read, so both must fit inside the 90s request timeout.
const GEMINI_READ_TIMEOUT_MS = 25_000;
const GEMINI_IMAGE_TIMEOUT_MS = 40_000;
/** Gemini inline requests are capped at ~20 MB including base64 overhead. */
export const GEMINI_INLINE_MAX_BYTES = 14 * 1024 * 1024;

interface GeminiPart {
  text?: string;
  inlineData?: { mimeType?: string; data?: string };
}

interface GeminiGenerateResponse {
  candidates?: Array<{ content?: { parts?: GeminiPart[] }; finishReason?: string }>;
  promptFeedback?: { blockReason?: string };
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    totalTokenCount?: number;
  };
  modelVersion?: string;
}

const DESCRIBE_PROMPT = `You are the eyes of Jeenu, an AI business assistant for small Indian businesses.
Another model (which cannot see this file) will answer the user using only your description, so be complete and exact.

Describe the file for that purpose:
- Say what kind of file it is (bill/invoice, receipt, price list, menu, product photo, screenshot, handwritten note, ID/document, chart, report, contract, etc.).
- Transcribe ALL readable text faithfully, keeping numbers, amounts (₹), dates, names, phone numbers, GSTIN, item names, quantities and totals exactly as written. Use a simple list or table layout for line items.
- For screenshots of apps/websites, describe the screen and any errors or key information shown.
- For photos without text, describe the visible content that matters for a business (products, condition, branding, setting).
- Mention anything unclear or unreadable instead of guessing.
Do not give advice or answer the question yourself; only report what the file contains, focusing on what helps answer the user's question.`;

const TRANSCRIBE_PROMPT = `Transcribe all readable text in this file exactly as written, preserving item names, prices (₹), quantities, units, dates and section headings.
Lay out tables and price lists as one line per row with values separated by " | ".
Output only the transcription with no commentary. If nothing is readable, output exactly: NO_READABLE_TEXT`;

// Provider error text is kept off the user-facing error and exposed only to the admin connection test.
const upstreamMessages = new WeakMap<Error, string>();

export async function isGeminiConfigured(): Promise<boolean> {
  return Boolean((await getPlatformConfig()).geminiApiKey);
}

async function callGemini(params: {
  model: 'vision' | 'image';
  operation: string;
  tenantId?: string;
  parts: Array<Record<string, unknown>>;
  generationConfig: Record<string, unknown>;
  timeoutMs: number;
}): Promise<GeminiGenerateResponse> {
  const config = await getPlatformConfig();
  const apiKey = config.geminiApiKey;
  if (!apiKey) {
    throw AppError.badRequest(
      'Image and document reading is not set up yet. Please try again later or type the details.',
      'GEMINI_NOT_CONFIGURED'
    );
  }
  const model = params.model === 'image' ? config.geminiImageModel : config.geminiVisionModel;
  const endpoint = `${env.GEMINI_BASE_URL.replace(/\/+$/, '')}/models/${encodeURIComponent(
    model
  )}:generateContent`;

  let response: Response;
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey
      },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: params.parts }],
        generationConfig: params.generationConfig
      }),
      signal: AbortSignal.timeout(params.timeoutMs)
    });
  } catch (error) {
    logger.warn({ err: error, tenantId: params.tenantId ?? null, operation: params.operation }, 'Gemini request failed');
    throw AppError.badGateway('Gemini is not responding right now. Please try again in a moment.', 'GEMINI_UNREACHABLE');
  }

  const rawText = await response.text();
  if (!response.ok) {
    logger.warn(
      { status: response.status, body: rawText.slice(0, 300), tenantId: params.tenantId ?? null, operation: params.operation },
      'Gemini HTTP error'
    );
    const error = AppError.badGateway(
      'Gemini could not process this right now. Please try again in a moment.',
      'GEMINI_HTTP_ERROR'
    );
    let upstream = `HTTP ${response.status}`;
    try {
      const parsed = JSON.parse(rawText) as { error?: { message?: string } };
      upstream = `${upstream}: ${parsed.error?.message ?? rawText.slice(0, 200)}`;
    } catch {
      upstream = `${upstream}: ${rawText.slice(0, 200)}`;
    }
    upstreamMessages.set(error, upstream.trim());
    throw error;
  }

  let payload: GeminiGenerateResponse;
  try {
    payload = JSON.parse(rawText) as GeminiGenerateResponse;
  } catch {
    throw AppError.badGateway('Gemini returned an invalid response.', 'GEMINI_INVALID_PAYLOAD');
  }

  logger.info(
    {
      tenantId: params.tenantId ?? null,
      model: payload.modelVersion ?? params.model,
      operation: params.operation,
      promptTokens: payload.usageMetadata?.promptTokenCount ?? 0,
      completionTokens: payload.usageMetadata?.candidatesTokenCount ?? 0,
      totalTokens: payload.usageMetadata?.totalTokenCount ?? 0
    },
    'Gemini token usage'
  );

  if (payload.promptFeedback?.blockReason) {
    throw AppError.badRequest('This content could not be processed. Please try something different.', 'GEMINI_BLOCKED');
  }
  return payload;
}

function responseParts(payload: GeminiGenerateResponse): GeminiPart[] {
  return payload.candidates?.[0]?.content?.parts ?? [];
}

function responseText(payload: GeminiGenerateResponse): string {
  return responseParts(payload)
    .map((part) => part.text ?? '')
    .join('')
    .trim();
}

function inlinePart(file: { base64: string; mimeType: string }): Record<string, unknown> {
  return { inline_data: { mime_type: file.mimeType, data: file.base64 } };
}

/** Describes an image or PDF so a text-only model can answer questions about it. */
export async function describeFileWithGemini(params: {
  tenantId?: string;
  file: { base64: string; mimeType: string };
  userQuestion?: string;
}): Promise<string> {
  const question = params.userQuestion?.trim();
  const payload = await callGemini({
    model: 'vision',
    operation: 'chat_file_read',
    tenantId: params.tenantId,
    parts: [
      inlinePart(params.file),
      { text: question ? `${DESCRIBE_PROMPT}\n\nThe user's question about this file: "${question}"` : DESCRIBE_PROMPT }
    ],
    generationConfig: { temperature: 0.1, maxOutputTokens: 2000 },
    timeoutMs: GEMINI_READ_TIMEOUT_MS
  });
  const text = responseText(payload);
  if (!text) {
    throw AppError.badGateway('Could not read anything from this file.', 'GEMINI_EMPTY_RESPONSE');
  }
  return text;
}

/** OCR-style transcription for knowledge uploads; returns null when nothing is readable. */
export async function transcribeFileWithGemini(params: {
  tenantId?: string;
  buffer: Buffer;
  mimeType: string;
}): Promise<string | null> {
  if (params.buffer.length > GEMINI_INLINE_MAX_BYTES) {
    return null;
  }
  const payload = await callGemini({
    model: 'vision',
    operation: 'knowledge_transcribe',
    tenantId: params.tenantId,
    parts: [
      inlinePart({ base64: params.buffer.toString('base64'), mimeType: params.mimeType }),
      { text: TRANSCRIBE_PROMPT }
    ],
    generationConfig: { temperature: 0, maxOutputTokens: 8000 },
    timeoutMs: 45_000
  });
  const text = responseText(payload);
  return text && !text.includes('NO_READABLE_TEXT') ? text : null;
}

export type GeminiAspectRatio = '1:1' | '4:5' | '9:16' | '16:9';

export async function generateImageWithGemini(params: {
  tenantId?: string;
  prompt: string;
  aspectRatio?: GeminiAspectRatio;
}): Promise<{ buffer: Buffer; mimeType: string; caption: string }> {
  const payload = await callGemini({
    model: 'image',
    operation: 'image_generate',
    tenantId: params.tenantId,
    parts: [{ text: params.prompt }],
    generationConfig: {
      responseModalities: ['TEXT', 'IMAGE'],
      temperature: 0.8,
      imageConfig: { aspectRatio: params.aspectRatio ?? '1:1' }
    },
    timeoutMs: GEMINI_IMAGE_TIMEOUT_MS
  });
  const imagePart = responseParts(payload).find((part) => part.inlineData?.data);
  if (!imagePart?.inlineData?.data) {
    throw AppError.badGateway(
      'Could not generate an image for this request. Try describing it differently.',
      'GEMINI_NO_IMAGE'
    );
  }
  return {
    buffer: Buffer.from(imagePart.inlineData.data, 'base64'),
    mimeType: imagePart.inlineData.mimeType ?? 'image/png',
    caption: responseText(payload)
  };
}

/** Admin connection check: one tiny text call on the read model. */
export async function testGeminiConnection(): Promise<{ ok: boolean; message: string }> {
  try {
    const payload = await callGemini({
      model: 'vision',
      operation: 'admin_connection_test',
      parts: [{ text: 'Reply with just OK' }],
      generationConfig: { temperature: 0, maxOutputTokens: 5 },
      timeoutMs: 15_000
    });
    const config = await getPlatformConfig();
    return {
      ok: true,
      message: `Connected to ${payload.modelVersion ?? config.geminiVisionModel}.`
    };
  } catch (error) {
    const upstream = error instanceof Error ? upstreamMessages.get(error) : undefined;
    return {
      ok: false,
      message: upstream ?? (error instanceof Error ? error.message : 'Gemini test failed')
    };
  }
}
