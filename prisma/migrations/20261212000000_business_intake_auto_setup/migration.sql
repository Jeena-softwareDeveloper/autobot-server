-- Structured business intake captured during onboarding.
ALTER TABLE "Tenant" ADD COLUMN IF NOT EXISTS "productsOrServices" TEXT;
ALTER TABLE "Tenant" ADD COLUMN IF NOT EXISTS "priceRange" TEXT;
ALTER TABLE "Tenant" ADD COLUMN IF NOT EXISTS "customerType" TEXT;
ALTER TABLE "Tenant" ADD COLUMN IF NOT EXISTS "serviceArea" TEXT;
ALTER TABLE "Tenant" ADD COLUMN IF NOT EXISTS "targetCustomers" TEXT;
ALTER TABLE "Tenant" ADD COLUMN IF NOT EXISTS "primaryGoal" TEXT;
ALTER TABLE "Tenant" ADD COLUMN IF NOT EXISTS "customerLanguages" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "Tenant" ADD COLUMN IF NOT EXISTS "brandTone" TEXT;
ALTER TABLE "Tenant" ADD COLUMN IF NOT EXISTS "workingHoursJson" JSONB;
ALTER TABLE "Tenant" ADD COLUMN IF NOT EXISTS "paymentLink" TEXT;

CREATE TABLE IF NOT EXISTS "TenantAiProfile" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "tenantId" UUID NOT NULL,
  "businessFingerprint" TEXT NOT NULL,
  "localeKey" TEXT NOT NULL DEFAULT 'auto',
  "greeting" TEXT NOT NULL,
  "taskMenuJson" JSONB NOT NULL DEFAULT '[]'::jsonb,
  "quickActionsJson" JSONB NOT NULL DEFAULT '[]'::jsonb,
  "growthIdeasJson" JSONB NOT NULL DEFAULT '{}'::jsonb,
  "suggestedAppKeysJson" JSONB NOT NULL DEFAULT '[]'::jsonb,
  "generatedByModel" TEXT NOT NULL DEFAULT 'deepseek-chat',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "TenantAiProfile_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "TenantAiProfile_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "TenantAiProfile_tenantId_key" ON "TenantAiProfile"("tenantId");

-- AI-generated sales playbook (persona, FAQ, objections, qualification rules).
ALTER TABLE "TenantAiProfile" ADD COLUMN IF NOT EXISTS "salesPlaybookJson" JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE "TenantAiProfile" ADD COLUMN IF NOT EXISTS "playbookFingerprint" TEXT;
ALTER TABLE "TenantAiProfile" ADD COLUMN IF NOT EXISTS "playbookSource" TEXT NOT NULL DEFAULT 'none';
ALTER TABLE "TenantAiProfile" ADD COLUMN IF NOT EXISTS "playbookUserEdited" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "TenantAiProfile" ADD COLUMN IF NOT EXISTS "autoSetupAt" TIMESTAMP(3);
