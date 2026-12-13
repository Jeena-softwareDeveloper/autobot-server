import { managedMode } from './appRegistry';
import type { ActionDefinition, AppDefinition, PropSchema } from './types';

export type UiWidget = { type: string; data: Record<string, unknown> };

export function intentForWidget(widget: UiWidget | null): string {
  switch (widget?.type) {
    case 'CONNECT_APP':
      return 'CONNECT_APP';
    case 'GUIDED_QUESTIONS':
      return 'ASK_QUESTIONS';
    case 'ACTION_PREVIEW':
      return 'ACTION_EXECUTION';
    case 'GENERATIVE_UI':
      return 'GENERATIVE_UI';
    default:
      return 'GENERAL_CHAT';
  }
}

export function connectAppWidget(
  app: AppDefinition,
  options: { requestedGoal?: string | null; searchQuery?: string | null; alternatives?: AppDefinition[]; connected?: Set<string> } = {}
): UiWidget {
  const managed = Boolean(managedMode(app));
  const isGoogle =
    app.appKey === 'google' ||
    app.appKey === 'gmail' ||
    app.appKey === 'google-sheets' ||
    app.appKey === 'google-calendar';
  return {
    type: 'CONNECT_APP',
    data: {
      appKey: isGoogle ? 'google' : app.appKey,
      displayName: isGoogle ? 'Google Workspace' : app.displayName,
      description: isGoogle
        ? 'Sheets, Calendar & Gmail — one Google login unlocks all three'
        : (app.tagline ?? app.description),
      authType: app.auth.authType === 'NONE' ? 'CUSTOM' : app.auth.authType,
      hasPlatformCredentials: managed || app.auth.authType === 'OAUTH2',
      requestedGoal: options.requestedGoal ?? null,
      searchQuery: options.searchQuery ?? null,
      alternatives: (options.alternatives ?? [])
        .filter((a) => a.appKey !== app.appKey)
        .slice(0, 4)
        .map((a) => ({
          appKey: a.appKey,
          displayName: a.displayName,
          description: a.tagline ?? a.description,
          category: a.category,
          authType: a.auth.authType === 'NONE' ? 'CUSTOM' : a.auth.authType,
          hasPlatformCredentials: Boolean(managedMode(a)) || a.auth.authType === 'OAUTH2',
          connected: options.connected?.has(a.appKey) ?? false
        })),
      connectEndpoint: isGoogle
        ? '/integrations/google/connect'
        : `/integrations/${encodeURIComponent(app.appKey)}/${managed ? 'auto-create' : 'connect'}`,
      ...(isGoogle ? { redirectPath: 'oauth-callback' } : {})
    }
  };
}

const MULTI_TYPES = new Set(['MULTI_SELECT_DROPDOWN', 'STATIC_MULTI_SELECT_DROPDOWN']);

function questionFromProp(id: string, prop: PropSchema, prefill: unknown) {
  const base = {
    id,
    label: prop.displayName,
    required: prop.required,
    ...(prop.description ? { helperText: prop.description.slice(0, 160) } : {}),
    ...(prefill !== undefined && prefill !== null && prefill !== ''
      ? { defaultValue: String(prefill) }
      : prop.defaultValue !== undefined && typeof prop.defaultValue !== 'object'
        ? { defaultValue: String(prop.defaultValue) }
        : {})
  };
  if (prop.options?.length) {
    return {
      ...base,
      type: MULTI_TYPES.has(prop.type) ? 'multi_choice' : 'choice',
      allowCustom: false,
      options: prop.options.slice(0, 12).map((o) => ({ label: o.label, value: String(o.value) }))
    };
  }
  switch (prop.type) {
    case 'NUMBER':
      return { ...base, type: 'number' };
    case 'CHECKBOX':
      return { ...base, type: 'choice', options: [{ label: 'Yes', value: 'true' }, { label: 'No', value: 'false' }] };
    case 'DATE_TIME':
      return { ...base, type: 'date' };
    case 'FILE':
      return { ...base, type: 'media', accept: 'any' };
    case 'ARRAY':
      return { ...base, type: 'text', placeholder: 'Separate multiple values with commas' };
    default:
      return { ...base, type: 'text' };
  }
}

/** Builds a GUIDED_QUESTIONS card straight from an action's props schema. */
export function guidedQuestionsForAction(
  app: AppDefinition,
  action: ActionDefinition,
  missingKeys: string[],
  prefilled: Record<string, unknown>
): UiWidget {
  const askAll = Object.entries(action.props).filter(([key, prop]) => missingKeys.includes(key) || (!prop.required && prefilled[key] === undefined));
  const questions = askAll
    .slice(0, 8)
    .map(([key, prop]) => questionFromProp(key, prop, prefilled[key]));
  return {
    type: 'GUIDED_QUESTIONS',
    data: {
      workflowKey: `${app.appKey}.${action.key}`,
      title: action.name,
      subtitle: `${app.displayName} needs a few details`,
      submitLabel: action.requiresApproval ? 'Preview' : 'Run',
      questions
    }
  };
}

export function actionPreviewWidget(params: {
  app: AppDefinition;
  action: ActionDefinition;
  inputs: Record<string, unknown>;
  pendingActionId?: string | null;
  executed?: boolean;
  summaryTitle?: string;
  result?: Record<string, unknown> | null;
}): UiWidget {
  return {
    type: 'ACTION_PREVIEW',
    data: {
      pendingActionId: params.pendingActionId ?? null,
      executed: Boolean(params.executed),
      appKey: params.app.appKey,
      displayName: params.app.displayName,
      logoUrl: params.app.logoUrl,
      actionKey: params.action.key,
      actionName: params.action.name,
      ...(params.summaryTitle ? { summaryTitle: params.summaryTitle } : {}),
      inputs: params.inputs,
      result: params.result ?? null
    }
  };
}

export function generativeUiWidget(data: { surfaceId: string; title: string; subtitle?: string; blocks: unknown[] }): UiWidget {
  return { type: 'GENERATIVE_UI', data };
}
