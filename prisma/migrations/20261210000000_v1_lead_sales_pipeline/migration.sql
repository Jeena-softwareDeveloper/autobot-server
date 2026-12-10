ALTER TYPE "LeadStatus" ADD VALUE IF NOT EXISTS 'QUALIFIED';
ALTER TYPE "LeadStatus" ADD VALUE IF NOT EXISTS 'FOLLOW_UP';
ALTER TYPE "LeadStatus" ADD VALUE IF NOT EXISTS 'WON';

ALTER TABLE "Lead" ADD COLUMN IF NOT EXISTS "campaignId" TEXT;
ALTER TABLE "Lead" ADD COLUMN IF NOT EXISTS "metadataJson" JSONB;
ALTER TABLE "Lead" ADD COLUMN IF NOT EXISTS "lastOutcome" TEXT;
ALTER TABLE "Lead" ADD COLUMN IF NOT EXISTS "nextFollowUpAt" TIMESTAMP(3);
ALTER TABLE "Lead" ADD COLUMN IF NOT EXISTS "dealAmountPaise" BIGINT;
ALTER TABLE "Lead" ADD COLUMN IF NOT EXISTS "closedAt" TIMESTAMP(3);

CREATE INDEX IF NOT EXISTS "Lead_tenantId_nextFollowUpAt_idx" ON "Lead"("tenantId", "nextFollowUpAt");

CREATE TABLE IF NOT EXISTS "LeadActivity" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "tenantId" UUID NOT NULL,
  "leadId" UUID NOT NULL,
  "profileId" UUID,
  "activityType" TEXT NOT NULL,
  "outcome" TEXT,
  "notes" TEXT,
  "dealAmountPaise" BIGINT,
  "nextFollowUpAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "LeadActivity_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "LeadActivity_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "LeadActivity_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "Lead"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "LeadActivity_tenantId_leadId_createdAt_idx" ON "LeadActivity"("tenantId", "leadId", "createdAt" DESC);

CREATE TABLE IF NOT EXISTS "LeadFollowUpJob" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "tenantId" UUID NOT NULL,
  "leadId" UUID NOT NULL,
  "bossJobId" TEXT,
  "stepIndex" INTEGER NOT NULL,
  "delayLabel" TEXT NOT NULL,
  "scheduledFor" TIMESTAMP(3) NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'SCHEDULED',
  "cancelReason" TEXT,
  "resolvedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "LeadFollowUpJob_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "LeadFollowUpJob_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "LeadFollowUpJob_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "Lead"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "LeadFollowUpJob_tenantId_leadId_status_idx" ON "LeadFollowUpJob"("tenantId", "leadId", "status");
CREATE INDEX IF NOT EXISTS "LeadFollowUpJob_bossJobId_idx" ON "LeadFollowUpJob"("bossJobId");
