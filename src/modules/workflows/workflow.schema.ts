import { pgPool } from '../../config/prisma.js';

export const WORKFLOW_TABLES_SQL = `
  ALTER TABLE "BotConfig" ADD COLUMN IF NOT EXISTS "autopilotEnabled" BOOLEAN NOT NULL DEFAULT true;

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
