import { json, query, queryOne } from '../db/pool';
import { encryptSecret, tryDecrypt } from '../lib/crypto';
import { AppError } from '../lib/errors';
import type { AppDefinition, ConnectionRecord } from './types';

interface IntegrationRow {
  id: string;
  appKey: string;
  status: string;
  externalAccountId: string | null;
  accountLabel: string | null;
  accessTokenEncrypted: string | null;
  refreshTokenEncrypted: string | null;
  apiKeyEncrypted: string | null;
  metadataJson: Record<string, any> | null;
  expiresAt: Date | null;
  updatedAt: Date;
}

const SELECT = `select id, "appKey", status, "externalAccountId", "accountLabel", "accessTokenEncrypted",
  "refreshTokenEncrypted", "apiKeyEncrypted", "metadataJson", "expiresAt", "updatedAt" from "TenantIntegration"`;

/** `apiKeyEncrypted` holds either a single key (older rows) or a JSON object of credential fields. */
function parseCredentials(encrypted: string | null): Record<string, string> {
  const plain = tryDecrypt(encrypted);
  if (!plain) return {};
  if (plain.startsWith('{')) {
    try {
      return JSON.parse(plain) as Record<string, string>;
    } catch {
      return { apiKey: plain };
    }
  }
  return { apiKey: plain };
}

function toRecord(row: IntegrationRow): ConnectionRecord {
  return {
    id: row.id,
    appKey: row.appKey,
    status: row.status,
    externalAccountId: row.externalAccountId,
    accountLabel: row.accountLabel,
    accessToken: tryDecrypt(row.accessTokenEncrypted),
    refreshToken: tryDecrypt(row.refreshTokenEncrypted),
    credentials: parseCredentials(row.apiKeyEncrypted),
    metadata: row.metadataJson ?? {},
    expiresAt: row.expiresAt,
    updatedAt: row.updatedAt
  };
}

export async function listConnections(tenantId: string): Promise<Map<string, ConnectionRecord>> {
  const rows = await query<IntegrationRow>(`${SELECT} where "tenantId" = $1`, [tenantId]);
  return new Map(rows.map((r) => [r.appKey, toRecord(r)]));
}

export async function getConnection(tenantId: string, appKey: string): Promise<ConnectionRecord | null> {
  const row = await queryOne<IntegrationRow>(`${SELECT} where "tenantId" = $1 and "appKey" = $2`, [tenantId, appKey]);
  return row ? toRecord(row) : null;
}

export interface SaveConnectionInput {
  tenantId: string;
  profileId: string;
  appKey: string;
  accessToken?: string | null;
  refreshToken?: string | null;
  credentials?: Record<string, string> | null;
  externalAccountId?: string | null;
  accountLabel?: string | null;
  metadata?: Record<string, unknown>;
  expiresAt?: Date | null;
}

export async function saveConnection(input: SaveConnectionInput): Promise<ConnectionRecord> {
  const credentials = input.credentials && Object.keys(input.credentials).length > 0 ? input.credentials : null;
  const row = await queryOne<IntegrationRow>(
    `insert into "TenantIntegration" ("tenantId", "connectedByProfileId", "appKey", "externalAccountId", "accountLabel",
        "accessTokenEncrypted", "refreshTokenEncrypted", "apiKeyEncrypted", "metadataJson", status, "expiresAt", "updatedAt")
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, 'CONNECTED', $10, now())
     on conflict ("tenantId", "appKey") do update set
       "connectedByProfileId" = excluded."connectedByProfileId",
       "externalAccountId" = excluded."externalAccountId",
       "accountLabel" = excluded."accountLabel",
       "accessTokenEncrypted" = excluded."accessTokenEncrypted",
       "refreshTokenEncrypted" = coalesce(excluded."refreshTokenEncrypted", "TenantIntegration"."refreshTokenEncrypted"),
       "apiKeyEncrypted" = excluded."apiKeyEncrypted",
       "metadataJson" = coalesce("TenantIntegration"."metadataJson", '{}'::jsonb) || excluded."metadataJson",
       status = 'CONNECTED',
       "expiresAt" = excluded."expiresAt",
       "updatedAt" = now()
     returning id, "appKey", status, "externalAccountId", "accountLabel", "accessTokenEncrypted",
       "refreshTokenEncrypted", "apiKeyEncrypted", "metadataJson", "expiresAt", "updatedAt"`,
    [
      input.tenantId,
      input.profileId,
      input.appKey,
      input.externalAccountId ?? null,
      input.accountLabel ?? null,
      input.accessToken ? encryptSecret(input.accessToken) : null,
      input.refreshToken ? encryptSecret(input.refreshToken) : null,
      credentials ? encryptSecret(JSON.stringify(credentials)) : null,
      json(input.metadata ?? {}),
      input.expiresAt ?? null
    ]
  );
  return toRecord(row!);
}

export async function updateConnectionMetadata(tenantId: string, appKey: string, patch: Record<string, unknown>) {
  await query(
    `update "TenantIntegration" set "metadataJson" = coalesce("metadataJson", '{}'::jsonb) || $3::jsonb, "updatedAt" = now()
     where "tenantId" = $1 and "appKey" = $2`,
    [tenantId, appKey, json(patch)]
  );
}

export async function disconnect(tenantId: string, appKey: string): Promise<boolean> {
  const rows = await query(
    `update "TenantIntegration" set status = 'DISCONNECTED', "accessTokenEncrypted" = null,
       "refreshTokenEncrypted" = null, "apiKeyEncrypted" = null, "updatedAt" = now()
     where "tenantId" = $1 and "appKey" = $2 returning id`,
    [tenantId, appKey]
  );
  return rows.length > 0;
}

const REFRESH_MARGIN_MS = 2 * 60 * 1000;

/** Refreshes an expiring OAuth token with the app's `tokenUrl`; returns the usable connection. */
export async function ensureFreshConnection(
  app: AppDefinition,
  connection: ConnectionRecord,
  oauthClient: { clientId: string; clientSecret: string } | null
): Promise<ConnectionRecord> {
  const expiring = connection.expiresAt && connection.expiresAt.getTime() - Date.now() < REFRESH_MARGIN_MS;
  if (!expiring) return connection;
  if (!connection.refreshToken || !app.auth.tokenUrl || !oauthClient) {
    if (connection.expiresAt!.getTime() < Date.now()) {
      await query(`update "TenantIntegration" set status = 'NEEDS_REAUTH', "updatedAt" = now() where id = $1`, [connection.id]);
      throw new AppError(409, 'NEEDS_REAUTH', `${app.displayName} connection expired. Please reconnect.`);
    }
    return connection;
  }

  const res = await fetch(app.auth.tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: connection.refreshToken,
      client_id: oauthClient.clientId,
      client_secret: oauthClient.clientSecret
    }),
    signal: AbortSignal.timeout(15_000)
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, any>;
  if (!res.ok || typeof body['access_token'] !== 'string') {
    await query(`update "TenantIntegration" set status = 'NEEDS_REAUTH', "updatedAt" = now() where id = $1`, [connection.id]);
    throw new AppError(409, 'NEEDS_REAUTH', `${app.displayName} needs to be reconnected.`);
  }
  const expiresAt = typeof body['expires_in'] === 'number' ? new Date(Date.now() + body['expires_in'] * 1000) : null;
  await query(
    `update "TenantIntegration" set "accessTokenEncrypted" = $2,
       "refreshTokenEncrypted" = coalesce($3, "refreshTokenEncrypted"), "expiresAt" = $4, "updatedAt" = now()
     where id = $1`,
    [
      connection.id,
      encryptSecret(body['access_token']),
      typeof body['refresh_token'] === 'string' ? encryptSecret(body['refresh_token']) : null,
      expiresAt
    ]
  );
  return {
    ...connection,
    accessToken: body['access_token'],
    refreshToken: body['refresh_token'] ?? connection.refreshToken,
    expiresAt
  };
}
