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

    CONSTRAINT "AutomationRule_pkey" PRIMARY KEY ("id")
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

    CONSTRAINT "TenantMcpServer_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "TenantMcpServer_tenantId_name_key" ON "TenantMcpServer"("tenantId", "name");
CREATE INDEX IF NOT EXISTS "TenantMcpServer_tenantId_isEnabled_idx" ON "TenantMcpServer"("tenantId", "isEnabled");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'AutomationRule_tenantId_fkey'
  ) THEN
    ALTER TABLE "AutomationRule" ADD CONSTRAINT "AutomationRule_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'TenantMcpServer_tenantId_fkey'
  ) THEN
    ALTER TABLE "TenantMcpServer" ADD CONSTRAINT "TenantMcpServer_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
