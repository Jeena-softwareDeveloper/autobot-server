import { query } from '../db/pool';
import { AppError, errorMessage } from '../lib/errors';
import { istDayStart } from '../lib/ist';
import { getPath, render } from '../lib/template';
import {
  assignPhoneFromPool,
  isSarvamConfigured,
  releasePhoneFromPool
} from '../integrations/sarvamVoice';
import {
  buildGoogleAuthorizationUrl,
  disconnectGoogle,
  GOOGLE_APP_KEY,
  isGoogleConnectAppKey,
  isGoogleOAuthConfigured
} from '../services/googleOAuthService';
import { appStatus, getApp, managedMode } from './appRegistry';
import { disconnect, getConnection, saveConnection, updateConnectionMetadata } from './connections';
import { executeAction, isExecutable } from './executor';
import { buildAuthorizationUrl } from './oauth';
import type { AppDefinition } from './types';

export async function requireApp(appKey: string, tenantId: string): Promise<AppDefinition> {
  const app = await getApp(appKey, tenantId);
  if (!app || app.hidden) throw AppError.notFound(`Unknown app "${appKey}"`, 'APP_NOT_FOUND');
  return app;
}

export async function connectApp(
  tenantId: string,
  profileId: string,
  appKey: string,
  payload: { apiKey?: string; metadata?: Record<string, unknown> }
) {
  // Unified Google Workspace OAuth — one login unlocks Sheets, Calendar & Gmail.
  if (isGoogleConnectAppKey(appKey)) {
    if (!isGoogleOAuthConfigured()) {
      throw AppError.unavailable(
        'Google Workspace sign-in is not configured on this server yet.',
        'GOOGLE_OAUTH_NOT_CONFIGURED'
      );
    }
    const authUrl = buildGoogleAuthorizationUrl(tenantId, profileId);
    return {
      mode: 'OAUTH_REDIRECT' as const,
      appKey: GOOGLE_APP_KEY,
      authUrl,
      authorizationUrl: authUrl,
      redirectPath: 'oauth-callback'
    };
  }

  const app = await requireApp(appKey, tenantId);
  if (app.source === 'mcp') throw AppError.badRequest('MCP apps are connected from the MCP server settings', 'MCP_APP');

  if (app.auth.authType === 'OAUTH2') {
    const authUrl = await buildAuthorizationUrl(app, tenantId, profileId);
    return { mode: 'OAUTH_REDIRECT' as const, appKey, authUrl, authorizationUrl: authUrl };
  }

  if (app.auth.authType === 'NONE') {
    const saved = await saveConnection({ tenantId, profileId, appKey, accountLabel: app.displayName });
    return { mode: 'CONNECTED' as const, appKey, connected: true as const, accountLabel: saved.accountLabel ?? app.displayName };
  }

  const fields = app.auth.credentialFields ?? [];
  const credentials: Record<string, string> = {};
  for (const [key, value] of Object.entries(payload.metadata ?? {})) {
    if (typeof value === 'string' && value.trim()) credentials[key] = value.trim();
  }
  if (payload.apiKey?.trim()) credentials[fields[0]?.key ?? 'apiKey'] = payload.apiKey.trim();
  const missing = fields.filter((f) => f.required && !credentials[f.key]).map((f) => f.label);
  if (missing.length > 0 || Object.keys(credentials).length === 0) {
    throw AppError.badRequest(`Please enter: ${missing.join(', ') || 'your API key'}`, 'MISSING_CREDENTIALS', { missing });
  }
  const knownKeys = new Set(fields.map((f) => f.key));
  const secretValues = Object.fromEntries(Object.entries(credentials).filter(([k]) => knownKeys.size === 0 || knownKeys.has(k)));
  const saved = await saveConnection({
    tenantId,
    profileId,
    appKey,
    credentials: secretValues,
    accountLabel: `${app.displayName} account`,
    metadata: { managed: false }
  });
  return { mode: 'CONNECTED' as const, appKey, connected: true as const, accountLabel: saved.accountLabel ?? app.displayName };
}

/** 1-tap activation on platform-managed keys, driven by the app's `managed` metadata. */
export async function autoCreateApp(tenantId: string, profileId: string, appKey: string) {
  const app = await requireApp(appKey, tenantId);
  const mode = managedMode(app);
  if (!mode && app.auth.authType !== 'NONE') {
    throw AppError.unavailable(`${app.displayName} can't be switched on with managed keys right now.`, 'MANAGED_UNAVAILABLE');
  }
  const accountLabel = `${app.managed?.accountLabel ?? app.displayName}${mode === 'demo' ? ' (Demo)' : ''}`;
  const metadata: Record<string, unknown> = {
    managed: Boolean(app.managed),
    managedMode: mode,
    skillEnabled: true
  };

  if (app.managed?.phonePool === 'sarvam') {
    if (isSarvamConfigured()) {
      const phone = await assignPhoneFromPool(tenantId);
      metadata['assignedPhoneNumber'] = phone.phoneNumber;
      metadata['appId'] = phone.appId;
      metadata['appVersion'] = phone.appVersion;
      metadata['deploymentId'] = phone.deploymentId;
      metadata['fromNumber'] = phone.phoneNumber;
    } else if (mode === 'demo') {
      // Demo path without live Sarvam keys still needs assignedPhoneNumber so the call step `when` matches.
      metadata['assignedPhoneNumber'] = '+910000000000';
      metadata['appId'] = 'demo-agent';
      metadata['appVersion'] = 1;
      metadata['fromNumber'] = '+910000000000';
    }
  }

  await saveConnection({
    tenantId,
    profileId,
    appKey,
    accountLabel,
    metadata
  });
  return {
    mode: 'CONNECTED' as const,
    appKey,
    connected: true as const,
    accountLabel,
    managed: true as const,
    assignedPhoneNumber: typeof metadata['assignedPhoneNumber'] === 'string' ? metadata['assignedPhoneNumber'] : null,
    appId: typeof metadata['appId'] === 'string' ? metadata['appId'] : null,
    appVersion: typeof metadata['appVersion'] === 'number' ? metadata['appVersion'] : null
  };
}

export async function setAppActive(tenantId: string, appKey: string, active: boolean) {
  await requireApp(appKey, tenantId);
  const connection = await getConnection(tenantId, appKey);
  if (connection?.status !== 'CONNECTED') throw AppError.conflict('Connect the app first', 'APP_NOT_CONNECTED');
  await updateConnectionMetadata(tenantId, appKey, { skillEnabled: active });
  return { appKey, active };
}

export async function disconnectApp(tenantId: string, appKey: string) {
  if (isGoogleConnectAppKey(appKey)) {
    if (!(await disconnectGoogle(tenantId))) throw AppError.notFound('App is not connected', 'APP_NOT_CONNECTED');
    for (const key of [GOOGLE_APP_KEY, 'gmail', 'google-sheets', 'google-calendar']) {
      dashboardCache.delete(`${tenantId}:${key}`);
    }
    return { disconnected: true as const };
  }

  const app = await requireApp(appKey, tenantId);
  if (!(await disconnect(tenantId, appKey))) throw AppError.notFound('App is not connected', 'APP_NOT_CONNECTED');
  if (app.managed?.phonePool === 'sarvam') {
    await releasePhoneFromPool(tenantId).catch((error) => console.error('[integrations] phone pool release failed:', errorMessage(error)));
  }
  dashboardCache.delete(`${tenantId}:${appKey}`);
  return { disconnected: true as const };
}

// ---------- live dashboard ----------

type Section = {
  id: string;
  title: string;
  emptyText: string;
  items: Array<Record<string, unknown>>;
};

/** Named data sources a dashboard can read with `sourceQuery`. */
const dashboardQueries: Record<string, (tenantId: string) => Promise<Section['items']>> = {
  ai_calls: async (tenantId) => {
    const rows = await query(
      `select c.id, c.status, c.outcome, c.summary, c."durationSec", c."createdAt", l."contactName"
       from "AiVoiceCall" c join "Lead" l on l.id = c."leadId"
       where c."tenantId" = $1 order by c."createdAt" desc limit 15`,
      [tenantId]
    );
    return rows.map((r) => ({
      id: r.id,
      title: r.contactName,
      subtitle: r.summary ?? (r.status === 'INITIATED' ? 'Call in progress…' : 'No summary'),
      statusBadge: r.outcome ?? r.status,
      statusTone: r.status === 'FAILED' ? 'warning' : r.status === 'COMPLETED' ? 'success' : 'muted',
      createdByJeenu: true,
      metrics: r.durationSec ? [{ label: 'Duration', value: `${r.durationSec}s` }] : []
    }));
  }
};

const dashboardCache = new Map<string, { at: number; payload: Record<string, unknown> }>();
const DASHBOARD_TTL_MS = 60_000;

export async function getLiveDashboard(tenantId: string, profileId: string, appKey: string, refresh = false) {
  const cacheKey = `${tenantId}:${appKey}`;
  const cached = dashboardCache.get(cacheKey);
  if (!refresh && cached && Date.now() - cached.at < DASHBOARD_TTL_MS) return cached.payload;

  const app = await requireApp(appKey, tenantId);
  const connection = await getConnection(tenantId, appKey);
  const status = appStatus(app, connection ?? undefined, true);
  const spec = app.liveDashboard;

  const [stats] = await query<{ total: number; ok: number }>(
    `select count(*)::int total, count(*) filter (where status = 'SUCCESS')::int ok
     from "UnifiedExecutionLog" where "tenantId" = $1 and "appKey" = $2 and "createdAt" >= $3`,
    [tenantId, appKey, istDayStart()]
  );
  const [pending] = await query<{ n: number }>(
    `select count(*)::int n from "PendingAgentAction" where "tenantId" = $1 and "appKey" = $2 and status = 'PENDING'`,
    [tenantId, appKey]
  );
  const recent = await query(
    `select id, "actionKey", status, "errorMessage", "createdAt" from "UnifiedExecutionLog"
     where "tenantId" = $1 and "appKey" = $2 order by "createdAt" desc limit 10`,
    [tenantId, appKey]
  );

  let sectionError: string | null = null;
  const sections: Section[] = [];
  if (spec && status === 'CONNECTED') {
    let items: Section['items'] = [];
    try {
      if (spec.sourceQuery && dashboardQueries[spec.sourceQuery]) {
        items = await dashboardQueries[spec.sourceQuery]!(tenantId);
      } else if (spec.sourceAction) {
        const out = await executeAction({ tenantId, profileId, appKey, actionKey: spec.sourceAction, inputs: {}, source: 'DASHBOARD' });
        const list = getPath(out.result, spec.listPath ?? '');
        items = (Array.isArray(list) ? list : []).slice(0, 25).map((item) => {
          const rendered = render(spec.item ?? {}, { item }) as Record<string, any>;
          const toggle = spec.item?.toggleAction;
          const state = String((item as Record<string, unknown>)['status'] ?? '').toUpperCase();
          return {
            ...rendered,
            statusTone: state === 'ACTIVE' ? 'success' : state === 'PAUSED' ? 'muted' : 'warning',
            ...(toggle && (state === 'ACTIVE' || state === 'PAUSED')
              ? { toggleAction: { actionKey: toggle.actionKey, targetId: String(rendered['id']), currentState: state } }
              : { toggleAction: undefined })
          };
        });
      }
    } catch (error) {
      sectionError = errorMessage(error);
    }
    sections.push({ ...spec.section, items });
  }

  const kpis = [
    { label: 'Status', value: status === 'CONNECTED' ? 'Live' : status === 'MANAGED_READY' ? 'Ready' : 'Off', tone: status === 'CONNECTED' ? 'success' : 'warning' },
    { label: 'Runs today', value: String(stats?.total ?? 0) },
    { label: 'Success', value: stats?.total ? `${Math.round(((stats.ok ?? 0) / stats.total) * 100)}%` : '—' },
    { label: 'Awaiting approval', value: String(pending?.n ?? 0), tone: (pending?.n ?? 0) > 0 ? 'warning' : 'default' }
  ];
  const quickPrompts =
    spec?.quickPrompts ??
    app.actions.filter(isExecutable).slice(0, 3).map((a) => ({ label: a.name, prompt: `${a.name} on ${app.displayName}` }));

  const payload = {
    appKey,
    displayName: app.displayName,
    category: app.category,
    logoUrl: app.logoUrl,
    status: status === 'CONNECTED' ? (sectionError ? 'NEEDS_ATTENTION' : 'ACTIVE') : 'DISCONNECTED',
    statusSummary: sectionError
      ? `Connected, but couldn't load live data: ${sectionError}`
      : status === 'CONNECTED'
        ? `${connection?.accountLabel ?? app.displayName} is connected and running.`
        : `Connect ${app.displayName} to see live activity.`,
    syncedAt: new Date().toISOString(),
    kpis,
    sections,
    recentExecutions: recent.map((r) => ({
      id: r.id,
      title: app.actions.find((a) => a.key === r.actionKey)?.name ?? r.actionKey,
      status: r.status,
      timestamp: r.createdAt.toISOString(),
      ...(r.errorMessage ? { detail: r.errorMessage } : {})
    })),
    quickPrompts,
    generativeUi: {
      surfaceId: `app-${appKey}`,
      title: `${app.displayName} · Live`,
      blocks: [
        { kind: 'metrics', items: kpis.map(({ label, value, tone }) => ({ label, value, ...(tone ? { tone } : {}) })) },
        ...(sections[0]?.items.length
          ? [{
              kind: 'rows',
              items: sections[0].items.slice(0, 5).map((item) => {
                const toggle = item['toggleAction'] as { actionKey: string; targetId: string; currentState: string } | undefined;
                return {
                  id: String(item['id']),
                  title: String(item['title'] ?? ''),
                  ...(item['subtitle'] ? { subtitle: String(item['subtitle']) } : {}),
                  ...(item['statusBadge'] ? { badge: String(item['statusBadge']) } : {}),
                  ...(toggle
                    ? {
                        actionLabel: toggle.currentState === 'ACTIVE' ? 'Pause' : 'Activate',
                        liveAction: {
                          actionKey: toggle.actionKey,
                          inputs: { targetId: toggle.targetId, currentState: toggle.currentState }
                        }
                      }
                    : {})
                };
              })
            }]
          : [{ kind: 'callout', text: sections[0]?.emptyText ?? `Ask your AI Assistant to put ${app.displayName} to work.`, tone: 'info' }]),
        { kind: 'actions', buttons: quickPrompts.slice(0, 3).map((q, i) => ({ label: q.label, prompt: q.prompt, primary: i === 0 })) }
      ]
    }
  };
  dashboardCache.set(cacheKey, { at: Date.now(), payload });
  return payload;
}

/** Owner taps a toggle/button on the app screen: the tap itself is the approval. */
export async function runLiveAction(tenantId: string, profileId: string, appKey: string, actionKey: string, inputs: Record<string, unknown>) {
  const app = await requireApp(appKey, tenantId);
  const toggle = app.liveDashboard?.item?.toggleAction;
  const mapped =
    toggle && toggle.actionKey === actionKey && typeof inputs['targetId'] === 'string'
      ? {
          [toggle.targetInput]: inputs['targetId'],
          [toggle.stateInput]: inputs['nextState'] ?? (inputs['currentState'] === 'ACTIVE' ? 'PAUSED' : 'ACTIVE'),
          ...inputs
        }
      : inputs;
  const out = await executeAction({ tenantId, profileId, appKey, actionKey, inputs: mapped, source: 'DASHBOARD' });
  const dashboard = await getLiveDashboard(tenantId, profileId, appKey, true);
  return { executed: true, actionKey, result: out.result, dashboard };
}
