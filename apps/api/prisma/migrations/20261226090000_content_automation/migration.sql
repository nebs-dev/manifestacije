-- Additive only: two new tables, one enum, one column with a default.
CREATE TYPE "ContentFindingStatus" AS ENUM ('SUGGESTED', 'APPLIED', 'DISMISSED', 'REVERTED', 'FAILED');

ALTER TABLE "MonitoredSource" ADD COLUMN "emptyChecks" INTEGER NOT NULL DEFAULT 0;

CREATE TABLE "EventSlugRedirect" (
    "slug" TEXT NOT NULL,
    "eventId" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EventSlugRedirect_pkey" PRIMARY KEY ("slug")
);

CREATE TABLE "ContentFinding" (
    "id" SERIAL NOT NULL,
    "eventId" INTEGER NOT NULL,
    "code" TEXT NOT NULL,
    "field" TEXT NOT NULL DEFAULT '',
    "fingerprint" TEXT NOT NULL,
    "status" "ContentFindingStatus" NOT NULL DEFAULT 'SUGGESTED',
    "proposal" JSONB,
    "previous" JSONB,
    "evidence" TEXT,
    "source" TEXT,
    "decidedByUserId" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ContentFinding_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "EventSlugRedirect_eventId_idx" ON "EventSlugRedirect"("eventId");
CREATE INDEX "ContentFinding_status_updatedAt_idx" ON "ContentFinding"("status", "updatedAt");
CREATE UNIQUE INDEX "ContentFinding_eventId_code_field_fingerprint_key" ON "ContentFinding"("eventId", "code", "field", "fingerprint");

ALTER TABLE "EventSlugRedirect" ADD CONSTRAINT "EventSlugRedirect_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "Event"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ContentFinding" ADD CONSTRAINT "ContentFinding_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "Event"("id") ON DELETE CASCADE ON UPDATE CASCADE;
