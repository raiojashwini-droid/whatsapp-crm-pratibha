ALTER TABLE "Customer" ADD COLUMN "billingDetails" JSONB;

ALTER TABLE "RechargeOrder" ADD COLUMN "walletCredit" DECIMAL(12,4);
ALTER TABLE "RechargeOrder" ADD COLUMN "taxSnapshot" JSONB;

CREATE TABLE "InvoiceCounter" (
    "series" VARCHAR(16) NOT NULL,
    "financialYear" VARCHAR(8) NOT NULL,
    "last" INTEGER NOT NULL,
    CONSTRAINT "InvoiceCounter_pkey" PRIMARY KEY ("series", "financialYear")
);

CREATE TABLE "TaxDocument" (
    "id" UUID NOT NULL,
    "type" VARCHAR(16) NOT NULL,
    "number" VARCHAR(16) NOT NULL,
    "financialYear" VARCHAR(8) NOT NULL,
    "customerId" UUID NOT NULL,
    "walletTransactionId" UUID,
    "originalDocumentId" UUID,
    "currency" VARCHAR(3) NOT NULL,
    "taxableValue" DECIMAL(12,2) NOT NULL,
    "taxAmount" DECIMAL(12,2) NOT NULL,
    "total" DECIMAL(12,2) NOT NULL,
    "snapshot" JSONB NOT NULL,
    "issuedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "TaxDocument_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "TaxDocument_number_key" ON "TaxDocument"("number");
CREATE UNIQUE INDEX "TaxDocument_walletTransactionId_key" ON "TaxDocument"("walletTransactionId");
CREATE INDEX "TaxDocument_customerId_issuedAt_idx" ON "TaxDocument"("customerId", "issuedAt");
CREATE INDEX "TaxDocument_originalDocumentId_idx" ON "TaxDocument"("originalDocumentId");

ALTER TABLE "TaxDocument" ADD CONSTRAINT "TaxDocument_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "TaxDocument" ADD CONSTRAINT "TaxDocument_walletTransactionId_fkey" FOREIGN KEY ("walletTransactionId") REFERENCES "WalletTransaction"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "TaxDocument" ADD CONSTRAINT "TaxDocument_originalDocumentId_fkey" FOREIGN KEY ("originalDocumentId") REFERENCES "TaxDocument"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
