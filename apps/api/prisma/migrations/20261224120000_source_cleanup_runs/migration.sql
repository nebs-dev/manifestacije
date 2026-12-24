-- Source cleanup: a record of each pass (counts and reasons, no content).
-- Additive only; no existing row changes, and nothing is deleted here.

-- CreateTable
CREATE TABLE "SourceCleanupRun" (
    "id" SERIAL NOT NULL,
    "mode" TEXT NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),
    "scanned" INTEGER NOT NULL DEFAULT 0,
    "eligible" INTEGER NOT NULL DEFAULT 0,
    "cleaned" INTEGER NOT NULL DEFAULT 0,
    "errors" INTEGER NOT NULL DEFAULT 0,
    "skipped" JSONB NOT NULL,
    "removed" JSONB NOT NULL,
    "sourceIds" INTEGER[],

    CONSTRAINT "SourceCleanupRun_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "SourceCleanupRun_startedAt_idx" ON "SourceCleanupRun"("startedAt");
