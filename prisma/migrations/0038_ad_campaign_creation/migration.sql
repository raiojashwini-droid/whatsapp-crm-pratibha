-- AD-5b: campaign creation. Adds two nullable columns and an index to AdOperation.

ALTER TABLE "AdOperation" ADD COLUMN "requestKey" VARCHAR(64), ADD COLUMN "details" JSONB;

-- One creation per form submission, however often it is sent.
CREATE UNIQUE INDEX "AdOperation_customerId_requestKey_key" ON "AdOperation"("customerId", "requestKey");
