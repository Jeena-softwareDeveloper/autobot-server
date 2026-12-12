export type IntegrationCategory = 'MARKETING' | 'COMMUNICATION' | 'PRODUCTIVITY' | 'COMMERCE' | 'CRM';
export type AppAuthType = 'OAUTH2' | 'API_KEY' | 'SECRET_TEXT' | 'CUSTOM' | 'NONE';
export type AppStatus = 'CONNECTED' | 'MANAGED_READY' | 'NOT_CONNECTED';
export type AppSource = 'catalog' | 'overlay' | 'mcp';

export interface PropSchema {
  type: string;
  displayName: string;
  description?: string;
  required: boolean;
  defaultValue?: unknown;
  options?: Array<{ label: string; value: unknown }>;
}

export interface CredentialField {
  key: string;
  label: string;
  required: boolean;
  secret?: boolean;
  placeholder?: string;
}

export interface HttpStep {
  id: string;
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  url: string;
  auth?: 'bearer' | 'none';
  headers?: Record<string, string>;
  bodyType?: 'json' | 'form';
  body?: unknown;
  when?: string;
  let?: Record<string, unknown>;
  optional?: boolean;
  /** Result used instead of the HTTP call when the app runs in demo mode. */
  demo?: unknown;
  saveMetadata?: Record<string, string>;
  saveCredentials?: Record<string, string>;
  account?: { externalAccountId?: string; accountLabel?: string };
}

export interface ActionDefinition {
  key: string;
  name: string;
  description: string;
  requiresApproval: boolean;
  props: Record<string, PropSchema>;
  steps?: HttpStep[];
  result?: unknown;
  resolve?: Record<string, string>;
  effects?: string[];
  mcp?: { serverId: string; toolName: string };
}

export interface AuthSpec {
  authType: AppAuthType;
  authUrl?: string | null;
  tokenUrl?: string | null;
  scopes?: string[];
  scopesEnv?: string;
  scopeSeparator?: string;
  clientIdEnv?: string;
  clientSecretEnv?: string;
  redirectUriEnv?: string;
  extraAuthParams?: Record<string, string>;
  credentialFields?: CredentialField[];
  postConnect?: HttpStep[];
}

export interface ManagedSpec {
  requiredEnv: string[];
  allowDemo?: boolean;
  accountLabel: string;
  credentials: Record<string, string>;
  /** When set, 1-tap connect assigns a number from the named phone pool (e.g. sarvam). */
  phonePool?: 'sarvam';
}

export interface LiveDashboardSpec {
  sourceAction?: string;
  sourceQuery?: string;
  listPath?: string;
  section: { id: string; title: string; emptyText: string };
  item?: {
    id: string;
    title: string;
    subtitle?: string;
    statusBadge?: string;
    toggleAction?: { actionKey: string; targetInput: string; stateInput: string };
  };
  quickPrompts?: Array<{ label: string; prompt: string }>;
}

export interface VoiceWebhookSpec {
  idPaths: string[];
  statusPath: string;
  completedStatuses: string[];
  failedStatuses: string[];
  fields: Record<string, string>;
}

export interface AppDefinition {
  appKey: string;
  displayName: string;
  description: string;
  tagline: string | null;
  logoUrl: string | null;
  category: IntegrationCategory;
  auth: AuthSpec;
  managed?: ManagedSpec;
  featured: boolean;
  featuredRank: number | null;
  /** Internal apps (automation steps) that never appear in the catalog or search. */
  hidden?: boolean;
  aliases: string[];
  actions: ActionDefinition[];
  triggers: Array<{ key: string; name: string; type: string }>;
  source: AppSource;
  liveDashboard?: LiveDashboardSpec;
  webhook?: VoiceWebhookSpec;
  webhookRouting?: WebhookRoutingSpec;
}

/** Meta-style webhook handling: route a change to the tenant whose connection metadata matches, then map fields to a lead. */
export interface WebhookRoutingSpec {
  metadataKeys: string[];
  /** `changes[].field` this app consumes, e.g. "leadgen" or "messages". */
  field?: string;
  /** Path inside `changes[].value` holding the id matched against `metadataKeys`. */
  routeValuePath?: string;
  /** Path inside `changes[].value` to an array of items (one lead per item); omit for one item per change. */
  itemsPath?: string;
  /** Path inside each item used as the idempotency key. */
  dedupePath?: string;
  leadSource?: string;
  /** Optional HTTP step that loads the full record; its response is available as `record`. */
  fetch?: HttpStep;
  /** Template paths over `{ value, item, record }` for name, phone, city, text, campaignId. */
  fields: Record<string, string>;
}

export interface ConnectionRecord {
  id: string;
  appKey: string;
  status: string;
  externalAccountId: string | null;
  accountLabel: string | null;
  accessToken: string | null;
  refreshToken: string | null;
  credentials: Record<string, string>;
  metadata: Record<string, any>;
  expiresAt: Date | null;
  updatedAt: Date;
}
