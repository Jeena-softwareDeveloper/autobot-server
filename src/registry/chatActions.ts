import { AppError, errorMessage } from '../lib/errors';
import { createPendingAction } from '../domain/pending';
import { appStatus, getApp, searchApps } from './appRegistry';
import { getConnection, listConnections } from './connections';
import { executeAction, findAction, isExecutable, validateInputs, type ExecutionSource } from './executor';
import { actionPreviewWidget, connectAppWidget, guidedQuestionsForAction, type UiWidget } from './widgets';

export type ActionOutcome =
  | { status: 'NEEDS_CONNECTION'; widget: UiWidget; message: string }
  | { status: 'NEEDS_INPUT'; widget: UiWidget; message: string; missing: string[] }
  | { status: 'PENDING_APPROVAL'; widget: UiWidget; message: string; pendingActionId: string }
  | { status: 'EXECUTED'; widget: UiWidget; message: string; result: Record<string, unknown>; invalidateScreens: string[] }
  | { status: 'ERROR'; message: string; code: string };

/**
 * Single path from "run app X action Y with these inputs" to a chat card. Every decision —
 * connection, missing inputs, approval, execution — comes from the app's registry metadata.
 */
export async function prepareAppAction(params: {
  tenantId: string;
  profileId: string;
  appKey: string;
  actionKey: string;
  inputs: Record<string, unknown>;
  summaryTitle?: string;
  goal?: string;
  source?: ExecutionSource;
}): Promise<ActionOutcome> {
  const app = await getApp(params.appKey, params.tenantId);
  if (!app || app.hidden) return { status: 'ERROR', code: 'APP_NOT_FOUND', message: `No app called "${params.appKey}". Use lookup_app_schema to search.` };
  let action;
  try {
    action = findAction(app, params.actionKey);
  } catch {
    return {
      status: 'ERROR',
      code: 'ACTION_NOT_FOUND',
      message: `${app.displayName} actions: ${app.actions.slice(0, 20).map((a) => a.key).join(', ')}`
    };
  }

  const connection = app.source === 'mcp' ? null : await getConnection(params.tenantId, app.appKey);
  const status = app.source === 'mcp' ? 'CONNECTED' : appStatus(app, connection ?? undefined);
  if (app.auth.authType !== 'NONE' && status !== 'CONNECTED') {
    const connections = await listConnections(params.tenantId);
    const alternatives = await searchApps(params.tenantId, `${app.category} ${action.name}`, 4);
    return {
      status: 'NEEDS_CONNECTION',
      widget: connectAppWidget(app, {
        requestedGoal: params.goal ?? action.name,
        alternatives,
        connected: new Set([...connections.values()].filter((c) => c.status === 'CONNECTED').map((c) => c.appKey))
      }),
      message:
        status === 'MANAGED_READY'
          ? `${app.displayName} can be switched on in one tap with platform keys. A connect card is shown to the owner.`
          : `${app.displayName} is not connected yet. A connect card is shown to the owner.`
    };
  }

  if (!isExecutable(action)) {
    return {
      status: 'ERROR',
      code: 'ACTION_NOT_EXECUTABLE',
      message: `${app.displayName} · ${action.name} is listed in the catalog but has no runtime yet (needs an MCP server or HTTP steps).`
    };
  }

  const validation = validateInputs(action, params.inputs);
  if (validation.missing.length > 0 || validation.invalid.length > 0) {
    const keys = [...validation.missing.map((m) => m.key), ...validation.invalid.map((i) => i.key)];
    return {
      status: 'NEEDS_INPUT',
      widget: guidedQuestionsForAction(app, action, keys, validation.values),
      missing: keys,
      message: `Need: ${keys.map((k) => action.props[k]?.displayName ?? k).join(', ')}. A form is shown to the owner.`
    };
  }

  if (action.requiresApproval && params.source !== 'APPROVAL') {
    const pendingActionId = await createPendingAction({
      tenantId: params.tenantId,
      profileId: params.profileId,
      appKey: app.appKey,
      actionKey: action.key,
      inputs: validation.values,
      ...(params.summaryTitle ? { summaryTitle: params.summaryTitle } : {})
    });
    return {
      status: 'PENDING_APPROVAL',
      pendingActionId,
      widget: actionPreviewWidget({ app, action, inputs: validation.values, pendingActionId, summaryTitle: params.summaryTitle }),
      message: `Preview created for ${app.displayName} · ${action.name}. It runs only after the owner taps Approve.`
    };
  }

  try {
    const out = await executeAction({
      tenantId: params.tenantId,
      profileId: params.profileId,
      appKey: app.appKey,
      actionKey: action.key,
      inputs: validation.values,
      source: params.source ?? 'CHAT'
    });
    return {
      status: 'EXECUTED',
      result: out.result,
      invalidateScreens: out.invalidateScreens,
      widget: actionPreviewWidget({ app, action, inputs: validation.values, executed: true, result: out.result, summaryTitle: params.summaryTitle }),
      message: `${action.name} done${out.demo ? ' (demo mode)' : ''}. Result: ${JSON.stringify(out.result).slice(0, 1500)}`
    };
  } catch (error) {
    return { status: 'ERROR', code: error instanceof AppError ? error.code : 'PROVIDER_ERROR', message: errorMessage(error) };
  }
}
