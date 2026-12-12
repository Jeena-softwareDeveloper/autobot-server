import { ensureServerTables, json, query, queryOne } from '../db/pool';

/** Used in prompts, WhatsApp and calls until the owner names their assistant. */
export const DEFAULT_ASSISTANT_NAME = 'AI Assistant';
export const MAX_ASSISTANT_NAME_LENGTH = 40;

export interface TenantRow {
  id: string;
  ownerProfileId: string;
  businessName: string;
  businessCategory: string;
  businessDetails: string | null;
  gstin: string | null;
  businessAddress: string | null;
  country: string | null;
  city: string | null;
  state: string | null;
  businessPhone: string | null;
  currencyCode: string | null;
  upiId: string | null;
  upiPayeeName: string | null;
  productsOrServices: string | null;
  priceRange: string | null;
  primaryGoal: string | null;
  customerLanguages: string[];
  brandTone: string | null;
  workingHoursJson: unknown;
  paymentLink: string | null;
  onboardingStep: number;
  onboardingCompleted: boolean;
  planStatus: string;
  createdAt: Date;
  updatedAt: Date;
  /** From TenantAiProfile; null until the owner names their assistant. */
  assistantName: string | null;
}

export async function getTenant(tenantId: string): Promise<TenantRow | null> {
  await ensureServerTables();
  return queryOne<TenantRow>(
    `select t.*, p."assistantName" from "Tenant" t left join "TenantAiProfile" p on p."tenantId" = t.id where t.id = $1`,
    [tenantId]
  );
}

export function assistantNameOf(tenant: Pick<TenantRow, 'assistantName'> | null | undefined): string {
  return tenant?.assistantName?.trim() || DEFAULT_ASSISTANT_NAME;
}

export function cleanAssistantName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const name = value.replace(/[\r\n"“”]+/g, ' ').replace(/\s+/g, ' ').trim();
  return name ? name.slice(0, MAX_ASSISTANT_NAME_LENGTH) : null;
}

/** Saves the assistant's name and carries it into the stored persona (name, intro and greeting). */
export async function setAssistantName(tenantId: string, rawName: string): Promise<string> {
  const name = cleanAssistantName(rawName);
  if (!name) throw new Error('Assistant name is empty');
  await ensureServerTables();
  const row = await queryOne<{ assistantName: string | null; greeting: string; salesPlaybookJson: { persona?: { name?: string; intro?: string } } }>(
    `select "assistantName", greeting, "salesPlaybookJson" from "TenantAiProfile" where "tenantId" = $1`,
    [tenantId]
  );
  if (!row) {
    await query(
      `insert into "TenantAiProfile" ("tenantId", "businessFingerprint", greeting, "assistantName", "updatedAt")
       values ($1, '', '', $2, now())
       on conflict ("tenantId") do update set "assistantName" = excluded."assistantName", "updatedAt" = now()`,
      [tenantId, name]
    );
    return name;
  }
  const previous = [row.assistantName, row.salesPlaybookJson?.persona?.name].filter((n): n is string => Boolean(n?.trim()) && n !== name);
  const rename = (text: string) => previous.reduce((out, old) => out.split(old).join(name), text);
  const playbook = row.salesPlaybookJson ?? {};
  if (playbook.persona) {
    playbook.persona = { ...playbook.persona, name, ...(playbook.persona.intro ? { intro: rename(playbook.persona.intro) } : {}) };
  }
  await query(
    `update "TenantAiProfile" set "assistantName" = $2, greeting = $3, "salesPlaybookJson" = $4::jsonb, "updatedAt" = now() where "tenantId" = $1`,
    [tenantId, name, rename(row.greeting), json(playbook)]
  );
  return name;
}

/** Values available to message templates as `{{business.*}}`. */
export function businessContext(tenant: TenantRow) {
  const payLine = tenant.paymentLink
    ? `Pay here: ${tenant.paymentLink}`
    : tenant.upiId
      ? `UPI: ${tenant.upiId}`
      : '';
  return {
    id: tenant.id,
    name: tenant.businessName,
    category: tenant.businessCategory,
    products: tenant.productsOrServices ?? tenant.businessDetails ?? tenant.businessCategory,
    city: tenant.city ?? '',
    priceRange: tenant.priceRange ?? '',
    phone: tenant.businessPhone ?? '',
    payLine,
    assistantName: assistantNameOf(tenant)
  };
}

export async function listTenantsForProfile(profileId: string) {
  await ensureServerTables();
  const rows = await query<TenantRow & { role: string; joinedAt: Date; ownerId: string; ownerName: string; ownerEmail: string | null; ownerPhone: string | null }>(
    `select t.*, p."assistantName", m.role, m."createdAt" as "joinedAt",
            o.id as "ownerId", o."fullName" as "ownerName", o.email as "ownerEmail", o.phone as "ownerPhone"
     from "TenantMember" m
     join "Tenant" t on t.id = m."tenantId"
     join "Profile" o on o.id = t."ownerProfileId"
     left join "TenantAiProfile" p on p."tenantId" = t.id
     where m."profileId" = $1
     order by m."createdAt" asc`,
    [profileId]
  );
  return rows.map((t) => ({
    id: t.id,
    businessName: t.businessName,
    gstin: t.gstin,
    businessAddress: t.businessAddress,
    country: t.country,
    city: t.city,
    state: t.state,
    businessPhone: t.businessPhone,
    currencyCode: t.currencyCode,
    businessCategory: t.businessCategory,
    businessDetails: t.businessDetails,
    upiId: t.upiId,
    upiPayeeName: t.upiPayeeName,
    onboardingStep: t.onboardingStep,
    onboardingCompleted: t.onboardingCompleted,
    planStatus: t.planStatus,
    assistantName: t.assistantName?.trim() || null,
    role: t.role,
    joinedAt: t.joinedAt.toISOString(),
    createdAt: t.createdAt.toISOString(),
    updatedAt: t.updatedAt.toISOString(),
    owner: { id: t.ownerId, fullName: t.ownerName, email: t.ownerEmail, phone: t.ownerPhone }
  }));
}
