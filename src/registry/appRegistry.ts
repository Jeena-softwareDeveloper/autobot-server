import { env, readEnv } from '../config/env';
import { query } from '../db/pool';
import { tryDecrypt } from '../lib/crypto';
import { readRegistryDir, readRegistryJson } from './registryData';
import type {
  ActionDefinition,
  AppAuthType,
  AppDefinition,
  AppStatus,
  ConnectionRecord,
  CredentialField,
  IntegrationCategory,
  PropSchema
} from './types';

interface CatalogPiece {
  appKey: string;
  displayName: string;
  description: string;
  logoUrl: string | null;
  categories: string[];
  auth: {
    authType: string;
    authUrl: string | null;
    tokenUrl: string | null;
    scopes: string[];
    extraAuthParams?: Record<string, string>;
    credentialFields: CredentialField[];
  };
  actions: Array<{ key: string; name: string; description: string; props: Record<string, PropSchema> }>;
  triggers: Array<{ key: string; name: string; type: string }>;
}

type OverlayApp = Partial<Omit<AppDefinition, 'auth' | 'actions'>> & {
  appKey: string;
  auth?: Partial<AppDefinition['auth']>;
  actions?: Array<Partial<ActionDefinition> & { key: string }>;
};

// Read-only actions run straight away; anything else needs an approval card first.
const READ_ONLY_ACTION = /^(get|list|find|search|read|fetch|lookup|retrieve|check|count|extract)[_-]/i;

const AUTH_TYPE_MAP: Record<string, AppAuthType> = {
  OAUTH2: 'OAUTH2',
  SECRET_TEXT: 'SECRET_TEXT',
  CUSTOM: 'CUSTOM',
  BASIC_AUTH: 'CUSTOM',
  NONE: 'NONE',
  API_KEY: 'API_KEY'
};

const DEFAULT_CREDENTIAL_FIELDS: Partial<Record<string, CredentialField[]>> = {
  SECRET_TEXT: [{ key: 'apiKey', label: 'API key', required: true, secret: true }],
  BASIC_AUTH: [
    { key: 'username', label: 'Username', required: true },
    { key: 'password', label: 'Password', required: true, secret: true }
  ]
};

let baseApps: Map<string, AppDefinition> | null = null;

function fromCatalog(piece: CatalogPiece, categoryMap: Record<string, string>): AppDefinition {
  const mappedCategory = piece.categories.map((c) => categoryMap[c]).find(Boolean) ?? categoryMap['_default'];
  const credentialFields =
    piece.auth.credentialFields.length > 0
      ? piece.auth.credentialFields
      : (DEFAULT_CREDENTIAL_FIELDS[piece.auth.authType] ?? []);
  return {
    appKey: piece.appKey,
    displayName: piece.displayName,
    description: piece.description,
    tagline: null,
    logoUrl: piece.logoUrl,
    category: (mappedCategory ?? 'PRODUCTIVITY') as IntegrationCategory,
    auth: {
      authType: AUTH_TYPE_MAP[piece.auth.authType] ?? 'CUSTOM',
      authUrl: piece.auth.authUrl,
      tokenUrl: piece.auth.tokenUrl,
      scopes: piece.auth.scopes,
      ...(piece.auth.extraAuthParams ? { extraAuthParams: piece.auth.extraAuthParams } : {}),
      credentialFields
    },
    featured: false,
    featuredRank: null,
    aliases: [],
    actions: piece.actions.map((a) => ({
      key: a.key,
      name: a.name,
      description: a.description,
      requiresApproval: !READ_ONLY_ACTION.test(a.key),
      props: a.props
    })),
    triggers: piece.triggers,
    source: 'catalog'
  };
}

function applyOverlay(base: AppDefinition | undefined, overlay: OverlayApp): AppDefinition {
  const actions: ActionDefinition[] | undefined = overlay.actions?.map((a) => ({
    key: a.key,
    name: a.name ?? a.key,
    description: a.description ?? '',
    requiresApproval: a.requiresApproval ?? !READ_ONLY_ACTION.test(a.key),
    props: a.props ?? {},
    ...(a.steps ? { steps: a.steps } : {}),
    ...(a.result !== undefined ? { result: a.result } : {}),
    ...(a.resolve ? { resolve: a.resolve } : {}),
    ...(a.effects ? { effects: a.effects } : {})
  }));
  return {
    appKey: overlay.appKey,
    displayName: overlay.displayName ?? base?.displayName ?? overlay.appKey,
    description: overlay.description ?? base?.description ?? '',
    tagline: overlay.tagline ?? base?.tagline ?? null,
    logoUrl: overlay.logoUrl ?? base?.logoUrl ?? null,
    category: (overlay.category ?? base?.category ?? 'PRODUCTIVITY') as IntegrationCategory,
    auth: { ...(base?.auth ?? { authType: 'CUSTOM' }), ...(overlay.auth ?? {}) } as AppDefinition['auth'],
    ...(overlay.managed ?? base?.managed ? { managed: overlay.managed ?? base?.managed } : {}),
    featured: overlay.featured ?? base?.featured ?? false,
    featuredRank: overlay.featuredRank ?? base?.featuredRank ?? null,
    ...(overlay.hidden ? { hidden: true } : {}),
    aliases: overlay.aliases ?? base?.aliases ?? [],
    actions: actions ?? base?.actions ?? [],
    triggers: overlay.triggers ?? base?.triggers ?? [],
    source: 'overlay',
    ...(overlay.liveDashboard ? { liveDashboard: overlay.liveDashboard } : {}),
    ...(overlay.webhook ? { webhook: overlay.webhook } : {}),
    ...(overlay.webhookRouting ? { webhookRouting: overlay.webhookRouting } : {})
  };
}

/** Catalog JSON + `registry/apps/*.json` overlays, built once per process. */
export function getBaseApps(): Map<string, AppDefinition> {
  if (baseApps) return baseApps;
  const catalog = readRegistryJson<{ pieces: CatalogPiece[] }>('catalog', 'catalogIndex.json');
  const categoryMap = readRegistryJson<Record<string, string>>('catalog', 'categoryMap.json');
  const map = new Map<string, AppDefinition>();
  for (const piece of catalog.pieces) map.set(piece.appKey, fromCatalog(piece, categoryMap));
  for (const overlay of readRegistryDir<OverlayApp>('apps')) {
    map.set(overlay.appKey, applyOverlay(map.get(overlay.appKey), overlay));
  }
  baseApps = map;
  return map;
}

// ---------- tenant MCP servers ----------

interface McpServerRow {
  id: string;
  name: string;
  isEnabled: boolean;
  lastToolsJson: Array<{ name: string; description?: string; inputSchema?: { properties?: Record<string, any>; required?: string[] } }>;
  updatedAt: Date;
}

const JSON_SCHEMA_TYPE_TO_PROP: Record<string, string> = {
  string: 'SHORT_TEXT',
  number: 'NUMBER',
  integer: 'NUMBER',
  boolean: 'CHECKBOX',
  array: 'ARRAY',
  object: 'JSON'
};

export function mcpAppKey(serverName: string): string {
  return `mcp_${serverName.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '')}`;
}

function fromMcpServer(row: McpServerRow): AppDefinition {
  return {
    appKey: mcpAppKey(row.name),
    displayName: row.name,
    description: `Tools from your connected MCP server "${row.name}".`,
    tagline: null,
    logoUrl: null,
    category: 'PRODUCTIVITY',
    auth: { authType: 'CUSTOM', credentialFields: [] },
    featured: false,
    featuredRank: null,
    aliases: [row.name.toLowerCase()],
    actions: (row.lastToolsJson ?? []).map((tool) => {
      const required = new Set(tool.inputSchema?.required ?? []);
      const props: Record<string, PropSchema> = {};
      for (const [key, schema] of Object.entries(tool.inputSchema?.properties ?? {})) {
        props[key] = {
          type: JSON_SCHEMA_TYPE_TO_PROP[schema?.type] ?? 'SHORT_TEXT',
          displayName: schema?.title ?? key,
          ...(schema?.description ? { description: schema.description } : {}),
          required: required.has(key),
          ...(schema?.default !== undefined ? { defaultValue: schema.default } : {}),
          ...(Array.isArray(schema?.enum)
            ? { options: schema.enum.map((v: unknown) => ({ label: String(v), value: v })) }
            : {})
        };
      }
      return {
        key: tool.name,
        name: tool.name.replace(/[_-]+/g, ' '),
        description: tool.description ?? '',
        requiresApproval: !READ_ONLY_ACTION.test(tool.name),
        props,
        mcp: { serverId: row.id, toolName: tool.name }
      };
    }),
    triggers: [],
    source: 'mcp'
  };
}

async function loadMcpApps(tenantId: string): Promise<Array<{ app: AppDefinition; row: McpServerRow }>> {
  const rows = await query<McpServerRow>(
    `select id, name, "isEnabled", "lastToolsJson", "updatedAt" from "TenantMcpServer" where "tenantId" = $1`,
    [tenantId]
  );
  return rows.map((row) => ({ app: fromMcpServer(row), row }));
}

// ---------- platform (admin) overrides ----------

interface ProviderRow {
  appKey: string;
  isEnabled: boolean;
  clientId: string | null;
  clientSecretEncrypted: string | null;
}

let providerCache: { at: number; rows: Map<string, ProviderRow> } | null = null;

async function providerOverrides(): Promise<Map<string, ProviderRow>> {
  if (providerCache && Date.now() - providerCache.at < 60_000) return providerCache.rows;
  const rows = await query<ProviderRow>(
    `select "appKey", "isEnabled", "clientId", "clientSecretEncrypted" from "IntegrationProvider"`
  );
  providerCache = { at: Date.now(), rows: new Map(rows.map((r) => [r.appKey, r])) };
  return providerCache.rows;
}

const envKeyFor = (appKey: string) => appKey.toUpperCase().replace(/[^A-Z0-9]+/g, '_');

/** OAuth client: app metadata env names → admin `IntegrationProvider` row → `OAUTH_<APP>_CLIENT_ID/SECRET`. */
export async function resolveOAuthClient(app: AppDefinition): Promise<{ clientId: string; clientSecret: string } | null> {
  const provider = (await providerOverrides()).get(app.appKey);
  let clientId =
    (app.auth.clientIdEnv && readEnv(app.auth.clientIdEnv)) ||
    provider?.clientId ||
    readEnv(`OAUTH_${envKeyFor(app.appKey)}_CLIENT_ID`);
  const clientSecret =
    (app.auth.clientSecretEnv && readEnv(app.auth.clientSecretEnv)) ||
    tryDecrypt(provider?.clientSecretEncrypted) ||
    readEnv(`OAUTH_${envKeyFor(app.appKey)}_CLIENT_SECRET`);

  // Google Workspace: prefer dedicated web client, then first GOOGLE_CLIENT_ID audience.
  const googleFamily = new Set(['google', 'gmail', 'google-sheets', 'google-calendar']);
  if (googleFamily.has(app.appKey) && (!clientId || !clientSecret)) {
    const dedicated = readEnv('GOOGLE_OAUTH_CLIENT_ID');
    const fallbackId = readEnv('GOOGLE_CLIENT_ID')?.split(',').map((s) => s.trim()).filter(Boolean)[0];
    const gId = dedicated || fallbackId;
    const gSecret = readEnv('GOOGLE_CLIENT_SECRET');
    if (gId && gSecret) return { clientId: gId, clientSecret: gSecret };
  }

  // If GOOGLE_CLIENT_ID is a comma list and clientIdEnv pointed at it, take the first entry.
  if (clientId?.includes(',')) {
    clientId = clientId.split(',').map((s) => s.trim()).filter(Boolean)[0];
  }

  return clientId && clientSecret ? { clientId, clientSecret } : null;
}

/** `live` when platform keys exist, `demo` when only the demo fallback can serve it. */
export function managedMode(app: AppDefinition): 'live' | 'demo' | null {
  if (!app.managed) return null;
  if (app.managed.requiredEnv.every((name) => readEnv(name))) return 'live';
  return app.managed.allowDemo && env.DEMO_MODE ? 'demo' : null;
}

// ---------- lookups ----------

export async function getTenantApps(tenantId: string): Promise<AppDefinition[]> {
  const mcp = await loadMcpApps(tenantId);
  return [...getBaseApps().values(), ...mcp.map((m) => m.app)];
}

export async function getApp(appKey: string, tenantId?: string): Promise<AppDefinition | null> {
  const base = getBaseApps().get(appKey);
  if (base) return base;
  if (!tenantId || !appKey.startsWith('mcp_')) return null;
  return (await loadMcpApps(tenantId)).find((m) => m.app.appKey === appKey)?.app ?? null;
}

/** The registry action that opts into a domain effect, e.g. whichever app records AI calls. */
export function actionWithEffect(effect: string): { app: AppDefinition; action: ActionDefinition } | null {
  for (const app of getBaseApps().values()) {
    const action = app.actions.find((a) => a.effects?.includes(effect));
    if (action) return { app, action };
  }
  return null;
}

function scoreApp(app: AppDefinition, q: string): number {
  const key = app.appKey.toLowerCase();
  const name = app.displayName.toLowerCase();
  if (key === q || name === q || app.aliases.includes(q)) return 100;
  let score = 0;
  if (name.startsWith(q) || key.startsWith(q.replace(/\s+/g, '-'))) score += 60;
  if (name.includes(q) || key.includes(q.replace(/\s+/g, '-'))) score += 40;
  if (app.aliases.some((a) => q.includes(a) || a.includes(q))) score += 50;
  const words = q.split(/\s+/).filter((w) => w.length > 2);
  for (const word of words) {
    if (name.includes(word)) score += 15;
    if (app.description.toLowerCase().includes(word)) score += 4;
  }
  if (score > 0 && app.featured) score += 10;
  return score;
}

export async function searchApps(tenantId: string, rawQuery: string, limit = 5): Promise<AppDefinition[]> {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return [];
  return (await getTenantApps(tenantId))
    .filter((app) => !app.hidden)
    .map((app) => ({ app, score: scoreApp(app, q) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((x) => x.app);
}

// ---------- status & catalog payload ----------

export function appStatus(app: AppDefinition, connection: ConnectionRecord | undefined, mcpEnabled?: boolean): AppStatus {
  if (app.source === 'mcp') return mcpEnabled ? 'CONNECTED' : 'NOT_CONNECTED';
  if (connection?.status === 'CONNECTED') return 'CONNECTED';
  return managedMode(app) ? 'MANAGED_READY' : 'NOT_CONNECTED';
}

const MAX_ACTIONS_IN_LIST = 30;

export async function buildCatalog(tenantId: string, connections: Map<string, ConnectionRecord>) {
  const [providers, mcp] = await Promise.all([providerOverrides(), loadMcpApps(tenantId)]);
  const entries = [
    ...[...getBaseApps().values()]
      .filter((app) => !app.hidden)
      .map((app) => ({ app, mcpRow: undefined as McpServerRow | undefined })),
    ...mcp.map((m) => ({ app: m.app, mcpRow: m.row }))
  ];

  const items = await Promise.all(
    entries.map(async ({ app, mcpRow }) => {
      const connection = connections.get(app.appKey);
      const status = appStatus(app, connection, mcpRow?.isEnabled);
      const managed = managedMode(app);
      const hasPlatformCredentials =
        app.auth.authType === 'OAUTH2' ? Boolean(await resolveOAuthClient(app)) : Boolean(managed);
      const connected = status === 'CONNECTED';
      return {
        appKey: app.appKey,
        displayName: app.displayName,
        description: app.description,
        logoUrl: app.logoUrl,
        category: app.category,
        authType: app.auth.authType === 'NONE' ? 'CUSTOM' : app.auth.authType,
        isEnabled: providers.get(app.appKey)?.isEnabled ?? true,
        hasPlatformCredentials,
        isSuggested: app.featured,
        suggestionRank: app.featuredRank,
        isCore: app.featured,
        featured: app.featured,
        tagline: app.tagline,
        supportsAutoCreate: Boolean(managed) || app.auth.authType === 'NONE',
        status,
        connected,
        skillEnabled: connected ? connection?.metadata['skillEnabled'] !== false : false,
        externalAccountId: connection?.externalAccountId ?? null,
        accountLabel: connected ? (connection?.accountLabel ?? null) : null,
        credentialFields: app.auth.credentialFields ?? [],
        actionsCount: app.actions.length,
        actions: app.actions.slice(0, MAX_ACTIONS_IN_LIST).map((a) => ({
          key: a.key,
          name: a.name,
          description: a.description,
          requiresApproval: a.requiresApproval
        })),
        updatedAt: (connection?.updatedAt ?? mcpRow?.updatedAt)?.toISOString() ?? null
      };
    })
  );

  return items.sort((a, b) => {
    if (a.featured !== b.featured) return a.featured ? -1 : 1;
    if (a.featured && b.featured) return (a.suggestionRank ?? 99) - (b.suggestionRank ?? 99);
    if (a.connected !== b.connected) return a.connected ? -1 : 1;
    return a.displayName.localeCompare(b.displayName);
  });
}
