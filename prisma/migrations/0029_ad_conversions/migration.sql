-- AD-4: Click-to-WhatsApp clicks and the conversion send queue. Adds only.
CREATE TYPE "ConversionEventStatus" AS ENUM ('Pending', 'Sending', 'Sent', 'Failed', 'Unknown', 'Skipped');

CREATE TABLE "AdClick" (
    "id" UUID NOT NULL,
    "customerId" UUID NOT NULL,
    "leadId" UUID NOT NULL,
    "channelAccountId" UUID,
    "ctwaClid" VARCHAR(512) NOT NULL,
    "adId" VARCHAR(128),
    "sourceType" VARCHAR(32),
    "campaignId" VARCHAR(128),
    "campaignCheckedAt" TIMESTAMP(3),
    "clickedAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "AdClick_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "ConversionEvent" (
    "id" UUID NOT NULL,
    "customerId" UUID NOT NULL,
    "leadId" UUID NOT NULL,
    "adClickId" UUID NOT NULL,
    "eventName" VARCHAR(32) NOT NULL,
    "status" "ConversionEventStatus" NOT NULL DEFAULT 'Pending',
    "eventTime" TIMESTAMP(3) NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "claimedAt" TIMESTAMP(3),
    "sentAt" TIMESTAMP(3),
    "lastError" VARCHAR(500),
    "fbtraceId" VARCHAR(128),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "ConversionEvent_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "ChannelAccount" ADD COLUMN "capiDatasetId" VARCHAR(64);
ALTER TABLE "MetaAdsWorkspace" ADD COLUMN "conversionSharingAcceptedAt" TIMESTAMP(3);
ALTER TABLE "MetaAdsWorkspace" ADD COLUMN "conversionSharingAcceptedBy" UUID;

CREATE UNIQUE INDEX "AdClick_customerId_ctwaClid_key" ON "AdClick"("customerId", "ctwaClid");
CREATE INDEX "AdClick_customerId_leadId_clickedAt_idx" ON "AdClick"("customerId", "leadId", "clickedAt");
CREATE UNIQUE INDEX "ConversionEvent_customerId_leadId_eventName_key" ON "ConversionEvent"("customerId", "leadId", "eventName");
CREATE INDEX "ConversionEvent_status_nextAttemptAt_idx" ON "ConversionEvent"("status", "nextAttemptAt");
CREATE INDEX "ConversionEvent_customerId_status_idx" ON "ConversionEvent"("customerId", "status");

ALTER TABLE "AdClick" ADD CONSTRAINT "AdClick_customerId_fkey"
    FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "AdClick" ADD CONSTRAINT "AdClick_leadId_fkey"
    FOREIGN KEY ("leadId") REFERENCES "Lead"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ConversionEvent" ADD CONSTRAINT "ConversionEvent_customerId_fkey"
    FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ConversionEvent" ADD CONSTRAINT "ConversionEvent_leadId_fkey"
    FOREIGN KEY ("leadId") REFERENCES "Lead"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ConversionEvent" ADD CONSTRAINT "ConversionEvent_adClickId_fkey"
    FOREIGN KEY ("adClickId") REFERENCES "AdClick"("id") ON DELETE CASCADE ON UPDATE CASCADE;
