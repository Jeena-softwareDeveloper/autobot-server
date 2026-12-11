-- Managed Tamil / English AI voice calls (Bolna or Sarvam + Exotel). Additive only.
CREATE TABLE IF NOT EXISTS "AiVoiceCall" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "tenantId" UUID NOT NULL,
  "leadId" UUID NOT NULL,
  "provider" TEXT NOT NULL,
  "mode" TEXT NOT NULL,
  "providerCallId" TEXT,
  "status" TEXT NOT NULL DEFAULT 'INITIATED',
  "outcome" TEXT,
  "source" TEXT NOT NULL DEFAULT 'DASHBOARD',
  "toPhone" TEXT NOT NULL,
  "languageCode" TEXT NOT NULL,
  "objective" TEXT,
  "contextJson" JSONB,
  "durationSec" INTEGER,
  "summary" TEXT,
  "transcript" TEXT,
  "recordingUrl" TEXT,
  "errorMessage" TEXT,
  "webhookToken" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "completedAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "AiVoiceCall_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "AiVoiceCall_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "AiVoiceCall_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "Lead"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "AiVoiceCall_provider_providerCallId_key"
  ON "AiVoiceCall"("provider", "providerCallId");
CREATE INDEX IF NOT EXISTS "AiVoiceCall_tenantId_leadId_createdAt_idx"
  ON "AiVoiceCall"("tenantId", "leadId", "createdAt" DESC);
CREATE INDEX IF NOT EXISTS "AiVoiceCall_tenantId_createdAt_idx"
  ON "AiVoiceCall"("tenantId", "createdAt" DESC);
