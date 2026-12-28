-- WL-2: ledger entry types and recharge orders. No existing row is changed.
CREATE TYPE "LedgerEntryType" AS ENUM ('Recharge', 'Hold', 'Debit', 'Release', 'Refund', 'Adjustment');
CREATE TYPE "RechargeOrderStatus" AS ENUM ('Pending', 'Paid');

ALTER TABLE "WalletTransaction" ADD COLUMN "entryType" "LedgerEntryType";

ALTER TABLE "WalletTransaction" ADD CONSTRAINT "WalletTransaction_adjustment_check" CHECK (
  "entryType" IS DISTINCT FROM 'Adjustment' OR
  ("actorUserId" IS NOT NULL AND "note" IS NOT NULL AND length(btrim("note")) > 0
   AND "type" IN ('Credit', 'Debit'))
);

-- A hold is only ever a row of type 'Hold'. Old pending recharges (status 'Held') are not holds.
ALTER TABLE "WalletTransaction" ADD CONSTRAINT "WalletTransaction_hold_check" CHECK (
  "entryType" IS DISTINCT FROM 'Hold' OR "type" = 'Hold'
);

CREATE TABLE "RechargeOrder" (
  "id" UUID NOT NULL,
  "customerId" UUID NOT NULL,
  "orderReference" VARCHAR(191) NOT NULL,
  "amount" DECIMAL(12,4) NOT NULL,
  "currency" VARCHAR(16) NOT NULL,
  "paymentMethod" VARCHAR(64) NOT NULL,
  "status" "RechargeOrderStatus" NOT NULL DEFAULT 'Pending',
  "failedAttempts" JSONB NOT NULL DEFAULT '[]',
  "transactionId" UUID,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "RechargeOrder_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "RechargeOrder_orderReference_key" ON "RechargeOrder"("orderReference");
CREATE UNIQUE INDEX "RechargeOrder_transactionId_key" ON "RechargeOrder"("transactionId");
CREATE INDEX "RechargeOrder_customerId_createdAt_idx" ON "RechargeOrder"("customerId", "createdAt");

ALTER TABLE "RechargeOrder" ADD CONSTRAINT "RechargeOrder_customerId_fkey"
  FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "RechargeOrder" ADD CONSTRAINT "RechargeOrder_transactionId_fkey"
  FOREIGN KEY ("transactionId") REFERENCES "WalletTransaction"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Deleting or renaming a referenced row must no longer rewrite ledger rows.
ALTER TABLE "WalletTransaction"
  DROP CONSTRAINT "WalletTransaction_customerId_fkey",
  DROP CONSTRAINT "WalletTransaction_actorUserId_fkey",
  DROP CONSTRAINT "WalletTransaction_category_fkey",
  DROP CONSTRAINT "WalletTransaction_campaignId_fkey",
  ADD CONSTRAINT "WalletTransaction_customerId_fkey" FOREIGN KEY ("customerId")
    REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "WalletTransaction_actorUserId_fkey" FOREIGN KEY ("actorUserId")
    REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "WalletTransaction_category_fkey" FOREIGN KEY ("category")
    REFERENCES "MessagePricing"("category") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "WalletTransaction_campaignId_fkey" FOREIGN KEY ("campaignId")
    REFERENCES "Campaign"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
