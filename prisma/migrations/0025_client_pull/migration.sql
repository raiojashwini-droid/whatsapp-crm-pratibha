-- INT-3: state of each client pull, and the cutoff of every record a pull brought in.
-- Additive only: two new tables, no existing table or row is changed.
CREATE TABLE "ExternalPullState" (
  "id" UUID NOT NULL,
  "customerId" UUID NOT NULL,
  "integrationId" UUID NOT NULL,
  "endpoint" VARCHAR(255) NOT NULL,
  "backfilledAt" TIMESTAMP(3),
  "lastSyncAt" TIMESTAMP(3),
  "lastRun" JSONB,
  "runningSince" TIMESTAMP(3),
  "nightlyDay" VARCHAR(10),
  "nightlyAttempts" INTEGER NOT NULL DEFAULT 0,
  "nightlyTriedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "ExternalPullState_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "ExternalPullState_integrationId_key" ON "ExternalPullState"("integrationId");

CREATE TABLE "ExternalImportMark" (
  "id" UUID NOT NULL,
  "customerId" UUID NOT NULL,
  "recordType" VARCHAR(16) NOT NULL,
  "recordId" UUID NOT NULL,
  "cutoff" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "ExternalImportMark_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "ExternalImportMark_customerId_recordType_recordId_key"
  ON "ExternalImportMark"("customerId", "recordType", "recordId");
