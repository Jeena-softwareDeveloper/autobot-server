import { env } from '../config/env.js';
import { AppError } from '../utils/appError.js';
import { requestJson } from './httpClient.js';

const EXPECTED_EMBEDDING_DIMENSION = 1536;

interface EmbeddingApiResponse {
  data?: Array<{
    index: number;
    embedding: number[];
  }>;
}

export function chunkText(
  rawText: string,
  maxChars = 1500,
  overlapChars = 200
): string[] {
  const normalized = rawText.replace(/\r\n/g, '\n').trim();
  if (!normalized) {
    return [];
  }

  const safeMaxChars = Math.max(maxChars, 200);
  const safeOverlap = Math.min(Math.max(overlapChars, 0), Math.floor(safeMaxChars / 2));

  const paragraphs = normalized
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);

  const chunks: string[] = [];
  let current = '';

  const pushChunkWithOverlap = (chunk: string): string => {
    const trimmed = chunk.trim();
    if (trimmed) {
      chunks.push(trimmed);
    }
    if (safeOverlap === 0 || trimmed.length <= safeOverlap) {
      return '';
    }
    const tail = trimmed.slice(-safeOverlap);
    const wordBoundary = tail.indexOf(' ');
    return wordBoundary > 0 ? tail.slice(wordBoundary + 1).trim() : tail.trim();
  };

  const appendSegment = (segment: string): void => {
    if (!current) {
      current = segment;
      return;
    }
    const candidate = `${current}\n\n${segment}`;
    if (candidate.length <= safeMaxChars) {
      current = candidate;
      return;
    }
    const overlapPrefix = pushChunkWithOverlap(current);
    current = overlapPrefix ? `${overlapPrefix}\n\n${segment}` : segment;
  };

  for (const paragraph of paragraphs) {
    if (paragraph.length <= safeMaxChars) {
      appendSegment(paragraph);
      continue;
    }

    const sentences = paragraph
      .split(/(?<=[.!?।])\s+/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0);

    for (const sentence of sentences) {
      if (sentence.length <= safeMaxChars) {
        appendSegment(sentence);
        continue;
      }

      let cursor = 0;
      while (cursor < sentence.length) {
        const end = Math.min(cursor + safeMaxChars, sentence.length);
        const slice = sentence.slice(cursor, end).trim();
        if (slice) {
          if (current) {
            pushChunkWithOverlap(current);
            current = '';
          }
          chunks.push(slice);
        }
        if (end >= sentence.length) {
          break;
        }
        cursor = Math.max(end - safeOverlap, cursor + 1);
      }
    }
  }

  if (current.trim()) {
    chunks.push(current.trim());
  }

  return chunks;
}

export async function createEmbeddings(inputs: string[]): Promise<number[][]> {
  if (inputs.length === 0) {
    return [];
  }

  const endpoint = `${env.EMBEDDING_BASE_URL.replace(/\/+$/, '')}/embeddings`;
  const response = await requestJson<EmbeddingApiResponse>(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.EMBEDDING_API_KEY}`
    },
    body: {
      model: env.EMBEDDING_MODEL,
      input: inputs
    },
    timeoutMs: 25000
  });

  if (!Array.isArray(response.data) || response.data.length !== inputs.length) {
    throw AppError.badGateway(
      'Embedding API returned mismatched vector count',
      'EMBEDDING_COUNT_MISMATCH'
    );
  }

  const sorted = [...response.data].sort((a, b) => a.index - b.index);
  return sorted.map((item) => {
    if (!Array.isArray(item.embedding) || item.embedding.length !== EXPECTED_EMBEDDING_DIMENSION) {
      throw AppError.badGateway(
        `Embedding vector must have ${EXPECTED_EMBEDDING_DIMENSION} dimensions`,
        'EMBEDDING_DIMENSION_MISMATCH'
      );
    }
    return item.embedding;
  });
}
