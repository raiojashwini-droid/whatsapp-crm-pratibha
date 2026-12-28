-- LF-2: our own owner and notes on a saved Place ID. Additive and nullable; no data changes.
-- Apply (prisma migrate deploy) before running code that lists these columns in schema.prisma.
ALTER TABLE "GoogleExtractedBusiness" ADD COLUMN IF NOT EXISTS "ownerUserId" UUID;
ALTER TABLE "GoogleExtractedBusiness" ADD COLUMN IF NOT EXISTS "notes" TEXT;
