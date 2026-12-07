-- CreateEnum
CREATE TYPE "SubscriptionOrderStatus" AS ENUM ('CREATED', 'PAID', 'FAILED', 'EXPIRED');

-- AlterTable
ALTER TABLE "Tenant" ADD COLUMN     "currentPlanId" UUID;

-- CreateTable
CREATE TABLE "SubscriptionPlan" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "pricePaise" BIGINT NOT NULL,
    "billingCycleDays" INTEGER NOT NULL DEFAULT 30,
    "monthlyLeadScrapeLimit" INTEGER NOT NULL,
    "monthlyAiReplyLimit" INTEGER NOT NULL,
    "monthlyVoiceBillLimit" INTEGER NOT NULL,
    "monthlySmsLimit" INTEGER NOT NULL,
    "featuresJson" JSONB NOT NULL,
    "isPopular" BOOLEAN NOT NULL DEFAULT false,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "updatedByProfileId" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SubscriptionPlan_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PlatformSubscriptionOrder" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenantId" UUID NOT NULL,
    "planId" UUID NOT NULL,
    "initiatedByProfileId" UUID NOT NULL,
    "provider" "PaymentProvider" NOT NULL,
    "providerOrderId" TEXT NOT NULL,
    "providerPaymentId" TEXT,
    "checkoutUrl" TEXT NOT NULL,
    "amountPaise" BIGINT NOT NULL,
    "status" "SubscriptionOrderStatus" NOT NULL DEFAULT 'CREATED',
    "paidAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PlatformSubscriptionOrder_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "SubscriptionPlan_code_key" ON "SubscriptionPlan"("code");

-- CreateIndex
CREATE INDEX "SubscriptionPlan_isActive_sortOrder_idx" ON "SubscriptionPlan"("isActive", "sortOrder");

-- CreateIndex
CREATE UNIQUE INDEX "PlatformSubscriptionOrder_providerOrderId_key" ON "PlatformSubscriptionOrder"("providerOrderId");

-- CreateIndex
CREATE UNIQUE INDEX "PlatformSubscriptionOrder_providerPaymentId_key" ON "PlatformSubscriptionOrder"("providerPaymentId");

-- CreateIndex
CREATE INDEX "PlatformSubscriptionOrder_tenantId_createdAt_idx" ON "PlatformSubscriptionOrder"("tenantId", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "Tenant_currentPlanId_idx" ON "Tenant"("currentPlanId");

-- AddForeignKey
ALTER TABLE "Tenant" ADD CONSTRAINT "Tenant_currentPlanId_fkey" FOREIGN KEY ("currentPlanId") REFERENCES "SubscriptionPlan"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SubscriptionPlan" ADD CONSTRAINT "SubscriptionPlan_updatedByProfileId_fkey" FOREIGN KEY ("updatedByProfileId") REFERENCES "Profile"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlatformSubscriptionOrder" ADD CONSTRAINT "PlatformSubscriptionOrder_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlatformSubscriptionOrder" ADD CONSTRAINT "PlatformSubscriptionOrder_planId_fkey" FOREIGN KEY ("planId") REFERENCES "SubscriptionPlan"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlatformSubscriptionOrder" ADD CONSTRAINT "PlatformSubscriptionOrder_initiatedByProfileId_fkey" FOREIGN KEY ("initiatedByProfileId") REFERENCES "Profile"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
