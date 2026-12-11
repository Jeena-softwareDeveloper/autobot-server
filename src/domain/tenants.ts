import { query, queryOne } from '../db/pool';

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
}

export async function getTenant(tenantId: string): Promise<TenantRow | null> {
  return queryOne<TenantRow>(`select * from "Tenant" where id = $1`, [tenantId]);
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
    payLine
  };
}

export async function listTenantsForProfile(profileId: string) {
  const rows = await query<TenantRow & { role: string; joinedAt: Date; ownerId: string; ownerName: string; ownerEmail: string | null; ownerPhone: string | null }>(
    `select t.*, m.role, m."createdAt" as "joinedAt",
            o.id as "ownerId", o."fullName" as "ownerName", o.email as "ownerEmail", o.phone as "ownerPhone"
     from "TenantMember" m
     join "Tenant" t on t.id = m."tenantId"
     join "Profile" o on o.id = t."ownerProfileId"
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
    role: t.role,
    joinedAt: t.joinedAt.toISOString(),
    createdAt: t.createdAt.toISOString(),
    updatedAt: t.updatedAt.toISOString(),
    owner: { id: t.ownerId, fullName: t.ownerName, email: t.ownerEmail, phone: t.ownerPhone }
  }));
}
