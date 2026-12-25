-- Additive only: three columns and one index.
ALTER TABLE "MonitoredSource" ADD COLUMN "emptyChecks" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "cityName" TEXT,
ADD COLUMN "venueName" TEXT;

CREATE INDEX "IngestionJob_type_createdAt_idx" ON "IngestionJob"("type", "createdAt");
