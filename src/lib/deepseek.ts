import { z } from 'zod';
import { env } from '../config/env.js';
import { logger } from '../config/logger.js';
import { AppError } from '../utils/appError.js';

const DEEPSEEK_TIMEOUT_MS = 25_000;
const DEEPSEEK_MAX_RETRIES = 1;

export interface DeepSeekTextRequest {
  systemPrompt: string;
  userPrompt: string;
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
  maxRetries?: number;
  tenantId?: string;
  operation?: string;
}

export interface DeepSeekJsonRequest<T> extends DeepSeekTextRequest {
  schema?: z.ZodType<T, z.ZodTypeDef, unknown>;
}

export interface DeepSeekToolDefinition {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface DeepSeekToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

export type DeepSeekChatMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string }
  | {
      role: 'assistant';
      content: string | null;
      tool_calls?: DeepSeekToolCall[];
    }
  | {
      role: 'tool';
      tool_call_id: string;
      content: string;
    };

export interface DeepSeekToolRequest {
  messages: DeepSeekChatMessage[];
  tools?: DeepSeekToolDefinition[];
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
  tenantId?: string;
  operation?: string;
}

export interface DeepSeekToolResponse {
  content: string | null;
  toolCalls: DeepSeekToolCall[];
}

interface DeepSeekUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
}

interface DeepSeekCompletionResponse {
  id?: string;
  model?: string;
  choices?: Array<{
    message?: {
      content?: string | null;
      tool_calls?: DeepSeekToolCall[];
    };
  }>;
  usage?: DeepSeekUsage;
}

function buildCompletionsEndpoint(): string {
  return `${env.DEEPSEEK_BASE_URL.replace(/\/+$/, '')}/chat/completions`;
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function stripJsonCodeFence(rawContent: string): string {
  const trimmed = rawContent.trim();
  const fencedMatch = /```(?:json)?\s*([\s\S]*?)\s*```/i.exec(trimmed);
  const unwrapped = fencedMatch?.[1]?.trim() ?? trimmed;
  if (unwrapped.startsWith('{') || unwrapped.startsWith('[')) {
    return unwrapped;
  }
  const firstBrace = unwrapped.indexOf('{');
  const lastBrace = unwrapped.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    return unwrapped.slice(firstBrace, lastBrace + 1);
  }
  return unwrapped;
}

function tryParseJson(rawContent: string): unknown {
  const normalized = stripJsonCodeFence(rawContent);
  try {
    return JSON.parse(normalized);
  } catch {
    const firstBrace = normalized.indexOf('{');
    const lastBrace = normalized.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      return JSON.parse(normalized.slice(firstBrace, lastBrace + 1));
    }
    throw new Error('Malformed JSON');
  }
}

async function callDeepSeekCompletion(params: {
  systemPrompt: string;
  userPrompt: string;
  temperature: number;
  maxTokens?: number;
  timeoutMs?: number;
  maxRetries?: number;
  jsonMode: boolean;
  tenantId?: string;
  operation?: string;
}): Promise<string> {
  const endpoint = buildCompletionsEndpoint();
  const timeoutMs = params.timeoutMs ?? DEEPSEEK_TIMEOUT_MS;
  const maxRetries = params.maxRetries ?? DEEPSEEK_MAX_RETRIES;
  const body: Record<string, unknown> = {
    model: env.DEEPSEEK_MODEL,
    temperature: params.temperature,
    messages: [
      { role: 'system', content: params.systemPrompt },
      { role: 'user', content: params.userPrompt }
    ]
  };

  if (params.maxTokens !== undefined) {
    body['max_tokens'] = params.maxTokens;
  }

  if (params.jsonMode) {
    body['response_format'] = { type: 'json_object' };
  }

  let lastError: unknown;

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          Authorization: `Bearer ${env.DEEPSEEK_API_KEY}`
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs)
      });

      const rawText = await response.text();

      if (!response.ok) {
        if (attempt < maxRetries && isRetryableStatus(response.status)) {
          await sleep(400 * 2 ** attempt);
          continue;
        }
        throw AppError.badGateway(
          `DeepSeek HTTP ${response.status}: ${rawText.slice(0, 200)}`,
          'DEEPSEEK_HTTP_ERROR'
        );
      }

      let payload: DeepSeekCompletionResponse;
      try {
        payload = JSON.parse(rawText) as DeepSeekCompletionResponse;
      } catch {
        throw AppError.badGateway('DeepSeek returned malformed API payload', 'DEEPSEEK_INVALID_PAYLOAD');
      }

      logger.info(
        {
          tenantId: params.tenantId ?? null,
          model: payload.model ?? env.DEEPSEEK_MODEL,
          operation: params.operation ?? 'chat_completion',
          promptTokens: payload.usage?.prompt_tokens ?? 0,
          completionTokens: payload.usage?.completion_tokens ?? 0,
          totalTokens: payload.usage?.total_tokens ?? 0
        },
        'DeepSeek token usage'
      );

      const content = payload.choices?.[0]?.message?.content?.trim();
      if (!content) {
        throw AppError.badGateway('DeepSeek returned an empty completion', 'DEEPSEEK_EMPTY_RESPONSE');
      }

      return content;
    } catch (error) {
      lastError = error;
      if (error instanceof AppError) {
        throw error;
      }
      if (attempt < maxRetries) {
        await sleep(400 * 2 ** attempt);
        continue;
      }
      throw AppError.badGateway(
        `DeepSeek request failed: ${error instanceof Error ? error.message : 'Unknown error'}`,
        'DEEPSEEK_UNREACHABLE'
      );
    }
  }

  throw lastError;
}

export async function askDeepSeekText(params: DeepSeekTextRequest): Promise<string> {
  return callDeepSeekCompletion({
    systemPrompt: params.systemPrompt,
    userPrompt: params.userPrompt,
    temperature: params.temperature ?? 0.4,
    maxTokens: params.maxTokens,
    timeoutMs: params.timeoutMs,
    maxRetries: params.maxRetries,
    jsonMode: false,
    tenantId: params.tenantId,
    operation: params.operation
  });
}

export async function askDeepSeekJson<T>(params: DeepSeekJsonRequest<T>): Promise<T> {
  const maxJsonAttempts = 2;
  let parsedJson: unknown;
  let lastSnippet = '';

  for (let attempt = 1; attempt <= maxJsonAttempts; attempt += 1) {
    const rawContent = await callDeepSeekCompletion({
      systemPrompt: params.systemPrompt,
      userPrompt: params.userPrompt,
      temperature: attempt === 1 ? (params.temperature ?? 0.3) : 0.15,
      maxTokens: params.maxTokens,
      timeoutMs: params.timeoutMs,
      maxRetries: params.maxRetries,
      jsonMode: true,
      tenantId: params.tenantId,
      operation: params.operation
    });

    try {
      parsedJson = tryParseJson(rawContent);
      break;
    } catch {
      lastSnippet = rawContent.trim().slice(-200);
      logger.warn(
        {
          operation: params.operation,
          tenantId: params.tenantId,
          attempt,
          length: rawContent.length,
          head: rawContent.trim().slice(0, 140),
          tail: lastSnippet
        },
        'DeepSeek returned non-parseable JSON'
      );
      if (attempt === maxJsonAttempts) {
        throw AppError.badGateway('DeepSeek returned invalid JSON', 'DEEPSEEK_INVALID_JSON');
      }
    }
  }

  if (params.schema) {
    const validated = params.schema.safeParse(parsedJson);
    if (!validated.success) {
      logger.warn(
        {
          operation: params.operation,
          tenantId: params.tenantId,
          issues: validated.error.issues.slice(0, 6),
          keys:
            parsedJson && typeof parsedJson === 'object'
              ? Object.keys(parsedJson as Record<string, unknown>)
              : typeof parsedJson
        },
        'DeepSeek JSON schema mismatch details'
      );
      throw AppError.badGateway(
        'DeepSeek response failed schema validation',
        'DEEPSEEK_SCHEMA_MISMATCH'
      );
    }
    return validated.data;
  }

  return parsedJson as T;
}

export async function askDeepSeekWithTools(
  params: DeepSeekToolRequest
): Promise<DeepSeekToolResponse> {
  const endpoint = buildCompletionsEndpoint();
  const timeoutMs = params.timeoutMs ?? DEEPSEEK_TIMEOUT_MS;
  const body: Record<string, unknown> = {
    model: env.DEEPSEEK_MODEL,
    temperature: params.temperature ?? 0.25,
    messages: params.messages
  };

  if (params.tools && params.tools.length > 0) {
    body['tools'] = params.tools;
    body['tool_choice'] = 'auto';
  }

  if (params.maxTokens !== undefined) {
    body['max_tokens'] = params.maxTokens;
  }

  let response: Response;
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${env.DEEPSEEK_API_KEY}`
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (error) {
    throw AppError.badGateway(
      `DeepSeek tool request failed: ${error instanceof Error ? error.message : 'Unknown error'}`,
      'DEEPSEEK_UNREACHABLE'
    );
  }

  const rawText = await response.text();
  if (!response.ok) {
    throw AppError.badGateway(
      `DeepSeek HTTP ${response.status}: ${rawText.slice(0, 200)}`,
      'DEEPSEEK_HTTP_ERROR'
    );
  }

  let payload: DeepSeekCompletionResponse;
  try {
    payload = JSON.parse(rawText) as DeepSeekCompletionResponse;
  } catch {
    throw AppError.badGateway('DeepSeek returned malformed API payload', 'DEEPSEEK_INVALID_PAYLOAD');
  }

  logger.info(
    {
      tenantId: params.tenantId ?? null,
      model: payload.model ?? env.DEEPSEEK_MODEL,
      operation: params.operation ?? 'chat_tool_completion',
      promptTokens: payload.usage?.prompt_tokens ?? 0,
      completionTokens: payload.usage?.completion_tokens ?? 0,
      totalTokens: payload.usage?.total_tokens ?? 0
    },
    'DeepSeek tool token usage'
  );

  const msg = payload.choices?.[0]?.message;
  return {
    content: msg?.content?.trim() ?? null,
    toolCalls: msg?.tool_calls ?? []
  };
}
