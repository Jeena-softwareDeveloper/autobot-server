import { prisma } from '../config/prisma.js';
import {
  formatDiagnosticsTable,
  runIntegrationDiagnostics
} from '../modules/engine/diagnostics.service.js';

function readArg(name: string): string | undefined {
  const prefix = `--${name}=`;
  const match = process.argv.find((arg) => arg.startsWith(prefix));
  return match ? match.slice(prefix.length) : undefined;
}

async function main(): Promise<void> {
  const tenantId = readArg('tenant');
  const skipPing = process.argv.includes('--no-ping');

  const report = await runIntegrationDiagnostics({
    ...(tenantId ? { tenantId } : {}),
    ping: !skipPing,
    refresh: true,
    // The script runs outside the API process, so pg-boss is not started here.
    checkQueue: false
  });

  console.log(formatDiagnosticsTable(report));

  if (!report.summary.pass) {
    process.exitCode = 1;
  }
}

main()
  .catch((err) => {
    console.error('Diagnostics run failed:', err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect().catch(() => undefined);
  });
