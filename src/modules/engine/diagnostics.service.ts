import { OAuthStatus } from '@prisma/client';
import { logger } from '../../config/logger.js';
import { prisma } from '../../config/prisma.js';
import { boss, isQueueReady } from '../../config/queue.js';
import {
  getCompiledPieceMeta,
  loadCompiledCatalogIndex,
  loadCompiledPieceModule
} from './compiledPieceLoader.js';
import {
  executeUnifiedAction,
  listRecentExecutions,
  type ExecutionLogRow
} from './unifiedExecutor.js';
import { universalIntegrations } from './universalIntegrations.js';

const PIECE_SCAN_TTL_MS = 10 * 60 * 1000;
const REPORT_TTL_MS = 60 * 1000;
const PING_TIMEOUT_MS = 4000;

export interface DiagnosticIssue {
  kind: 'PIECE_LOAD' | 'INTEGRATION' | 'AUTOMATION';
  appKey: string | null;
  actionKey: string | null;
  ruleId: string | null;
  code: string;
  message: string;
  hint: string;
  fixAction: 'RECONNECT' | 'RETRY' | 'FIX_ACTION';
}

export interface DiagnosticsReport {
  generatedAt: string;
  scope: { tenantId: string | null };
  queueReady: boolean;
  pieces: {
    total: number;
    loaded: number;
    failed: Array<{ appKey: string; moduleFile: string; error: string }>;
  };
  integrations: Array<{
    appKey: string;
    displayName: string;
    status: string;
    expiresAt: string | null;
    refreshed: boolean;
    pingActionKey: string | null;
    healthy: boolean;
    errorCode: string | null;
    errorMessage: string | null;
  }>;
  automations: Array<{
    id: string;
    tenantId: string;
    name: string;
    appKey: string;
    actionKey: string;
    isActive: boolean;
    healthy: boolean;
    nextRunAt: string | null;
    lastError: string | null;
    problems: string[];
  }>;
  failures: ExecutionLogRow[];
  issues: DiagnosticIssue[];
  summary: {
    pass: boolean;
    piecesPass: boolean;
    integrationsPass: boolean;
    automationsPass: boolean;
    okCount: number;
    failCount: number;
  };
}

interface PieceScanResult {
  at: number;
  total: number;
  loaded: number;
  failed: Array<{ appKey: string; moduleFile: string; error: string }>;
}

let pieceScanCache: PieceScanResult | null = null;
const reportCache = new Map<string, { at: number; report: DiagnosticsReport }>();

function scanPieces(): Pick<PieceScanResult, 'total' | 'loaded' | 'failed'> {
  if (pieceScanCache && Date.now() - pieceScanCache.at < PIECE_SCAN_TTL_MS) {
    return pieceScanCache;
  }
  const index = loadCompiledCatalogIndex();
  const failed: Array<{ appKey: string; moduleFile: string; error: string }> = [];
  let loaded = 0;

  for (const piece of index.pieces) {
    try {
      const module = loadCompiledPieceModule(piece.appKey);
      if (module) {
        loaded += 1;
      } else {
        failed.push({
          appKey: piece.appKey,
          moduleFile: piece.moduleFile,
          error: 'Piece module did not export a runnable piece'
        });
      }
    } catch (err) {
      failed.push({
        appKey: piece.appKey,
        moduleFile: piece.moduleFile,
        error: err instanceof Error ? err.message : 'Unknown load error'
      });
    }
  }

  const scan: PieceScanResult = {
    at: Date.now(),
    total: index.pieces.length,
    loaded,
    failed
  };
  pieceScanCache = scan;
  if (failed.length > 0) {
    logger.warn({ failedCount: failed.length }, 'Compiled piece load diagnostics found failures');
  }
  return scan;
}

function pickSafeReadAction(appKey: string): string | null {
  const meta = getCompiledPieceMeta(appKey);
  if (!meta) {
    return null;
  }

  const missingRequiredProps = (action: (typeof meta.actions)[number]): string[] =>
    Object.entries(action.props)
      .filter(
        ([, prop]) =>
          prop.required && prop.type !== 'MARKDOWN' && prop.defaultValue === undefined
      )
      .map(([key]) => key);

  const readActions = meta.actions.filter((action) => /^(list|get)[_-]?/i.test(action.key));
  const zeroPropAction = readActions.find((action) => missingRequiredProps(action).length === 0);
  if (zeroPropAction) {
    return zeroPropAction.key;
  }

  // Skip the ping when every read action needs input we cannot invent.
  return null;
}

async function pingWithTimeout(
  tenantId: string,
  appKey: string,
  actionKey: string
): Promise<{ ok: boolean; errorCode: string | null; errorMessage: string | null }> {
  try {
    const result = await Promise.race([
      executeUnifiedAction({
        tenantId,
        appKey,
        actionKey,
        rawProps: {},
        source: 'DASHBOARD'
      }),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), PING_TIMEOUT_MS))
    ]);
    if (result === null) {
      return { ok: false, errorCode: 'TIMEOUT', errorMessage: `No response within ${PING_TIMEOUT_MS}ms` };
    }
    return { ok: true, errorCode: null, errorMessage: null };
  } catch (err) {
    const code = err instanceof Error && 'code' in err ? String((err as { code?: unknown }).code) : null;
    return {
      ok: false,
      errorCode: code,
      errorMessage: err instanceof Error ? err.message : 'Unknown ping failure'
    };
  }
}

export function invalidateDiagnosticsCache(tenantId?: string): void {
  if (tenantId) {
    reportCache.delete(tenantId);
  } else {
    reportCache.clear();
  }
}

export async function runIntegrationDiagnostics(options?: {
  tenantId?: string;
  ping?: boolean;
  refresh?: boolean;
  checkQueue?: boolean;
}): Promise<DiagnosticsReport> {
  const tenantId = options?.tenantId ?? null;
  const ping = options?.ping ?? true;
  const checkQueue = options?.checkQueue ?? true;
  const cacheKey = tenantId ?? '*';

  if (!options?.refresh) {
    const cached = reportCache.get(cacheKey);
    if (cached && Date.now() - cached.at < REPORT_TTL_MS) {
      return cached.report;
    }
  }

  const pieceScan = scanPieces();
  const tenantFilter = tenantId ? { tenantId } : {};

  const [integrationRows, ruleRows, failures] = await Promise.all([
    prisma.tenantIntegration.findMany({
      where: { ...tenantFilter },
      orderBy: { updatedAt: 'desc' }
    }),
    prisma.automationRule.findMany({
      where: { ...tenantFilter, isActive: true },
      orderBy: { createdAt: 'desc' }
    }),
    listRecentExecutions({ ...(tenantId ? { tenantId } : {}), status: 'FAILED', limit: 15 })
  ]);

  const issues: DiagnosticIssue[] = [];

  for (const failedPiece of pieceScan.failed.slice(0, 20)) {
    issues.push({
      kind: 'PIECE_LOAD',
      appKey: failedPiece.appKey,
      actionKey: null,
      ruleId: null,
      code: 'PIECE_LOAD_FAILED',
      message: `${failedPiece.appKey}: ${failedPiece.error}`,
      hint: 'Recompile this piece with npm run pieces:compile.',
      fixAction: 'RETRY'
    });
  }

  const integrations: DiagnosticsReport['integrations'] = [];
  for (const row of integrationRows) {
    const resolved = universalIntegrations.resolvePiece(row.appKey);
    const displayName = resolved
      ? getCompiledPieceMeta(resolved.appKey)?.displayName ?? resolved.appKey
      : row.appKey;
    const connected = row.status === OAuthStatus.CONNECTED;
    const base = {
      appKey: row.appKey,
      displayName,
      status: row.status,
      expiresAt: row.expiresAt ? row.expiresAt.toISOString() : null,
      refreshed: false,
      pingActionKey: null as string | null,
      healthy: connected,
      errorCode: null as string | null,
      errorMessage: null as string | null
    };

    if (row.status === OAuthStatus.NEEDS_REAUTH || row.status === OAuthStatus.EXPIRED) {
      base.healthy = false;
      base.errorCode = 'AUTH_EXPIRED';
      base.errorMessage = 'Stored OAuth credentials are no longer valid';
      issues.push({
        kind: 'INTEGRATION',
        appKey: row.appKey,
        actionKey: null,
        ruleId: null,
        code: 'AUTH_EXPIRED',
        message: `${displayName} needs to be reconnected`,
        hint: 'Tap Reconnect to grant access again.',
        fixAction: 'RECONNECT'
      });
    } else if (connected && ping) {
      const preflight = await universalIntegrations
        .refreshIntegrationToken(tenantId ?? row.tenantId, row.appKey)
        .catch(() => ({ refreshed: false, needsReauth: true, credentials: null }));
      base.refreshed = Boolean(preflight.refreshed);

      if (preflight.needsReauth) {
        base.healthy = false;
        base.errorCode = 'AUTH_EXPIRED';
        base.errorMessage = 'Token refresh was rejected by the provider';
        issues.push({
          kind: 'INTEGRATION',
          appKey: row.appKey,
          actionKey: null,
          ruleId: null,
          code: 'AUTH_EXPIRED',
          message: `${displayName} token refresh failed`,
          hint: 'Tap Reconnect to grant access again.',
          fixAction: 'RECONNECT'
        });
      } else {
        const actionKey = pickSafeReadAction(row.appKey);
        base.pingActionKey = actionKey;
        if (!actionKey) {
          base.healthy = true;
        } else {
          const probe = await pingWithTimeout(tenantId ?? row.tenantId, row.appKey, actionKey);
          base.healthy = probe.ok;
          base.errorCode = probe.errorCode;
          base.errorMessage = probe.errorMessage;
          if (!probe.ok) {
            issues.push({
              kind: 'INTEGRATION',
              appKey: row.appKey,
              actionKey,
              ruleId: null,
              code: probe.errorCode ?? 'UPSTREAM_API_ERROR',
              message: `${displayName} read check failed: ${probe.errorMessage ?? 'unknown error'}`,
              hint:
                probe.errorCode === 'AUTH_EXPIRED'
                  ? 'Tap Reconnect to grant access again.'
                  : 'Tap Retry. If it fails again, check the provider status page.',
              fixAction: probe.errorCode === 'AUTH_EXPIRED' ? 'RECONNECT' : 'RETRY'
            });
          }
        }
      }
    }

    integrations.push(base);
  }

  const automations: DiagnosticsReport['automations'] = [];
  for (const rule of ruleRows) {
    const problems: string[] = [];
    const meta = getCompiledPieceMeta(rule.actionAppKey);
    if (!meta) {
      problems.push(`Action app "${rule.actionAppKey}" is not in the compiled catalog`);
    } else if (!meta.actions.some((action) => action.key === rule.actionKey)) {
      problems.push(`Action "${rule.actionKey}" does not exist on ${rule.actionAppKey}`);
    }

    const lastPolledAt = rule.lastPolledAt?.getTime() ?? null;
    const nextRunAt = lastPolledAt ? new Date(lastPolledAt + 60_000) : null;
    if (!nextRunAt) {
      problems.push('No poll or run timestamp yet');
    } else if (Date.now() - lastPolledAt! > 5 * 60 * 1000) {
      problems.push('Schedule looks stale (no run in the last 5 minutes)');
    }

    if (rule.lastError) {
      problems.push(`Last run failed: ${rule.lastError}`);
    }

    const healthy = problems.length === 0;
    automations.push({
      id: rule.id,
      tenantId: rule.tenantId,
      name: rule.name,
      appKey: rule.actionAppKey,
      actionKey: rule.actionKey,
      isActive: rule.isActive,
      healthy,
      nextRunAt: nextRunAt ? nextRunAt.toISOString() : null,
      lastError: rule.lastError,
      problems
    });

    if (!healthy) {
      issues.push({
        kind: 'AUTOMATION',
        appKey: rule.actionAppKey,
        actionKey: rule.actionKey,
        ruleId: rule.id,
        code: rule.lastError ? 'AUTOMATION_RUN_FAILED' : 'AUTOMATION_MISCONFIGURED',
        message: `${rule.name}: ${problems[0] ?? 'invalid rule'}`,
        hint: 'Tap Retry or fix the rule target.',
        fixAction: 'RETRY'
      });
    }
  }

  let queueReady = false;
  try {
    queueReady = isQueueReady();
    if (queueReady) {
      const schedules = await boss.getSchedules().catch(() => []);
      if (!schedules.some((schedule) => schedule.name === 'automation.poll-sweep')) {
        issues.push({
          kind: 'AUTOMATION',
          appKey: null,
          actionKey: null,
          ruleId: null,
          code: 'SCHEDULE_MISSING',
          message: 'The automation poll sweep is not registered',
          hint: 'Restart the server so the scheduler re-registers.',
          fixAction: 'RETRY'
        });
      }
    }
  } catch (err) {
    logger.warn({ err }, 'Could not read pg-boss schedules');
    queueReady = false;
  }

  const integrationsPass = integrations.every((row) => row.healthy);
  const automationsPass = automations.every((row) => row.healthy);
  const piecesPass = pieceScan.failed.length === 0;
  const queuePass = checkQueue ? queueReady : true;
  const failCount = issues.length;

  const report: DiagnosticsReport = {
    generatedAt: new Date().toISOString(),
    scope: { tenantId },
    queueReady,
    pieces: {
      total: pieceScan.total,
      loaded: pieceScan.loaded,
      failed: pieceScan.failed
    },
    integrations,
    automations,
    failures,
    issues,
    summary: {
      pass: piecesPass && integrationsPass && automationsPass && queuePass,
      piecesPass,
      integrationsPass,
      automationsPass,
      okCount: integrations.filter((row) => row.healthy).length + automations.filter((row) => row.healthy).length,
      failCount
    }
  };

  reportCache.set(cacheKey, { at: Date.now(), report });
  return report;
}

export function formatDiagnosticsTable(report: DiagnosticsReport): string {
  const lines: string[] = [];
  const pad = (value: string, width: number): string =>
    value.length >= width ? value.slice(0, width) : value.padEnd(width, ' ');

  lines.push(
    `Diagnostics ${report.generatedAt} · scope: ${report.scope.tenantId ?? 'all tenants'} · queue: ${
      report.queueReady ? 'up' : 'down'
    }`
  );
  lines.push('');
  lines.push(`${pad('SECTION', 12)} ${pad('TARGET', 34)} ${pad('STATUS', 10)} DETAIL`);
  lines.push('-'.repeat(100));
  lines.push(
    `${pad('PIECES', 12)} ${pad(`${report.pieces.loaded}/${report.pieces.total}`, 34)} ${pad(
      report.summary.piecesPass ? 'PASS' : 'FAIL',
      10
    )} ${report.pieces.failed.length} failed to load`
  );
  for (const integration of report.integrations) {
    lines.push(
      `${pad('INTEGRATION', 12)} ${pad(integration.appKey, 34)} ${pad(
        integration.healthy ? 'PASS' : 'FAIL',
        10
      )} ${integration.healthy ? integration.status : `${integration.errorCode ?? ''} ${integration.errorMessage ?? ''}`.trim()}`
    );
  }
  for (const automation of report.automations) {
    lines.push(
      `${pad('AUTOMATION', 12)} ${pad(automation.name.slice(0, 34), 34)} ${pad(
        automation.healthy ? 'PASS' : 'FAIL',
        10
      )} ${automation.healthy ? `next ${automation.nextRunAt ?? 'n/a'}` : automation.problems.join('; ')}`
    );
  }
  lines.push('');
  lines.push(
    `Summary: ${report.summary.pass ? 'PASS' : 'FAIL'} · ${report.summary.okCount} healthy · ${report.summary.failCount} issue(s)`
  );
  if (report.issues.length > 0) {
    lines.push('');
    for (const issue of report.issues) {
      lines.push(
        `- [${issue.kind}] ${issue.appKey ?? ''}${issue.actionKey ? `.${issue.actionKey}` : ''}: ${issue.message} → ${issue.hint}`
      );
    }
  }
  return lines.join('\n');
}
