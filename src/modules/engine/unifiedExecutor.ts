import { logger } from '../../config/logger.js';
import { pgPool } from '../../config/prisma.js';
import { AppError } from '../../utils/appError.js';
import {
  getCompiledPieceMeta,
  type CompiledActionMeta,
  type CompiledPropMeta
} from './compiledPieceLoader.js';
import { universalIntegrations } from './universalIntegrations.js';

export type UnifiedExecutionSource = 'CHAT' | 'AUTOMATION' | 'SCHEDULE' | 'DASHBOARD';

export type UnifiedErrorCode =
  | 'AUTH_EXPIRED'
  | 'MISSING_REQUIRED_PROP'
  | 'RATE_LIMIT'
  | 'UPSTREAM_API_ERROR'
  | 'UNKNOWN_ACTION'
  | 'INTEGRATION_NOT_CONNECTED'
  | 'UNKNOWN_INTEGRATION'
  | 'INTERNAL_ERROR';

export interface ExecuteUnifiedActionInput {
  tenantId: string;
  appKey: string;
  actionKey: string;
  rawProps?: Record<string, unknown> | null;
  source: UnifiedExecutionSource;
  ruleId?: string | null;
}

export interface CoercedPropsResult {
  props: Record<string, unknown>;
  coercedKeys: string[];
  strippedKeys: string[];
  missingRequiredKeys: string[];
}

export interface UnifiedErrorInfo {
  code: UnifiedErrorCode;
  statusCode: number;
  message: string;
  hint: string;
}

const REFRESH_WINDOW_MS = 5 * 60 * 1000;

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

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function toFiniteNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim().replace(/,/g, '');
    if (trimmed.length === 0) {
      return undefined;
    }
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function toBoolean(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'number') {
    return value === 1 ? true : value === 0 ? false : undefined;
  }
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (['true', '1', 'yes', 'on'].includes(normalized)) {
      return true;
    }
    if (['false', '0', 'no', 'off'].includes(normalized)) {
      return false;
    }
  }
  return undefined;
}

function coerceValue(prop: CompiledPropMeta | undefined, value: unknown): { value: unknown; coerced: boolean } {
  if (value === undefined || value === null || !prop) {
    return { value, coerced: false };
  }

  switch (prop.type) {
    case 'NUMBER': {
      const num = toFiniteNumber(value);
      return typeof num === 'number' && num !== value ? { value: num, coerced: true } : { value, coerced: false };
    }
    case 'CHECKBOX': {
      const flag = toBoolean(value);
      return typeof flag === 'boolean' && flag !== value ? { value: flag, coerced: true } : { value, coerced: false };
    }
    case 'ARRAY':
    case 'MULTI_SELECT_DROPDOWN':
    case 'STATIC_MULTI_SELECT_DROPDOWN': {
      if (Array.isArray(value)) {
        return { value, coerced: false };
      }
      if (typeof value === 'string') {
        const parts = value
          .split(',')
          .map((part) => part.trim())
          .filter((part) => part.length > 0);
        return { value: parts.length > 0 ? parts : [], coerced: true };
      }
      if (value && typeof value === 'object') {
        return { value: [value], coerced: true };
      }
      return { value: [value], coerced: true };
    }
    case 'JSON': {
      if (typeof value !== 'string') {
        return { value, coerced: false };
      }
      try {
        return { value: JSON.parse(value), coerced: true };
      } catch {
        return { value, coerced: false };
      }
    }
    case 'DATE_TIME': {
      if (value instanceof Date) {
        return { value: value.toISOString(), coerced: true };
      }
      if (typeof value === 'number' || typeof value === 'string') {
        const parsed = new Date(value);
        if (!Number.isNaN(parsed.getTime())) {
          return { value: parsed.toISOString(), coerced: true };
        }
      }
      return { value, coerced: false };
    }
    default:
      return { value, coerced: false };
  }
}

function findActionMeta(appKey: string, actionKey: string): CompiledActionMeta | null {
  const meta = getCompiledPieceMeta(appKey);
  if (!meta) {
    return null;
  }
  return meta.actions.find((action) => action.key === actionKey) ?? null;
}

export function coercePropsToPieceSchema(params: {
  actionKey: string;
  rawProps: Record<string, unknown> | null | undefined;
  actionMeta: CompiledActionMeta | null;
}): CoercedPropsResult {
  const input = isPlainRecord(params.rawProps) ? params.rawProps : {};
  const actionMeta = params.actionMeta;
  const props: Record<string, unknown> = {};
  const coercedKeys: string[] = [];
  const strippedKeys: string[] = [];
  const missingRequiredKeys: string[] = [];

  if (!actionMeta) {
    return { props: { ...input }, coercedKeys, strippedKeys, missingRequiredKeys };
  }

  for (const [key, rawValue] of Object.entries(input)) {
    const prop = actionMeta.props[key];
    if (!prop) {
      strippedKeys.push(key);
      continue;
    }
    if (rawValue === undefined) {
      continue;
    }
    if (rawValue === null && !prop.required) {
      strippedKeys.push(key);
      continue;
    }
    const { value, coerced } = coerceValue(prop, rawValue);
    props[key] = value;
    if (coerced) {
      coercedKeys.push(key);
    }
  }

  for (const [key, prop] of Object.entries(actionMeta.props)) {
    if (!prop.required || prop.type === 'MARKDOWN') {
      continue;
    }
    if (prop.defaultValue !== undefined && props[key] === undefined) {
      props[key] = prop.defaultValue;
      continue;
    }
    const value = props[key];
    const isEmpty =
      value === undefined ||
      value === null ||
      (typeof value === 'string' && value.trim().length === 0) ||
      (Array.isArray(value) && value.length === 0);
    if (isEmpty) {
      missingRequiredKeys.push(key);
    }
  }

  return { props, coercedKeys, strippedKeys, missingRequiredKeys };
}

function statusFromError(err: unknown): number | undefined {
  if (err instanceof AppError) {
    return err.statusCode;
  }
  if (isPlainRecord(err)) {
    const response = isPlainRecord(err['response']) ? err['response'] : null;
    const direct = err['statusCode'] ?? err['status'] ?? response?.['status'];
    if (typeof direct === 'number') {
      return direct;
    }
    const data = isPlainRecord(err['data']) ? err['data'] : null;
    if (typeof data?.['status'] === 'number') {
      return data['status'] as number;
    }
  }
  return undefined;
}

export function classifyExecutionError(err: unknown): UnifiedErrorInfo {
  const message = err instanceof Error ? err.message : typeof err === 'string' ? err : 'Unknown execution error';
  const lower = message.toLowerCase();
  const status = statusFromError(err);

  if (err instanceof AppError && err.code === 'MISSING_REQUIRED_PROP') {
    return {
      code: 'MISSING_REQUIRED_PROP',
      statusCode: 400,
      message,
      hint: 'Ask for the missing value, or pick a default for the required field.'
    };
  }
  if (status === 429 || lower.includes('rate limit') || lower.includes('too many requests')) {
    return {
      code: 'RATE_LIMIT',
      statusCode: 429,
      message,
      hint: 'Wait for the provider quota window to reset, then retry.'
    };
  }
  if (
    status === 401 ||
    status === 403 ||
    lower.includes('invalid_grant') ||
    lower.includes('invalid_token') ||
    lower.includes('token expired') ||
    lower.includes('unauthorized') ||
    lower.includes('reauth')
  ) {
    return {
      code: 'AUTH_EXPIRED',
      statusCode: 401,
      message,
      hint: 'Reconnect this app to refresh its OAuth token.'
    };
  }
  if (status === 400 && (lower.includes('required') || lower.includes('missing'))) {
    return {
      code: 'MISSING_REQUIRED_PROP',
      statusCode: 400,
      message,
      hint: 'Add the required action field and retry.'
    };
  }
  if (lower.includes('not connected')) {
    return {
      code: 'INTEGRATION_NOT_CONNECTED',
      statusCode: 400,
      message,
      hint: 'Connect this app for the workspace first.'
    };
  }
  if (lower.includes('unknown action') || lower.includes('unknown integration')) {
    return {
      code: 'UNKNOWN_ACTION',
      statusCode: 404,
      message,
      hint: 'Choose a valid action from the app catalog.'
    };
  }
  if (status && status >= 400) {
    return {
      code: 'UPSTREAM_API_ERROR',
      statusCode: status,
      message,
      hint: 'Check the provider payload and try again.'
    };
  }
  return {
    code: 'INTERNAL_ERROR',
    statusCode: 500,
    message,
    hint: 'Retry the action; if it fails again, check the server log.'
  };
}

function buildAppError(info: UnifiedErrorInfo): AppError {
  return new AppError(info.statusCode, info.code, `${info.message} — ${info.hint}`, { hint: info.hint });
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

export async function executeUnifiedAction(
  input: ExecuteUnifiedActionInput
): Promise<Record<string, unknown>> {
  const startedAt = Date.now();
  const rawProps = isPlainRecord(input.rawProps) ? input.rawProps : {};

  const resolved = universalIntegrations.resolvePiece(input.appKey);
  if (!resolved) {
    const info: UnifiedErrorInfo = {
      code: 'UNKNOWN_INTEGRATION',
      statusCode: 404,
      message: `Unknown integration: ${input.appKey}`,
      hint: 'Pick an app from the catalog.'
    };
    await recordExecution({ input, status: 'FAILED', durationMs: 0, error: info });
    throw buildAppError(info);
  }

  // 1. Automatic pre-flight OAuth2 refresh
  try {
    const preflight = await universalIntegrations.refreshIntegrationToken(input.tenantId, resolved.appKey);
    if (preflight.needsReauth) {
      const info: UnifiedErrorInfo = {
        code: 'AUTH_EXPIRED',
        statusCode: 401,
        message: preflight.reason ?? 'OAuth token expired and could not be refreshed',
        hint: 'Reconnect this app to grant access again.'
      };
      await recordExecution({
        input,
        status: 'FAILED',
        durationMs: Date.now() - startedAt,
        error: info
      });
      throw buildAppError(info);
    }
  } catch (err) {
    if (err instanceof AppError && err.code === 'AUTH_EXPIRED') {
      throw err;
    }
    logger.warn({ err, appKey: resolved.appKey, tenantId: input.tenantId }, 'Pre-flight token refresh failed');
  }

  // 2. Schema-driven prop coercion
  const actionMeta = findActionMeta(resolved.appKey, input.actionKey);
  const coerced = coercePropsToPieceSchema({
    actionKey: input.actionKey,
    rawProps,
    actionMeta
  });

  if (coerced.missingRequiredKeys.length > 0) {
    const info: UnifiedErrorInfo = {
      code: 'MISSING_REQUIRED_PROP',
      statusCode: 400,
      message: `Missing required props for ${resolved.appKey}.${input.actionKey}: ${coerced.missingRequiredKeys.join(', ')}`,
      hint: 'Ask for the missing value, then retry.'
    };
    await recordExecution({
      input,
      status: 'FAILED',
      durationMs: Date.now() - startedAt,
      error: info
    });
    throw buildAppError(info);
  }

  // 3. Execute and classify errors
  try {
    const result = await universalIntegrations.executeAction(
      input.tenantId,
      resolved.appKey,
      input.actionKey,
      coerced.props
    );
    const durationMs = Date.now() - startedAt;
    await recordExecution({ input, status: 'SUCCESS', durationMs, output: result });
    return result;
  } catch (err) {
    const info = classifyExecutionError(err);
    if (info.code === 'AUTH_EXPIRED') {
      await universalIntegrations
        .markIntegrationNeedsReauth(input.tenantId, resolved.appKey, info.message)
        .catch(() => undefined);
    }
    await recordExecution({ input, status: 'FAILED', durationMs: Date.now() - startedAt, error: info });
    logger.warn(
      {
        appKey: resolved.appKey,
        actionKey: input.actionKey,
        source: input.source,
        code: info.code,
        err
      },
      'Unified action execution failed'
    );
    if (err instanceof AppError && err.code === info.code) {
      throw err;
    }
    throw buildAppError(info);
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
