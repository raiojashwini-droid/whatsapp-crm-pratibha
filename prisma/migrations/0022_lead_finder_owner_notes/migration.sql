-- LF-2: our own owner and notes on a saved Place ID. Additive and nullable; no data changes.
-- schema.prisma does not list these columns yet, so code never reads them before they exist.
ALTER TABLE "GoogleExtractedBusiness" ADD COLUMN IF NOT EXISTS "ownerUserId" UUID;
ALTER TABLE "GoogleExtractedBusiness" ADD COLUMN IF NOT EXISTS "notes" TEXT;
