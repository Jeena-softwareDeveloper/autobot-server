import { pgPool } from '../../config/prisma.js';

// Every Prisma Tenant / TenantAiProfile query selects these columns, so they must exist before serving.
const BUSINESS_INTAKE_SQL = `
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
  ALTER TABLE "TenantAiProfile" ADD COLUMN IF NOT EXISTS "salesPlaybookJson" JSONB NOT NULL DEFAULT '{}'::jsonb;
  ALTER TABLE "TenantAiProfile" ADD COLUMN IF NOT EXISTS "playbookFingerprint" TEXT;
  ALTER TABLE "TenantAiProfile" ADD COLUMN IF NOT EXISTS "playbookSource" TEXT NOT NULL DEFAULT 'none';
  ALTER TABLE "TenantAiProfile" ADD COLUMN IF NOT EXISTS "playbookUserEdited" BOOLEAN NOT NULL DEFAULT false;
  ALTER TABLE "TenantAiProfile" ADD COLUMN IF NOT EXISTS "autoSetupAt" TIMESTAMP(3);
`;

export const WORKFLOW_TABLES_SQL = `
  ALTER TABLE "BotConfig" ADD COLUMN IF NOT EXISTS "autopilotEnabled" BOOLEAN NOT NULL DEFAULT true;
${BUSINESS_INTAKE_SQL}
  ALTER TABLE IF EXISTS "JeenuChatSession" ADD COLUMN IF NOT EXISTS "archivedAt" TIMESTAMP(3);

  CREATE TABLE IF NOT EXISTS "Workflow" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenantId" UUID NOT NULL,
    "templateKey" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "category" TEXT NOT NULL DEFAULT 'SALES',
    "status" TEXT NOT NULL DEFAULT 'ON',
    "triggerJson" JSONB NOT NULL,
    "nodesJson" JSONB NOT NULL,
    "edgesJson" JSONB NOT NULL,
    "requiredApps" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "userDisabled" BOOLEAN NOT NULL DEFAULT false,
    "userEdited" BOOLEAN NOT NULL DEFAULT false,
    "runCount" INTEGER NOT NULL DEFAULT 0,
    "lastRunAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "Workflow_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "Workflow_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE
  );
  CREATE UNIQUE INDEX IF NOT EXISTS "Workflow_tenantId_templateKey_key" ON "Workflow"("tenantId", "templateKey");
  CREATE INDEX IF NOT EXISTS "Workflow_tenantId_status_idx" ON "Workflow"("tenantId", "status");

  CREATE TABLE IF NOT EXISTS "WorkflowRun" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenantId" UUID NOT NULL,
    "workflowId" UUID NOT NULL,
    "subjectType" TEXT NOT NULL,
    "subjectId" TEXT NOT NULL,
    "leadId" UUID,
    "invoiceId" UUID,
    "status" TEXT NOT NULL DEFAULT 'RUNNING',
    "currentNodeId" TEXT,
    "contextJson" JSONB NOT NULL DEFAULT '{}',
    "cancelOn" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "waitJobId" TEXT,
    "waitUntil" TIMESTAMP(3),
    "error" TEXT,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "WorkflowRun_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "WorkflowRun_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "WorkflowRun_workflowId_fkey" FOREIGN KEY ("workflowId") REFERENCES "Workflow"("id") ON DELETE CASCADE ON UPDATE CASCADE
  );
  CREATE INDEX IF NOT EXISTS "WorkflowRun_tenantId_workflowId_subjectId_idx" ON "WorkflowRun"("tenantId", "workflowId", "subjectId");
  CREATE INDEX IF NOT EXISTS "WorkflowRun_tenantId_status_idx" ON "WorkflowRun"("tenantId", "status");
  CREATE INDEX IF NOT EXISTS "WorkflowRun_tenantId_leadId_status_idx" ON "WorkflowRun"("tenantId", "leadId", "status");

  CREATE TABLE IF NOT EXISTS "WorkflowStepRun" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenantId" UUID NOT NULL,
    "runId" UUID NOT NULL,
    "nodeId" TEXT NOT NULL,
    "nodeType" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "outputJson" JSONB,
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "WorkflowStepRun_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "WorkflowStepRun_runId_fkey" FOREIGN KEY ("runId") REFERENCES "WorkflowRun"("id") ON DELETE CASCADE ON UPDATE CASCADE
  );
  CREATE INDEX IF NOT EXISTS "WorkflowStepRun_runId_createdAt_idx" ON "WorkflowStepRun"("runId", "createdAt");
  CREATE INDEX IF NOT EXISTS "WorkflowStepRun_tenantId_createdAt_idx" ON "WorkflowStepRun"("tenantId", "createdAt" DESC);

  CREATE TABLE IF NOT EXISTS "TenantBlueprint" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenantId" UUID NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "industryKey" TEXT NOT NULL,
    "industryLabel" TEXT NOT NULL,
    "summary" TEXT NOT NULL,
    "kpisJson" JSONB NOT NULL DEFAULT '[]',
    "appsJson" JSONB NOT NULL DEFAULT '[]',
    "templateKeys" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "aiPersonalized" BOOLEAN NOT NULL DEFAULT false,
    "revealedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "TenantBlueprint_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "TenantBlueprint_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE
  );
  CREATE UNIQUE INDEX IF NOT EXISTS "TenantBlueprint_tenantId_key" ON "TenantBlueprint"("tenantId");

  CREATE TABLE IF NOT EXISTS "AiSuggestion" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenantId" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "tier" TEXT NOT NULL DEFAULT 'INFO',
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "actionsJson" JSONB NOT NULL DEFAULT '[]',
    "pendingActionId" UUID,
    "subjectId" TEXT,
    "chatMessageId" UUID,
    "status" TEXT NOT NULL DEFAULT 'NEW',
    "dedupeKey" TEXT NOT NULL,
    "snoozeUntil" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolvedAt" TIMESTAMP(3),
    CONSTRAINT "AiSuggestion_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "AiSuggestion_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE
  );
  CREATE UNIQUE INDEX IF NOT EXISTS "AiSuggestion_tenantId_dedupeKey_key" ON "AiSuggestion"("tenantId", "dedupeKey");
  CREATE INDEX IF NOT EXISTS "AiSuggestion_tenantId_status_createdAt_idx" ON "AiSuggestion"("tenantId", "status", "createdAt" DESC);
  CREATE INDEX IF NOT EXISTS "AiSuggestion_pendingActionId_idx" ON "AiSuggestion"("pendingActionId");

  CREATE TABLE IF NOT EXISTS "AppLiveSnapshot" (
    "tenantId" UUID NOT NULL,
    "appKey" TEXT NOT NULL,
    "snapshotJson" JSONB NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "AppLiveSnapshot_pkey" PRIMARY KEY ("tenantId", "appKey"),
    CONSTRAINT "AppLiveSnapshot_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE
  );

  CREATE TABLE IF NOT EXISTS "StoredFile" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenantId" UUID NOT NULL,
    "source" TEXT NOT NULL,
    "fileName" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "sizeBytes" INTEGER NOT NULL,
    "remotePath" TEXT NOT NULL,
    "knowledgeDocumentId" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "StoredFile_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "StoredFile_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE
  );
  CREATE INDEX IF NOT EXISTS "StoredFile_tenantId_createdAt_idx" ON "StoredFile"("tenantId", "createdAt" DESC);
  CREATE INDEX IF NOT EXISTS "StoredFile_knowledgeDocumentId_idx" ON "StoredFile"("knowledgeDocumentId");

  CREATE TABLE IF NOT EXISTS "PlatformSetting" (
    "key" TEXT NOT NULL,
    "valueEncrypted" TEXT NOT NULL,
    "updatedByProfileId" UUID,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "PlatformSetting_pkey" PRIMARY KEY ("key")
  );
`;

let ensureWorkflowTablesPromise: Promise<void> | null = null;

export async function ensureWorkflowTablesOnce(): Promise<void> {
  if (!ensureWorkflowTablesPromise) {
    ensureWorkflowTablesPromise = pgPool
      .query(WORKFLOW_TABLES_SQL)
      .then(() => undefined)
      .catch((err) => {
        ensureWorkflowTablesPromise = null;
        throw err;
      });
  }
  return ensureWorkflowTablesPromise;
}
