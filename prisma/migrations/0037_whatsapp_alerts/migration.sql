CREATE TABLE "WhatsAppAlert" (
    "id" UUID NOT NULL,
    "customerId" UUID NOT NULL,
    "event" VARCHAR(32) NOT NULL,
    "dedupeKey" VARCHAR(191) NOT NULL,
    "parameters" JSONB NOT NULL,
    "status" VARCHAR(16) NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3),
    "claimedAt" TIMESTAMP(3),
    "sentAt" TIMESTAMP(3),
    "externalMessageId" VARCHAR(191),
    "error" VARCHAR(500),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "WhatsAppAlert_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "WhatsAppAlert_dedupeKey_key" ON "WhatsAppAlert"("dedupeKey");
CREATE INDEX "WhatsAppAlert_status_nextAttemptAt_idx" ON "WhatsAppAlert"("status", "nextAttemptAt");

ALTER TABLE "WhatsAppAlert" ADD CONSTRAINT "WhatsAppAlert_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE CASCADE ON UPDATE CASCADE;
