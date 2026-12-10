import { logger } from '../../config/logger.js';
import { pgPool } from '../../config/prisma.js';
import { AppError } from '../../utils/appError.js';
import { getCompiledPieceMeta, type CompiledActionMeta } from './compiledPieceLoader.js';
import {
  classifyExecutionError,
  coercePropsToJsonSchema,
  coercePropsToPieceSchema,
  isPlainRecord,
  type CoercedPropsResult,
  type UnifiedErrorInfo
} from './executionSchema.js';
import { mcpManager } from './mcpManager.js';
import { universalIntegrations } from './universalIntegrations.js';

export {
  classifyExecutionError,
  coercePropsToJsonSchema,
  coercePropsToPieceSchema,
  type CoercedPropsResult,
  type UnifiedErrorCode,
  type UnifiedErrorInfo,
  type UnifiedRecoveryAction
} from './executionSchema.js';

export type UnifiedExecutionSource = 'CHAT' | 'AUTOMATION' | 'WORKFLOW' | 'SCHEDULE' | 'DASHBOARD' | 'MCP';

/** MCP tools are addressed as `appKey = "mcp:<serverId>"`, `actionKey = <toolName>`. */
export const MCP_APP_KEY_PREFIX = 'mcp:';

export function mcpAppKey(serverId: string): string {
  return `${MCP_APP_KEY_PREFIX}${serverId}`;
}

export interface ExecuteUnifiedActionInput {
  tenantId: string;
  appKey: string;
  actionKey: string;
  rawProps?: Record<string, unknown> | null;
  source: UnifiedExecutionSource;
  ruleId?: string | null;
}

let ensureLogTablePromise: Promise<void> | null = null;

export async function ensureExecutionLogTableOnce(): Promise<void> {
  if (!ensureLogTablePromise) {
    ensureLogTablePromise = pgPool
      .query(`
        CREATE TABLE IF NOT EXISTS "UnifiedExecutionLog" (
          "id" UUID NOT NULL DEFAULT gen_random_uuid(),
          "tenantId" UUID NOT NULL,
          "appKey" TEXT NOT NULL,
          "actionKey" TEXT NOT NULL,
          "source" TEXT NOT NULL,
          "status" TEXT NOT NULL,
          "errorCode" TEXT,
          "errorMessage" TEXT,
          "hint" TEXT,
          "durationMs" INTEGER NOT NULL DEFAULT 0,
          "ruleId" TEXT,
          "inputJson" JSONB,
          "outputJson" JSONB,
          "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
          CONSTRAINT "UnifiedExecutionLog_pkey" PRIMARY KEY ("id")
        );
        CREATE INDEX IF NOT EXISTS "UnifiedExecutionLog_tenantId_createdAt_idx"
          ON "UnifiedExecutionLog"("tenantId", "createdAt" DESC);
        CREATE INDEX IF NOT EXISTS "UnifiedExecutionLog_status_createdAt_idx"
          ON "UnifiedExecutionLog"("status", "createdAt" DESC);
      `)
      .then(() => undefined)
      .catch((err) => {
        ensureLogTablePromise = null;
        throw err;
      });
  }
  return ensureLogTablePromise;
}

function findActionMeta(appKey: string, actionKey: string): CompiledActionMeta | null {
  const meta = getCompiledPieceMeta(appKey);
  if (!meta) {
    return null;
  }
  return meta.actions.find((action) => action.key === actionKey) ?? null;
}

function buildAppError(info: UnifiedErrorInfo): AppError {
  return new AppError(info.statusCode, info.code, `${info.message} — ${info.hint}`, {
    hint: info.hint,
    recovery: info.recovery
  });
}

function missingPropsError(target: string, coerced: CoercedPropsResult): UnifiedErrorInfo {
  return {
    code: 'MISSING_REQUIRED_PROP',
    statusCode: 400,
    message: `Missing required props for ${target}: ${coerced.missingRequiredKeys.join(', ')}`,
    hint: 'Share the missing detail and Jeenu will retry.',
    recovery: 'ASK_FOR_INPUT'
  };
}

async function recordExecution(params: {
  input: ExecuteUnifiedActionInput;
  status: 'SUCCESS' | 'FAILED';
  durationMs: number;
  output?: unknown;
  error?: UnifiedErrorInfo;
}): Promise<void> {
  try {
    await ensureExecutionLogTableOnce();
    await pgPool.query(
      `INSERT INTO "UnifiedExecutionLog"
        ("tenantId", "appKey", "actionKey", "source", "status", "errorCode", "errorMessage", "hint", "durationMs", "ruleId", "inputJson", "outputJson")
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12::jsonb)`,
      [
        params.input.tenantId,
        params.input.appKey,
        params.input.actionKey,
        params.input.source,
        params.status,
        params.error?.code ?? null,
        params.error?.message ?? null,
        params.error?.hint ?? null,
        Math.round(params.durationMs),
        params.input.ruleId ?? null,
        JSON.stringify(params.input.rawProps ?? {}),
        params.status === 'SUCCESS' ? JSON.stringify(params.output ?? {}) : null
      ]
    );
  } catch (err) {
    logger.warn({ err }, 'Failed to record unified execution log');
  }
}

async function fail(
  input: ExecuteUnifiedActionInput,
  startedAt: number,
  info: UnifiedErrorInfo,
  err?: unknown
): Promise<never> {
  await recordExecution({ input, status: 'FAILED', durationMs: Date.now() - startedAt, error: info });
  logger.warn(
    { appKey: input.appKey, actionKey: input.actionKey, source: input.source, code: info.code, err },
    'Unified action execution failed'
  );
  if (err instanceof AppError && err.code === info.code) {
    throw err;
  }
  throw buildAppError(info);
}

function mcpToolErrorText(result: Record<string, unknown>): string {
  const content = Array.isArray(result['content']) ? result['content'] : [];
  const text = content
    .map((part) => (isPlainRecord(part) && typeof part['text'] === 'string' ? part['text'] : ''))
    .filter(Boolean)
    .join(' ')
    .trim();
  return text || 'MCP tool reported an error';
}

async function executeMcpTool(
  input: ExecuteUnifiedActionInput,
  rawProps: Record<string, unknown>,
  startedAt: number
): Promise<Record<string, unknown>> {
  const serverId = input.appKey.slice(MCP_APP_KEY_PREFIX.length);
  const tools = await mcpManager.listTenantMcpTools(input.tenantId).catch(() => []);
  const tool = tools.find((t) => t.serverId === serverId && t.toolName === input.actionKey);
  const coerced = coercePropsToJsonSchema({ rawProps, schema: tool?.inputSchema ?? null });
  if (coerced.missingRequiredKeys.length > 0) {
    return fail(input, startedAt, missingPropsError(`${tool?.serverName ?? 'MCP'}.${input.actionKey}`, coerced));
  }

  let result: Record<string, unknown>;
  try {
    result = await mcpManager.callTenantMcpTool(input.tenantId, serverId, input.actionKey, coerced.props);
  } catch (err) {
    return fail(input, startedAt, classifyExecutionError(err, { isMcp: true }), err);
  }
  if (result['isError'] === true) {
    return fail(input, startedAt, classifyExecutionError(new Error(mcpToolErrorText(result)), { isMcp: true }));
  }
  await recordExecution({ input, status: 'SUCCESS', durationMs: Date.now() - startedAt, output: result });
  return result;
}

/**
 * The one execution pipeline for chat tool calls, workflows, automation rules, schedules,
 * live-dashboard buttons and MCP tools:
 *   1. pre-flight OAuth2 refresh through the piece's `tokenUrl` (persisted encrypted),
 *   2. schema-driven prop coercion (piece props or MCP JSON Schema),
 *   3. execution with one forced-refresh retry on 401,
 *   4. structured error classification with a hint and a recovery action, logged per run.
 */
export async function executeUnifiedAction(
  input: ExecuteUnifiedActionInput
): Promise<Record<string, unknown>> {
  const startedAt = Date.now();
  const rawProps = isPlainRecord(input.rawProps) ? input.rawProps : {};

  if (input.appKey.startsWith(MCP_APP_KEY_PREFIX)) {
    return executeMcpTool(input, rawProps, startedAt);
  }

  const resolved = universalIntegrations.resolvePiece(input.appKey);
  if (!resolved) {
    return fail(input, startedAt, {
      code: 'UNKNOWN_INTEGRATION',
      statusCode: 404,
      message: `Unknown integration: ${input.appKey}`,
      hint: 'Pick an app from the catalog.',
      recovery: 'PICK_ANOTHER_ACTION'
    });
  }

  try {
    const preflight = await universalIntegrations.refreshIntegrationToken(input.tenantId, resolved.appKey);
    if (preflight.needsReauth) {
      return fail(input, startedAt, {
        code: 'AUTH_EXPIRED',
        statusCode: 401,
        message: preflight.reason ?? 'OAuth token expired and could not be refreshed',
        hint: 'Reconnect this app to refresh access.',
        recovery: 'RECONNECT_APP'
      });
    }
  } catch (err) {
    if (err instanceof AppError && err.code === 'AUTH_EXPIRED') {
      throw err;
    }
    logger.warn({ err, appKey: resolved.appKey, tenantId: input.tenantId }, 'Pre-flight token refresh failed');
  }

  const actionMeta = findActionMeta(resolved.appKey, input.actionKey);
  const coerced = coercePropsToPieceSchema({ actionKey: input.actionKey, rawProps, actionMeta });
  if (coerced.missingRequiredKeys.length > 0) {
    return fail(input, startedAt, missingPropsError(`${resolved.appKey}.${input.actionKey}`, coerced));
  }

  const run = () =>
    universalIntegrations.executeAction(input.tenantId, resolved.appKey, input.actionKey, coerced.props);

  try {
    const result = await run();
    await recordExecution({ input, status: 'SUCCESS', durationMs: Date.now() - startedAt, output: result });
    return result;
  } catch (firstErr) {
    let err: unknown = firstErr;
    let info = classifyExecutionError(err);

    // The stored expiry can be wrong (revoked/rotated token): refresh once and retry before giving up.
    if (info.code === 'AUTH_EXPIRED' && info.statusCode === 401) {
      const refreshed = await universalIntegrations
        .refreshIntegrationToken(input.tenantId, resolved.appKey, { force: true })
        .catch(() => null);
      if (refreshed?.refreshed) {
        try {
          const result = await run();
          await recordExecution({ input, status: 'SUCCESS', durationMs: Date.now() - startedAt, output: result });
          return result;
        } catch (retryErr) {
          err = retryErr;
          info = classifyExecutionError(retryErr);
        }
      }
    }

    if (info.code === 'AUTH_EXPIRED') {
      await universalIntegrations
        .markIntegrationNeedsReauth(input.tenantId, resolved.appKey, info.message)
        .catch(() => undefined);
    }
    return fail(input, startedAt, info, err);
  }
}

export interface ExecutionLogRow {
  id: string;
  appKey: string;
  actionKey: string;
  source: string;
  status: string;
  errorCode: string | null;
  errorMessage: string | null;
  hint: string | null;
  durationMs: number;
  ruleId: string | null;
  createdAt: Date;
}

export async function listRecentExecutions(params: {
  tenantId?: string;
  appKey?: string;
  status?: 'SUCCESS' | 'FAILED';
  limit?: number;
}): Promise<ExecutionLogRow[]> {
  await ensureExecutionLogTableOnce();
  const where: string[] = [];
  const values: unknown[] = [];
  if (params.tenantId) {
    values.push(params.tenantId);
    where.push(`"tenantId" = $${values.length}`);
  }
  if (params.appKey) {
    values.push(params.appKey);
    where.push(`"appKey" = $${values.length}`);
  }
  if (params.status) {
    values.push(params.status);
    where.push(`"status" = $${values.length}`);
  }
  values.push(Math.min(params.limit ?? 20, 100));
  const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const result = await pgPool.query<ExecutionLogRow>(
    `SELECT "id", "appKey", "actionKey", "source", "status", "errorCode", "errorMessage", "hint",
            "durationMs", "ruleId", "createdAt"
     FROM "UnifiedExecutionLog"
     ${clause}
     ORDER BY "createdAt" DESC
     LIMIT $${values.length}`,
    values
  );
  return result.rows;
}
