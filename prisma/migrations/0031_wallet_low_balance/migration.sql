-- WL-5: low-balance alerts. Adds columns and a table only.

ALTER TABLE "Customer" ADD COLUMN "lowBalanceThreshold" DECIMAL(12,4);
ALTER TABLE "Customer" ADD COLUMN "lowBalanceAlertedAt" TIMESTAMP(3);

CREATE TABLE "WalletAlert" (
    "id" UUID NOT NULL,
    "customerId" UUID NOT NULL,
    "balance" DECIMAL(12,4) NOT NULL,
    "threshold" DECIMAL(12,4) NOT NULL,
    "emailStatus" VARCHAR(16) NOT NULL,
    "emailAttempts" INTEGER NOT NULL DEFAULT 0,
    "emailNextAttemptAt" TIMESTAMP(3),
    "emailClaimedAt" TIMESTAMP(3),
    "emailSentAt" TIMESTAMP(3),
    "emailError" VARCHAR(500),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WalletAlert_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "WalletAlert_customerId_createdAt_idx" ON "WalletAlert"("customerId", "createdAt");
CREATE INDEX "WalletAlert_emailStatus_emailNextAttemptAt_idx" ON "WalletAlert"("emailStatus", "emailNextAttemptAt");

ALTER TABLE "WalletAlert" ADD CONSTRAINT "WalletAlert_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE CASCADE ON UPDATE CASCADE;
