-- AI-first event creation: the original PDF of a submission, and an index for
-- the per-organizer daily processing limit. Additive only; no existing row changes.

-- CreateTable
CREATE TABLE "SourceDocument" (
    "id" SERIAL NOT NULL,
    "eventSourceId" INTEGER NOT NULL,
    "mediaType" TEXT NOT NULL,
    "sizeBytes" INTEGER NOT NULL,
    "pageCount" INTEGER NOT NULL,
    "sha256" TEXT NOT NULL,
    "readMode" TEXT NOT NULL,
    "textChars" INTEGER NOT NULL DEFAULT 0,
    "bytes" BYTEA NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SourceDocument_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "SourceDocument_eventSourceId_key" ON "SourceDocument"("eventSourceId");

-- CreateIndex
CREATE INDEX "EventSource_organizerId_createdAt_idx" ON "EventSource"("organizerId", "createdAt");

-- AddForeignKey
ALTER TABLE "SourceDocument" ADD CONSTRAINT "SourceDocument_eventSourceId_fkey" FOREIGN KEY ("eventSourceId") REFERENCES "EventSource"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- CreateTable
CREATE TABLE "AiIntakeRun" (
    "id" SERIAL NOT NULL,
    "eventSourceId" INTEGER NOT NULL,
    "organizerId" INTEGER,
    "userId" INTEGER,
    "channel" TEXT NOT NULL,
    "inputKind" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "candidateCount" INTEGER NOT NULL DEFAULT 0,
    "modelCalls" INTEGER NOT NULL DEFAULT 0,
    "durationMs" INTEGER,
    "costUsd" DOUBLE PRECISION,
    "errorCode" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "AiIntakeRun_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AiIntakeRun_organizerId_createdAt_idx" ON "AiIntakeRun"("organizerId", "createdAt");

-- CreateIndex
CREATE INDEX "AiIntakeRun_eventSourceId_createdAt_idx" ON "AiIntakeRun"("eventSourceId", "createdAt");

-- AddForeignKey
ALTER TABLE "AiIntakeRun" ADD CONSTRAINT "AiIntakeRun_eventSourceId_fkey" FOREIGN KEY ("eventSourceId") REFERENCES "EventSource"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- An organizer's AI-first submission is reviewed by the organizer, who turns
-- it into events (each one notifies the admins as a normal submission does).
-- Until then the source itself is not an admin task. Same view otherwise.
CREATE OR REPLACE VIEW "ActiveAdminNotification" AS
SELECT 'notice:' || n."id" AS "key", n."kind", n."entityId", n."createdAt", o."name" AS "title",
  '/admin/organizers?organizerId=' || o."id" AS "href", false AS "requiresAction"
FROM "AdminNotification" n JOIN "Organizer" o ON o."id" = n."entityId"
WHERE n."kind" = 'organizer' AND EXISTS (SELECT 1 FROM "User" u WHERE u."organizerId" = o."id" AND u."role" = 'ORGANIZER')
UNION ALL
SELECT 'notice:' || n."id", n."kind", n."entityId", n."createdAt", e."title", '/admin/events/' || e."id", n."kind" = 'submission'
FROM "AdminNotification" n JOIN "Event" e ON e."id" = n."entityId"
WHERE (n."kind" = 'submission' AND e."status" = 'PENDING_REVIEW') OR (n."kind" = 'autoPublished' AND e."status" = 'PUBLISHED')
UNION ALL
SELECT 'notice:' || n."id", n."kind", n."entityId", n."createdAt",
  COALESCE(s."parsedJson"->'candidates'->0->>'title', s."rawEmailSubject", s."sourceUrl", 'Zaprimljeni sadržaj'),
  '/admin/sources/' || s."id", true
FROM "AdminNotification" n JOIN "EventSource" s ON s."id" = n."entityId"
WHERE n."kind" IN ('source', 'discovery') AND s."eventId" IS NULL AND s."status" IN ('NEW', 'PARSED', 'NEEDS_REVIEW')
AND COALESCE(s."parsedJson"->'intake'->>'reviewer', '') <> 'organizer'
AND CASE WHEN jsonb_typeof(s."parsedJson"->'candidates') = 'array' THEN
  (n."kind" = 'source' AND jsonb_array_length(s."parsedJson"->'candidates') = 0) OR
  EXISTS (SELECT 1 FROM jsonb_array_elements(s."parsedJson"->'candidates') c
    WHERE COALESCE(c->>'_status', '') NOT IN ('created', 'ignored')
      AND (n."kind" <> 'discovery' OR c->>'_existingEventId' IS NULL))
  ELSE COALESCE(s."parsedJson"->>'_status', '') NOT IN ('created', 'ignored')
    AND (n."kind" <> 'discovery' OR s."parsedJson"->>'_existingEventId' IS NULL) END
UNION ALL
SELECT 'revision:' || r."id" || ':' || r."version", 'revision', r."id", r."submittedAt", e."title",
  '/admin/event-revisions/' || r."id", true
FROM "EventRevision" r JOIN "Event" e ON e."id" = r."eventId" WHERE r."status" = 'PENDING';
