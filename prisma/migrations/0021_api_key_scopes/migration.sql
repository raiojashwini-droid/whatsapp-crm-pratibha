-- INT-2: optional scopes per workspace API key (additive, nullable). NULL = full access, as before.
ALTER TABLE "WorkspaceApiKey" ADD COLUMN "scopes" JSONB;
