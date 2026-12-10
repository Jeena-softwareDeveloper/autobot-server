// Sandboxed single-step batch analysis & transformation runner inspired by nod-main codemode
import path from 'node:path';
import { Worker } from 'node:worker_threads';

const CODE_TIMEOUT_MS = 1500;
// Native QuickJS builtins (e.g. Array.fill) don't check the interrupt deadline, so
// the worker is also killed from outside after this wall-clock limit.
const HARD_TIMEOUT_MS = 4000;
const MAX_CODE_CHARS = 12_000;
const MAX_INPUT_CHARS = 2_000_000;
const MAX_OUTPUT_CHARS = 16_000;
const MEMORY_LIMIT_BYTES = 32 * 1024 * 1024;
const MAX_STACK_BYTES = 512 * 1024;

const WORKER_PATH = path.join(__dirname, 'codeModeWorker.cjs');

export interface CodeModeResult {
  ok: boolean;
  output?: unknown;
  error?: string;
}

type WorkerMessage = { ok: true; serialized: string } | { ok: false; error: string };

// Scripts run in a separate QuickJS engine (WASM) inside a throwaway worker thread.
// Nothing from the Node realm is shared: input crosses as a JSON string, output
// returns as a JSON string, and the only host function takes and returns primitives.
function runInWorker(workerData: Record<string, unknown>): Promise<WorkerMessage> {
  return new Promise((resolve) => {
    let settled = false;
    const worker = new Worker(WORKER_PATH, {
      workerData,
      resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 16 }
    });

    const finish = (message: WorkerMessage): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void worker.terminate();
      resolve(message);
    };

    const timer = setTimeout(
      () => finish({ ok: false, error: 'Script exceeded the time limit.' }),
      HARD_TIMEOUT_MS
    );

    worker.once('message', (message: WorkerMessage) => finish(message));
    worker.once('error', (error) => finish({ ok: false, error: error.message }));
    worker.once('exit', (exitCode) =>
      finish({ ok: false, error: `Analysis sandbox exited unexpectedly (code ${exitCode}).` })
    );
  });
}

export async function runSandboxedAnalysisCode(params: {
  code: string;
  data?: unknown;
  timeZone?: string;
}): Promise<CodeModeResult> {
  const code = params.code.trim();
  if (!code || code.length > MAX_CODE_CHARS) {
    return { ok: false, error: 'Code must be between 1 and 12,000 characters.' };
  }

  let inputJson = 'null';
  try {
    inputJson = params.data === undefined ? 'null' : JSON.stringify(params.data) ?? 'null';
  } catch {
    inputJson = 'null';
  }
  if (inputJson.length > MAX_INPUT_CHARS) {
    return { ok: false, error: 'Input data is too large for the analysis sandbox.' };
  }

  const result = await runInWorker({
    code,
    inputJson,
    timeZone: params.timeZone?.trim() || 'Asia/Kolkata',
    timeoutMs: CODE_TIMEOUT_MS,
    memoryLimitBytes: MEMORY_LIMIT_BYTES,
    maxStackBytes: MAX_STACK_BYTES
  });

  if (!result.ok) {
    return { ok: false, error: result.error };
  }

  const serialized = typeof result.serialized === 'string' ? result.serialized : 'null';
  if (serialized.length > MAX_OUTPUT_CHARS) {
    return {
      ok: true,
      output: {
        truncated: true,
        preview: serialized.slice(0, MAX_OUTPUT_CHARS)
      }
    };
  }

  try {
    return { ok: true, output: JSON.parse(serialized) };
  } catch {
    return { ok: false, error: 'Script returned output that is not valid JSON.' };
  }
}
