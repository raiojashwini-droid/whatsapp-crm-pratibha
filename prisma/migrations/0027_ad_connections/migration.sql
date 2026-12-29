-- AD-1: OAuth connections for Meta and Google ad accounts. New tables only.
CREATE TYPE "AdPlatform" AS ENUM ('meta', 'google');
CREATE TYPE "AdConnectionStatus" AS ENUM ('Connected', 'NeedsReconnect', 'Disconnected');

CREATE TABLE "AdConnection" (
    "id" UUID NOT NULL,
    "customerId" UUID NOT NULL,
    "platform" "AdPlatform" NOT NULL,
    "status" "AdConnectionStatus" NOT NULL DEFAULT 'Connected',
    "externalAccountId" VARCHAR(64),
    "loginCustomerId" VARCHAR(64),
    "accountName" VARCHAR(191),
    "currency" VARCHAR(16),
    "timeZone" VARCHAR(64),
    "tokensEncrypted" TEXT,
    "tokenExpiresAt" TIMESTAMP(3),
    "connectedByUserId" UUID,
    "lastSyncAt" TIMESTAMP(3),
    "lastSyncStatus" VARCHAR(32),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "AdConnection_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "AdConnectSession" (
    "id" UUID NOT NULL,
    "stateHash" VARCHAR(64) NOT NULL,
    "customerId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "platform" "AdPlatform" NOT NULL,
    "tokensEncrypted" TEXT,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "consumedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "AdConnectSession_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "AdConnection_customerId_platform_key" ON "AdConnection"("customerId", "platform");

-- Partial index: one ad account belongs to one workspace. Not expressible in schema.prisma.
CREATE UNIQUE INDEX "AdConnection_account_key" ON "AdConnection"("platform", "externalAccountId")
    WHERE "status" <> 'Disconnected';

CREATE UNIQUE INDEX "AdConnectSession_stateHash_key" ON "AdConnectSession"("stateHash");
CREATE INDEX "AdConnectSession_customerId_platform_idx" ON "AdConnectSession"("customerId", "platform");

ALTER TABLE "AdConnection" ADD CONSTRAINT "AdConnection_customerId_fkey"
    FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "AdConnection" ADD CONSTRAINT "AdConnection_connectedByUserId_fkey"
    FOREIGN KEY ("connectedByUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "AdConnectSession" ADD CONSTRAINT "AdConnectSession_customerId_fkey"
    FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "AdConnectSession" ADD CONSTRAINT "AdConnectSession_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
