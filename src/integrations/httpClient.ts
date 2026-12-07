import { AppError } from '../utils/appError.js';

export interface HttpRequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  headers?: Record<string, string>;
  body?: unknown;
  timeoutMs?: number;
  maxRetries?: number;
}

const DEFAULT_TIMEOUT_MS = 15000;
const DEFAULT_MAX_RETRIES = 2;

function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export async function requestJson<T>(url: string, options: HttpRequestOptions = {}): Promise<T> {
  const method = options.method ?? 'GET';
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;

  const headers: Record<string, string> = {
    Accept: 'application/json',
    ...options.headers
  };

  let serializedBody: string | undefined;
  if (options.body !== undefined) {
    if (typeof options.body === 'string') {
      serializedBody = options.body;
    } else {
      serializedBody = JSON.stringify(options.body);
      if (!headers['Content-Type']) {
        headers['Content-Type'] = 'application/json';
      }
    }
  }

  let lastError: unknown;

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      const response = await fetch(url, {
        method,
        headers,
        body: serializedBody,
        signal: AbortSignal.timeout(timeoutMs)
      });

      const rawText = await response.text();

      if (!response.ok) {
        if (attempt < maxRetries && isRetryableStatus(response.status)) {
          await sleep(250 * 2 ** attempt);
          continue;
        }
        throw AppError.badGateway(
          `Upstream HTTP ${response.status} from ${new URL(url).hostname}: ${rawText.slice(0, 200)}`,
          'UPSTREAM_HTTP_ERROR'
        );
      }

      if (!rawText) {
        return {} as T;
      }

      try {
        return JSON.parse(rawText) as T;
      } catch {
        throw AppError.badGateway(
          `Invalid JSON response from ${new URL(url).hostname}`,
          'UPSTREAM_INVALID_JSON'
        );
      }
    } catch (error) {
      if (error instanceof AppError) {
        throw error;
      }
      lastError = error;
      if (attempt < maxRetries) {
        await sleep(250 * 2 ** attempt);
        continue;
      }
    }
  }

  throw AppError.badGateway(
    lastError instanceof Error ? lastError.message : 'Upstream network request failed',
    'UPSTREAM_NETWORK_ERROR'
  );
}
