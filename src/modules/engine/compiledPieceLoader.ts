import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import {
  ApFile,
  createFilesService,
  createMemoryStore,
  type Piece,
  type PieceRunContext
} from './apRuntimeShim.js';
import type { DecryptedPieceCredentials, PieceCategory, PieceCredentialField } from './pieces/types.js';
import { tenantFilesService } from './tenantFiles.service.js';

export interface CompiledPropMeta {
  type: string;
  displayName: string;
  description: string;
  required: boolean;
  defaultValue?: unknown;
  options?: Array<{ label: string; value: unknown }>;
}

export interface CompiledActionMeta {
  key: string;
  name: string;
  description: string;
  requireAuth: boolean;
  props: Record<string, CompiledPropMeta>;
}

export interface CompiledTriggerMeta {
  key: string;
  name: string;
  description: string;
  type: 'POLLING' | 'WEBHOOK' | 'APP_WEBHOOK' | 'MANUAL' | string;
  requireAuth: boolean;
  props: Record<string, CompiledPropMeta>;
}

export interface CompiledAuthMeta {
  authType: 'OAUTH2' | 'SECRET_TEXT' | 'BASIC_AUTH' | 'CUSTOM' | 'NONE';
  displayName: string;
  description: string;
  required: boolean;
  authUrl?: string | null;
  tokenUrl?: string | null;
  scopes: string[];
  extraAuthParams?: Record<string, string>;
  credentialFields: PieceCredentialField[];
}

export interface CompiledCatalogPiece {
  appKey: string;
  canonicalKey: string;
  moduleFile: string;
  displayName: string;
  description: string;
  logoUrl: string;
  categories: string[];
  auth: CompiledAuthMeta;
  actions: CompiledActionMeta[];
  triggers: CompiledTriggerMeta[];
}

export interface CompiledCatalogIndex {
  generatedAt: string;
  totalPieces: number;
  totalActions: number;
  totalTriggers: number;
  failedCount: number;
  pieces: CompiledCatalogPiece[];
}

let cachedIndex: CompiledCatalogIndex | null = null;
let byKeyMap: Map<string, CompiledCatalogPiece> | null = null;
let resolvedDirCache: string | null = null;

function resolveCompiledDir(): string | null {
  if (resolvedDirCache && fs.existsSync(resolvedDirCache)) {
    return resolvedDirCache;
  }
  const candidates = [
    path.resolve(__dirname, 'compiled_pieces'),
    path.resolve(process.cwd(), 'dist/modules/engine/compiled_pieces'),
    path.resolve(process.cwd(), 'src/modules/engine/compiled_pieces')
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'catalogIndex.json'))) {
      resolvedDirCache = dir;
      return dir;
    }
  }
  return null;
}

export function loadCompiledCatalogIndex(): CompiledCatalogIndex {
  if (cachedIndex) {
    return cachedIndex;
  }
  const dir = resolveCompiledDir();
  if (!dir) {
    cachedIndex = {
      generatedAt: new Date(0).toISOString(),
      totalPieces: 0,
      totalActions: 0,
      totalTriggers: 0,
      failedCount: 0,
      pieces: []
    };
    byKeyMap = new Map();
    return cachedIndex;
  }
  const raw = fs.readFileSync(path.join(dir, 'catalogIndex.json'), 'utf8');
  cachedIndex = JSON.parse(raw) as CompiledCatalogIndex;
  byKeyMap = new Map();
  for (const piece of cachedIndex.pieces) {
    byKeyMap.set(piece.appKey.toLowerCase(), piece);
    byKeyMap.set(piece.canonicalKey.toLowerCase(), piece);
  }
  return cachedIndex;
}

export function getCompiledPieceMeta(appKey: string): CompiledCatalogPiece | null {
  loadCompiledCatalogIndex();
  const normalized = appKey.trim().toLowerCase();
  return (
    byKeyMap?.get(normalized) ??
    byKeyMap?.get(normalized.replace(/_/g, '-')) ??
    byKeyMap?.get(normalized.replace(/-/g, '_')) ??
    null
  );
}

export function mapActivepiecesCategory(categories: string[]): PieceCategory {
  const joined = categories.join(' ').toUpperCase();
  if (joined.includes('MARKETING') || joined.includes('ADS') || joined.includes('SOCIAL')) {
    return 'MARKETING';
  }
  if (joined.includes('COMMERCE') || joined.includes('PAYMENT') || joined.includes('ACCOUNTING')) {
    return 'COMMERCE';
  }
  if (joined.includes('SALES') || joined.includes('CRM') || joined.includes('SUPPORT')) {
    return 'CRM';
  }
  if (joined.includes('COMMUNICATION') || joined.includes('CHAT') || joined.includes('MAIL')) {
    return 'COMMUNICATION';
  }
  return 'PRODUCTIVITY';
}

function findExportedPiece(mod: Record<string, unknown>): Piece | null {
  const values = [mod['default'], ...Object.values(mod)];
  for (const candidate of values) {
    if (
      candidate &&
      typeof candidate === 'object' &&
      typeof (candidate as Piece).actions === 'function' &&
      typeof (candidate as Piece).triggers === 'function'
    ) {
      return candidate as Piece;
    }
  }
  return null;
}

const requireFn = createRequire(__filename);

export function loadCompiledPieceModule(appKey: string): {
  meta: CompiledCatalogPiece;
  piece: Piece;
} | null {
  const meta = getCompiledPieceMeta(appKey);
  const dir = resolveCompiledDir();
  if (!meta || !dir) {
    return null;
  }
  const modulePath = path.join(dir, meta.moduleFile);
  if (!fs.existsSync(modulePath)) {
    return null;
  }
  try {
    const loaded = requireFn(modulePath) as Record<string, unknown>;
    const piece = findExportedPiece(loaded);
    if (!piece) {
      return null;
    }
    return { meta, piece };
  } catch (err) {
    logger.warn({ err, appKey: meta.appKey }, 'Failed to lazy-load compiled piece module');
    return null;
  }
}

export function buildPieceAuthValue(
  meta: CompiledCatalogPiece,
  credentials: DecryptedPieceCredentials | null
): unknown {
  if (meta.auth.authType === 'NONE' || !credentials) {
    return undefined;
  }
  if (meta.auth.authType === 'OAUTH2') {
    const token = credentials.accessToken ?? credentials.apiKey ?? '';
    return {
      access_token: token,
      token_type: 'Bearer',
      refresh_token: credentials.refreshToken ?? '',
      props: credentials.metadata,
      data: {
        ...credentials.metadata,
        access_token: token
      }
    };
  }
  if (meta.auth.authType === 'BASIC_AUTH') {
    return {
      username:
        (typeof credentials.metadata['username'] === 'string' && credentials.metadata['username']) ||
        credentials.externalAccountId ||
        '',
      password:
        (typeof credentials.metadata['password'] === 'string' && credentials.metadata['password']) ||
        credentials.apiKey ||
        ''
    };
  }
  if (meta.auth.authType === 'CUSTOM') {
    const customProps: Record<string, unknown> = {
      ...credentials.metadata,
      ...(credentials.apiKey ? { apiKey: credentials.apiKey, api_key: credentials.apiKey } : {}),
      ...(credentials.accessToken
        ? { access_token: credentials.accessToken, accessToken: credentials.accessToken }
        : {}),
      ...(credentials.externalAccountId ? { externalAccountId: credentials.externalAccountId } : {}),
      ...(typeof credentials.metadata['wabaId'] === 'string' &&
      !credentials.metadata['businessAccountId']
        ? { businessAccountId: credentials.metadata['wabaId'] }
        : {})
    };
    return {
      ...customProps,
      props: customProps
    };
  }
  return credentials.apiKey ?? credentials.accessToken ?? '';
}

export function hydrateCompiledProps(params: {
  meta: CompiledCatalogPiece;
  actionOrTriggerKey?: string;
  propsValue: Record<string, unknown>;
  tenantId?: string;
}): Record<string, unknown> {
  const actionMeta = params.actionOrTriggerKey
    ? params.meta.actions.find((a) => a.key === params.actionOrTriggerKey) ??
      params.meta.triggers.find((t) => t.key === params.actionOrTriggerKey)
    : undefined;
  const propsSchema = actionMeta?.props ?? {};
  const hydrated: Record<string, unknown> = { ...params.propsValue };

  for (const [key, val] of Object.entries(hydrated)) {
    const fileId = tenantFilesService.extractFileIdFromValue(val);
    if (!fileId) {
      continue;
    }
    const found = tenantFilesService.readUploadedFile(fileId, params.tenantId);
    if (!found) {
      continue;
    }
    const propDef = propsSchema[key];
    if (propDef?.type === 'FILE') {
      hydrated[key] = new ApFile(
        found.manifest.fileName,
        found.buffer,
        found.manifest.extension
      );
    } else if (/url|link|media/i.test(key)) {
      hydrated[key] = found.manifest.url;
    } else {
      hydrated[key] = fileId;
    }
  }

  return hydrated;
}

export async function resolveCompiledPropOptions(params: {
  appKey: string;
  actionOrTriggerKey: string;
  propKey: string;
  credentials: DecryptedPieceCredentials | null;
  propsValue?: Record<string, unknown>;
  tenantId?: string;
}): Promise<{
  disabled?: boolean;
  placeholder?: string;
  options: Array<{ label: string; value: unknown }>;
}> {
  const compiled = loadCompiledPieceModule(params.appKey);
  if (!compiled) {
    return { options: [] };
  }
  const metaAction =
    compiled.meta.actions.find((a) => a.key === params.actionOrTriggerKey) ??
    compiled.meta.triggers.find((t) => t.key === params.actionOrTriggerKey);
  const metaProp = metaAction?.props?.[params.propKey];
  if (metaProp?.options && metaProp.options.length > 0) {
    return { options: metaProp.options.slice(0, 60) };
  }

  const runtimeTarget =
    compiled.piece.getAction(params.actionOrTriggerKey) ??
    compiled.piece.getTrigger(params.actionOrTriggerKey);
  const runtimeProp = (
    runtimeTarget as {
      props?: Record<
        string,
        {
          options?: (ctx: Record<string, unknown>) => Promise<{
            disabled?: boolean;
            placeholder?: string;
            options?: Array<{ label: string; value: unknown }>;
          }>;
        }
      >;
    } | undefined
  )?.props?.[params.propKey];

  if (!runtimeProp || typeof runtimeProp.options !== 'function') {
    return { options: [] };
  }

  if (compiled.meta.auth.required && !params.credentials) {
    return {
      disabled: true,
      placeholder: `Connect ${compiled.meta.displayName} first or enter value manually`,
      options: []
    };
  }

  const hydratedProps = hydrateCompiledProps({
    meta: compiled.meta,
    actionOrTriggerKey: params.actionOrTriggerKey,
    propsValue: params.propsValue ?? {},
    tenantId: params.tenantId
  });
  const { context } = buildCompiledPieceContext({
    meta: compiled.meta,
    credentials: params.credentials,
    propsValue: hydratedProps
  });

  try {
    const res = await runtimeProp.options({
      auth: context.auth,
      propsValue: context.propsValue,
      store: context.store,
      files: context.files,
      server: context.server
    });
    return {
      disabled: res?.disabled,
      placeholder: res?.placeholder,
      options: Array.isArray(res?.options) ? res.options.slice(0, 60) : []
    };
  } catch (err) {
    logger.warn(
      { err, appKey: params.appKey, propKey: params.propKey },
      'Dynamic piece prop option resolution failed'
    );
    return {
      disabled: true,
      placeholder: err instanceof Error ? err.message : 'Unable to load live options',
      options: []
    };
  }
}

export function buildCompiledPieceContext(params: {
  meta: CompiledCatalogPiece;
  credentials: DecryptedPieceCredentials | null;
  propsValue: Record<string, unknown>;
  initialStoreState?: Record<string, unknown>;
  webhookUrl?: string;
  payload?: PieceRunContext['payload'];
  tenantId?: string;
  actionOrTriggerKey?: string;
}): {
  context: PieceRunContext;
  getStoreSnapshot: () => Record<string, unknown>;
} {
  const { store, snapshot } = createMemoryStore(params.initialStoreState);
  const files = createFilesService();
  const baseUrl = env.SERVER_PUBLIC_BASE_URL.replace(/\/+$/, '');
  const hydratedProps = hydrateCompiledProps({
    meta: params.meta,
    actionOrTriggerKey: params.actionOrTriggerKey,
    propsValue: params.propsValue,
    tenantId: params.tenantId
  });

  const context: PieceRunContext = {
    auth: buildPieceAuthValue(params.meta, params.credentials),
    propsValue: hydratedProps,
    store,
    files,
    server: {
      apiUrl: `${baseUrl}/api/v1`,
      publicUrl: baseUrl,
      token: ''
    },
    ...(params.webhookUrl ? { webhookUrl: params.webhookUrl } : {}),
    ...(params.payload ? { payload: params.payload } : {}),
    connections: {
      get: async () => buildPieceAuthValue(params.meta, params.credentials)
    },
    tags: {
      add: async () => undefined
    }
  };

  return { context, getStoreSnapshot: snapshot };
}
