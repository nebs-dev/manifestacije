import { createServer, type IncomingMessage, type Server } from "node:http";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace-base";
import { capturesContentFor, initLangfuse, resetLangfuseForTests } from "../src/observability/langfuse";
import {
  CONTENT_OBSERVATION_NAME,
  contentPurgeState,
  contentRetentionDays,
  purgeExpiredContent,
} from "../src/observability/langfuse-content-retention";
import * as report from "../src/observability/report";

/**
 * Seam: the real Langfuse client, talking HTTP to a local stand-in for
 * Langfuse Cloud's public API. The Hobby plan has no retention setting, so the
 * API deletes captured text itself: the stand-in records what it was asked.
 */
type Request = { method: string; path: string; body: string };
type Reply = { status?: number; body: unknown };

async function fakeLangfuse(reply: (req: Request) => Reply | undefined = () => undefined) {
  const requests: Request[] = [];
  const read = (req: IncomingMessage) => new Promise<string>((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
  const server: Server = createServer(async (req, res) => {
    const request = { method: req.method ?? "", path: req.url ?? "", body: await read(req) };
    requests.push(request);
    const answer = reply(request) ?? (request.path.startsWith("/api/public/v2/observations") ? { body: { data: [], meta: {} } } : { body: {} });
    res.writeHead(answer.status ?? 200, { "content-type": "application/json" });
    res.end(JSON.stringify(answer.body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    lists: () => requests.filter((r) => r.path.startsWith("/api/public/v2/observations")).map((r) => new URL(r.path, "http://x").searchParams),
    deletes: () => requests.filter((r) => r.method === "DELETE" && r.path === "/api/public/traces").map((r) => JSON.parse(r.body).traceIds as string[]),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe("captured text in Langfuse is deleted after the retention period", () => {
  const originalEnv = process.env;
  const NOW = new Date("2026-12-20T12:00:00.000Z");
  const OPERATOR = { userId: 7, role: "ADMIN" };
  const HOUR = 60 * 60 * 1000;

  const configure = (baseUrl: string, extraEnv: Record<string, string> = {}) => {
    process.env = {
      ...originalEnv,
      LANGFUSE_PUBLIC_KEY: "pk-lf-test-public",
      LANGFUSE_SECRET_KEY: "sk-lf-test-secret",
      LANGFUSE_BASE_URL: baseUrl,
      LANGFUSE_CAPTURE_CONTENT: "true",
      LANGFUSE_CAPTURE_CONTENT_USER_IDS: "7",
      ...extraEnv,
    };
    expect(initLangfuse(new InMemorySpanExporter())).toBe(true);
  };

  beforeEach(() => { jest.spyOn(report, "reportError").mockImplementation(() => undefined); });
  afterEach(async () => { process.env = originalEnv; await resetLangfuseForTests(); jest.restoreAllMocks(); });

  it("deletes every content trace that started before the retention period, across pages, once each", async () => {
    const langfuse = await fakeLangfuse((req) => {
      if (!req.path.startsWith("/api/public/v2/observations")) return undefined;
      const cursor = new URL(req.path, "http://x").searchParams.get("cursor");
      return cursor
        ? { body: { data: [{ id: "o3", traceId: "t3" }], meta: {} } }
        : { body: { data: [{ id: "o1", traceId: "t1" }, { id: "o2", traceId: "t2" }, { id: "o2b", traceId: "t2" }], meta: { cursor: "page-2" } } };
    });
    try {
      configure(langfuse.baseUrl);
      const result = await purgeExpiredContent(NOW);

      expect(result).toEqual({ ok: true, deleted: 3 });
      const [first] = langfuse.lists();
      // Only the content observations, never the structural traces the
      // editors' scores and the quality metrics live on.
      expect(first.get("name")).toBe(CONTENT_OBSERVATION_NAME);
      expect(first.get("toStartTime")).toBe("2026-12-13T12:00:00.000Z");
      expect(first.get("fromStartTime")).toBe("2026-12-01T00:00:00.000Z");
      expect(langfuse.deletes()).toEqual([["t1", "t2", "t3"]]);
    } finally {
      await langfuse.close();
    }
  });

  it("keeps capture off until a deletion run has succeeded, and stops it when runs stop succeeding", async () => {
    const langfuse = await fakeLangfuse();
    try {
      configure(langfuse.baseUrl);
      expect(capturesContentFor(OPERATOR, false, NOW)).toBe(false);
      expect(contentPurgeState(NOW)).toBe("stale");

      await purgeExpiredContent(NOW);
      expect(capturesContentFor(OPERATOR, false, NOW)).toBe(true);
      expect(contentPurgeState(NOW)).toBe("ok");
      // Deletion runs hourly. Three hours without a successful one and the
      // text would outlive its period unnoticed, so capture stops.
      expect(capturesContentFor(OPERATOR, false, new Date(NOW.getTime() + 2 * HOUR))).toBe(true);
      expect(capturesContentFor(OPERATOR, false, new Date(NOW.getTime() + 3 * HOUR + 1))).toBe(false);
      expect(contentPurgeState(new Date(NOW.getTime() + 3 * HOUR + 1))).toBe("stale");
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
    ["a key without delete rights", (req: Request) => (req.method === "DELETE" ? { status: 403, body: { message: "forbidden" } } : req.path.includes("observations") ? { body: { data: [{ id: "o1", traceId: "t1" }], meta: {} } } : undefined)],
    ["an unreadable list", (req: Request) => (req.path.includes("observations") ? { body: { unexpected: true } } : undefined)],
    ["a rate-limited list", (req: Request) => (req.path.includes("observations") ? { status: 429, body: { message: "rate limited" } } : undefined)],
  ])("reports a failed run (%s) and leaves capture off", async (_case, reply) => {
    const langfuse = await fakeLangfuse(reply);
    try {
      configure(langfuse.baseUrl);
      const result = await purgeExpiredContent(NOW);

      expect(result.ok).toBe(false);
      expect(capturesContentFor(OPERATOR, false, NOW)).toBe(false);
      expect(report.reportError).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ operation: "langfuse.content_purge" }));
    } finally {
      await langfuse.close();
    }
  });

  it("splits a large backlog into batches of 1000 and sends at most two deletions a run (hourly, inside Hobby's 50 a day)", async () => {
    const page = (from: number) => Array.from({ length: 1000 }, (_, i) => ({ id: `o${from + i}`, traceId: `t${from + i}` }));
    const langfuse = await fakeLangfuse((req) => {
      if (!req.path.startsWith("/api/public/v2/observations")) return undefined;
      const n = Number(new URL(req.path, "http://x").searchParams.get("cursor") ?? 0);
      return { body: { data: page(n * 1000), meta: n < 6 ? { cursor: String(n + 1) } : {} } };
    });
    try {
      configure(langfuse.baseUrl);
      const result = await purgeExpiredContent(NOW);

      const batches = langfuse.deletes();
      expect(batches).toHaveLength(2);
      expect(batches.every((b) => b.length === 1000)).toBe(true);
      // Not all of it went: the run is not a success, and capture stays off
      // until a run clears what is due.
      expect(result).toEqual({ ok: false, deleted: 2000 });
      expect(capturesContentFor(OPERATOR, false, NOW)).toBe(false);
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

  it.each([
    [undefined, 7], ["", 7], ["3", 3], ["14", 14], ["0", 7], ["15", 7], ["2.5", 7], ["7d", 7],
  ])("reads LANGFUSE_CONTENT_RETENTION_DAYS=%p as %p days", (value, days) => {
    process.env = { ...originalEnv, LANGFUSE_CONTENT_RETENTION_DAYS: value };
    if (value === undefined) delete process.env.LANGFUSE_CONTENT_RETENTION_DAYS;
    expect(contentRetentionDays()).toBe(days);
  });
});
