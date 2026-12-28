-- TG-2: Telegram chat linked to an existing contact. LD-3: Instagram user id behind a comment (additive, nullable).
ALTER TABLE "Contact" ADD COLUMN "telegramChatId" VARCHAR(64);
CREATE INDEX "Contact_customerId_telegramChatId_idx" ON "Contact"("customerId", "telegramChatId");
ALTER TABLE "InstagramCommentLog" ADD COLUMN "commenterId" VARCHAR(128);
