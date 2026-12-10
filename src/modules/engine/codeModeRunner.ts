import vm from 'node:vm';

export type CodeModeResult = {
  ok: boolean;
  output?: unknown;
  error?: string;
};

const FORBIDDEN_IDENTIFIERS = /\b(process|require|module|exports|global|globalThis|Buffer|fetch|XMLHttpRequest|WebSocket|import|eval|Function)\b/;

/**
 * Isolated pure-JS micro-sandbox (codemode pattern from nod-main) for batch filtering,
 * totals/ROAS calculations, sorting, and timezone conversion without touching host/fs/env.
 */
export function runAnalysisCode(params: {
  code: string;
  data?: unknown;
  timeZone?: string;
}): CodeModeResult {
  const code = params.code.trim();
  if (!code) {
    return { ok: false, error: 'Code body cannot be empty.' };
  }
  if (code.length > 8000) {
    return { ok: false, error: 'Analysis script exceeds 8,000 character limit.' };
  }
  if (FORBIDDEN_IDENTIFIERS.test(code)) {
    return {
      ok: false,
      error: 'Script uses restricted host identifiers. Only pure data calculations are allowed.'
    };
  }

  const tz = params.timeZone?.trim() || 'Asia/Kolkata';
  const formatLocalTime = (isoOrEpoch: string | number, zone = tz): string => {
    const dt = new Date(isoOrEpoch);
    if (Number.isNaN(dt.getTime())) {
      return String(isoOrEpoch);
    }
    try {
      return new Intl.DateTimeFormat('en-IN', {
        timeZone: zone,
        dateStyle: 'medium',
        timeStyle: 'short'
      }).format(dt);
    } catch {
      return dt.toISOString();
    }
  };

  const sandbox = vm.createContext(
    {
      data: params.data === undefined ? null : JSON.parse(JSON.stringify(params.data)),
      timeZone: tz,
      formatLocalTime,
      Math,
      JSON,
      Date,
      Number,
      String,
      Boolean,
      Array,
      Object,
      Map,
      Set,
      Intl
    },
    {
      codeGeneration: { strings: false, wasm: false }
    }
  );

  try {
    const wrapped = `(() => {\n"use strict";\n${code}\n})()`;
    const result = vm.runInContext(wrapped, sandbox, { timeout: 1500 });
    return { ok: true, output: result ?? null };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Analysis script execution failed'
    };
  }
}
