CREATE TABLE "RefundRequest" (
    "id" UUID NOT NULL,
    "customerId" UUID NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "currency" VARCHAR(3) NOT NULL,
    "status" VARCHAR(16) NOT NULL DEFAULT 'Requested',
    "reason" VARCHAR(255),
    "requestedByUserId" UUID NOT NULL,
    "decidedByUserId" UUID,
    "decidedAt" TIMESTAMP(3),
    "decisionNote" VARCHAR(255),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "RefundRequest_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "RefundItem" (
    "id" UUID NOT NULL,
    "refundRequestId" UUID NOT NULL,
    "rechargeTransactionId" UUID NOT NULL,
    "paymentId" VARCHAR(191) NOT NULL,
    "walletAmount" DECIMAL(12,2) NOT NULL,
    "gatewayAmount" DECIMAL(12,2) NOT NULL,
    "status" VARCHAR(16) NOT NULL DEFAULT 'Pending',
    "gatewayRefundId" VARCHAR(191),
    "error" VARCHAR(255),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "RefundItem_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "RefundRequest_customerId_createdAt_idx" ON "RefundRequest"("customerId", "createdAt");
-- One open request per workspace.
CREATE UNIQUE INDEX "RefundRequest_one_open_key" ON "RefundRequest"("customerId") WHERE "status" IN ('Requested', 'Processing');
CREATE INDEX "RefundItem_refundRequestId_idx" ON "RefundItem"("refundRequestId");
CREATE INDEX "RefundItem_rechargeTransactionId_idx" ON "RefundItem"("rechargeTransactionId");
CREATE INDEX "RefundItem_status_idx" ON "RefundItem"("status");
CREATE UNIQUE INDEX "RefundItem_gatewayRefundId_key" ON "RefundItem"("gatewayRefundId");

ALTER TABLE "RefundRequest" ADD CONSTRAINT "RefundRequest_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "RefundItem" ADD CONSTRAINT "RefundItem_refundRequestId_fkey" FOREIGN KEY ("refundRequestId") REFERENCES "RefundRequest"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "RefundItem" ADD CONSTRAINT "RefundItem_rechargeTransactionId_fkey" FOREIGN KEY ("rechargeTransactionId") REFERENCES "WalletTransaction"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "TaxDocument" ADD COLUMN "refundItemId" UUID;
CREATE UNIQUE INDEX "TaxDocument_refundItemId_key" ON "TaxDocument"("refundItemId");
ALTER TABLE "TaxDocument" ADD CONSTRAINT "TaxDocument_refundItemId_fkey" FOREIGN KEY ("refundItemId") REFERENCES "RefundItem"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
