import { describe, expect, it } from 'vitest';
import { runSandboxedAnalysisCode } from '../src/modules/engine/codeModeRunner.js';

describe('runSandboxedAnalysisCode', () => {
  it('runs pure analysis code against data', async () => {
    const res = await runSandboxedAnalysisCode({
      code: 'return data.filter((r) => r.paid).map((r) => r.amount);',
      data: [
        { amount: 100, paid: true },
        { amount: 50, paid: false },
        { amount: 25, paid: true }
      ]
    });
    expect(res).toEqual({ ok: true, output: [100, 25] });
  });

  it('exposes sum, round2 and formatLocalTime helpers', async () => {
    const res = await runSandboxedAnalysisCode({
      code: `return {
        total: helpers.sum(data),
        rounded: helpers.round2(10 / 3),
        time: helpers.formatLocalTime('2026-01-15T06:30:00Z')
      };`,
      data: [1, 2, '3', 'x'],
      timeZone: 'Asia/Kolkata'
    });
    expect(res.ok).toBe(true);
    const output = res.output as { total: number; rounded: number; time: string };
    expect(output.total).toBe(6);
    expect(output.rounded).toBe(3.33);
    expect(output.time).toContain('12:00');
  });

  it('returns null when the script returns nothing', async () => {
    const res = await runSandboxedAnalysisCode({ code: 'const x = 1;' });
    expect(res).toEqual({ ok: true, output: null });
  });

  it('cannot reach the host Function constructor through shared built-ins', async () => {
    const res = await runSandboxedAnalysisCode({
      code: `
        const F = Object['constr' + 'uctor'];
        const g = F('return this')();
        return typeof g['pro' + 'cess'];
      `
    });
    expect(res.output).not.toBe('object');
  });

  it('cannot reach host globals through helper functions', async () => {
    const res = await runSandboxedAnalysisCode({
      code: `
        const F = Object.getPrototypeOf(helpers.sum)['constr' + 'uctor'];
        const g = F('return this')();
        return [typeof g['pro' + 'cess'], typeof g['req' + 'uire'], typeof g['Buf' + 'fer']];
      `
    });
    expect(res.ok).toBe(true);
    expect(res.output).toEqual(['undefined', 'undefined', 'undefined']);
  });

  it('has no Node globals at all', async () => {
    const res = await runSandboxedAnalysisCode({
      code: 'return [typeof process, typeof require, typeof Buffer, typeof fetch];'
    });
    expect(res.output).toEqual(['undefined', 'undefined', 'undefined', 'undefined']);
  });

  it('stops infinite loops at the deadline', async () => {
    const started = Date.now();
    const res = await runSandboxedAnalysisCode({ code: 'while (true) {}' });
    expect(res.ok).toBe(false);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('stops runaway memory allocation within the hard time limit', async () => {
    const started = Date.now();
    const res = await runSandboxedAnalysisCode({
      code: 'const a = []; while (true) { a.push(new Array(100000).fill(1)); }'
    });
    expect(res.ok).toBe(false);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('keeps the server event loop responsive while a hostile script runs', async () => {
    let ticks = 0;
    const interval = setInterval(() => {
      ticks += 1;
    }, 50);
    await runSandboxedAnalysisCode({
      code: 'const a = []; while (true) { a.push(new Array(100000).fill(1)); }'
    });
    clearInterval(interval);
    expect(ticks).toBeGreaterThan(10);
  });

  it('does not mutate the caller data', async () => {
    const data = { items: [1, 2, 3] };
    await runSandboxedAnalysisCode({ code: 'data.items.push(4); return data;', data });
    expect(data.items).toEqual([1, 2, 3]);
  });

  it('rejects empty and oversized code', async () => {
    expect((await runSandboxedAnalysisCode({ code: '   ' })).ok).toBe(false);
    expect((await runSandboxedAnalysisCode({ code: 'x'.repeat(12_001) })).ok).toBe(false);
  });

  it('truncates very large output', async () => {
    const res = await runSandboxedAnalysisCode({ code: "return 'y'.repeat(20000);" });
    expect(res.ok).toBe(true);
    expect(res.output).toMatchObject({ truncated: true });
  });

  it('reports script errors without throwing', async () => {
    const res = await runSandboxedAnalysisCode({ code: "throw new Error('boom');" });
    expect(res).toEqual({ ok: false, error: 'boom' });
  });
});
