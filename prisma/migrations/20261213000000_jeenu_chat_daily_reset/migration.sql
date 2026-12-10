-- Daily IST chat reset: sessions are archived (hidden from the chat box), never deleted early.
ALTER TABLE "JeenuChatSession" ADD COLUMN IF NOT EXISTS "archivedAt" TIMESTAMP(3);
CREATE INDEX IF NOT EXISTS "JeenuChatSession_tenantId_profileId_archivedAt_idx"
  ON "JeenuChatSession"("tenantId", "profileId", "archivedAt");
