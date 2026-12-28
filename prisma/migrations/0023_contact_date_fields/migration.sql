-- Custom reminders: the workspace's own date fields. Adds one new table; no existing column or data changes.
-- CreateTable
CREATE TABLE "ContactDateField" (
    "id" UUID NOT NULL,
    "customerId" UUID NOT NULL,
    "contactId" UUID NOT NULL,
    "label" VARCHAR(64) NOT NULL,
    "value" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ContactDateField_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ContactDateField_customerId_label_idx" ON "ContactDateField"("customerId", "label");

-- CreateIndex
CREATE UNIQUE INDEX "ContactDateField_contactId_label_key" ON "ContactDateField"("contactId", "label");

-- AddForeignKey
ALTER TABLE "ContactDateField" ADD CONSTRAINT "ContactDateField_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContactDateField" ADD CONSTRAINT "ContactDateField_contactId_fkey" FOREIGN KEY ("contactId") REFERENCES "Contact"("id") ON DELETE CASCADE ON UPDATE CASCADE;

