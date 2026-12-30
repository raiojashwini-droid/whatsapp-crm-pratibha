-- WL-4: coupons and manually recorded subscription payments. Adds tables only.

CREATE TABLE "Coupon" (
    "id" UUID NOT NULL,
    "code" VARCHAR(32) NOT NULL,
    "type" VARCHAR(8) NOT NULL,
    "value" DECIMAL(12,2) NOT NULL,
    "currency" VARCHAR(3),
    "expiresAt" TIMESTAMP(3),
    "usageLimit" INTEGER,
    "usedCount" INTEGER NOT NULL DEFAULT 0,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Coupon_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "Coupon_code_key" ON "Coupon"("code");

CREATE TABLE "SubscriptionPayment" (
    "id" UUID NOT NULL,
    "customerId" UUID NOT NULL,
    "months" INTEGER NOT NULL,
    "currency" VARCHAR(3) NOT NULL,
    "unitPrice" DECIMAL(12,2) NOT NULL,
    "grossAmount" DECIMAL(12,2) NOT NULL,
    "discountAmount" DECIMAL(12,2) NOT NULL,
    "netAmount" DECIMAL(12,2) NOT NULL,
    "couponId" UUID,
    "couponCode" VARCHAR(32),
    "method" VARCHAR(64) NOT NULL,
    "reference" VARCHAR(128) NOT NULL,
    "recordedByUserId" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SubscriptionPayment_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "SubscriptionPayment_customerId_reference_key" ON "SubscriptionPayment"("customerId", "reference");

ALTER TABLE "SubscriptionPayment" ADD CONSTRAINT "SubscriptionPayment_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "SubscriptionPayment" ADD CONSTRAINT "SubscriptionPayment_couponId_fkey" FOREIGN KEY ("couponId") REFERENCES "Coupon"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
