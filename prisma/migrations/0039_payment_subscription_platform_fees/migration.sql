-- Forward-only migration: payment, online/offline subscriptions, country-wise platform fees, and retry attempt tracking.
-- Preserves all existing Customer, RateCardVersion, SubscriptionPayment, WalletTransaction, MessageHold, and Message rows.

CREATE TYPE "SubscriptionPaymentStatus" AS ENUM ('Pending', 'Approved', 'Rejected');
CREATE TYPE "SubscriptionPaymentMode" AS ENUM ('Online', 'Offline');

ALTER TABLE "Customer"
  ADD COLUMN "customSubscriptionPrices" JSONB;

ALTER TABLE "Message"
  ADD COLUMN "chargeAttempt" INTEGER NOT NULL DEFAULT 1;

ALTER TABLE "RateCardVersion"
  ADD COLUMN "countryCode" VARCHAR(4),
  ADD COLUMN "platformFeeOnly" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "isActive" BOOLEAN NOT NULL DEFAULT true;

DROP INDEX IF EXISTS "RateCardVersion_category_currency_customerId_effectiveFrom_idx";
CREATE INDEX "RateCardVersion_category_currency_countryCode_customerId_effectiveFrom_idx"
  ON "RateCardVersion"("category", "currency", "countryCode", "customerId", "effectiveFrom");

ALTER TABLE "SubscriptionPayment"
  ADD COLUMN "status" "SubscriptionPaymentStatus" NOT NULL DEFAULT 'Approved',
  ADD COLUMN "paymentMode" "SubscriptionPaymentMode" NOT NULL DEFAULT 'Offline',
  ADD COLUMN "planTier" "PlanTier",
  ADD COLUMN "orderReference" VARCHAR(191),
  ADD COLUMN "gatewayPaymentId" VARCHAR(191),
  ADD COLUMN "failedAttempts" JSONB NOT NULL DEFAULT '[]',
  ADD COLUMN "proofUrl" VARCHAR(512),
  ADD COLUMN "proofNote" VARCHAR(500),
  ADD COLUMN "reviewedByUserId" UUID,
  ADD COLUMN "reviewedAt" TIMESTAMP(3),
  ADD COLUMN "rejectionReason" VARCHAR(500),
  ADD COLUMN "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

CREATE UNIQUE INDEX "SubscriptionPayment_orderReference_key" ON "SubscriptionPayment"("orderReference");
CREATE INDEX "SubscriptionPayment_customerId_status_createdAt_idx" ON "SubscriptionPayment"("customerId", "status", "createdAt");

ALTER TABLE "WalletTransaction"
  ADD COLUMN "rateSnapshot" JSONB;

ALTER TABLE "MessageHold"
  ADD COLUMN "countryCode" VARCHAR(4),
  ADD COLUMN "rateSnapshot" JSONB;
