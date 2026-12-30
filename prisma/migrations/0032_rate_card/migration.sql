-- WL-4: versioned rate card. Adds a table only; MessagePricing stays as the price until a version exists.

CREATE TABLE "RateCardVersion" (
    "id" UUID NOT NULL,
    "currency" VARCHAR(3) NOT NULL DEFAULT 'INR',
    "category" "PricingCategory" NOT NULL,
    "customerId" UUID,
    "metaCost" DECIMAL(10,4),
    "margin" DECIMAL(10,4),
    "useStandard" BOOLEAN NOT NULL DEFAULT false,
    "effectiveFrom" TIMESTAMP(3) NOT NULL,
    "createdByUserId" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "cancelledAt" TIMESTAMP(3),

    CONSTRAINT "RateCardVersion_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "RateCardVersion_category_currency_customerId_effectiveFrom_idx" ON "RateCardVersion"("category", "currency", "customerId", "effectiveFrom");

ALTER TABLE "RateCardVersion" ADD CONSTRAINT "RateCardVersion_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE CASCADE ON UPDATE CASCADE;
