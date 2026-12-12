import pg from 'pg';
import { env } from '../config/env';

// Prisma stores `timestamp without time zone` values as UTC.
pg.types.setTypeParser(1114, (value: string) => new Date(`${value.replace(' ', 'T')}Z`));
(pg.defaults as { parseInputDatesAsUTC?: boolean }).parseInputDatesAsUTC = true;

export const pool = new pg.Pool({
  connectionString: env.DATABASE_URL,
  max: 8,
  idleTimeoutMillis: 30_000
});

export type Queryable = Pick<pg.Pool | pg.PoolClient, 'query'>;

export async function query<T = Record<string, any>>(
  text: string,
  params: unknown[] = [],
  db: Queryable = pool
): Promise<T[]> {
  const result = await db.query(text, params as any[]);
  return result.rows as T[];
}

export async function queryOne<T = Record<string, any>>(
  text: string,
  params: unknown[] = [],
  db: Queryable = pool
): Promise<T | null> {
  const rows = await query<T>(text, params, db);
  return rows[0] ?? null;
}

export async function transaction<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** jsonb parameters must be serialized explicitly: node-postgres sends JS arrays as Postgres arrays. */
export const json = (value: unknown): string => JSON.stringify(value ?? null);

let ensured: Promise<void> | null = null;

/** Additive, idempotent schema owned by this server: new tables and nullable columns only. */
export function ensureServerTables(): Promise<void> {
  ensured ??= pool
    .query(
      `create table if not exists jeenora_webhook_events (
         id text primary key,
         source text not null,
         received_at timestamptz not null default now()
       );
       alter table "TenantAiProfile" add column if not exists "assistantName" text;
       create table if not exists "PhoneNumberPool" (
         id uuid primary key default gen_random_uuid(),
         "phoneNumber" text not null unique,
         "appId" text not null,
         "appVersion" integer not null,
         "deploymentId" text not null,
         "isActive" boolean not null default true,
         "assignedTenantId" uuid null,
         "syncedAt" timestamptz not null default now(),
         "createdAt" timestamptz not null default now(),
         "updatedAt" timestamptz not null default now()
       );
       create index if not exists "PhoneNumberPool_assignedTenantId_idx" on "PhoneNumberPool" ("assignedTenantId");
       create index if not exists "PhoneNumberPool_active_available_idx" on "PhoneNumberPool" ("isActive", "assignedTenantId");`
    )
    .then(() => undefined)
    .catch((error) => {
      ensured = null;
      throw error;
    });
  return ensured;
}
