CREATE TABLE IF NOT EXISTS "IntegrationProvider" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "appKey" TEXT NOT NULL,
    "displayName" TEXT NOT NULL,
    "authType" TEXT NOT NULL,
    "clientId" TEXT,
    "clientSecretEncrypted" TEXT,
    "isEnabled" BOOLEAN NOT NULL DEFAULT true,
    "configJson" JSONB,
    "updatedByProfileId" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "IntegrationProvider_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "IntegrationProvider_appKey_key" ON "IntegrationProvider"("appKey");

CREATE TABLE IF NOT EXISTS "TenantIntegration" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenantId" UUID NOT NULL,
    "connectedByProfileId" UUID NOT NULL,
    "appKey" TEXT NOT NULL,
    "externalAccountId" TEXT,
    "accountLabel" TEXT,
    "accessTokenEncrypted" TEXT,
    "refreshTokenEncrypted" TEXT,
    "apiKeyEncrypted" TEXT,
    "metadataJson" JSONB,
    "status" "OAuthStatus" NOT NULL DEFAULT 'CONNECTED',
    "expiresAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "TenantIntegration_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "TenantIntegration_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "TenantIntegration_tenantId_appKey_key" ON "TenantIntegration"("tenantId", "appKey");
CREATE INDEX IF NOT EXISTS "TenantIntegration_tenantId_status_idx" ON "TenantIntegration"("tenantId", "status");

CREATE TABLE IF NOT EXISTS "PendingAgentAction" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenantId" UUID NOT NULL,
    "profileId" UUID NOT NULL,
    "appKey" TEXT NOT NULL,
    "actionKey" TEXT NOT NULL,
    "previewType" TEXT NOT NULL,
    "payloadJson" JSONB NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "resultJson" JSONB,
    "resolvedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "PendingAgentAction_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "PendingAgentAction_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "PendingAgentAction_tenantId_status_createdAt_idx" ON "PendingAgentAction"("tenantId", "status", "createdAt" DESC);
