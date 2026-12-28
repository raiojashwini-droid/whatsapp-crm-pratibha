-- AD-5a: server-side ad spend caps and confirmed ad operations. Adds tables only.

CREATE TYPE "AdOperationKind" AS ENUM ('CREATE', 'RESUME', 'SET_BUDGET', 'AUTO_PAUSE');
CREATE TYPE "AdOperationStatus" AS ENUM ('PENDING', 'RUNNING', 'SUCCEEDED', 'FAILED', 'UNKNOWN', 'EXPIRED');

CREATE TABLE "AdSpendLimit" (
    "id" UUID NOT NULL,
    "customerId" UUID NOT NULL,
    "platform" "AdPlatform" NOT NULL,
    "accountId" VARCHAR(64) NOT NULL,
    "currency" VARCHAR(16) NOT NULL,
    "maxDailyPerCampaign" DECIMAL(18,2) NOT NULL,
    "maxTotalDaily" DECIMAL(18,2) NOT NULL,
    "updatedByUserId" UUID NOT NULL,
    "lastCheckAt" TIMESTAMP(3),
    "lastCheckError" TEXT,
    "lastBreaches" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AdSpendLimit_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "AdOperation" (
    "id" UUID NOT NULL,
    "customerId" UUID NOT NULL,
    "platform" "AdPlatform" NOT NULL,
    "accountId" VARCHAR(64) NOT NULL,
    "kind" "AdOperationKind" NOT NULL,
    "status" "AdOperationStatus" NOT NULL DEFAULT 'PENDING',
    "campaignId" VARCHAR(64) NOT NULL,
    "campaignName" VARCHAR(255),
    "userId" UUID,
    "currency" VARCHAR(16) NOT NULL,
    "timeZone" VARCHAR(64),
    "oldDailyBudget" DECIMAL(18,2),
    "newDailyBudget" DECIMAL(18,2),
    "error" TEXT,
    "expiresAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AdOperation_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "AdSpendLimit_customerId_platform_key" ON "AdSpendLimit"("customerId", "platform");
CREATE INDEX "AdOperation_customerId_platform_status_idx" ON "AdOperation"("customerId", "platform", "status");
CREATE INDEX "AdOperation_customerId_kind_campaignId_idx" ON "AdOperation"("customerId", "kind", "campaignId");

ALTER TABLE "AdSpendLimit" ADD CONSTRAINT "AdSpendLimit_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "AdOperation" ADD CONSTRAINT "AdOperation_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE CASCADE ON UPDATE CASCADE;
