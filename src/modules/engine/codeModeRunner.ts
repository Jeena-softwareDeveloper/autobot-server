// Sandboxed single-step batch analysis & transformation runner inspired by nod-main codemode
import vm from 'node:vm';

const CODE_TIMEOUT_MS = 1500;
const MAX_OUTPUT_CHARS = 16_000;

export interface CodeModeResult {
  ok: boolean;
  output?: unknown;
  error?: string;
}

export function runSandboxedAnalysisCode(params: {
  code: string;
  data?: unknown;
  timeZone?: string;
}): CodeModeResult {
  const code = params.code.trim();
  if (!code || code.length > 12_000) {
    return { ok: false, error: 'Code must be between 1 and 12,000 characters.' };
  }

  const forbidden =
    /\b(?:process|require|import|global|globalThis|Buffer|eval|Function|fetch|XMLHttpRequest|WebSocket|child_process)\b|constructor\s*\(/i;
  if (forbidden.test(code)) {
    return {
      ok: false,
      error: 'Disallowed host identifier in analysis script. Use pure JS on `data` and `helpers` only.'
    };
  }

  const defaultTz = params.timeZone?.trim() || 'Asia/Kolkata';
  let clonedData: unknown = null;
  try {
    clonedData = params.data === undefined ? null : JSON.parse(JSON.stringify(params.data));
  } catch {
    clonedData = null;
  }

  const helpers = Object.freeze({
    formatLocalTime: (value: string | number, tz = defaultTz): string => {
      const date = new Date(value);
      if (Number.isNaN(date.getTime())) return String(value);
      try {
        return new Intl.DateTimeFormat('en-IN', {
          timeZone: tz,
          dateStyle: 'medium',
          timeStyle: 'short'
        }).format(date);
      } catch {
        return date.toISOString();
      }
    },
    sum: (arr: unknown[]): number =>
      Array.isArray(arr)
        ? arr.reduce<number>((acc, v) => acc + (typeof v === 'number' && Number.isFinite(v) ? v : Number(v) || 0), 0)
        : 0,
    round2: (n: number): number => Math.round((Number(n) || 0) * 100) / 100
  });

  const sandbox = Object.create(null) as Record<string, unknown>;
  sandbox['data'] = clonedData;
  sandbox['helpers'] = helpers;
  sandbox['JSON'] = JSON;
  sandbox['Math'] = Math;
  sandbox['Date'] = Date;
  sandbox['Array'] = Array;
  sandbox['Object'] = Object;
  sandbox['Number'] = Number;
  sandbox['String'] = String;
  sandbox['Boolean'] = Boolean;

  try {
    const context = vm.createContext(sandbox, {
      codeGeneration: { strings: false, wasm: false }
    });
    const wrapped = `(() => {\n${code}\n})()`;
    const raw = vm.runInContext(wrapped, context, {
      timeout: CODE_TIMEOUT_MS,
      displayErrors: true
    });

    const serialized = JSON.stringify(raw ?? null);
    if (serialized && serialized.length > MAX_OUTPUT_CHARS) {
      return {
        ok: true,
        output: {
          truncated: true,
          preview: serialized.slice(0, MAX_OUTPUT_CHARS)
        }
      };
    }

    return {
      ok: true,
      output: serialized ? JSON.parse(serialized) : null
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Script execution failed'
    };
  }
}
