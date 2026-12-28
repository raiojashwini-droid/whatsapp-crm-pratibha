-- WL-3: hold on send, debit on delivery, release on failure. No existing row is changed.
CREATE TYPE "MessageHoldStatus" AS ENUM ('Held', 'Debited', 'Released');
ALTER TYPE "PaymentFollowUpReason" ADD VALUE 'UncollectedDelivery';

ALTER TABLE "WalletTransaction"
  ADD COLUMN "messageId" UUID,
  ADD COLUMN "usageReference" VARCHAR(191),
  ADD CONSTRAINT "WalletTransaction_messageId_fkey" FOREIGN KEY ("messageId")
    REFERENCES "Message"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT "WalletTransaction_hold_link_check" CHECK (
    "entryType" IS NULL OR "entryType" NOT IN ('Hold', 'Release') OR "messageId" IS NOT NULL);
CREATE INDEX "WalletTransaction_messageId_idx" ON "WalletTransaction"("messageId");

CREATE TABLE "MessageHold" (
  "id" UUID NOT NULL,
  "customerId" UUID NOT NULL,
  "messageId" UUID NOT NULL,
  "chargeKey" VARCHAR(191) NOT NULL,
  "amount" DECIMAL(12,4) NOT NULL,
  "status" "MessageHoldStatus" NOT NULL DEFAULT 'Held',
  "metaBillable" BOOLEAN,
  "releaseReason" VARCHAR(64),
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "MessageHold_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "MessageHold_amount_check" CHECK ("amount" > 0),
  CONSTRAINT "MessageHold_customerId_fkey" FOREIGN KEY ("customerId")
    REFERENCES "Customer"("id") ON DELETE RESTRICT,
  CONSTRAINT "MessageHold_messageId_fkey" FOREIGN KEY ("messageId")
    REFERENCES "Message"("id") ON DELETE RESTRICT
);
CREATE UNIQUE INDEX "MessageHold_chargeKey_key" ON "MessageHold"("chargeKey");
CREATE INDEX "MessageHold_status_expiresAt_idx" ON "MessageHold"("status", "expiresAt");
CREATE INDEX "MessageHold_messageId_idx" ON "MessageHold"("messageId");
