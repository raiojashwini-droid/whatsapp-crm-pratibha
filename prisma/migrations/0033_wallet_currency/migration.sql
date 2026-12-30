-- WL-4: one wallet currency per workspace. Existing wallets stay INR.

ALTER TABLE "Customer" ADD COLUMN "currency" VARCHAR(3) NOT NULL DEFAULT 'INR';
