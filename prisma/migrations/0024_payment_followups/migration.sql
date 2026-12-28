-- WL-1: payments that need a person, and orders settled by hand. No existing row is changed.
CREATE TYPE "PaymentFollowUpReason" AS ENUM
  ('AmountMismatch', 'CurrencyMismatch', 'UnknownOrder', 'SecondPayment',
   'WorkspaceUnavailable', 'Refunded', 'Disputed');
CREATE TYPE "PaymentFollowUpStatus" AS ENUM ('Open', 'Resolved');

ALTER TABLE "RechargeOrder" ADD COLUMN "settledManuallyAt" TIMESTAMP(3);

CREATE TABLE "PaymentFollowUp" (
  "id" UUID NOT NULL,
  "customerId" UUID,
  "orderReference" VARCHAR(191),
  "paymentReference" VARCHAR(191) NOT NULL,
  "eventReference" VARCHAR(191) NOT NULL,
  "amount" DECIMAL(12,4) NOT NULL,
  "currency" VARCHAR(16) NOT NULL,
  "reason" "PaymentFollowUpReason" NOT NULL,
  "status" "PaymentFollowUpStatus" NOT NULL DEFAULT 'Open',
  "resolutionNote" VARCHAR(255),
  "resolvedByUserId" UUID,
  "resolvedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PaymentFollowUp_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "PaymentFollowUp_eventReference_reason_key" ON "PaymentFollowUp"("eventReference", "reason");
CREATE INDEX "PaymentFollowUp_status_createdAt_idx" ON "PaymentFollowUp"("status", "createdAt");
ALTER TABLE "PaymentFollowUp" ADD CONSTRAINT "PaymentFollowUp_customerId_fkey"
  FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "PaymentFollowUp" ADD CONSTRAINT "PaymentFollowUp_resolvedByUserId_fkey"
  FOREIGN KEY ("resolvedByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
