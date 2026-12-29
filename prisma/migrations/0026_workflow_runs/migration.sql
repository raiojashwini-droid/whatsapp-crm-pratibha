-- WA-3/WA-6: saved state of each workflow run, and one marker per message a run has sent.
-- Additive only: two new tables, no existing table or row is changed.
CREATE TABLE "WorkflowRun" (
  "id" UUID NOT NULL,
  "customerId" UUID NOT NULL,
  "automationId" UUID NOT NULL,
  "contactKey" VARCHAR(32) NOT NULL,
  "recipientName" VARCHAR(191) NOT NULL,
  "eventType" VARCHAR(64) NOT NULL,
  "manual" BOOLEAN NOT NULL DEFAULT false,
  "graph" JSONB NOT NULL,
  "vars" JSONB NOT NULL,
  "nodeId" VARCHAR(64) NOT NULL,
  "status" VARCHAR(16) NOT NULL,
  "resumeAt" TIMESTAMP(3),
  "steps" INTEGER NOT NULL DEFAULT 0,
  "replying" BOOLEAN NOT NULL DEFAULT false,
  "lastReplyAt" TIMESTAMP(3),
  "activeKey" VARCHAR(80),
  "dedupeKey" VARCHAR(255) NOT NULL,
  "reason" VARCHAR(255),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "WorkflowRun_pkey" PRIMARY KEY ("id")
);
-- Set only while a run is live: one live run per contact.
CREATE UNIQUE INDEX "WorkflowRun_activeKey_key" ON "WorkflowRun"("activeKey");
-- The same record enters a workflow once.
CREATE UNIQUE INDEX "WorkflowRun_dedupeKey_key" ON "WorkflowRun"("dedupeKey");
CREATE INDEX "WorkflowRun_status_resumeAt_idx" ON "WorkflowRun"("status", "resumeAt");
CREATE INDEX "WorkflowRun_customerId_contactKey_createdAt_idx" ON "WorkflowRun"("customerId", "contactKey", "createdAt");
CREATE INDEX "WorkflowRun_automationId_status_idx" ON "WorkflowRun"("automationId", "status");

CREATE TABLE "WorkflowStepSend" (
  "id" UUID NOT NULL,
  "runId" UUID NOT NULL,
  "nodeId" VARCHAR(64) NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "WorkflowStepSend_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "WorkflowStepSend_runId_nodeId_key" ON "WorkflowStepSend"("runId", "nodeId");
