import { getPath, isTruthy, render, type TemplateContext } from '../lib/template';
import type { HttpStep } from './types';

export class ProviderError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly stepId: string
  ) {
    super(message);
    this.name = 'ProviderError';
  }
}

function providerMessage(body: unknown, raw: string): string {
  const candidates = ['error.error_user_msg', 'error.message', 'error_description', 'message', 'error', 'detail'];
  for (const path of candidates) {
    const value = getPath(body, path);
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return raw.slice(0, 240) || 'empty response';
}

export interface RunStepsOptions {
  demo?: boolean;
  timeoutMs?: number;
}

/**
 * Runs metadata-defined HTTP steps in order. Each step's parsed JSON response is stored at
 * `ctx.steps[step.id]`, so later steps and result templates can reference it.
 */
export async function runHttpSteps(
  steps: HttpStep[],
  ctx: TemplateContext,
  options: RunStepsOptions = {}
): Promise<Record<string, unknown>> {
  const results = (ctx['steps'] ??= {}) as Record<string, unknown>;

  for (const step of steps) {
    if (step.when !== undefined && !isTruthy(render(step.when, ctx))) continue;
    const stepCtx: TemplateContext = { ...ctx };
    for (const [name, value] of Object.entries(step.let ?? {})) stepCtx[name] = render(value, stepCtx);

    if (options.demo && step.demo !== undefined) {
      results[step.id] = render(step.demo, stepCtx);
      continue;
    }

    const url = String(render(step.url, stepCtx, { encodeValues: true }));
    const headers: Record<string, string> = {
      Accept: 'application/json',
      ...((render(step.headers ?? {}, stepCtx) as Record<string, string>) ?? {})
    };
    const credentials = stepCtx['credentials'] as Record<string, unknown> | undefined;
    if (step.auth === 'bearer' && typeof credentials?.['accessToken'] === 'string') {
      headers['Authorization'] = `Bearer ${credentials['accessToken']}`;
    }

    let body: string | undefined;
    if (step.body !== undefined && step.method !== 'GET') {
      const rendered = render(step.body, stepCtx) as Record<string, unknown>;
      if (step.bodyType === 'form') {
        headers['Content-Type'] = 'application/x-www-form-urlencoded';
        body = new URLSearchParams(
          Object.entries(rendered).map(([k, v]) => [k, typeof v === 'object' ? JSON.stringify(v) : String(v)])
        ).toString();
      } else {
        headers['Content-Type'] = 'application/json';
        body = JSON.stringify(rendered);
      }
    }

    let res: Response;
    try {
      res = await fetch(url, {
        method: step.method,
        headers,
        ...(body !== undefined ? { body } : {}),
        signal: AbortSignal.timeout(options.timeoutMs ?? 20_000)
      });
    } catch (error) {
      if (step.optional) continue;
      throw new ProviderError(`Could not reach provider: ${(error as Error).message}`, 0, step.id);
    }
    const raw = await res.text().catch(() => '');
    let parsed: unknown = raw;
    try {
      parsed = raw ? JSON.parse(raw) : {};
    } catch {
      parsed = { raw };
    }
    if (!res.ok) {
      if (step.optional) continue;
      throw new ProviderError(providerMessage(parsed, raw), res.status, step.id);
    }
    results[step.id] = parsed;
  }
  return results;
}
