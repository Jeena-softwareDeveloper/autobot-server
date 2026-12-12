import { json, query } from '../db/pool';
import { AppError, errorMessage } from '../lib/errors';
import { render } from '../lib/template';
import { businessContext, getTenant } from '../domain/tenants';
import { getApp, managedMode, resolveOAuthClient } from './appRegistry';
import { ensureFreshConnection, getConnection } from './connections';
import { runEffects } from './effects';
import { ProviderError, runHttpSteps } from './httpRunner';
import { callMcpTool } from './mcp';
import { runResolvers } from './resolvers';
import type { ActionDefinition, AppDefinition, PropSchema } from './types';

export type ExecutionSource = 'CHAT' | 'APPROVAL' | 'WORKFLOW' | 'DASHBOARD' | 'API' | 'WEBHOOK';

export interface ValidationResult {
  values: Record<string, unknown>;
  missing: Array<{ key: string; prop: PropSchema }>;
  invalid: Array<{ key: string; reason: string }>;
}

function coerce(prop: PropSchema, value: unknown): { value?: unknown; error?: string } {
  if (value === undefined || value === null || value === '') return {};
  switch (prop.type) {
    case 'NUMBER': {
      const n = typeof value === 'number' ? value : Number(String(value).replace(/[^\d.-]/g, ''));
      return Number.isFinite(n) ? { value: n } : { error: 'must be a number' };
    }
    case 'CHECKBOX':
      return { value: value === true || value === 'true' || value === 'yes' || value === 1 };
    case 'ARRAY':
      return { value: Array.isArray(value) ? value : String(value).split(',').map((s) => s.trim()).filter(Boolean) };
    case 'STATIC_DROPDOWN': {
      if (!prop.options?.length) return { value };
      const match = prop.options.find(
        (o) => String(o.value).toLowerCase() === String(value).toLowerCase() || o.label.toLowerCase() === String(value).toLowerCase()
      );
      return match ? { value: match.value } : { error: `must be one of ${prop.options.map((o) => o.label).join(', ')}` };
    }
    default:
      return { value };
  }
}

/** Applies defaults and type coercion from the action's props schema. */
export function validateInputs(action: ActionDefinition, inputs: Record<string, unknown>): ValidationResult {
  const values: Record<string, unknown> = {};
  const missing: ValidationResult['missing'] = [];
  const invalid: ValidationResult['invalid'] = [];
  for (const [key, prop] of Object.entries(action.props)) {
    const { value, error } = coerce(prop, inputs[key] ?? prop.defaultValue);
    if (error) invalid.push({ key, reason: error });
    else if (value !== undefined) values[key] = value;
    else if (prop.required) missing.push({ key, prop });
  }
  // MCP tools and catalog actions may accept inputs beyond the declared props.
  for (const [key, value] of Object.entries(inputs)) {
    if (!(key in action.props) && !key.startsWith('_') && value !== undefined) values[key] = value;
  }
  return { values, missing, invalid };
}

export function findAction(app: AppDefinition, actionKey: string): ActionDefinition {
  const action = app.actions.find((a) => a.key === actionKey);
  if (!action) throw AppError.notFound(`${app.displayName} has no action "${actionKey}"`, 'ACTION_NOT_FOUND');
  return action;
}

export function isExecutable(action: ActionDefinition): boolean {
  return Boolean(action.mcp || action.steps || action.effects?.length);
}

export interface ExecuteParams {
  tenantId: string;
  profileId: string;
  appKey: string;
  actionKey: string;
  inputs: Record<string, unknown>;
  source: ExecutionSource;
}

export interface ExecuteResult {
  executed: true;
  appKey: string;
  actionKey: string;
  demo: boolean;
  result: Record<string, unknown>;
  invalidateScreens: string[];
}

async function logExecution(
  params: ExecuteParams,
  status: 'SUCCESS' | 'FAILED',
  durationMs: number,
  output: unknown,
  error?: { code: string; message: string }
) {
  await query(
    `insert into "UnifiedExecutionLog" (id, "tenantId", "appKey", "actionKey", source, status, "errorCode", "errorMessage",
       "durationMs", "inputJson", "outputJson", "createdAt")
     values (gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::jsonb, now())`,
    [
      params.tenantId,
      params.appKey,
      params.actionKey,
      params.source,
      status,
      error?.code ?? null,
      error?.message?.slice(0, 500) ?? null,
      durationMs,
      json(params.inputs),
      json(output ?? null)
    ]
  ).catch((e) => console.error('[executor] failed to write execution log:', errorMessage(e)));
}

/** Runs any registry action purely from its metadata. Throws AppError on validation/connection problems. */
export async function executeAction(params: ExecuteParams): Promise<ExecuteResult> {
  const startedAt = Date.now();
  const app = await getApp(params.appKey, params.tenantId);
  if (!app) throw AppError.notFound(`Unknown app "${params.appKey}"`, 'APP_NOT_FOUND');
  const action = findAction(app, params.actionKey);
  if (!isExecutable(action)) {
    throw new AppError(
      422,
      'ACTION_NOT_EXECUTABLE',
      `${app.displayName} · ${action.name} has no runtime yet. Register an MCP server for it or add HTTP steps to its registry metadata.`
    );
  }

  const validation = validateInputs(action, params.inputs);
  if (validation.missing.length > 0 || validation.invalid.length > 0) {
    throw AppError.badRequest('Some inputs are missing or invalid', 'INVALID_ACTION_INPUT', {
      missing: validation.missing.map((m) => m.key),
      invalid: validation.invalid
    });
  }

  try {
    let result: Record<string, unknown>;
    let demo = false;

    if (action.mcp) {
      result = await callMcpTool(params.tenantId, action.mcp.serverId, action.mcp.toolName, validation.values);
    } else {
      const tenant = await getTenant(params.tenantId);
      if (!tenant) throw AppError.notFound('Workspace not found', 'TENANT_NOT_FOUND');

      let credentials: Record<string, unknown> = {};
      let metadata: Record<string, unknown> = {};
      const needsAuth = app.auth.authType !== 'NONE' && (action.steps?.length ?? 0) > 0;
      if (needsAuth) {
        const stored = await getConnection(params.tenantId, app.appKey);
        if (stored?.status !== 'CONNECTED') {
          throw new AppError(409, 'APP_NOT_CONNECTED', `${app.displayName} is not connected yet.`, { appKey: app.appKey });
        }
        const connection = app.auth.authType === 'OAUTH2'
          ? await ensureFreshConnection(app, stored, await resolveOAuthClient(app))
          : stored;
        metadata = connection.metadata;
        if (metadata['managed'] && app.managed) {
          const mode = managedMode(app);
          if (!mode) throw AppError.unavailable(`${app.displayName} managed service is not available right now.`);
          demo = mode === 'demo';
          credentials = render(app.managed.credentials, { env: process.env }) as Record<string, unknown>;
        } else {
          credentials = { ...connection.credentials, accessToken: connection.accessToken };
        }
      }

      const ctx: Record<string, unknown> = {
        inputs: validation.values,
        metadata,
        credentials,
        env: process.env,
        tenant,
        business: businessContext(tenant),
        steps: {}
      };
      Object.assign(ctx, await runResolvers(params.tenantId, action.resolve ?? {}, ctx));
      if (action.steps?.length) await runHttpSteps(action.steps, ctx, { demo });
      result = (render(action.result ?? '{{steps}}', ctx) as Record<string, unknown>) ?? {};
      if (!result['providerCallId']) {
        const call = (ctx['steps'] as Record<string, any> | undefined)?.['call'];
        const fallbackId = call?.attempt_id ?? call?.execution_id ?? call?.id ?? call?.call_id;
        if (fallbackId) result['providerCallId'] = String(fallbackId);
      }
      if (demo) result['demo'] = true;

      const invalidate = await runEffects(action.effects ?? [], {
        tenantId: params.tenantId,
        profileId: params.profileId,
        app,
        action,
        inputs: validation.values,
        result,
        ctx,
        source: params.source,
        demo
      });
      await logExecution(params, 'SUCCESS', Date.now() - startedAt, result);
      return { executed: true, appKey: app.appKey, actionKey: action.key, demo, result, invalidateScreens: invalidate };
    }

    await logExecution(params, 'SUCCESS', Date.now() - startedAt, result);
    return { executed: true, appKey: app.appKey, actionKey: action.key, demo, result, invalidateScreens: ['LIVE_ACTIVITIES'] };
  } catch (error) {
    const code = error instanceof AppError ? error.code : error instanceof ProviderError ? 'PROVIDER_ERROR' : 'EXECUTION_FAILED';
    await logExecution(params, 'FAILED', Date.now() - startedAt, null, { code, message: errorMessage(error) });
    if (error instanceof AppError) throw error;
    if (error instanceof ProviderError) {
      throw new AppError(502, 'PROVIDER_ERROR', `${app.displayName}: ${error.message}`, { step: error.stepId, status: error.status });
    }
    throw new AppError(500, 'EXECUTION_FAILED', `${app.displayName} · ${action.name} failed: ${errorMessage(error)}`);
  }
}
