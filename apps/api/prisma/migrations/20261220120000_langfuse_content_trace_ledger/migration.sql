-- A ledger of Langfuse content traces: the separate traces that hold captured
-- AI text, which the API deletes after the retention period. Langfuse's free
-- plan has no retention setting and its API lists only recent data, so what
-- to delete must not depend on that listing. A row is written before any text
-- is sent and removed once the trace is confirmed gone. IDs and times only.
CREATE TABLE "LangfuseContentTrace" (
    "traceId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deleteSentAt" TIMESTAMP(3),

    CONSTRAINT "LangfuseContentTrace_pkey" PRIMARY KEY ("traceId")
);

CREATE INDEX "LangfuseContentTrace_createdAt_idx" ON "LangfuseContentTrace"("createdAt");
