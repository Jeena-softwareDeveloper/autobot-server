'use strict';
// Worker-thread entry for codeModeRunner.ts. Plain CJS so it loads unchanged under
// tsx, vitest and the compiled dist build.
const { parentPort, workerData } = require('node:worker_threads');
const { getQuickJS, shouldInterruptAfterDeadline } = require('quickjs-emscripten');

const PRELUDE = `
const helpers = Object.freeze({
  formatLocalTime: (value, tz) => __formatLocalTime(String(value), tz === undefined ? undefined : String(tz)),
  sum: (arr) => Array.isArray(arr)
    ? arr.reduce((acc, v) => acc + (typeof v === 'number' && Number.isFinite(v) ? v : Number(v) || 0), 0)
    : 0,
  round2: (n) => Math.round((Number(n) || 0) * 100) / 100
});
const data = JSON.parse(__input);
`;

function formatLocalTime(value, tz) {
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
}

async function run() {
  const { code, inputJson, timeZone, timeoutMs, memoryLimitBytes, maxStackBytes } = workerData;
  const quickJs = await getQuickJS();
  const runtime = quickJs.newRuntime();
  runtime.setMemoryLimit(memoryLimitBytes);
  runtime.setMaxStackSize(maxStackBytes);
  runtime.setInterruptHandler(shouldInterruptAfterDeadline(Date.now() + timeoutMs));
  const vm = runtime.newContext();

  try {
    vm.newString(inputJson).consume((handle) => vm.setProp(vm.global, '__input', handle));
    vm.newFunction('__formatLocalTime', (valueHandle, tzHandle) => {
      const value = vm.getString(valueHandle);
      const tz = tzHandle && vm.typeof(tzHandle) === 'string' ? vm.getString(tzHandle) : timeZone;
      return vm.newString(formatLocalTime(value, tz || timeZone));
    }).consume((handle) => vm.setProp(vm.global, '__formatLocalTime', handle));

    const wrapped = `(() => {\n${PRELUDE}\nconst __result = (() => {\n${code}\n})();\nreturn JSON.stringify(__result === undefined ? null : __result);\n})()`;
    const evaluation = vm.evalCode(wrapped, 'analysis.js');

    if (evaluation.error) {
      const dumped = vm.dump(evaluation.error);
      evaluation.error.dispose();
      const message =
        dumped && typeof dumped === 'object' && typeof dumped.message === 'string'
          ? dumped.message
          : String(dumped ?? 'Script execution failed');
      return { ok: false, error: message };
    }

    const serialized = evaluation.value.consume((handle) =>
      vm.typeof(handle) === 'string' ? vm.getString(handle) : 'null'
    );
    return { ok: true, serialized };
  } finally {
    vm.dispose();
    runtime.dispose();
  }
}

run().then(
  (result) => parentPort.postMessage(result),
  (error) =>
    parentPort.postMessage({
      ok: false,
      error: error instanceof Error ? error.message : 'Script execution failed'
    })
);
