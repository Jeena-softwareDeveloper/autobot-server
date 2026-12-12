import crypto from 'node:crypto';
import { env } from '../config/env';
import { ensureServerTables, query, queryOne, transaction } from '../db/pool';
import { AppError } from '../lib/errors';
import { safeEqual } from '../lib/crypto';
import { normalizePhone } from '../domain/leads';
import { assistantNameOf, businessContext, getTenant } from '../domain/tenants';

const SARVAM_BASE = 'https://apps.sarvam.ai/api';

export function isSarvamConfigured(): boolean {
  return Boolean(env.SARVAM_API_KEY && env.SARVAM_ORG_ID && env.SARVAM_WORKSPACE_ID && env.SARVAM_CONNECTION_ID);
}

function sarvamHeaders(): HeadersInit {
  return { 'X-API-Key': env.SARVAM_API_KEY!, Accept: 'application/json', 'Content-Type': 'application/json' };
}

interface SarvamDeployment {
  deployment_id?: string;
  app_id?: string;
  app_version?: number;
  phone_numbers?: string[];
  status?: string;
  name?: string;
}

export interface PoolPhone {
  id: string;
  phoneNumber: string;
  appId: string;
  appVersion: number;
  deploymentId: string;
  assignedTenantId: string | null;
}

/** Sync active Sarvam deployments into PhoneNumberPool. No-op when Sarvam env is missing. */
export async function syncSarvamPhonePool(): Promise<{ synced: number; phones: number }> {
  if (!isSarvamConfigured()) return { synced: 0, phones: 0 };
  await ensureServerTables();

  const seen = new Set<string>();
  let offset = 0;
  let synced = 0;
  let phones = 0;
  const limit = 100;

  for (;;) {
    const url = `${SARVAM_BASE}/app-authoring/v1/orgs/${env.SARVAM_ORG_ID}/workspaces/${env.SARVAM_WORKSPACE_ID}/deployments?limit=${limit}&offset=${offset}`;
    const res = await fetch(url, { headers: sarvamHeaders(), signal: AbortSignal.timeout(20_000) });
    const body = (await res.json().catch(() => ({}))) as { items?: SarvamDeployment[]; total?: number };
    if (!res.ok) {
      throw new AppError(502, 'SARVAM_SYNC_FAILED', `Sarvam deployments sync failed (${res.status})`);
    }
    const items = body.items ?? [];
    for (const dep of items) {
      if (String(dep.status ?? '').toLowerCase() !== 'active') continue;
      const deploymentId = String(dep.deployment_id ?? '');
      const appId = String(dep.app_id ?? '');
      const appVersion = Number(dep.app_version);
      if (!deploymentId || !appId || !Number.isFinite(appVersion)) continue;
      synced += 1;
      for (const raw of dep.phone_numbers ?? []) {
        const phoneNumber = normalizePoolPhone(raw);
        if (!phoneNumber) continue;
        seen.add(phoneNumber);
        phones += 1;
        await query(
          `insert into "PhoneNumberPool" ("phoneNumber", "appId", "appVersion", "deploymentId", "isActive", "syncedAt", "updatedAt")
           values ($1, $2, $3, $4, true, now(), now())
           on conflict ("phoneNumber") do update set
             "appId" = excluded."appId",
             "appVersion" = excluded."appVersion",
             "deploymentId" = excluded."deploymentId",
             "isActive" = true,
             "syncedAt" = now(),
             "updatedAt" = now()`,
          [phoneNumber, appId, appVersion, deploymentId]
        );
      }
    }
    if (items.length < limit) break;
    offset += limit;
    if (typeof body.total === 'number' && offset >= body.total) break;
  }

  if (seen.size > 0) {
    await query(
      `update "PhoneNumberPool" set "isActive" = false, "updatedAt" = now()
       where "isActive" = true and not ("phoneNumber" = any($1::text[]))`,
      [[...seen]]
    );
  }
  return { synced, phones };
}

function normalizePoolPhone(raw: string): string | null {
  try {
    return normalizePhone(raw);
  } catch {
    const trimmed = raw.trim();
    return trimmed.startsWith('+') ? trimmed : null;
  }
}

/** Prefer a free +91 number; fall back to sharing an already-assigned +91 if the pool is fully allocated. */
export async function assignPhoneFromPool(tenantId: string): Promise<PoolPhone> {
  await ensureServerTables();
  if (!isSarvamConfigured()) {
    throw AppError.unavailable('Sarvam Voice is not configured on this server', 'SARVAM_NOT_CONFIGURED');
  }

  const existing = await queryOne<PoolPhone>(
    `select id, "phoneNumber", "appId", "appVersion", "deploymentId", "assignedTenantId"
     from "PhoneNumberPool" where "assignedTenantId" = $1 and "isActive" = true limit 1`,
    [tenantId]
  );
  if (existing) return existing;

  let available = await countAvailable();
  if (available === 0) {
    await syncSarvamPhonePool();
    available = await countAvailable();
  }

  return transaction(async (client) => {
    const free = await queryOne<PoolPhone>(
      `select id, "phoneNumber", "appId", "appVersion", "deploymentId", "assignedTenantId"
       from "PhoneNumberPool"
       where "isActive" = true and "assignedTenantId" is null and "phoneNumber" like '+91%'
       order by "syncedAt" asc
       for update skip locked
       limit 1`,
      [],
      client
    );
    if (free) {
      await query(`update "PhoneNumberPool" set "assignedTenantId" = $2, "updatedAt" = now() where id = $1`, [free.id, tenantId], client);
      return { ...free, assignedTenantId: tenantId };
    }

    // Shared fallback: reuse any active +91 number already in the pool.
    const shared = await queryOne<PoolPhone>(
      `select id, "phoneNumber", "appId", "appVersion", "deploymentId", "assignedTenantId"
       from "PhoneNumberPool"
       where "isActive" = true and "phoneNumber" like '+91%'
       order by "syncedAt" asc
       limit 1`,
      [],
      client
    );
    if (!shared) {
      throw AppError.unavailable('No Sarvam phone numbers are available in the pool. Sync deployments first.', 'PHONE_POOL_EMPTY');
    }
    return shared;
  });
}

async function countAvailable(): Promise<number> {
  const row = await queryOne<{ n: number }>(
    `select count(*)::int as n from "PhoneNumberPool"
     where "isActive" = true and "assignedTenantId" is null and "phoneNumber" like '+91%'`
  );
  return row?.n ?? 0;
}

export async function releasePhoneFromPool(tenantId: string): Promise<void> {
  await ensureServerTables();
  await query(
    `update "PhoneNumberPool" set "assignedTenantId" = null, "updatedAt" = now()
     where "assignedTenantId" = $1`,
    [tenantId]
  );
}

export function voiceCallWebhookUrl(): string {
  return `${env.SERVER_PUBLIC_BASE_URL.replace(/\/$/, '')}/api/v1/webhooks/voice-call`;
}

/** Verify Sarvam-Signature / Sarvam-Timestamp when SARVAM_WEBHOOK_SECRET is set. */
export function verifySarvamWebhookSignature(
  rawBody: string,
  signatureHeader: string | undefined,
  timestampHeader: string | undefined
): boolean {
  const secret = env.SARVAM_WEBHOOK_SECRET;
  if (!secret) return true;
  if (!signatureHeader || !timestampHeader) return false;
  const ts = Number(timestampHeader);
  if (!Number.isFinite(ts)) return false;
  if (Math.abs(Date.now() / 1000 - ts) > 5 * 60) return false;
  const expected = crypto.createHmac('sha256', secret).update(`${timestampHeader}.${rawBody}`).digest('hex');
  const normalized = signatureHeader.startsWith('sha256=') ? signatureHeader : `sha256=${signatureHeader}`;
  return safeEqual(normalized, `sha256=${expected}`);
}

export interface VoiceContextPayload {
  assistant_name: string;
  business_name: string;
  products: string;
  [key: string]: unknown;
}

/** On-start hook: resolve tenant by agent phone (or lead match on user phone) and return knowledge vars. */
export async function resolveVoiceContext(body: Record<string, unknown>): Promise<VoiceContextPayload> {
  await ensureServerTables();
  const agentPhone = pickPhone(body, ['agent_phone_number', 'agentPhoneNumber', 'to', 'called_number']);
  const userPhone = pickPhone(body, ['user_phone_number', 'userPhoneNumber', 'user_identifier', 'User Identifier', 'from', 'caller_number']);

  let tenantId: string | null = null;
  if (agentPhone) {
    const byAgent = await queryOne<{ tenantId: string | null }>(
      `select "assignedTenantId" as "tenantId" from "PhoneNumberPool" where "phoneNumber" = $1 and "isActive" = true limit 1`,
      [agentPhone]
    );
    tenantId = byAgent?.tenantId ?? null;
    if (!tenantId) {
      const byMeta = await queryOne<{ tenantId: string }>(
        `select "tenantId" from "TenantIntegration"
         where "appKey" = 'ai_voice_call' and status = 'CONNECTED'
           and (
             "metadataJson"->>'assignedPhoneNumber' = $1
             or "metadataJson"->>'fromNumber' = $1
           )
         limit 1`,
        [agentPhone]
      );
      tenantId = byMeta?.tenantId ?? null;
    }
  }

  if (!tenantId && userPhone) {
    const byLead = await queryOne<{ tenantId: string }>(
      `select "tenantId" from "Lead" where "contactPhone" = $1 order by "updatedAt" desc limit 1`,
      [userPhone]
    );
    tenantId = byLead?.tenantId ?? null;
  }

  if (!tenantId) {
    return {
      assistant_name: 'AI Assistant',
      business_name: '',
      products: ''
    };
  }

  const [tenant, aiProfile, memories] = await Promise.all([
    getTenant(tenantId),
    queryOne<{ salesPlaybookJson: { persona?: { tone?: string; intro?: string; doList?: string[]; dontList?: string[] } } | null }>(
      `select "salesPlaybookJson" from "TenantAiProfile" where "tenantId" = $1`,
      [tenantId]
    ),
    query<{ fact: string; category: string }>(
      `select fact, category from "TenantMemoryFact" where "tenantId" = $1 order by "createdAt" desc limit 40`,
      [tenantId]
    )
  ]);

  const biz = tenant ? businessContext(tenant) : null;
  const knowledge: Record<string, string> = {};
  for (const m of memories) {
    const key = slugKey(m.category || 'fact');
    if (!knowledge[key]) knowledge[key] = m.fact;
    else knowledge[key] = `${knowledge[key]}; ${m.fact}`;
  }
  const persona = aiProfile?.salesPlaybookJson?.persona;
  if (persona) {
    if (persona.tone) knowledge['persona_tone'] = persona.tone;
    if (persona.intro) knowledge['persona_intro'] = persona.intro;
    if (persona.doList?.length) knowledge['do_list'] = persona.doList.join('; ');
    if (persona.dontList?.length) knowledge['dont_list'] = persona.dontList.join('; ');
  }
  if (tenant?.priceRange) knowledge['price_range'] = tenant.priceRange;
  if (tenant?.city) knowledge['city'] = tenant.city;

  return {
    assistant_name: biz?.assistantName ?? assistantNameOf(tenant),
    business_name: biz?.name ?? '',
    products: String(biz?.products ?? ''),
    ...knowledge,
    ...(userPhone ? { user_phone_number: userPhone } : {}),
    ...(agentPhone ? { agent_phone_number: agentPhone } : {})
  };
}

function pickPhone(body: Record<string, unknown>, keys: string[]): string | null {
  for (const key of keys) {
    const value = body[key];
    if (typeof value === 'string' && value.trim()) {
      try {
        return normalizePhone(value);
      } catch {
        return value.trim();
      }
    }
  }
  return null;
}

function slugKey(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 48) || 'fact';
}

/** Best-effort startup sync; never throws into the process boot path. */
export function startSarvamPoolSync(): void {
  if (!isSarvamConfigured()) return;
  void syncSarvamPhonePool()
    .then((r) => console.log(`[sarvam] phone pool synced: ${r.phones} numbers from ${r.synced} active deployments`))
    .catch((error) => console.error('[sarvam] phone pool sync failed:', error));
}
