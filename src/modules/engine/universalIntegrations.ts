import { OAuthProvider, OAuthStatus, type Prisma } from '@prisma/client';
import {
  invalidateOAuthCache,
  oauthCacheKey,
  oauthConnectionCache,
  type CachedOAuthSummary
} from '../../config/cache.js';
import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import { pgPool, prisma } from '../../config/prisma.js';
import { parseMetaErrorMessage } from '../../integrations/metaError.js';
import { AppError } from '../../utils/appError.js';
import {
  decryptSecret,
  encryptSecret,
  signState,
  verifyState
} from '../../utils/crypto.js';
import { getOrSyncTenantAiProfile } from '../jeenu/skillGenerator.service.js';
import {
  buildCompiledPieceContext,
  getCompiledPieceMeta,
  loadCompiledCatalogIndex,
  loadCompiledPieceModule,
  mapActivepiecesCategory,
  resolveCompiledPropOptions,
  type CompiledCatalogPiece
} from './compiledPieceLoader.js';
import {
  ALL_ENGINE_PIECES,
  getEnginePiece,
  type DecryptedPieceCredentials,
  type EnginePieceDefinition
} from './pieces/index.js';

interface GenericOAuthStatePayload extends Record<string, unknown> {
  tenantId: string;
  profileId: string;
  appKey: string;
  legacyProvider?: OAuthProvider;
}

let ensureTablesPromise: Promise<void> | null = null;

const LEGACY_PROVIDER_BY_APP = new Map<string, OAuthProvider>(
  ALL_ENGINE_PIECES.flatMap((p) => (p.legacyOAuthProvider ? [[p.appKey, p.legacyOAuthProvider] as const] : []))
);

const META_TOKEN_EXTEND_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export async function ensureEngineTablesOnce(): Promise<void> {
  if (!ensureTablesPromise) {
    ensureTablesPromise = (async () => {
      // Additive enum value; ALTER TYPE cannot run inside a multi-statement transaction.
      await pgPool
        .query(`ALTER TYPE "OAuthStatus" ADD VALUE IF NOT EXISTS 'NEEDS_REAUTH'`)
        .catch((err) => {
          logger.warn({ err }, 'Could not add NEEDS_REAUTH to OAuthStatus enum');
        });

      await pgPool.query(`
        CREATE TABLE IF NOT EXISTS "IntegrationProvider" (
          "id" UUID NOT NULL DEFAULT gen_random_uuid(),
          "appKey" TEXT NOT NULL,
          "displayName" TEXT NOT NULL,
          "authType" TEXT NOT NULL,
          "clientId" TEXT,
          "clientSecretEncrypted" TEXT,
          "isEnabled" BOOLEAN NOT NULL DEFAULT true,
          "configJson" JSONB,
          "updatedByProfileId" UUID,
          "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
          "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
          CONSTRAINT "IntegrationProvider_pkey" PRIMARY KEY ("id")
        );
        CREATE UNIQUE INDEX IF NOT EXISTS "IntegrationProvider_appKey_key" ON "IntegrationProvider"("appKey");

        CREATE TABLE IF NOT EXISTS "TenantIntegration" (
          "id" UUID NOT NULL DEFAULT gen_random_uuid(),
          "tenantId" UUID NOT NULL,
          "connectedByProfileId" UUID NOT NULL,
          "appKey" TEXT NOT NULL,
          "externalAccountId" TEXT,
          "accountLabel" TEXT,
          "accessTokenEncrypted" TEXT,
          "refreshTokenEncrypted" TEXT,
          "apiKeyEncrypted" TEXT,
          "metadataJson" JSONB,
          "status" "OAuthStatus" NOT NULL DEFAULT 'CONNECTED',
          "expiresAt" TIMESTAMP(3),
          "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
          "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
          CONSTRAINT "TenantIntegration_pkey" PRIMARY KEY ("id"),
          CONSTRAINT "TenantIntegration_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE
        );
        CREATE UNIQUE INDEX IF NOT EXISTS "TenantIntegration_tenantId_appKey_key" ON "TenantIntegration"("tenantId", "appKey");
        CREATE INDEX IF NOT EXISTS "TenantIntegration_tenantId_status_idx" ON "TenantIntegration"("tenantId", "status");

        CREATE TABLE IF NOT EXISTS "PendingAgentAction" (
          "id" UUID NOT NULL DEFAULT gen_random_uuid(),
          "tenantId" UUID NOT NULL,
          "profileId" UUID NOT NULL,
          "appKey" TEXT NOT NULL,
          "actionKey" TEXT NOT NULL,
          "previewType" TEXT NOT NULL,
          "payloadJson" JSONB NOT NULL,
          "status" TEXT NOT NULL DEFAULT 'PENDING',
          "resultJson" JSONB,
          "resolvedAt" TIMESTAMP(3),
          "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
          CONSTRAINT "PendingAgentAction_pkey" PRIMARY KEY ("id"),
          CONSTRAINT "PendingAgentAction_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE
        );
        CREATE INDEX IF NOT EXISTS "PendingAgentAction_tenantId_status_createdAt_idx" ON "PendingAgentAction"("tenantId", "status", "createdAt" DESC);

        CREATE TABLE IF NOT EXISTS "AutomationRule" (
          "id" UUID NOT NULL DEFAULT gen_random_uuid(),
          "tenantId" UUID NOT NULL,
          "name" TEXT NOT NULL,
          "triggerAppKey" TEXT NOT NULL,
          "triggerKey" TEXT NOT NULL,
          "triggerConfig" JSONB NOT NULL DEFAULT '{}'::jsonb,
          "triggerStateJson" JSONB NOT NULL DEFAULT '{}'::jsonb,
          "actionAppKey" TEXT NOT NULL,
          "actionKey" TEXT NOT NULL,
          "actionConfig" JSONB NOT NULL DEFAULT '{}'::jsonb,
          "isActive" BOOLEAN NOT NULL DEFAULT true,
          "lastPolledAt" TIMESTAMP(3),
          "lastTriggeredAt" TIMESTAMP(3),
          "lastError" TEXT,
          "runCount" INTEGER NOT NULL DEFAULT 0,
          "webhookSecret" TEXT NOT NULL,
          "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
          "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
          CONSTRAINT "AutomationRule_pkey" PRIMARY KEY ("id"),
          CONSTRAINT "AutomationRule_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE
        );
        CREATE INDEX IF NOT EXISTS "AutomationRule_tenantId_isActive_createdAt_idx" ON "AutomationRule"("tenantId", "isActive", "createdAt" DESC);
        CREATE INDEX IF NOT EXISTS "AutomationRule_isActive_lastPolledAt_idx" ON "AutomationRule"("isActive", "lastPolledAt");

        CREATE TABLE IF NOT EXISTS "TenantMcpServer" (
          "id" UUID NOT NULL DEFAULT gen_random_uuid(),
          "tenantId" UUID NOT NULL,
          "name" TEXT NOT NULL,
          "transportType" TEXT NOT NULL,
          "url" TEXT,
          "command" TEXT,
          "argsJson" JSONB NOT NULL DEFAULT '[]'::jsonb,
          "headersEncrypted" TEXT,
          "isEnabled" BOOLEAN NOT NULL DEFAULT true,
          "lastToolsJson" JSONB NOT NULL DEFAULT '[]'::jsonb,
          "lastSyncedAt" TIMESTAMP(3),
          "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
          "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
          CONSTRAINT "TenantMcpServer_pkey" PRIMARY KEY ("id"),
          CONSTRAINT "TenantMcpServer_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE
        );
        CREATE UNIQUE INDEX IF NOT EXISTS "TenantMcpServer_tenantId_name_key" ON "TenantMcpServer"("tenantId", "name");
        CREATE INDEX IF NOT EXISTS "TenantMcpServer_tenantId_isEnabled_idx" ON "TenantMcpServer"("tenantId", "isEnabled");

        ALTER TABLE "AutomationRule" ADD COLUMN IF NOT EXISTS "baselineStateJson" JSONB NOT NULL DEFAULT '{}'::jsonb;
        ALTER TABLE "AutomationRule" ADD COLUMN IF NOT EXISTS "quietHoursEnabled" BOOLEAN NOT NULL DEFAULT true;
        ALTER TABLE "AutomationRule" ADD COLUMN IF NOT EXISTS "quietStart" TEXT NOT NULL DEFAULT '22:00';
        ALTER TABLE "AutomationRule" ADD COLUMN IF NOT EXISTS "quietEnd" TEXT NOT NULL DEFAULT '08:00';
        ALTER TABLE "AutomationRule" ADD COLUMN IF NOT EXISTS "timeZone" TEXT NOT NULL DEFAULT 'Asia/Kolkata';

        CREATE TABLE IF NOT EXISTS "TenantMemoryFact" (
          "id" UUID NOT NULL DEFAULT gen_random_uuid(),
          "tenantId" UUID NOT NULL,
          "fact" TEXT NOT NULL,
          "category" TEXT NOT NULL DEFAULT 'preference',
          "sourceMessageId" UUID,
          "supportingQuote" TEXT NOT NULL,
          "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
          "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
          CONSTRAINT "TenantMemoryFact_pkey" PRIMARY KEY ("id"),
          CONSTRAINT "TenantMemoryFact_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE
        );
        ALTER TABLE "TenantMemoryFact" ADD COLUMN IF NOT EXISTS "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
        CREATE INDEX IF NOT EXISTS "TenantMemoryFact_tenantId_createdAt_idx" ON "TenantMemoryFact"("tenantId", "createdAt" DESC);
      `);
    })().catch((err) => {
      ensureTablesPromise = null;
      throw err;
    });
  }
  return ensureTablesPromise;
}

function envAppPrefix(appKey: string): string {
  return appKey.trim().toUpperCase().replace(/[^A-Z0-9]+/g, '_');
}

function isFacebookAuthUrl(authUrl?: string | null): boolean {
  return Boolean(authUrl && /facebook\.com/i.test(authUrl));
}

function isGoogleAuthUrl(authUrl?: string | null): boolean {
  return Boolean(authUrl && /accounts\.google\.com/i.test(authUrl));
}

function buildGenericCallbackUri(
  appKey: string,
  configJson?: Record<string, unknown>,
  scopes?: string[]
): string {
  if (typeof configJson?.['redirectUri'] === 'string' && configJson['redirectUri'].trim()) {
    return configJson['redirectUri'].trim();
  }
  const dynRedirect = process.env[`${envAppPrefix(appKey)}_REDIRECT_URI`]?.trim();
  if (dynRedirect) {
    return dynRedirect;
  }
  if (scopes?.includes('ads_management') && env.META_REDIRECT_URI) {
    return env.META_REDIRECT_URI;
  }
  if (scopes?.includes('whatsapp_business_messaging') && env.META_WA_REDIRECT_URI) {
    return env.META_WA_REDIRECT_URI;
  }
  const base = env.SERVER_PUBLIC_BASE_URL.replace(/\/+$/, '');
  return `${base}/api/v1/integrations/${encodeURIComponent(appKey)}/callback`;
}

export function resolveEnvPlatformFallback(
  appKey: string,
  authUrl?: string | null
): {
  clientId: string | null;
  clientSecret: string | null;
} {
  const prefix = envAppPrefix(appKey);
  const directClientId = process.env[`${prefix}_CLIENT_ID`]?.trim() || null;
  const directClientSecret = process.env[`${prefix}_CLIENT_SECRET`]?.trim() || null;
  if (directClientId && directClientSecret) {
    return { clientId: directClientId, clientSecret: directClientSecret };
  }

  if (isFacebookAuthUrl(authUrl)) {
    return {
      clientId: env.META_APP_ID ?? null,
      clientSecret: env.META_APP_SECRET ?? null
    };
  }
  if (isGoogleAuthUrl(authUrl)) {
    const firstGoogleClientId = env.GOOGLE_CLIENT_ID?.split(',')[0]?.trim() || null;
    return {
      clientId: env.GOOGLE_OAUTH_CLIENT_ID ?? firstGoogleClientId,
      clientSecret: env.GOOGLE_CLIENT_SECRET ?? null
    };
  }
  return { clientId: directClientId, clientSecret: directClientSecret };
}

export function hasEnvOAuthCredentials(appKey: string, authUrl?: string | null): boolean {
  const creds = resolveEnvPlatformFallback(appKey, authUrl);
  return Boolean(creds.clientId && creds.clientSecret);
}

async function resolveCompiledOAuthAccountInfo(
  appKey: string,
  authUrl: string | null | undefined,
  accessToken: string,
  fallbackDisplayName: string
): Promise<{
  externalAccountId: string;
  accountLabel: string;
  metadata?: Record<string, unknown>;
}> {
  const urlLower = (authUrl ?? '').toLowerCase();
  try {
    if (isGoogleAuthUrl(urlLower)) {
      const res = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(8000)
      });
      if (res.ok) {
        const info = (await res.json()) as { sub?: string; email?: string; name?: string };
        return {
          externalAccountId: info.sub ?? info.email ?? appKey,
          accountLabel: info.email ?? info.name ?? fallbackDisplayName
        };
      }
    } else if (isFacebookAuthUrl(urlLower)) {
      const res = await fetch(
        `https://graph.facebook.com/v21.0/me?fields=id,name&access_token=${encodeURIComponent(accessToken)}`,
        { signal: AbortSignal.timeout(8000) }
      );
      if (res.ok) {
        const me = (await res.json()) as { id?: string; name?: string };
        return {
          externalAccountId: me.id ?? appKey,
          accountLabel: me.name ?? fallbackDisplayName
        };
      }
    } else if (urlLower.includes('hubspot.com')) {
      const res = await fetch(
        `https://api.hubapi.com/oauth/v1/access-tokens/${encodeURIComponent(accessToken)}`,
        { signal: AbortSignal.timeout(8000) }
      );
      if (res.ok) {
        const data = (await res.json()) as { hub_id?: number; hub_domain?: string; user?: string };
        return {
          externalAccountId: String(data.hub_id ?? appKey),
          accountLabel: data.hub_domain ?? data.user ?? fallbackDisplayName
        };
      }
    } else if (urlLower.includes('slack.com')) {
      const res = await fetch('https://slack.com/api/auth.test', {
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(8000)
      });
      if (res.ok) {
        const data = (await res.json()) as { team_id?: string; team?: string; user?: string };
        return {
          externalAccountId: data.team_id ?? appKey,
          accountLabel: data.team ?? data.user ?? fallbackDisplayName
        };
      }
    }
  } catch {
    // Fallback cleanly to piece display name
  }
  return { externalAccountId: appKey, accountLabel: fallbackDisplayName };
}

export type ResolvedCatalogPiece =
  | { kind: 'curated'; appKey: string; piece: EnginePieceDefinition }
  | { kind: 'compiled'; appKey: string; meta: CompiledCatalogPiece };

function normalizeUnifiedPieceMetadata(entry: ResolvedCatalogPiece) {
  if (entry.kind === 'curated') {
    const p = entry.piece;
    const compiledTwin = getCompiledPieceMeta(p.appKey);
    return {
      appKey: p.appKey,
      displayName: p.displayName,
      description: p.description,
      logoUrl: compiledTwin?.logoUrl ?? null,
      category: p.category,
      authType: p.authType as string,
      authUrl: p.authUrl ?? null,
      tokenUrl: p.tokenUrl ?? null,
      scopes: p.scopes ?? [],
      extraAuthParams: p.extraAuthParams,
      credentialFields: p.credentialFields ?? [],
      actions: p.actions.map((a) => ({
        key: a.key,
        name: a.name,
        description: a.description,
        requiresApproval: Boolean(a.requiresApproval)
      })),
      triggers: (compiledTwin?.triggers ?? []).map((t) => ({
        key: t.key,
        name: t.name,
        description: t.description,
        type: t.type
      }))
    };
  }
  const m = entry.meta;
  return {
    appKey: m.appKey,
    displayName: m.displayName,
    description: m.description,
    logoUrl: m.logoUrl ?? null,
    category: mapActivepiecesCategory(m.categories),
    authType: m.auth.authType,
    authUrl: m.auth.authUrl ?? null,
    tokenUrl: m.auth.tokenUrl ?? null,
    scopes: m.auth.scopes ?? [],
    extraAuthParams:
      m.auth.extraAuthParams ??
      (m.auth.authUrl?.includes('accounts.google.com')
        ? { access_type: 'offline', prompt: 'consent' }
        : undefined),
    credentialFields: m.auth.credentialFields ?? [],
    actions: m.actions.map((a) => ({
      key: a.key,
      name: a.name,
      description: a.description,
      requiresApproval: false
    })),
    triggers: m.triggers.map((t) => ({
      key: t.key,
      name: t.name,
      description: t.description,
      type: t.type
    }))
  };
}

export class UniversalIntegrationsService {
  resolvePiece(rawAppKey: string): ResolvedCatalogPiece | null {
    const curated =
      getEnginePiece(rawAppKey) ??
      getEnginePiece(rawAppKey.trim().toLowerCase().replace(/-/g, '_'));
    if (curated) {
      return { kind: 'curated', appKey: curated.appKey, piece: curated };
    }
    const compiled = getCompiledPieceMeta(rawAppKey);
    if (compiled) {
      return { kind: 'compiled', appKey: compiled.appKey, meta: compiled };
    }
    return null;
  }

  private getAllMergedPieces(): ResolvedCatalogPiece[] {
    const merged: ResolvedCatalogPiece[] = ALL_ENGINE_PIECES.map((piece) => ({
      kind: 'curated',
      appKey: piece.appKey,
      piece
    }));
    const seenCanonical = new Set(
      ALL_ENGINE_PIECES.map((p) => p.appKey.toLowerCase().replace(/-/g, '_'))
    );
    const compiledIndex = loadCompiledCatalogIndex();
    for (const meta of compiledIndex.pieces) {
      const canonical = meta.canonicalKey.toLowerCase();
      if (seenCanonical.has(canonical)) {
        continue;
      }
      seenCanonical.add(canonical);
      merged.push({ kind: 'compiled', appKey: meta.appKey, meta });
    }
    return merged;
  }

  private async resolvePlatformCredentials(appKey: string): Promise<{
    clientId: string | null;
    clientSecret: string | null;
    isEnabled: boolean;
    configJson: Record<string, unknown>;
  }> {
    await ensureEngineTablesOnce();
    const keyCandidates = Array.from(
      new Set([
        appKey,
        appKey.toLowerCase(),
        appKey.toLowerCase().replace(/-/g, '_'),
        appKey.toLowerCase().replace(/_/g, '-')
      ])
    );
    const row = await prisma.integrationProvider.findFirst({
      where: { appKey: { in: keyCandidates } }
    });

    const resolved = this.resolvePiece(appKey);
    const authUrl = resolved ? normalizeUnifiedPieceMetadata(resolved).authUrl : null;
    const fallback = resolveEnvPlatformFallback(appKey, authUrl);
    const clientId = row?.clientId?.trim() || fallback.clientId;
    const clientSecret =
      row?.clientSecretEncrypted && row.clientSecretEncrypted.trim().length > 0
        ? decryptSecret(row.clientSecretEncrypted)
        : fallback.clientSecret;

    const configJson =
      row?.configJson && typeof row.configJson === 'object' && !Array.isArray(row.configJson)
        ? (row.configJson as Record<string, unknown>)
        : {};

    return {
      clientId,
      clientSecret,
      isEnabled: row ? row.isEnabled : true,
      configJson
    };
  }

  async listAdminProviders() {
    await ensureEngineTablesOnce();
    const rows = await prisma.integrationProvider.findMany();
    const byKey = new Map(rows.map((r) => [r.appKey, r]));

    return this.getAllMergedPieces().map((resolved) => {
      const meta = normalizeUnifiedPieceMetadata(resolved);
      const row = byKey.get(meta.appKey);
      const fallback = resolveEnvPlatformFallback(meta.appKey, meta.authUrl);
      const configJson =
        row?.configJson && typeof row.configJson === 'object' && !Array.isArray(row.configJson)
          ? (row.configJson as Record<string, unknown>)
          : undefined;
      const effectiveClientId = row?.clientId?.trim() || fallback.clientId;
      const hasClientSecret = Boolean(
        (row?.clientSecretEncrypted && row.clientSecretEncrypted.trim().length > 0) ||
        fallback.clientSecret
      );

      return {
        appKey: meta.appKey,
        displayName: row?.displayName ?? meta.displayName,
        description: meta.description,
        category: meta.category,
        authType: meta.authType,
        isEnabled: row ? row.isEnabled : true,
        clientId: effectiveClientId,
        hasClientSecret,
        scopes: meta.scopes,
        callbackUrl:
          meta.authType === 'OAUTH2'
            ? buildGenericCallbackUri(meta.appKey, configJson, meta.scopes)
            : null,
        actionCount: meta.actions.length,
        triggerCount: meta.triggers.length,
        updatedAt: row?.updatedAt ?? null
      };
    });
  }

  async upsertAdminProvider(
    adminProfileId: string,
    appKey: string,
    input: {
      clientId?: string | null;
      clientSecret?: string | null;
      isEnabled?: boolean;
      configJson?: Record<string, unknown>;
    }
  ) {
    const resolved = this.resolvePiece(appKey);
    if (!resolved) {
      throw AppError.notFound(`Unknown integration appKey: ${appKey}`, 'UNKNOWN_INTEGRATION');
    }
    const piece = normalizeUnifiedPieceMetadata(resolved);

    await ensureEngineTablesOnce();
    const existing = await prisma.integrationProvider.findUnique({
      where: { appKey: piece.appKey }
    });

    const nextSecretEncrypted =
      input.clientSecret === undefined
        ? existing?.clientSecretEncrypted ?? null
        : input.clientSecret && input.clientSecret.trim().length > 0
          ? encryptSecret(input.clientSecret.trim())
          : null;

    const updated = await prisma.integrationProvider.upsert({
      where: { appKey: piece.appKey },
      update: {
        displayName: piece.displayName,
        authType: piece.authType,
        ...(input.clientId !== undefined ? { clientId: input.clientId } : {}),
        ...(input.clientSecret !== undefined
          ? { clientSecretEncrypted: nextSecretEncrypted }
          : {}),
        ...(input.isEnabled !== undefined ? { isEnabled: input.isEnabled } : {}),
        ...(input.configJson !== undefined
          ? { configJson: input.configJson as Prisma.InputJsonValue }
          : {}),
        updatedByProfileId: adminProfileId
      },
      create: {
        appKey: piece.appKey,
        displayName: piece.displayName,
        authType: piece.authType,
        clientId: input.clientId ?? null,
        clientSecretEncrypted: nextSecretEncrypted,
        isEnabled: input.isEnabled ?? true,
        configJson: (input.configJson ?? {}) as Prisma.InputJsonValue,
        updatedByProfileId: adminProfileId
      }
    });

    return {
      appKey: updated.appKey,
      displayName: updated.displayName,
      authType: updated.authType,
      isEnabled: updated.isEnabled,
      clientId: updated.clientId,
      hasClientSecret: Boolean(updated.clientSecretEncrypted),
      updatedAt: updated.updatedAt
    };
  }

  async syncLegacyOAuthVault(tenantId?: string): Promise<number> {
    await ensureEngineTablesOnce();

    const scopeWhere = tenantId ? { tenantId } : {};
    const [legacyOAuthRows, legacyWaRows, existingVaultRows] = await Promise.all([
      prisma.oAuthConnection.findMany({
        where: { ...scopeWhere, status: OAuthStatus.CONNECTED }
      }),
      prisma.whatsAppConnection.findMany({
        where: { ...scopeWhere, status: OAuthStatus.CONNECTED },
        include: {
          tenant: {
            select: { ownerProfileId: true }
          }
        }
      }),
      prisma.tenantIntegration.findMany({
        where: {
          ...scopeWhere,
          appKey: {
            in: ['meta_ads', 'facebook_pages', 'instagram_business', 'whatsapp']
          }
        },
        select: {
          tenantId: true,
          appKey: true,
          status: true,
          updatedAt: true
        }
      })
    ]);

    const existingMap = new Map(
      existingVaultRows.map((row) => [`${row.tenantId}:${row.appKey}`, row])
    );

    const shouldSync = (rowTenantId: string, appKey: string, sourceUpdatedAt: Date): boolean => {
      const existing = existingMap.get(`${rowTenantId}:${appKey}`);
      if (!existing || existing.status !== OAuthStatus.CONNECTED) {
        return true;
      }
      return sourceUpdatedAt.getTime() > existing.updatedAt.getTime();
    };

    let migratedCount = 0;

    for (const row of legacyOAuthRows) {
      if (!row.accessTokenEncrypted) {
        continue;
      }

      const meta =
        row.metadataJson && typeof row.metadataJson === 'object' && !Array.isArray(row.metadataJson)
          ? (row.metadataJson as Record<string, unknown>)
          : {};

      if (row.provider === OAuthProvider.META_ADS) {
        if (shouldSync(row.tenantId, 'meta_ads', row.updatedAt)) {
          const accountLabel =
            (typeof meta['adAccountName'] === 'string' && meta['adAccountName']) ||
            (typeof meta['accountName'] === 'string' && meta['accountName']) ||
            'Meta Ads';

          await prisma.tenantIntegration.upsert({
            where: {
              tenantId_appKey: {
                tenantId: row.tenantId,
                appKey: 'meta_ads'
              }
            },
            update: {
              connectedByProfileId: row.connectedByProfileId,
              externalAccountId: row.externalAccountId,
              accountLabel,
              accessTokenEncrypted: row.accessTokenEncrypted,
              refreshTokenEncrypted: row.refreshTokenEncrypted,
              metadataJson: meta as Prisma.InputJsonValue,
              status: OAuthStatus.CONNECTED,
              expiresAt: row.expiresAt
            },
            create: {
              tenantId: row.tenantId,
              connectedByProfileId: row.connectedByProfileId,
              appKey: 'meta_ads',
              externalAccountId: row.externalAccountId,
              accountLabel,
              accessTokenEncrypted: row.accessTokenEncrypted,
              refreshTokenEncrypted: row.refreshTokenEncrypted,
              metadataJson: meta as Prisma.InputJsonValue,
              status: OAuthStatus.CONNECTED,
              expiresAt: row.expiresAt
            }
          });
          migratedCount += 1;
        }

        const pageId = typeof meta['pageId'] === 'string' ? meta['pageId'] : null;
        if (pageId && shouldSync(row.tenantId, 'facebook_pages', row.updatedAt)) {
          const pageLabel =
            (typeof meta['pageName'] === 'string' && meta['pageName']) || 'Facebook Page';
          await prisma.tenantIntegration.upsert({
            where: {
              tenantId_appKey: {
                tenantId: row.tenantId,
                appKey: 'facebook_pages'
              }
            },
            update: {
              connectedByProfileId: row.connectedByProfileId,
              externalAccountId: pageId,
              accountLabel: pageLabel,
              accessTokenEncrypted: row.accessTokenEncrypted,
              metadataJson: meta as Prisma.InputJsonValue,
              status: OAuthStatus.CONNECTED,
              expiresAt: row.expiresAt
            },
            create: {
              tenantId: row.tenantId,
              connectedByProfileId: row.connectedByProfileId,
              appKey: 'facebook_pages',
              externalAccountId: pageId,
              accountLabel: pageLabel,
              accessTokenEncrypted: row.accessTokenEncrypted,
              metadataJson: meta as Prisma.InputJsonValue,
              status: OAuthStatus.CONNECTED,
              expiresAt: row.expiresAt
            }
          });
          migratedCount += 1;
        }

        const igId =
          (typeof meta['instagramAccountId'] === 'string' && meta['instagramAccountId']) ||
          (typeof meta['igUserId'] === 'string' && meta['igUserId']) ||
          null;
        if (igId && shouldSync(row.tenantId, 'instagram_business', row.updatedAt)) {
          await prisma.tenantIntegration.upsert({
            where: {
              tenantId_appKey: {
                tenantId: row.tenantId,
                appKey: 'instagram_business'
              }
            },
            update: {
              connectedByProfileId: row.connectedByProfileId,
              externalAccountId: igId,
              accountLabel: 'Instagram Business',
              accessTokenEncrypted: row.accessTokenEncrypted,
              metadataJson: meta as Prisma.InputJsonValue,
              status: OAuthStatus.CONNECTED,
              expiresAt: row.expiresAt
            },
            create: {
              tenantId: row.tenantId,
              connectedByProfileId: row.connectedByProfileId,
              appKey: 'instagram_business',
              externalAccountId: igId,
              accountLabel: 'Instagram Business',
              accessTokenEncrypted: row.accessTokenEncrypted,
              metadataJson: meta as Prisma.InputJsonValue,
              status: OAuthStatus.CONNECTED,
              expiresAt: row.expiresAt
            }
          });
          migratedCount += 1;
        }
      } else if (
        row.provider === OAuthProvider.WHATSAPP_CLOUD &&
        shouldSync(row.tenantId, 'whatsapp', row.updatedAt)
      ) {
        await prisma.tenantIntegration.upsert({
          where: {
            tenantId_appKey: {
              tenantId: row.tenantId,
              appKey: 'whatsapp'
            }
          },
          update: {
            connectedByProfileId: row.connectedByProfileId,
            externalAccountId: row.externalAccountId,
            accountLabel:
              (typeof meta['accountName'] === 'string' && meta['accountName']) ||
              'WhatsApp Business',
            accessTokenEncrypted: row.accessTokenEncrypted,
            refreshTokenEncrypted: row.refreshTokenEncrypted,
            metadataJson: meta as Prisma.InputJsonValue,
            status: OAuthStatus.CONNECTED,
            expiresAt: row.expiresAt
          },
          create: {
            tenantId: row.tenantId,
            connectedByProfileId: row.connectedByProfileId,
            appKey: 'whatsapp',
            externalAccountId: row.externalAccountId,
            accountLabel:
              (typeof meta['accountName'] === 'string' && meta['accountName']) ||
              'WhatsApp Business',
            accessTokenEncrypted: row.accessTokenEncrypted,
            refreshTokenEncrypted: row.refreshTokenEncrypted,
            metadataJson: meta as Prisma.InputJsonValue,
            status: OAuthStatus.CONNECTED,
            expiresAt: row.expiresAt
          }
        });
        migratedCount += 1;
      }
    }

    for (const wa of legacyWaRows) {
      if (!wa.accessTokenEncrypted) {
        continue;
      }
      if (!shouldSync(wa.tenantId, 'whatsapp', wa.updatedAt)) {
        continue;
      }

      const waMetadata: Record<string, unknown> = {
        wabaId: wa.wabaId,
        phoneNumberId: wa.phoneNumberId,
        displayPhoneNumber: wa.displayPhoneNumber,
        verifiedName: wa.verifiedName
      };

      await prisma.tenantIntegration.upsert({
        where: {
          tenantId_appKey: {
            tenantId: wa.tenantId,
            appKey: 'whatsapp'
          }
        },
        update: {
          connectedByProfileId: wa.tenant.ownerProfileId,
          externalAccountId: wa.phoneNumberId,
          accountLabel: wa.verifiedName ?? wa.displayPhoneNumber,
          accessTokenEncrypted: wa.accessTokenEncrypted,
          metadataJson: waMetadata as Prisma.InputJsonValue,
          status: OAuthStatus.CONNECTED,
          expiresAt: null
        },
        create: {
          tenantId: wa.tenantId,
          connectedByProfileId: wa.tenant.ownerProfileId,
          appKey: 'whatsapp',
          externalAccountId: wa.phoneNumberId,
          accountLabel: wa.verifiedName ?? wa.displayPhoneNumber,
          accessTokenEncrypted: wa.accessTokenEncrypted,
          metadataJson: waMetadata as Prisma.InputJsonValue,
          status: OAuthStatus.CONNECTED,
          expiresAt: null
        }
      });
      migratedCount += 1;
    }

    return migratedCount;
  }

  async listTenantCatalog(tenantId: string) {
    await this.syncLegacyOAuthVault(tenantId);

    const [providers, tenantRows, aiProfile] = await Promise.all([
      prisma.integrationProvider.findMany(),
      prisma.tenantIntegration.findMany({
        where: { tenantId }
      }),
      getOrSyncTenantAiProfile(tenantId).catch(() => null)
    ]);

    const suggestedRankMap = new Map<string, number>();
    (aiProfile?.suggestedAppKeys ?? []).forEach((key, idx) => {
      const k = key.toLowerCase();
      suggestedRankMap.set(k, idx);
      suggestedRankMap.set(k.replace(/-/g, '_'), idx);
    });

    const providerMap = new Map<string, (typeof providers)[number]>();
    for (const p of providers) {
      providerMap.set(p.appKey, p);
      providerMap.set(p.appKey.toLowerCase(), p);
      providerMap.set(p.appKey.toLowerCase().replace(/-/g, '_'), p);
    }
    const tenantMap = new Map<string, (typeof tenantRows)[number]>();
    for (const t of tenantRows) {
      tenantMap.set(t.appKey, t);
      tenantMap.set(t.appKey.toLowerCase(), t);
      tenantMap.set(t.appKey.toLowerCase().replace(/-/g, '_'), t);
    }

    const mergedPieces = this.getAllMergedPieces();
    const autoCreateAvailable = new Map<string, boolean>();
    await Promise.all(
      mergedPieces.map(async (resolved) => {
        if (resolved.kind !== 'curated' || !resolved.piece.autoCreate) {
          return;
        }
        const available = resolved.piece.isAutoCreateAvailable
          ? await resolved.piece.isAutoCreateAvailable().catch(() => false)
          : true;
        autoCreateAvailable.set(resolved.piece.appKey, available);
      })
    );

    return mergedPieces.map((resolved) => {
      const piece = normalizeUnifiedPieceMetadata(resolved);
      const canonical = piece.appKey.toLowerCase().replace(/-/g, '_');
      const providerCfg =
        providerMap.get(piece.appKey) ??
        providerMap.get(piece.appKey.toLowerCase()) ??
        providerMap.get(canonical);
      const fallback = resolveEnvPlatformFallback(piece.appKey, piece.authUrl);
      const hasPlatformCredentials =
        piece.authType !== 'OAUTH2' ||
        Boolean(
          (providerCfg?.clientId || fallback.clientId) &&
          (providerCfg?.clientSecretEncrypted || fallback.clientSecret)
        );

      const vaultRow =
        tenantMap.get(piece.appKey) ??
        tenantMap.get(piece.appKey.toLowerCase()) ??
        tenantMap.get(canonical);
      const connected = vaultRow?.status === OAuthStatus.CONNECTED;
      const vaultMeta =
        vaultRow?.metadataJson &&
          typeof vaultRow.metadataJson === 'object' &&
          !Array.isArray(vaultRow.metadataJson)
          ? (vaultRow.metadataJson as Record<string, unknown>)
          : {};
      const skillEnabled = connected ? vaultMeta['skillEnabled'] !== false : false;
      const externalAccountId = vaultRow?.externalAccountId ?? null;
      const accountLabel = vaultRow?.accountLabel ?? null;
      const updatedAt = vaultRow?.updatedAt ?? null;

      const suggestedRank =
        suggestedRankMap.get(piece.appKey.toLowerCase()) ??
        suggestedRankMap.get(piece.appKey.toLowerCase().replace(/-/g, '_'));

      return {
        appKey: piece.appKey,
        displayName: providerCfg?.displayName ?? piece.displayName,
        description: piece.description,
        logoUrl: piece.logoUrl,
        category: piece.category,
        authType: piece.authType,
        isEnabled: providerCfg ? providerCfg.isEnabled : true,
        hasPlatformCredentials,
        isSuggested: suggestedRank !== undefined,
        suggestionRank: suggestedRank ?? null,
        isCore: resolved.kind === 'curated',
        tagline: resolved.kind === 'curated' ? resolved.piece.tagline ?? null : null,
        supportsAutoCreate: autoCreateAvailable.get(piece.appKey) === true,
        connected,
        skillEnabled,
        externalAccountId,
        accountLabel,
        credentialFields: piece.credentialFields,
        actions: piece.actions,
        triggers: piece.triggers,
        updatedAt
      };
    });
  }

  /** 1-tap managed activation for curated pieces that can run on platform keys. */
  async autoCreateApp(
    tenantId: string,
    profileId: string,
    appKey: string
  ): Promise<{ mode: 'CONNECTED'; appKey: string; connected: true; accountLabel: string; managed: true }> {
    const resolved = this.resolvePiece(appKey);
    if (!resolved || resolved.kind !== 'curated' || !resolved.piece.autoCreate) {
      throw AppError.badRequest(`${appKey} does not support managed activation`, 'AUTO_CREATE_UNSUPPORTED');
    }
    const { metadata, accountLabel } = await resolved.piece.autoCreate({ tenantId, profileId });
    await this.connectApp(tenantId, profileId, resolved.piece.appKey, { metadata });
    await prisma.tenantIntegration.update({
      where: { tenantId_appKey: { tenantId, appKey: resolved.piece.appKey } },
      data: { accountLabel, apiKeyEncrypted: null }
    });
    return { mode: 'CONNECTED', appKey: resolved.piece.appKey, connected: true, accountLabel, managed: true };
  }

  async connectApp(
    tenantId: string,
    profileId: string,
    appKey: string,
    input?: {
      apiKey?: string;
      metadata?: Record<string, unknown>;
    }
  ): Promise<
    | { mode: 'OAUTH_REDIRECT'; appKey: string; authUrl: string; authorizationUrl: string }
    | { mode: 'CONNECTED'; appKey: string; connected: true; accountLabel: string }
  > {
    const resolved = this.resolvePiece(appKey);
    if (!resolved) {
      throw AppError.notFound(`Unknown integration app: ${appKey}`, 'UNKNOWN_INTEGRATION');
    }
    const piece = normalizeUnifiedPieceMetadata(resolved);

    const platform = await this.resolvePlatformCredentials(piece.appKey);
    if (!platform.isEnabled) {
      throw AppError.forbidden(
        `${piece.displayName} is disabled by platform administrator`,
        'INTEGRATION_DISABLED'
      );
    }

    if (piece.authType === 'NONE') {
      await ensureEngineTablesOnce();
      await prisma.tenantIntegration.upsert({
        where: {
          tenantId_appKey: { tenantId, appKey: piece.appKey }
        },
        update: {
          connectedByProfileId: profileId,
          externalAccountId: piece.appKey,
          accountLabel: piece.displayName,
          metadataJson: (input?.metadata ?? {}) as Prisma.InputJsonValue,
          status: OAuthStatus.CONNECTED
        },
        create: {
          tenantId,
          connectedByProfileId: profileId,
          appKey: piece.appKey,
          externalAccountId: piece.appKey,
          accountLabel: piece.displayName,
          metadataJson: (input?.metadata ?? {}) as Prisma.InputJsonValue,
          status: OAuthStatus.CONNECTED
        }
      });
      return {
        mode: 'CONNECTED',
        appKey: piece.appKey,
        connected: true,
        accountLabel: piece.displayName
      };
    }

    if (
      piece.authType === 'API_KEY' ||
      piece.authType === 'SECRET_TEXT' ||
      piece.authType === 'CUSTOM' ||
      piece.authType === 'BASIC_AUTH'
    ) {
      const apiKey = input?.apiKey?.trim();
      const metaObj = input?.metadata ?? {};
      const hasCustomFields = Object.keys(metaObj).length > 0;
      if (!apiKey && !hasCustomFields) {
        throw AppError.badRequest(
          `Credential token/API key is required to connect ${piece.displayName}`,
          'MISSING_API_KEY'
        );
      }

      const accountLabel =
        (typeof metaObj['shopName'] === 'string' && metaObj['shopName']) ||
        (typeof metaObj['username'] === 'string' && metaObj['username']) ||
        piece.displayName;
      const externalAccountId =
        (typeof metaObj['shopName'] === 'string' && metaObj['shopName']) || piece.appKey;

      await ensureEngineTablesOnce();
      await prisma.tenantIntegration.upsert({
        where: {
          tenantId_appKey: {
            tenantId,
            appKey: piece.appKey
          }
        },
        update: {
          connectedByProfileId: profileId,
          externalAccountId,
          accountLabel,
          apiKeyEncrypted: apiKey ? encryptSecret(apiKey) : null,
          metadataJson: metaObj as Prisma.InputJsonValue,
          status: OAuthStatus.CONNECTED
        },
        create: {
          tenantId,
          connectedByProfileId: profileId,
          appKey: piece.appKey,
          externalAccountId,
          accountLabel,
          apiKeyEncrypted: apiKey ? encryptSecret(apiKey) : null,
          metadataJson: metaObj as Prisma.InputJsonValue,
          status: OAuthStatus.CONNECTED
        }
      });

      return {
        mode: 'CONNECTED',
        appKey: piece.appKey,
        connected: true,
        accountLabel
      };
    }

    if (!platform.clientId || !platform.clientSecret || !piece.authUrl) {
      throw AppError.badRequest(
        `${piece.displayName} OAuth client credentials are not configured by Super Admin yet`,
        'PROVIDER_NOT_CONFIGURED'
      );
    }

    const isWaMessaging = Boolean(piece.scopes?.includes('whatsapp_business_messaging'));
    const isMetaAdsScope = Boolean(piece.scopes?.includes('ads_management'));
    const state = signState({
      tenantId,
      profileId,
      appKey: piece.appKey,
      ...(isWaMessaging && env.META_WA_REDIRECT_URI
        ? { provider: 'WHATSAPP_CLOUD', legacyProvider: OAuthProvider.WHATSAPP_CLOUD }
        : {})
    } satisfies GenericOAuthStatePayload);

    const params = new URLSearchParams({
      client_id: platform.clientId,
      redirect_uri: buildGenericCallbackUri(piece.appKey, platform.configJson, piece.scopes),
      response_type: 'code',
      state,
      ...(piece.scopes && piece.scopes.length > 0 ? { scope: piece.scopes.join(' ') } : {}),
      ...(piece.extraAuthParams ?? {})
    });

    const configuredConfigId =
      (typeof platform.configJson['configId'] === 'string' && platform.configJson['configId'].trim()) ||
      process.env[`${envAppPrefix(piece.appKey)}_CONFIG_ID`]?.trim() ||
      (isMetaAdsScope ? env.META_ADS_CONFIG_ID : isWaMessaging ? env.META_WA_CONFIG_ID : undefined);

    if (configuredConfigId) {
      params.set('config_id', configuredConfigId);
      params.set('override_default_response_type', 'true');
      if (isMetaAdsScope && env.META_ADS_SCOPES) {
        params.set('scope', env.META_ADS_SCOPES);
      }
    }

    if (isFacebookAuthUrl(piece.authUrl) && !params.has('config_id') && piece.scopes) {
      params.set('scope', piece.scopes.join(','));
    }

    const authUrl = `${piece.authUrl}?${params.toString()}`;
    return {
      mode: 'OAUTH_REDIRECT',
      appKey: piece.appKey,
      authUrl,
      authorizationUrl: authUrl
    };
  }

  async handleOAuthCallback(
    appKey: string,
    query: { code?: string; state: string; error?: string; error_description?: string }
  ): Promise<string> {
    const resolved = this.resolvePiece(appKey);
    const piece = resolved ? normalizeUnifiedPieceMetadata(resolved) : null;
    if (!resolved || !piece || !piece.tokenUrl) {
      throw AppError.badRequest(`Unsupported OAuth integration: ${appKey}`, 'UNKNOWN_INTEGRATION');
    }

    const state = verifyState<GenericOAuthStatePayload>(query.state);
    if (state.appKey !== piece.appKey) {
      throw AppError.badRequest('Integration OAuth state mismatch', 'INVALID_OAUTH_STATE');
    }

    const scheme = env.APP_DEEP_LINK_SCHEME;
    if (query.error || !query.code) {
      const reason = query.error_description ?? query.error ?? 'missing_code';
      return `${scheme}://oauth/callback?provider=${encodeURIComponent(piece.appKey)}&status=error&reason=${encodeURIComponent(reason)}`;
    }

    try {
      const platform = await this.resolvePlatformCredentials(piece.appKey);
      if (!platform.clientId || !platform.clientSecret) {
        throw new Error(`${piece.displayName} client credentials are missing`);
      }

      const tokenRes = await fetch(piece.tokenUrl, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded'
        },
        body: new URLSearchParams({
          client_id: platform.clientId,
          client_secret: platform.clientSecret,
          redirect_uri: buildGenericCallbackUri(piece.appKey, platform.configJson, piece.scopes),
          code: query.code,
          grant_type: 'authorization_code'
        }).toString(),
        signal: AbortSignal.timeout(12000)
      });

      const rawTokenText = await tokenRes.text().catch(() => '');
      if (!tokenRes.ok) {
        logger.error(
          { appKey: piece.appKey, status: tokenRes.status, body: rawTokenText },
          'Generic OAuth code exchange failed'
        );
        throw new Error(
          parseMetaErrorMessage(rawTokenText) ?? `Token exchange failed (${tokenRes.status})`
        );
      }

      const tokenJson = JSON.parse(rawTokenText) as {
        access_token?: string;
        refresh_token?: string;
        expires_in?: number;
        authed_user?: { access_token?: string };
      };

      let accessToken = tokenJson.access_token ?? tokenJson.authed_user?.access_token;
      let expiresIn = tokenJson.expires_in;
      if (!accessToken) {
        throw new Error('Provider response missing access_token');
      }

      if (isFacebookAuthUrl(piece.authUrl)) {
        const longLivedParams = new URLSearchParams({
          grant_type: 'fb_exchange_token',
          client_id: platform.clientId,
          client_secret: platform.clientSecret,
          fb_exchange_token: accessToken
        });
        const longRes = await fetch(
          `https://graph.facebook.com/v21.0/oauth/access_token?${longLivedParams.toString()}`,
          { method: 'GET', signal: AbortSignal.timeout(10000) }
        ).catch(() => null);
        if (longRes && longRes.ok) {
          const longJson = (await longRes.json().catch(() => null)) as {
            access_token?: string;
            expires_in?: number;
          } | null;
          if (longJson?.access_token) {
            accessToken = longJson.access_token;
            expiresIn = longJson.expires_in ?? expiresIn;
          }
        }
      }

      const accountInfo =
        resolved.kind === 'curated' && resolved.piece.resolveAccountInfo
          ? await resolved.piece.resolveAccountInfo(accessToken)
          : await resolveCompiledOAuthAccountInfo(piece.appKey, piece.authUrl, accessToken, piece.displayName);

      const expiresAt =
        typeof expiresIn === 'number' ? new Date(Date.now() + expiresIn * 1000) : null;

      await ensureEngineTablesOnce();
      const accessTokenEncrypted = encryptSecret(accessToken);
      const refreshTokenEncrypted = tokenJson.refresh_token
        ? encryptSecret(tokenJson.refresh_token)
        : null;

      await prisma.tenantIntegration.upsert({
        where: {
          tenantId_appKey: {
            tenantId: state.tenantId,
            appKey: piece.appKey
          }
        },
        update: {
          connectedByProfileId: state.profileId,
          externalAccountId: accountInfo.externalAccountId,
          accountLabel: accountInfo.accountLabel,
          accessTokenEncrypted,
          refreshTokenEncrypted,
          metadataJson: (accountInfo.metadata ?? {}) as Prisma.InputJsonValue,
          status: OAuthStatus.CONNECTED,
          expiresAt
        },
        create: {
          tenantId: state.tenantId,
          connectedByProfileId: state.profileId,
          appKey: piece.appKey,
          externalAccountId: accountInfo.externalAccountId,
          accountLabel: accountInfo.accountLabel,
          accessTokenEncrypted,
          refreshTokenEncrypted,
          metadataJson: (accountInfo.metadata ?? {}) as Prisma.InputJsonValue,
          status: OAuthStatus.CONNECTED,
          expiresAt
        }
      });

      const legacyProvider = LEGACY_PROVIDER_BY_APP.get(piece.appKey);
      if (legacyProvider) {
        await prisma.oAuthConnection.upsert({
          where: {
            tenantId_provider: {
              tenantId: state.tenantId,
              provider: legacyProvider
            }
          },
          update: {
            connectedByProfileId: state.profileId,
            externalAccountId: accountInfo.externalAccountId,
            accessTokenEncrypted,
            refreshTokenEncrypted,
            metadataJson: (accountInfo.metadata ?? {
              accountName: accountInfo.accountLabel
            }) as Prisma.InputJsonValue,
            status: OAuthStatus.CONNECTED,
            expiresAt
          },
          create: {
            tenantId: state.tenantId,
            connectedByProfileId: state.profileId,
            provider: legacyProvider,
            externalAccountId: accountInfo.externalAccountId,
            accessTokenEncrypted,
            refreshTokenEncrypted,
            metadataJson: (accountInfo.metadata ?? {
              accountName: accountInfo.accountLabel
            }) as Prisma.InputJsonValue,
            status: OAuthStatus.CONNECTED,
            expiresAt
          }
        });
        invalidateOAuthCache(state.tenantId);
      }

      await import('../workflows/workflowEngine.js')
        .then(({ workflowEngine }) => workflowEngine.refreshGating(state.tenantId))
        .catch((err) => logger.warn({ err, tenantId: state.tenantId }, 'Workflow gating refresh failed'));

      if (state.legacyProvider) {
        return `${scheme}://oauth/callback?provider=${encodeURIComponent(state.legacyProvider)}&status=connected`;
      }
      return `${scheme}://oauth/callback?provider=${encodeURIComponent(piece.appKey)}&status=connected`;
    } catch (err) {
      const reason = err instanceof Error ? err.message : 'OAuth connection failed';
      logger.error({ err, appKey: piece.appKey, tenantId: state.tenantId }, 'Integration OAuth failed');
      const callbackProvider = state.legacyProvider ?? piece.appKey;
      return `${scheme}://oauth/callback?provider=${encodeURIComponent(callbackProvider)}&status=error&reason=${encodeURIComponent(reason)}`;
    }
  }

  async syncWhatsAppVaultConnection(params: {
    tenantId: string;
    connectedByProfileId: string;
    wabaId: string;
    phoneNumberId: string;
    displayPhoneNumber: string;
    verifiedName: string | null;
    accessTokenEncrypted: string;
  }): Promise<void> {
    await ensureEngineTablesOnce();
    const metadataJson: Prisma.InputJsonValue = {
      wabaId: params.wabaId,
      phoneNumberId: params.phoneNumberId,
      displayPhoneNumber: params.displayPhoneNumber,
      verifiedName: params.verifiedName
    };
    const accountLabel = params.verifiedName ?? params.displayPhoneNumber;

    await prisma.tenantIntegration.upsert({
      where: {
        tenantId_appKey: {
          tenantId: params.tenantId,
          appKey: 'whatsapp'
        }
      },
      update: {
        connectedByProfileId: params.connectedByProfileId,
        externalAccountId: params.phoneNumberId,
        accountLabel,
        accessTokenEncrypted: params.accessTokenEncrypted,
        metadataJson,
        status: OAuthStatus.CONNECTED,
        expiresAt: null
      },
      create: {
        tenantId: params.tenantId,
        connectedByProfileId: params.connectedByProfileId,
        appKey: 'whatsapp',
        externalAccountId: params.phoneNumberId,
        accountLabel,
        accessTokenEncrypted: params.accessTokenEncrypted,
        metadataJson,
        status: OAuthStatus.CONNECTED,
        expiresAt: null
      }
    });
    invalidateOAuthCache(params.tenantId);
  }

  async buildLegacyMetaAuthUrl(
    tenantId: string,
    profileId: string,
    provider: OAuthProvider
  ): Promise<{ provider: OAuthProvider; authorizationUrl: string }> {
    const appKey =
      provider === OAuthProvider.META_ADS
        ? 'meta_ads'
        : provider === OAuthProvider.WHATSAPP_CLOUD
          ? 'whatsapp'
          : null;

    if (!appKey) {
      throw AppError.badRequest(
        `Unsupported OAuth provider: ${provider}`,
        'UNSUPPORTED_OAUTH_PROVIDER'
      );
    }

    const piece = getEnginePiece(appKey);
    const platform = await this.resolvePlatformCredentials(appKey);
    if (!piece || !platform.clientId || !platform.clientSecret || !piece.authUrl) {
      throw AppError.internal(
        'Meta OAuth is not configured on server',
        'META_OAUTH_NOT_CONFIGURED'
      );
    }

    const state = signState({
      tenantId,
      profileId,
      appKey: piece.appKey,
      legacyProvider: provider
    } satisfies GenericOAuthStatePayload);

    const isMetaAdsScope = Boolean(piece.scopes?.includes('ads_management'));
    const configuredConfigId =
      (typeof platform.configJson['configId'] === 'string' && platform.configJson['configId'].trim()) ||
      process.env[`${envAppPrefix(piece.appKey)}_CONFIG_ID`]?.trim() ||
      (isMetaAdsScope ? env.META_ADS_CONFIG_ID : undefined);

    const queryParams: Record<string, string> = {
      client_id: platform.clientId,
      redirect_uri: buildGenericCallbackUri(piece.appKey, platform.configJson, piece.scopes),
      state,
      response_type: 'code'
    };

    if (configuredConfigId) {
      queryParams['config_id'] = configuredConfigId;
      queryParams['override_default_response_type'] = 'true';
    } else {
      queryParams['scope'] =
        provider === OAuthProvider.META_ADS
          ? env.META_ADS_SCOPES
          : (piece.scopes ?? []).join(',') || 'public_profile';
    }

    const params = new URLSearchParams(queryParams);
    return {
      provider,
      authorizationUrl: `https://www.facebook.com/v21.0/dialog/oauth?${params.toString()}`
    };
  }

  async handleLegacyMetaCallback(
    provider: OAuthProvider,
    query: { code?: string; state: string; error?: string; error_description?: string }
  ): Promise<string> {
    const appKey =
      provider === OAuthProvider.META_ADS
        ? 'meta_ads'
        : provider === OAuthProvider.WHATSAPP_CLOUD
          ? 'whatsapp'
          : null;

    if (!appKey) {
      throw AppError.badRequest(
        `Unsupported OAuth provider: ${provider}`,
        'UNSUPPORTED_OAUTH_PROVIDER'
      );
    }

    const state = verifyState<GenericOAuthStatePayload>(query.state);
    const resolvedProvider = state.legacyProvider;
    if (resolvedProvider && resolvedProvider !== provider) {
      throw AppError.badRequest('OAuth provider state mismatch', 'INVALID_OAUTH_STATE');
    }

    return this.handleOAuthCallback(appKey, query);
  }

  async listLegacyOAuthSummaries(tenantId: string): Promise<CachedOAuthSummary[]> {
    const cacheKey = oauthCacheKey(tenantId);
    const cached = oauthConnectionCache.get(cacheKey);
    if (cached) {
      return cached;
    }

    await this.syncLegacyOAuthVault(tenantId);
    const [legacyRows, vaultRows] = await Promise.all([
      prisma.oAuthConnection.findMany({
        where: { tenantId },
        select: {
          id: true,
          tenantId: true,
          connectedByProfileId: true,
          provider: true,
          externalAccountId: true,
          metadataJson: true,
          status: true,
          expiresAt: true,
          updatedAt: true
        },
        orderBy: { provider: 'asc' }
      }),
      prisma.tenantIntegration.findMany({
        where: {
          tenantId,
          appKey: { in: [...LEGACY_PROVIDER_BY_APP.keys()] }
        }
      })
    ]);

    const byProvider = new Map<OAuthProvider, CachedOAuthSummary>(
      legacyRows.map((row) => [row.provider, row])
    );

    for (const v of vaultRows) {
      const provider = LEGACY_PROVIDER_BY_APP.get(v.appKey);
      if (provider && !byProvider.has(provider)) {
        byProvider.set(provider, {
          id: v.id,
          tenantId: v.tenantId,
          connectedByProfileId: v.connectedByProfileId,
          provider,
          externalAccountId: v.externalAccountId ?? v.appKey,
          metadataJson: v.metadataJson,
          status: v.status,
          expiresAt: v.expiresAt,
          updatedAt: v.updatedAt
        });
      }
    }

    const summaries = Array.from(byProvider.values());
    oauthConnectionCache.set(cacheKey, summaries);
    return summaries;
  }

  async disconnectApp(tenantId: string, appKey: string): Promise<{ disconnected: true }> {
    await ensureEngineTablesOnce();
    const resolved = this.resolvePiece(appKey);
    if (!resolved) {
      throw AppError.notFound(`Unknown integration app: ${appKey}`, 'UNKNOWN_INTEGRATION');
    }
    const piece = normalizeUnifiedPieceMetadata(resolved);

    const updated = await prisma.tenantIntegration.updateMany({
      where: { tenantId, appKey: piece.appKey, status: OAuthStatus.CONNECTED },
      data: {
        status: OAuthStatus.DISCONNECTED,
        accessTokenEncrypted: null,
        refreshTokenEncrypted: null,
        apiKeyEncrypted: null,
        expiresAt: null
      }
    });

    let legacyCount = 0;
    const legacyProvider = LEGACY_PROVIDER_BY_APP.get(piece.appKey);
    if (legacyProvider) {
      const res = await prisma.oAuthConnection.updateMany({
        where: { tenantId, provider: legacyProvider },
        data: {
          status: OAuthStatus.DISCONNECTED,
          accessTokenEncrypted: '',
          refreshTokenEncrypted: null,
          expiresAt: null
        }
      });
      legacyCount += res.count;
    }
    if (legacyProvider === OAuthProvider.WHATSAPP_CLOUD) {
      const waRes = await prisma.whatsAppConnection.updateMany({
        where: { tenantId },
        data: {
          status: OAuthStatus.DISCONNECTED,
          accessTokenEncrypted: ''
        }
      });
      legacyCount += waRes.count;
    }

    if (updated.count === 0 && legacyCount === 0) {
      throw AppError.notFound('Integration connection not found', 'INTEGRATION_NOT_FOUND');
    }

    invalidateOAuthCache(tenantId);
    return { disconnected: true };
  }

  async setAppSkillActive(
    tenantId: string,
    appKey: string,
    active: boolean
  ): Promise<{ appKey: string; active: boolean }> {
    await ensureEngineTablesOnce();
    const resolved = this.resolvePiece(appKey);
    if (!resolved) {
      throw AppError.notFound(`Unknown integration app: ${appKey}`, 'UNKNOWN_INTEGRATION');
    }
    const piece = normalizeUnifiedPieceMetadata(resolved);

    let row = await prisma.tenantIntegration.findUnique({
      where: {
        tenantId_appKey: { tenantId, appKey: piece.appKey }
      }
    });

    if (!row || row.status !== OAuthStatus.CONNECTED) {
      await this.syncLegacyOAuthVault(tenantId);
      row = await prisma.tenantIntegration.findUnique({
        where: {
          tenantId_appKey: { tenantId, appKey: piece.appKey }
        }
      });
    }

    if (!row || row.status !== OAuthStatus.CONNECTED) {
      throw AppError.notFound(
        `${piece.displayName} is not connected`,
        'INTEGRATION_NOT_CONNECTED'
      );
    }

    const existingMeta =
      row.metadataJson &&
        typeof row.metadataJson === 'object' &&
        !Array.isArray(row.metadataJson)
        ? (row.metadataJson as Record<string, unknown>)
        : {};

    await prisma.tenantIntegration.update({
      where: { id: row.id },
      data: {
        metadataJson: {
          ...existingMeta,
          skillEnabled: active
        } as Prisma.InputJsonValue
      }
    });

    return { appKey: piece.appKey, active };
  }

  async disconnectLegacyOAuth(
    tenantId: string,
    provider: OAuthProvider
  ): Promise<{ disconnected: true }> {
    const appKey =
      provider === OAuthProvider.META_ADS
        ? 'meta_ads'
        : provider === OAuthProvider.WHATSAPP_CLOUD
          ? 'whatsapp'
          : null;

    if (!appKey) {
      throw AppError.notFound('OAuth connection not found', 'OAUTH_CONNECTION_NOT_FOUND');
    }

    try {
      return await this.disconnectApp(tenantId, appKey);
    } catch (err) {
      if (err instanceof AppError && err.code === 'INTEGRATION_NOT_FOUND') {
        throw AppError.notFound('OAuth connection not found', 'OAUTH_CONNECTION_NOT_FOUND');
      }
      throw err;
    }
  }

  async getTenantCredentials(
    tenantId: string,
    appKey: string
  ): Promise<DecryptedPieceCredentials | null> {
    return this.getValidCredentials(tenantId, appKey);
  }

  async getValidCredentials(
    tenantId: string,
    appKey: string
  ): Promise<DecryptedPieceCredentials | null> {
    await ensureEngineTablesOnce();
    const resolved = this.resolvePiece(appKey);
    if (!resolved) {
      return null;
    }
    const piece = normalizeUnifiedPieceMetadata(resolved);

    const appKeyCandidates = Array.from(
      new Set([
        piece.appKey,
        piece.appKey.toLowerCase(),
        piece.appKey.toLowerCase().replace(/-/g, '_'),
        piece.appKey.toLowerCase().replace(/_/g, '-')
      ])
    );

    let row = await prisma.tenantIntegration.findFirst({
      where: {
        tenantId,
        appKey: { in: appKeyCandidates },
        status: OAuthStatus.CONNECTED
      }
    });

    if (!row) {
      await this.syncLegacyOAuthVault(tenantId);
      row = await prisma.tenantIntegration.findFirst({
        where: {
          tenantId,
          appKey: { in: appKeyCandidates },
          status: OAuthStatus.CONNECTED
        }
      });
    }

    if (row && row.status === OAuthStatus.CONNECTED) {
      let accessToken = row.accessTokenEncrypted
        ? decryptSecret(row.accessTokenEncrypted)
        : null;
      const refreshToken = row.refreshTokenEncrypted
        ? decryptSecret(row.refreshTokenEncrypted)
        : null;
      const apiKey = row.apiKeyEncrypted ? decryptSecret(row.apiKeyEncrypted) : null;

      const isExpiringSoon = Boolean(
        row.expiresAt && row.expiresAt.getTime() - Date.now() < 5 * 60 * 1000
      );

      if (!refreshToken && isFacebookAuthUrl(piece.authUrl) && accessToken) {
        const metaResult = await this.extendMetaLongLivedToken(tenantId, piece.appKey, row, accessToken);
        if (metaResult.needsReauth) {
          return null;
        }
        accessToken = metaResult.accessToken;
      } else if (isExpiringSoon && refreshToken && piece.tokenUrl) {
        const platform = await this.resolvePlatformCredentials(piece.appKey);
        if (platform.clientId && platform.clientSecret) {
          try {
            const refreshRes = await fetch(piece.tokenUrl, {
              method: 'POST',
              headers: {
                Accept: 'application/json',
                'Content-Type': 'application/x-www-form-urlencoded'
              },
              body: new URLSearchParams({
                grant_type: 'refresh_token',
                refresh_token: refreshToken,
                client_id: platform.clientId,
                client_secret: platform.clientSecret
              }).toString(),
              signal: AbortSignal.timeout(10000)
            });

            if (refreshRes.ok) {
              const refreshed = (await refreshRes.json()) as {
                access_token?: string;
                refresh_token?: string;
                expires_in?: number;
              };
              if (refreshed.access_token) {
                accessToken = refreshed.access_token;
                await prisma.tenantIntegration.update({
                  where: { id: row.id },
                  data: {
                    accessTokenEncrypted: encryptSecret(refreshed.access_token),
                    ...(refreshed.refresh_token
                      ? { refreshTokenEncrypted: encryptSecret(refreshed.refresh_token) }
                      : {}),
                    expiresAt:
                      typeof refreshed.expires_in === 'number'
                        ? new Date(Date.now() + refreshed.expires_in * 1000)
                        : row.expiresAt
                  }
                });
              }
            }
          } catch (err) {
            logger.warn({ err, tenantId, appKey: piece.appKey }, 'OAuth token refresh attempt failed');
          }
        }
      }

      const metadata =
        row.metadataJson && typeof row.metadataJson === 'object' && !Array.isArray(row.metadataJson)
          ? (row.metadataJson as Record<string, unknown>)
          : {};

      return {
        tenantId,
        appKey: piece.appKey,
        accessToken,
        refreshToken,
        apiKey,
        externalAccountId: row.externalAccountId,
        metadata
      };
    }

    return null;
  }

  /**
   * Meta never issues refresh tokens; long-lived user tokens (~60 days) are extended by
   * exchanging the still-valid token via `fb_exchange_token`. Tokens without an expiry
   * (system-user / embedded-signup business tokens) are left untouched.
   */
  private async extendMetaLongLivedToken(
    tenantId: string,
    appKey: string,
    row: { id: string; expiresAt: Date | null },
    accessToken: string
  ): Promise<{ accessToken: string; refreshed: boolean; needsReauth: boolean; reason?: string }> {
    if (!row.expiresAt) {
      return { accessToken, refreshed: false, needsReauth: false };
    }

    const msLeft = row.expiresAt.getTime() - Date.now();
    if (msLeft <= 0) {
      const reason = 'Meta access token expired; reconnect to grant access again';
      await this.markIntegrationNeedsReauth(tenantId, appKey, reason);
      return { accessToken, refreshed: false, needsReauth: true, reason };
    }
    if (msLeft > META_TOKEN_EXTEND_WINDOW_MS) {
      return { accessToken, refreshed: false, needsReauth: false };
    }

    const platform = await this.resolvePlatformCredentials(appKey);
    if (!platform.clientId || !platform.clientSecret) {
      return { accessToken, refreshed: false, needsReauth: false };
    }

    try {
      const params = new URLSearchParams({
        grant_type: 'fb_exchange_token',
        client_id: platform.clientId,
        client_secret: platform.clientSecret,
        fb_exchange_token: accessToken
      });
      const res = await fetch(
        `https://graph.facebook.com/v21.0/oauth/access_token?${params.toString()}`,
        { method: 'GET', signal: AbortSignal.timeout(10000) }
      );
      const rawBody = await res.text().catch(() => '');
      if (!res.ok) {
        const reason = parseMetaErrorMessage(rawBody) ?? `Meta token extension rejected (${res.status})`;
        if (res.status === 400 || res.status === 401 || res.status === 403) {
          await this.markIntegrationNeedsReauth(tenantId, appKey, reason);
          return { accessToken, refreshed: false, needsReauth: true, reason };
        }
        logger.warn({ tenantId, appKey, status: res.status }, 'Meta token extension failed; using current token');
        return { accessToken, refreshed: false, needsReauth: false };
      }

      const json = JSON.parse(rawBody) as { access_token?: string; expires_in?: number };
      if (!json.access_token) {
        return { accessToken, refreshed: false, needsReauth: false };
      }

      const expiresAt =
        typeof json.expires_in === 'number' ? new Date(Date.now() + json.expires_in * 1000) : null;
      await prisma.tenantIntegration.update({
        where: { id: row.id },
        data: {
          accessTokenEncrypted: encryptSecret(json.access_token),
          expiresAt,
          status: OAuthStatus.CONNECTED
        }
      });
      invalidateOAuthCache(tenantId);
      logger.info({ tenantId, appKey, expiresAt }, 'Extended Meta long-lived access token');
      return { accessToken: json.access_token, refreshed: true, needsReauth: false };
    } catch (err) {
      logger.warn({ err, tenantId, appKey }, 'Meta token extension request failed; using current token');
      return { accessToken, refreshed: false, needsReauth: false };
    }
  }

  async markIntegrationNeedsReauth(
    tenantId: string,
    appKey: string,
    reason?: string
  ): Promise<void> {
    await ensureEngineTablesOnce();
    const resolved = this.resolvePiece(appKey);
    const targetKey = resolved?.appKey ?? appKey;
    const keyCandidates = Array.from(
      new Set([
        targetKey,
        targetKey.toLowerCase(),
        targetKey.toLowerCase().replace(/-/g, '_'),
        targetKey.toLowerCase().replace(/_/g, '-')
      ])
    );

    const row = await prisma.tenantIntegration.findFirst({
      where: { tenantId, appKey: { in: keyCandidates } }
    });
    if (!row) {
      return;
    }

    const metadata =
      row.metadataJson && typeof row.metadataJson === 'object' && !Array.isArray(row.metadataJson)
        ? (row.metadataJson as Record<string, unknown>)
        : {};

    await prisma.tenantIntegration
      .update({
        where: { id: row.id },
        data: {
          status: OAuthStatus.NEEDS_REAUTH,
          metadataJson: {
            ...metadata,
            reauthReason: reason ?? 'Refresh token rejected by provider',
            needsReauthAt: new Date().toISOString()
          } as Prisma.InputJsonValue
        }
      })
      .catch((err) => {
        logger.warn({ err, tenantId, appKey: targetKey }, 'Failed to mark integration as NEEDS_REAUTH');
      });

    invalidateOAuthCache(tenantId);
  }

  /**
   * Refreshes an OAuth2 token through the piece's own `tokenUrl` when it expires within 5 minutes.
   * `force` refreshes regardless of the stored expiry (used after a provider returns 401).
   */
  async refreshIntegrationToken(
    tenantId: string,
    appKey: string,
    options?: { force?: boolean }
  ): Promise<{
    credentials: DecryptedPieceCredentials | null;
    refreshed: boolean;
    needsReauth: boolean;
    reason?: string;
  }> {
    await ensureEngineTablesOnce();
    const resolved = this.resolvePiece(appKey);
    if (!resolved) {
      return { credentials: null, refreshed: false, needsReauth: false };
    }
    const piece = normalizeUnifiedPieceMetadata(resolved);

    if (piece.authType !== 'OAUTH2') {
      return {
        credentials: await this.getValidCredentials(tenantId, piece.appKey),
        refreshed: false,
        needsReauth: false
      };
    }

    const row = await prisma.tenantIntegration.findFirst({
      where: { tenantId, appKey: piece.appKey, status: OAuthStatus.CONNECTED }
    });
    if (!row) {
      return { credentials: null, refreshed: false, needsReauth: false };
    }

    if (!row.refreshTokenEncrypted && isFacebookAuthUrl(piece.authUrl)) {
      const currentToken = row.accessTokenEncrypted ? decryptSecret(row.accessTokenEncrypted) : null;
      if (!currentToken) {
        const reason = 'Meta integration has no stored access token';
        await this.markIntegrationNeedsReauth(tenantId, piece.appKey, reason);
        return { credentials: null, refreshed: false, needsReauth: true, reason };
      }
      const metaResult = await this.extendMetaLongLivedToken(tenantId, piece.appKey, row, currentToken);
      if (metaResult.needsReauth) {
        return { credentials: null, refreshed: false, needsReauth: true, reason: metaResult.reason };
      }
      return {
        credentials: await this.getValidCredentials(tenantId, piece.appKey),
        refreshed: metaResult.refreshed,
        needsReauth: false
      };
    }

    const expiresAtMs = row.expiresAt?.getTime() ?? null;
    const expiresSoon =
      options?.force === true || (expiresAtMs !== null && expiresAtMs - Date.now() < 5 * 60 * 1000);
    if (!expiresSoon) {
      return {
        credentials: await this.getValidCredentials(tenantId, piece.appKey),
        refreshed: false,
        needsReauth: false
      };
    }

    const refreshToken = row.refreshTokenEncrypted ? decryptSecret(row.refreshTokenEncrypted) : null;
    if (!refreshToken) {
      const reason = 'Access token expired and no refresh token is stored';
      await this.markIntegrationNeedsReauth(tenantId, piece.appKey, reason);
      return { credentials: null, refreshed: false, needsReauth: true, reason };
    }
    if (!piece.tokenUrl) {
      return {
        credentials: await this.getValidCredentials(tenantId, piece.appKey),
        refreshed: false,
        needsReauth: false
      };
    }

    const platform = await this.resolvePlatformCredentials(piece.appKey);
    if (!platform.clientId || !platform.clientSecret) {
      return {
        credentials: await this.getValidCredentials(tenantId, piece.appKey),
        refreshed: false,
        needsReauth: false
      };
    }

    try {
      const refreshRes = await fetch(piece.tokenUrl, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded'
        },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: refreshToken,
          client_id: platform.clientId,
          client_secret: platform.clientSecret
        }).toString(),
        signal: AbortSignal.timeout(10000)
      });

      const rawBody = await refreshRes.text().catch(() => '');
      if (!refreshRes.ok) {
        const reason =
          parseMetaErrorMessage(rawBody) ??
          `Token refresh rejected (${refreshRes.status})`;
        await this.markIntegrationNeedsReauth(tenantId, piece.appKey, reason);
        return { credentials: null, refreshed: false, needsReauth: true, reason };
      }

      const refreshed = JSON.parse(rawBody) as {
        access_token?: string;
        refresh_token?: string;
        expires_in?: number;
      };
      if (!refreshed.access_token) {
        const reason = 'Refresh response did not contain an access token';
        await this.markIntegrationNeedsReauth(tenantId, piece.appKey, reason);
        return { credentials: null, refreshed: false, needsReauth: true, reason };
      }

      const expiresAt =
        typeof refreshed.expires_in === 'number'
          ? new Date(Date.now() + refreshed.expires_in * 1000)
          : null;

      await prisma.tenantIntegration.update({
        where: { id: row.id },
        data: {
          accessTokenEncrypted: encryptSecret(refreshed.access_token),
          ...(refreshed.refresh_token
            ? { refreshTokenEncrypted: encryptSecret(refreshed.refresh_token) }
            : {}),
          ...(expiresAt ? { expiresAt } : {}),
          status: OAuthStatus.CONNECTED
        }
      });
      invalidateOAuthCache(tenantId);

      return {
        credentials: await this.getValidCredentials(tenantId, piece.appKey),
        refreshed: true,
        needsReauth: false
      };
    } catch (err) {
      const reason = err instanceof Error ? err.message : 'Token refresh request failed';
      logger.warn({ err, tenantId, appKey: piece.appKey }, 'Pre-flight OAuth refresh failed');
      return { credentials: null, refreshed: false, needsReauth: true, reason };
    }
  }

  async resolvePropOptions(
    tenantId: string,
    appKey: string,
    actionOrTriggerKey: string,
    propKey: string,
    currentInputs?: Record<string, unknown>
  ): Promise<{
    disabled?: boolean;
    placeholder?: string;
    options: Array<{ label: string; value: unknown }>;
  }> {
    const resolved = this.resolvePiece(appKey);
    const targetAppKey = resolved?.appKey ?? appKey;
    const credentials = await this.getValidCredentials(tenantId, targetAppKey);
    return resolveCompiledPropOptions({
      appKey: targetAppKey,
      actionOrTriggerKey,
      propKey,
      credentials,
      propsValue: currentInputs,
      tenantId
    });
  }

  async executeAction(
    tenantId: string,
    appKey: string,
    actionKey: string,
    input: Record<string, unknown>
  ): Promise<Record<string, unknown>> {
    const resolved = this.resolvePiece(appKey);
    if (!resolved) {
      throw AppError.notFound(`Unknown integration: ${appKey}`, 'UNKNOWN_INTEGRATION');
    }

    // Compiled-first across all 777 upstream Activepieces apps so every action works dynamically.
    const compiled = loadCompiledPieceModule(resolved.appKey);
    const compiledAction = compiled?.piece.getAction(actionKey);
    if (compiled && compiledAction) {
      const credentials = await this.getValidCredentials(tenantId, resolved.appKey);
      if (compiledAction.requireAuth && !credentials) {
        throw AppError.badRequest(
          `${compiled.meta.displayName} is not connected for this workspace`,
          'INTEGRATION_NOT_CONNECTED'
        );
      }

      const { context } = buildCompiledPieceContext({
        meta: compiled.meta,
        credentials,
        propsValue: input,
        tenantId,
        actionOrTriggerKey: actionKey
      });
      const rawOutput = await compiledAction.run(context);
      if (rawOutput && typeof rawOutput === 'object' && !Array.isArray(rawOutput)) {
        return rawOutput as Record<string, unknown>;
      }
      return { result: rawOutput ?? null };
    }

    // Fallback to adapter pieces (e.g. meta_ads custom Marketing API adapter)
    if (resolved.kind === 'curated') {
      const piece = resolved.piece;
      const action = piece.actions.find((item) => item.key === actionKey);
      if (action) {
        const credentials = await this.getValidCredentials(tenantId, piece.appKey);
        if (!credentials) {
          throw AppError.badRequest(
            `${piece.displayName} is not connected for this workspace`,
            'INTEGRATION_NOT_CONNECTED'
          );
        }
        const parsedInput = action.inputSchema.parse(input);
        return action.execute(parsedInput, credentials);
      }
    }

    throw AppError.notFound(`Unknown action ${actionKey} on ${appKey}`, 'UNKNOWN_ACTION');
  }
}

export function extractWhatsAppClientCredentials(
  creds: DecryptedPieceCredentials | null
): { phoneNumberId: string; accessToken: string } | null {
  if (!creds?.accessToken) {
    return null;
  }
  const phoneNumberId =
    (typeof creds.metadata['phoneNumberId'] === 'string' && creds.metadata['phoneNumberId']) ||
    creds.externalAccountId ||
    null;
  if (!phoneNumberId) {
    return null;
  }
  return {
    phoneNumberId,
    accessToken: creds.accessToken
  };
}

export const universalIntegrations = new UniversalIntegrationsService();
