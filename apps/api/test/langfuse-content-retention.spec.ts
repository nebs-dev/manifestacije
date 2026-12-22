import { createServer, type IncomingMessage, type Server } from "node:http";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace-base";
import { capturesContentFor, initLangfuse, resetLangfuseForTests, setContentLedger, type ContentLedger, type ContentLedgerRow } from "../src/observability/langfuse";
import {
  CONTENT_OBSERVATION_NAME,
  contentPurgeState,
  contentRetentionDays,
  purgeExpiredContent,
} from "../src/observability/langfuse-content-retention";
import * as report from "../src/observability/report";

/**
 * Seam: the real Langfuse client, talking HTTP to a local stand-in for
 * Langfuse Cloud's public API, and an in-memory ledger in place of the
 * `LangfuseContentTrace` table (its Prisma adapter is covered against
 * PostgreSQL in langfuse-content-ledger.integration.spec.ts).
 */
type Request = { method: string; path: string; body: string };
type Reply = { status?: number; body: unknown };
type Listed = { id: string; traceId: string; startTime: string };

async function fakeLangfuse(reply: (req: Request) => Reply | undefined = () => undefined) {
  const requests: Request[] = [];
  /** What the stand-in lists as content observations, whatever the query. */
  let listing: Listed[] = [];
  const read = (req: IncomingMessage) => new Promise<string>((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
  const server: Server = createServer(async (req, res) => {
    const request = { method: req.method ?? "", path: req.url ?? "", body: await read(req) };
    requests.push(request);
    const answer = reply(request) ?? (request.path.startsWith("/api/public/v2/observations") ? { body: { data: listing, meta: {} } } : { body: {} });
    res.writeHead(answer.status ?? 200, { "content-type": "application/json" });
    res.end(JSON.stringify(answer.body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    list: (items: Listed[]) => { listing = items; },
    lists: () => requests.filter((r) => r.path.startsWith("/api/public/v2/observations")).map((r) => new URL(r.path, "http://x").searchParams),
    deletes: () => requests.filter((r) => r.method === "DELETE" && r.path === "/api/public/traces").map((r) => JSON.parse(r.body).traceIds as string[]),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function memoryLedger(rows: ContentLedgerRow[] = []): ContentLedger & { rows: ContentLedgerRow[] } {
  return {
    rows,
    record: async (traceId, at) => { rows.push({ traceId, createdAt: at, deleteSentAt: null }); },
    due: async (before) => rows.filter((r) => r.createdAt < before).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime()),
    markSent: async (ids, at) => { for (const r of rows) if (ids.includes(r.traceId)) r.deleteSentAt = at; },
    forget: async (ids) => { for (const id of ids) rows.splice(rows.findIndex((r) => r.traceId === id), 1); },
  };
}

describe("captured text in Langfuse is deleted after the retention period", () => {
  const originalEnv = process.env;
  const NOW = new Date("2026-12-20T12:00:00.000Z");
  const OPERATOR = { userId: 30, role: "ADMIN" };
  const MINUTE = 60 * 1000;
  const HOUR = 60 * MINUTE;
  const DAY = 24 * HOUR;
  /** Created this long before NOW: 7 days is the retention period. */
  const ago = (ms: number) => new Date(NOW.getTime() - ms);
  const later = (ms: number) => new Date(NOW.getTime() + ms);

  const configure = (baseUrl: string, extraEnv: Record<string, string> = {}, ledger: ContentLedger = memoryLedger()) => {
    process.env = {
      ...originalEnv,
      LANGFUSE_PUBLIC_KEY: "pk-lf-test-public",
      LANGFUSE_SECRET_KEY: "sk-lf-test-secret",
      LANGFUSE_BASE_URL: baseUrl,
      LANGFUSE_CAPTURE_CONTENT: "true",
      LANGFUSE_CAPTURE_CONTENT_USER_IDS: "30",
      ...extraEnv,
    };
    expect(initLangfuse(new InMemorySpanExporter())).toBe(true);
    setContentLedger(ledger);
  };

  beforeEach(() => { jest.spyOn(report, "reportError").mockImplementation(() => undefined); });
  afterEach(async () => { process.env = originalEnv; await resetLangfuseForTests(); jest.restoreAllMocks(); });

  it("sends deletion for every recorded content trace past the retention period, and for any the listing shows that the ledger lacks", async () => {
    const langfuse = await fakeLangfuse();
    const ledger = memoryLedger([
      { traceId: "due-1", createdAt: ago(7 * DAY + 10 * MINUTE), deleteSentAt: null },
      { traceId: "due-2", createdAt: ago(7 * DAY + 20 * MINUTE), deleteSentAt: null },
      { traceId: "young", createdAt: ago(6 * DAY), deleteSentAt: null },
    ]);
    try {
      configure(langfuse.baseUrl, {}, ledger);
      langfuse.list([{ id: "o1", traceId: "due-1", startTime: ago(7 * DAY + 10 * MINUTE).toISOString() }, { id: "o9", traceId: "stray", startTime: ago(7 * DAY + 5 * MINUTE).toISOString() }]);
      const result = await purgeExpiredContent(NOW);

      expect(result).toEqual({ ok: true, deleted: 3 });
      expect(langfuse.deletes()).toEqual([["due-2", "due-1", "stray"]]);
      const [query] = langfuse.lists();
      // Only the content observations, never the structural traces the
      // editors' scores and the quality metrics live on.
      expect(query.get("name")).toBe(CONTENT_OBSERVATION_NAME);
      expect(query.get("toStartTime")).toBe("2026-12-13T12:00:00.000Z");
      expect(ledger.rows.find((r) => r.traceId === "due-1")?.deleteSentAt).toEqual(NOW);
      expect(ledger.rows.find((r) => r.traceId === "young")?.deleteSentAt).toBeNull();
    } finally {
      await langfuse.close();
    }
  });

  it.each(["1", "14", "30"])("deletes captured text at seven days even with LANGFUSE_CONTENT_RETENTION_DAYS=%s", async (days) => {
    // The privacy page promises seven days: a setting must neither keep text
    // longer (14, 30) nor change which rows are due (1).
    const langfuse = await fakeLangfuse();
    const ledger = memoryLedger([
      { traceId: "eight-days", createdAt: ago(7 * DAY + 10 * MINUTE), deleteSentAt: null },
      { traceId: "six-days", createdAt: ago(6 * DAY), deleteSentAt: null },
    ]);
    try {
      configure(langfuse.baseUrl, { LANGFUSE_CONTENT_RETENTION_DAYS: days }, ledger);
      langfuse.list([]);
      expect(await purgeExpiredContent(NOW)).toEqual({ ok: true, deleted: 1 });
      expect(langfuse.deletes()).toEqual([["eight-days"]]);
      expect(ledger.rows.find((r) => r.traceId === "six-days")?.deleteSentAt).toBeNull();
    } finally {
      await langfuse.close();
    }
  });

  it("forgets a trace only when a check at least 30 minutes after its deletion no longer lists it", async () => {
    const langfuse = await fakeLangfuse();
    const ledger = memoryLedger([
      { traceId: "gone", createdAt: ago(7 * DAY + 70 * MINUTE), deleteSentAt: ago(60 * MINUTE) },
      { traceId: "just-sent", createdAt: ago(7 * DAY + 20 * MINUTE), deleteSentAt: ago(10 * MINUTE) },
      { traceId: "still-there", createdAt: ago(7 * DAY + 70 * MINUTE), deleteSentAt: ago(60 * MINUTE) },
    ]);
    try {
      configure(langfuse.baseUrl, {}, ledger);
      langfuse.list([{ id: "o3", traceId: "still-there", startTime: ago(7 * DAY + 70 * MINUTE).toISOString() }]);
      const result = await purgeExpiredContent(NOW);

      expect(ledger.rows.map((r) => r.traceId).sort()).toEqual(["just-sent", "still-there"]);
      // Not yet overdue (due for 70 minutes): sent again, run still fresh.
      // Oldest first.
      expect(langfuse.deletes()).toEqual([["still-there", "just-sent"]]);
      expect(result.ok).toBe(true);
    } finally {
      await langfuse.close();
    }
  });

  it("holds capture back when a trace is still not confirmed deleted long after it fell due", async () => {
    // A deletion request is only accepted, not confirmed: Langfuse deletes
    // asynchronously and says nothing. Being sent again every hour is not
    // enough; it has to disappear.
    const langfuse = await fakeLangfuse();
    const ledger = memoryLedger([{ traceId: "stuck", createdAt: ago(7 * DAY + 3 * HOUR), deleteSentAt: ago(60 * MINUTE) }]);
    try {
      configure(langfuse.baseUrl, {}, ledger);
      langfuse.list([{ id: "o1", traceId: "stuck", startTime: ago(7 * DAY + 3 * HOUR).toISOString() }]);
      const result = await purgeExpiredContent(NOW);

      expect(result.ok).toBe(false);
      expect(langfuse.deletes()).toEqual([["stuck"]]);
      expect(capturesContentFor(OPERATOR, "request_input", NOW)).toBe(false);
      expect(report.reportError).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ operation: "langfuse.content_purge" }));
    } finally {
      await langfuse.close();
    }
  });

  it("deletes from the ledger even when the listing no longer reaches a trace, and never counts that as confirmed", async () => {
    // On Hobby the API may list only the last 30 days. After a long outage a
    // trace past that is invisible to the listing, but still in the ledger.
    const langfuse = await fakeLangfuse();
    const ledger = memoryLedger([{ traceId: "old", createdAt: ago(40 * DAY), deleteSentAt: ago(2 * HOUR) }]);
    try {
      configure(langfuse.baseUrl, {}, ledger);
      const result = await purgeExpiredContent(NOW);

      expect(langfuse.deletes()).toEqual([["old"]]);
      expect(ledger.rows.map((r) => r.traceId)).toEqual(["old"]);
      expect(result.ok).toBe(false);
      expect(capturesContentFor(OPERATOR, "request_input", NOW)).toBe(false);
    } finally {
      await langfuse.close();
    }
  });

  it("forgets nothing when the listing was cut short, since a trace on an unread page may still be there", async () => {
    const pages = (req: Request) => (req.path.startsWith("/api/public/v2/observations")
      ? { body: { data: [{ id: "o", traceId: "some-other-trace", startTime: ago(7 * DAY + 10 * MINUTE).toISOString() }], meta: { cursor: "more" } } }
      : undefined);
    const langfuse = await fakeLangfuse(pages);
    const ledger = memoryLedger([{ traceId: "maybe-gone", createdAt: ago(7 * DAY + 70 * MINUTE), deleteSentAt: ago(60 * MINUTE) }]);
    try {
      configure(langfuse.baseUrl, {}, ledger);
      const result = await purgeExpiredContent(NOW);

      expect(ledger.rows.map((r) => r.traceId)).toEqual(["maybe-gone"]);
      expect(langfuse.deletes().flat()).toContain("maybe-gone");
      expect(result.ok).toBe(false);
    } finally {
      await langfuse.close();
    }
  });

  it("stops capture at once when a run finds deletion behind, even right after a successful run", async () => {
    const langfuse = await fakeLangfuse();
    const ledger = memoryLedger();
    try {
      configure(langfuse.baseUrl, {}, ledger);
      expect((await purgeExpiredContent(NOW)).ok).toBe(true);
      expect(capturesContentFor(OPERATOR, "request_input", NOW)).toBe(true);

      ledger.rows.push({ traceId: "stuck", createdAt: ago(7 * DAY + 3 * HOUR), deleteSentAt: ago(60 * MINUTE) });
      langfuse.list([{ id: "o1", traceId: "stuck", startTime: ago(7 * DAY + 3 * HOUR).toISOString() }]);
      expect((await purgeExpiredContent(NOW)).ok).toBe(false);
      expect(capturesContentFor(OPERATOR, "request_input", NOW)).toBe(false);
      expect(contentPurgeState(NOW)).toBe("stale");
    } finally {
      await langfuse.close();
    }
  });

  it("stops capture at once when a run fails, even right after a successful run", async () => {
    let failing = false;
    const langfuse = await fakeLangfuse((req) => (failing && req.method === "DELETE" ? { status: 403, body: { message: "forbidden" } } : undefined));
    try {
      configure(langfuse.baseUrl);
      expect((await purgeExpiredContent(NOW)).ok).toBe(true);
      failing = true;
      expect((await purgeExpiredContent(NOW)).ok).toBe(false);
      expect(capturesContentFor(OPERATOR, "request_input", NOW)).toBe(false);
    } finally {
      await langfuse.close();
    }
  });

  it("still reaches a newly due trace behind a backlog it cannot confirm, by sending the least recently sent first", async () => {
    const langfuse = await fakeLangfuse();
    const stuck = Array.from({ length: 2000 }, (_, i) => ({ traceId: `old${i}`, createdAt: ago(40 * DAY + i), deleteSentAt: ago(60 * MINUTE) as Date | null }));
    const ledger = memoryLedger([...stuck, { traceId: "new-due", createdAt: ago(7 * DAY + 10 * MINUTE), deleteSentAt: null }]);
    try {
      configure(langfuse.baseUrl, {}, ledger);
      await purgeExpiredContent(NOW);
      expect(langfuse.deletes().flat()).toContain("new-due");

      // And over later runs every row is sent again in turn, none left behind.
      await purgeExpiredContent(later(HOUR));
      expect(new Set(langfuse.deletes().flat()).size).toBe(2001);
    } finally {
      await langfuse.close();
    }
  });

  it("keeps capture off until a run has succeeded, and stops it when runs stop succeeding", async () => {
    const langfuse = await fakeLangfuse();
    try {
      configure(langfuse.baseUrl);
      expect(capturesContentFor(OPERATOR, "request_input", NOW)).toBe(false);
      expect(contentPurgeState(NOW)).toBe("stale");

      await purgeExpiredContent(NOW);
      expect(capturesContentFor(OPERATOR, "request_input", NOW)).toBe(true);
      expect(contentPurgeState(NOW)).toBe("ok");
      // Deletion runs hourly. Three hours without a successful one and the
      // text could outlive its period unnoticed, so capture stops.
      expect(capturesContentFor(OPERATOR, "request_input", later(2 * HOUR))).toBe(true);
      expect(capturesContentFor(OPERATOR, "request_input", later(3 * HOUR + 1))).toBe(false);
      expect(contentPurgeState(later(3 * HOUR + 1))).toBe("stale");
    } finally {
      await langfuse.close();
    }
  });

  it("captures nothing without a ledger to record the trace in", async () => {
    const langfuse = await fakeLangfuse();
    try {
      configure(langfuse.baseUrl);
      await purgeExpiredContent(NOW);
      setContentLedger(undefined);
      expect(capturesContentFor(OPERATOR, "request_input", NOW)).toBe(false);
    } finally {
      await langfuse.close();
    }
  });

  it("with capture on and nothing due, still proves the key may delete, so capture never starts on a key that cannot", async () => {
    // Found on the production key: it may list but not delete (403
    // traces:delete). With nothing due, a run that sent no deletion would have
    // let capture start, and the first text would have been undeletable.
    const langfuse = await fakeLangfuse();
    try {
      configure(langfuse.baseUrl);
      expect(await purgeExpiredContent(NOW)).toEqual({ ok: true, deleted: 0 });
      const [probe] = langfuse.deletes();
      expect(probe).toHaveLength(1);
      expect(probe[0]).toMatch(/^[0-9a-f]{32}$/);
    } finally {
      await langfuse.close();
    }
  });

  it("with capture off and nothing due, sends no deletion at all", async () => {
    const langfuse = await fakeLangfuse();
    try {
      configure(langfuse.baseUrl, { LANGFUSE_CAPTURE_CONTENT: "" });
      expect(await purgeExpiredContent(NOW)).toEqual({ ok: true, deleted: 0 });
      expect(langfuse.deletes()).toEqual([]);
    } finally {
      await langfuse.close();
    }
  });

  it.each([
    ["a key without delete rights, nothing due", (req: Request) => (req.method === "DELETE" ? { status: 403, body: { message: "Access denied. The traces:delete permission is required" } } : undefined)],
    ["a key without delete rights", (req: Request) => (req.method === "DELETE" ? { status: 403, body: { message: "forbidden" } } : req.path.includes("observations") ? { body: { data: [{ id: "o1", traceId: "t1", startTime: "2026-12-13T11:00:00.000Z" }], meta: {} } } : undefined)],
    ["an unreadable list", (req: Request) => (req.path.includes("observations") ? { body: { unexpected: true } } : undefined)],
    ["a rate-limited list", (req: Request) => (req.path.includes("observations") ? { status: 429, body: { message: "rate limited" } } : undefined)],
  ])("reports a failed run (%s) and leaves capture off", async (_case, reply) => {
    const langfuse = await fakeLangfuse(reply);
    try {
      configure(langfuse.baseUrl);
      const result = await purgeExpiredContent(NOW);

      expect(result.ok).toBe(false);
      expect(capturesContentFor(OPERATOR, "request_input", NOW)).toBe(false);
      expect(report.reportError).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ operation: "langfuse.content_purge" }));
    } finally {
      await langfuse.close();
    }
  });

  it("splits a large backlog into batches of 1000 and sends at most two deletions a run (hourly, inside Hobby's 50 a day)", async () => {
    const langfuse = await fakeLangfuse();
    const ledger = memoryLedger(Array.from({ length: 2500 }, (_, i) => ({ traceId: `t${i}`, createdAt: ago(7 * DAY + 10 * MINUTE + i), deleteSentAt: null })));
    try {
      configure(langfuse.baseUrl, {}, ledger);
      const result = await purgeExpiredContent(NOW);

      const batches = langfuse.deletes();
      expect(batches.map((b) => b.length)).toEqual([1000, 1000]);
      // Not all of it went: the run is not a success, and capture stays off
      // until a run has sent everything due.
      expect(result).toEqual({ ok: false, deleted: 2000 });
      expect(ledger.rows.filter((r) => r.deleteSentAt === null)).toHaveLength(500);
      expect(capturesContentFor(OPERATOR, "request_input", NOW)).toBe(false);
    } finally {
      await langfuse.close();
    }
  });

  it("does nothing when Langfuse is off", async () => {
    process.env = { ...originalEnv, LANGFUSE_PUBLIC_KEY: "", LANGFUSE_SECRET_KEY: "" };
    initLangfuse();
    expect(await purgeExpiredContent(NOW)).toEqual({ ok: true, deleted: 0, skipped: true });
    expect(contentPurgeState(NOW)).toBe("off");
  });

  it.each([undefined, "", "1", "3", "14", "30", "0", "7d"])("keeps captured text seven days whatever LANGFUSE_CONTENT_RETENTION_DAYS says (%p)", (value) => {
    // The privacy page promises seven days; no setting may lengthen or shorten it.
    process.env = { ...originalEnv, LANGFUSE_CONTENT_RETENTION_DAYS: value };
    if (value === undefined) delete process.env.LANGFUSE_CONTENT_RETENTION_DAYS;
    expect(contentRetentionDays()).toBe(7);
  });
});
