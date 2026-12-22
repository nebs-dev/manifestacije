import { createServer, type IncomingMessage, type Server } from "node:http";
import { gunzipSync } from "node:zlib";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace-base";
import { startActiveObservation } from "@langfuse/tracing";
import { context, propagation, trace } from "@opentelemetry/api";
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";
import { Logger } from "@nestjs/common";
import Anthropic from "@anthropic-ai/sdk";
import { AdminService } from "../src/admin/admin.service";
import { AiEventParserService } from "../src/ai-parser/ai-event-parser.service";
import { contentCaptureUserIds, flushLangfuse, initLangfuse, resetLangfuseForTests, setContentLedger, type ContentLedger } from "../src/observability/langfuse";
import { compareExtraction, sendExtractionFeedback } from "../src/observability/extraction-feedback";
import { CONTENT_OBSERVATION_NAME, purgeExpiredContent } from "../src/observability/langfuse-content-retention";
import { currentLangfuseTraceId, runWithRequestContext } from "../src/observability/request-context";

jest.mock("@anthropic-ai/sdk", () => ({ __esModule: true, default: jest.fn() }));

/**
 * Seam: the real Langfuse SDK, the model call mocked. Scores and dataset
 * items go over HTTP to a local stand-in for Langfuse Cloud. Spans are
 * captured in memory after Langfuse's processor (and its mask) ran, because
 * Jest cannot load the OTLP exporter's dynamic `import("http")`; those
 * attributes are what the exporter serialises and sends.
 */
type Received = { path: string; body: string };

async function fakeLangfuse(): Promise<{ baseUrl: string; received: Received[]; close(): Promise<void> }> {
  const received: Received[] = [];
  const read = (req: IncomingMessage) => new Promise<Buffer>((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
  });
  const server: Server = createServer(async (req, res) => {
    let raw = await read(req);
    if (req.headers["content-encoding"] === "gzip") raw = gunzipSync(raw);
    received.push({ path: req.url ?? "", body: raw.toString("utf8") });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(req.url?.includes("ingestion") ? JSON.stringify({ successes: [], errors: [] })
      : req.url?.startsWith("/api/public/v2/observations") ? JSON.stringify({ data: [], meta: {} })
      : "{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  // Flushed before it stops listening: a request sent to a closed port fails,
  // and the SDK keeps a failed request's timeout timer (up to 60 s) running.
  const close = async () => { await flushLangfuse(); await new Promise<void>((resolve) => server.close(() => resolve())); };
  return { baseUrl: `http://127.0.0.1:${port}`, received, close };
}

const SCREENSHOT_BASE64 = Buffer.from("PNG-bytes-of-a-private-poster ".repeat(40)).toString("base64");
const REPLY = JSON.stringify({ candidates: [{
  title: "Queen & ABBA Pod Svijećama", description: "Koncert uz svijeće.", startsAt: "2026-12-20T19:00:00",
  venueName: "Kino Urania", city: "Osijek", category: "glazba", confidence: 0.9, missingFields: [], warnings: [],
}] });

describe("AI extraction traces sent to Langfuse", () => {
  const originalEnv = process.env;
  let create: jest.Mock;

  beforeEach(() => {
    create = jest.fn().mockResolvedValue({
      content: [{ type: "text", text: REPLY }],
      stop_reason: "end_turn",
      usage: { input_tokens: 1200, output_tokens: 300, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
    });
    (Anthropic as unknown as jest.Mock).mockImplementation(() => ({ messages: { create } }));
    jest.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
  });
  afterEach(async () => { process.env = originalEnv; await resetLangfuseForTests(); jest.restoreAllMocks(); });

  let spans: InMemorySpanExporter;
  /** Content traces recorded before any text is sent, as the API's database ledger does. */
  let recordedTraces: string[];
  const ledger = (record: ContentLedger["record"] = async (traceId) => { recordedTraces.push(traceId); }): ContentLedger => ({
    record,
    due: async () => [],
    markSent: async () => undefined,
    forget: async () => undefined,
  });
  const exported = () => JSON.stringify(spans.getFinishedSpans().map((span) => ({ name: span.name, attributes: span.attributes })));
  const configure = (baseUrl: string, inMemory = true, extraEnv: Record<string, string> = {}) => {
    spans = new InMemorySpanExporter();
    process.env = {
      ...originalEnv,
      ANTHROPIC_API_KEY: "sk-ant-api03-never-in-telemetry",
      LANGFUSE_PUBLIC_KEY: "pk-lf-test-public",
      LANGFUSE_SECRET_KEY: "sk-lf-test-secret",
      LANGFUSE_BASE_URL: baseUrl,
      LANGFUSE_CAPTURE_CONTENT: "",
      ...extraEnv,
    };
    expect(initLangfuse(inMemory ? spans : undefined)).toBe(true);
    recordedTraces = [];
    setContentLedger(ledger());
  };

  const SOURCE = "Koncert 20.12. u 19h, Kino Urania.\nKontakt osoba: Andrijana Horvat, urednica@example.com, 091 234 5678";
  const extract = () => new AiEventParserService().parseBatchWithLlm({
    rawText: SOURCE,
    sourceUrl: "https://example.org/program/andrijana-horvat?token=abc123secret",
    screenshots: [{ base64: SCREENSHOT_BASE64, mediaType: "image/png" }],
    telemetry: { operation: "organizer.submission", ids: { event_source_id: 77 }, contentOrigin: "request_input" },
  });
  /**
   * An approved operator's organizer account (user 32), on
   * LANGFUSE_CAPTURE_CONTENT_USER_IDS, as the auth guard records it: the one
   * case that can be captured, an organizer submission she typed herself.
   */
  const OPERATOR = { userId: 32, role: "ORGANIZER" };
  const CAPTURE_FOR_OPERATOR = { LANGFUSE_CAPTURE_CONTENT: "true", LANGFUSE_CAPTURE_CONTENT_USER_IDS: "32" };
  const extractAs = (actor: { userId: number; role: string } | undefined, telemetry: Record<string, unknown> = { operation: "organizer.submission", contentOrigin: "request_input" }) =>
    runWithRequestContext("req-capture-test", () => new AiEventParserService().parseBatchWithLlm({ rawText: SOURCE, telemetry: telemetry as never }), actor ? { actor } : {});

  it("keeps only approved operator accounts from LANGFUSE_CAPTURE_CONTENT_USER_IDS", () => {
    // Configuration can narrow capture, never widen it: an ID outside the
    // approved operators (users 30, 32, 33) is dropped, as is anything malformed.
    process.env = { ...originalEnv, LANGFUSE_CAPTURE_CONTENT_USER_IDS: " 7,30, abc,32,-33,33,99,0 " };
    expect([...contentCaptureUserIds()].sort()).toEqual([30, 32, 33]);
    process.env = { ...originalEnv, LANGFUSE_CAPTURE_CONTENT_USER_IDS: "7,12" };
    expect(contentCaptureUserIds().size).toBe(0);
  });

  it("by default records structure, metrics and IDs, and no free text", async () => {
    const langfuse = await fakeLangfuse();
    try {
      configure(langfuse.baseUrl);
      const result = await extract();
      await flushLangfuse();

      // The candidate carries its trace, for the editor's later decision.
      expect(result.candidates[0]._ai).toEqual({ traceId: expect.any(String), observationId: expect.any(String), model: "claude-haiku-4-5", contentCaptured: false, candidateIndex: 0 });

      const traces = exported();
      for (const kept of ["event-extraction", "organizer.submission", "claude-haiku-4-5", "approxBytes", "1200", "event_source_id", "Osijek", "glazba", "textChars", "end_turn", "https://example.org"]) {
        expect({ kept, present: traces.includes(kept) }).toEqual({ kept, present: true });
      }
      expect(traces).toMatch(/extract-[0-9a-f]{10}\\"/);
      // Free text: the submitted source, the model's raw reply and the
      // candidate's own wording (title, venue, description) stay out.
      for (const free of ["Queen & ABBA", "Kino Urania", "Koncert uz svijeće", "Koncert 20.12.", "/program", "andrijana-horvat"]) {
        expect({ free, present: traces.includes(free) }).toEqual({ free, present: false });
      }
      const everything = traces + langfuse.received.map((r) => r.body).join("\n");
      for (const leaked of [SCREENSHOT_BASE64.slice(0, 40), "Andrijana Horvat", "urednica@example.com", "091 234 5678", "abc123secret", "sk-ant-api03", "sk-lf-test-secret"]) {
        expect(everything).not.toContain(leaked);
      }
    } finally {
      await langfuse.close();
    }
  });

  it("records redacted text, in a trace of its own, when LANGFUSE_CAPTURE_CONTENT=true and an approved operator on the capture list submits her own text", async () => {
    // The text goes into a separate content trace, which the API deletes after
    // the retention period. The model call's own trace stays structure only:
    // the editors' scores and the quality metrics live on it and outlast the text.
    const langfuse = await fakeLangfuse();
    try {
      configure(langfuse.baseUrl, true, CAPTURE_FOR_OPERATOR);
      expect((await purgeExpiredContent()).ok).toBe(true);
      const result = await runWithRequestContext("req-operator", () => extract(), { actor: OPERATOR });
      await flushLangfuse();

      const finished = spans.getFinishedSpans();
      const generation = finished.find((span) => span.name === "event-extraction")!;
      const content = finished.find((span) => span.name === CONTENT_OBSERVATION_NAME)!;
      expect(content.spanContext().traceId).not.toBe(generation.spanContext().traceId);
      expect(JSON.stringify(content.attributes)).toContain("Queen & ABBA Pod Svijećama");
      expect(JSON.stringify(content.attributes)).toContain("Kino Urania");
      expect(JSON.stringify(content.attributes)).toContain(generation.spanContext().traceId);
      const structural = JSON.stringify(generation.attributes);
      for (const free of ["Queen & ABBA", "Kino Urania", "Koncert 20.12."]) expect(structural).not.toContain(free);
      expect(structural).toContain(content.spanContext().traceId);
      expect(result.candidates[0]._ai).toMatchObject({ contentCaptured: true, contentTraceId: content.spanContext().traceId });
      expect(recordedTraces).toEqual([content.spanContext().traceId]);

      const traces = exported();

      const everything = traces + langfuse.received.map((r) => r.body).join("\n");
      for (const leaked of [SCREENSHOT_BASE64.slice(0, 40), "Andrijana Horvat", "urednica@example.com", "091 234 5678", "abc123secret", "sk-ant-api03", "sk-lf-test-secret"]) {
        expect(everything).not.toContain(leaked);
      }
    } finally {
      await langfuse.close();
    }
  });

  it("records whether the model quoted its date, and when the evidence check threw the model's date out", async () => {
    // The quotes are read off the model's own reply: the normalised candidate
    // no longer carries them, and production traces said "no quote" for every
    // candidate. A start the model gave and the check rejected is the signal
    // that exposed misread Croatian dates; it was not recorded at all.
    const langfuse = await fakeLangfuse();
    try {
      configure(langfuse.baseUrl);
      create.mockResolvedValue({ content: [{ type: "text", text: JSON.stringify({ candidates: [
        { title: "Koncert", startsAt: "2026-12-20T19:00:00", dateText: "20.12.", timeText: "u 19h", city: "Osijek", category: "glazba", confidence: 0.9, missingFields: [], warnings: [] },
        { title: "Predstava", startsAt: "2026-12-21T19:00:00", dateText: "", timeText: "", city: "Osijek", category: "predstava", confidence: 0.9, missingFields: [], warnings: [] },
      ] }) }], usage: { input_tokens: 1200, output_tokens: 300 }, stop_reason: "end_turn" });
      await new AiEventParserService().parseBatchWithLlm({ rawText: "Koncert 20.12. u 19h, Osijek. Predstava, Osijek.", telemetry: { operation: "organizer.submission", contentOrigin: "request_input" } });
      await flushLangfuse();

      const attributes = spans.getFinishedSpans()[0].attributes;
      const output = JSON.parse(String(attributes["langfuse.observation.output"]));
      expect(output.candidates[0]).toMatchObject({ hasDateQuote: true, hasTimeQuote: true, startRejected: false });
      expect(output.candidates[1]).toMatchObject({ hasDateQuote: false, startRejected: true, startsAt: "" });
      expect(JSON.parse(String(attributes["langfuse.observation.metadata.validation"]))).toMatchObject({ startsRejected: 1 });
    } finally {
      await langfuse.close();
    }
  });

  it("sends nothing after a test resets the client, even with scores still queued", async () => {
    // A queued score is flushed by a 1-second timer. Dropped without a
    // shutdown, the client flushed during whichever spec ran next: it logged
    // "Cannot log after tests are done", held Jest open (exit 1) and, in a
    // full run, spent the fetch mock of the email specs, failing 32 of them.
    const langfuse = await fakeLangfuse();
    try {
      // A 50 ms flush interval instead of the 1-second default, to keep the wait short.
      configure(langfuse.baseUrl, true, { LANGFUSE_FLUSH_INTERVAL: "0.05" });
      const ai = { title: "Koncert", startsAt: "2027-01-05T20:00:00+01:00", city: "Osijek" };
      const feedback = compareExtraction({ ai, final: { ...ai, startsAt: "2026-12-05T20:00:00+01:00" }, decision: "approved_auto", sourceText: "Koncert 5. prosinca, Osijek" });
      sendExtractionFeedback({ feedback, ai: { traceId: "9".repeat(32) }, ids: { eventSourceId: 80, candidateIndex: 0 } });
      await resetLangfuseForTests();
    } finally {
      await langfuse.close();
    }
    const later = jest.fn(async () => new Response("{}"));
    const realFetch = global.fetch;
    global.fetch = later as unknown as typeof fetch;
    try {
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(later).not.toHaveBeenCalled();
    } finally {
      global.fetch = realFetch;
    }
  });

  it("keeps the content trace apart even when the model call runs inside a request's trace", async () => {
    // In production a request is already traced when the extractor runs. Had
    // the content observation joined that trace, deleting it after the
    // retention period would delete the model call's trace and its scores too.
    const langfuse = await fakeLangfuse();
    // A global context manager, as Sentry registers in production; Jest has none.
    new NodeTracerProvider().register();
    try {
      configure(langfuse.baseUrl, true, CAPTURE_FOR_OPERATOR);
      expect((await purgeExpiredContent()).ok).toBe(true);
      const outerTraceId = await startActiveObservation("request", async (outer) => {
        await extractAs(OPERATOR);
        return outer.traceId;
      });
      await flushLangfuse();

      const finished = spans.getFinishedSpans();
      const generation = finished.find((span) => span.name === "event-extraction")!;
      const content = finished.find((span) => span.name === CONTENT_OBSERVATION_NAME)!;
      expect(generation.spanContext().traceId).toBe(outerTraceId);
      expect(content.spanContext().traceId).not.toBe(outerTraceId);
      expect(content.parentSpanContext).toBeUndefined();
    } finally {
      context.disable();
      trace.disable();
      propagation.disable();
      await langfuse.close();
    }
  });

  it("puts no text on the content trace when the ledger could not record it", async () => {
    // A trace the ledger does not know could not be found to delete later.
    const langfuse = await fakeLangfuse();
    try {
      configure(langfuse.baseUrl, true, CAPTURE_FOR_OPERATOR);
      expect((await purgeExpiredContent()).ok).toBe(true);
      setContentLedger(ledger(async () => { throw new Error("database unavailable"); }));
      const result = await extractAs(OPERATOR);
      await flushLangfuse();

      expect(exported()).not.toContain("Queen & ABBA");
      expect(exported()).not.toContain("Koncert 20.12.");
      // Nor may a correction point at it as where the source text is.
      expect(result.candidates[0]._ai).toMatchObject({ contentCaptured: false });
      expect(result.candidates[0]._ai).not.toHaveProperty("contentTraceId");
    } finally {
      await langfuse.close();
    }
  });

  it("with content capture on, records no text until a deletion run has succeeded", async () => {
    // Fail closed: text is only sent while the API is able to delete it again.
    const langfuse = await fakeLangfuse();
    try {
      configure(langfuse.baseUrl, true, CAPTURE_FOR_OPERATOR);
      const result = await extractAs(OPERATOR);
      await flushLangfuse();

      expect(exported()).not.toContain("Queen & ABBA");
      expect(spans.getFinishedSpans().map((span) => span.name)).not.toContain(CONTENT_OBSERVATION_NAME);
      expect(result.candidates[0]._ai).toMatchObject({ contentCaptured: false });
    } finally {
      await langfuse.close();
    }
  });

  it("with content capture on, still records no text from the submission of an organizer who is not on the list", async () => {
    // Capture is for the named operators' own parsing. Any other organizer is
    // an outside user: their submission stays structure only, and its
    // candidates carry that, so feedback later cannot copy the text.
    const langfuse = await fakeLangfuse();
    try {
      configure(langfuse.baseUrl, true, { ...CAPTURE_FOR_OPERATOR, LANGFUSE_CAPTURE_CONTENT_USER_IDS: "30,32" });
      expect((await purgeExpiredContent()).ok).toBe(true);
      const organizer = await extractAs({ userId: 12, role: "ORGANIZER" }, { operation: "organizer.submission", ids: { event_source_id: 78 }, contentOrigin: "request_input" });
      await flushLangfuse();
      const organizerSpans = JSON.stringify(spans.getFinishedSpans().map((span) => ({ name: span.name, attributes: span.attributes })));
      const operator = await extractAs(OPERATOR);
      await flushLangfuse();

      expect(organizerSpans).toContain("organizer.submission");
      expect(organizerSpans).not.toContain("Queen & ABBA");
      expect(organizerSpans).not.toContain("Koncert 20.12.");
      expect(organizerSpans).not.toContain(CONTENT_OBSERVATION_NAME);
      expect(organizerSpans).toContain("textChars");
      expect(exported()).toContain("Queen & ABBA");
      expect(organizer.candidates[0]._ai).toMatchObject({ contentCaptured: false });
      expect(operator.candidates[0]._ai).toMatchObject({ contentCaptured: true });
    } finally {
      await langfuse.close();
    }
  });

  it("with content capture on, records the text of an operator who works through an organizer account and is on the list by user ID", async () => {
    // One operator has no admin account and parses through her organizer
    // accounts. Listing those user IDs captures her own submissions, without
    // giving her an admin role.
    const langfuse = await fakeLangfuse();
    try {
      configure(langfuse.baseUrl, true, { ...CAPTURE_FOR_OPERATOR, LANGFUSE_CAPTURE_CONTENT_USER_IDS: "30,32" });
      expect((await purgeExpiredContent()).ok).toBe(true);
      const result = await extractAs({ userId: 32, role: "ORGANIZER" }, { operation: "organizer.submission", ids: { event_source_id: 79 }, contentOrigin: "request_input" });
      await flushLangfuse();

      expect(exported()).toContain("Queen & ABBA");
      expect(exported()).toContain(CONTENT_OBSERVATION_NAME);
      expect(result.candidates[0]._ai).toMatchObject({ contentCaptured: true });
      expect(recordedTraces).toHaveLength(1);
    } finally {
      await langfuse.close();
    }
  });

  it.each([
    ["an admin who is not on the list", { userId: 8, role: "ADMIN" }, undefined],
    ["an admin on the configured list who is not an approved operator", { userId: 7, role: "ADMIN" }, undefined],
    ["the operator re-parsing a stored source (anyone's submission or a discovery row)", { userId: 30, role: "ADMIN" }, { operation: "admin.source_reparse", contentOrigin: "stored_source" }],
    ["the operator supplementing an existing event, whose stored details may be an organizer's", { userId: 30, role: "ADMIN" }, { operation: "admin.event_supplement", contentOrigin: "stored_source" }],
    ["the operator pressing Run now on a monitored source (automated ingestion)", { userId: 30, role: "ADMIN" }, { operation: "monitored_source.enrich", contentOrigin: "automated" }],
    ["the operator on a call that does not say where its text came from", { userId: 30, role: "ADMIN" }, { operation: "admin.manual_source" }],
    ["the operator's admin account parsing a page from a URL", { userId: 30, role: "ADMIN" }, { operation: "admin.parse_url", contentOrigin: "third_party" }],
    ["an admin who is not an approved operator submitting a manual source", { userId: 8, role: "ADMIN" }, { operation: "admin.manual_source", contentOrigin: "request_input" }],
    ["an organizer who is not an approved operator submitting her own text", { userId: 12, role: "ORGANIZER" }, { operation: "organizer.submission", contentOrigin: "request_input" }],
    ["the operator's organizer account submitting a URL", { userId: 32, role: "ORGANIZER" }, { operation: "organizer.submission", contentOrigin: "third_party" }],
    ["a listed user with a role that is neither admin nor organizer", { userId: 32, role: "VIEWER" }, { operation: "organizer.submission", contentOrigin: "request_input" }],
    ["a scheduled monitored-source run, with no user behind it", undefined, { operation: "monitored_source.enrich", contentOrigin: "automated" }],
  ])("with content capture on, records no text for %s", async (_who, actor, telemetry) => {
    // Who may be captured is decided by the signed-in user's ID and role and
    // by where the text came from, not by what the operation is called.
    const langfuse = await fakeLangfuse();
    try {
      // An organizer account is on the list too: listing one never opens
      // capture to anyone else's parsing of organizer text. User 7 is listed
      // but not an approved operator, so only the code's list can keep it out.
      configure(langfuse.baseUrl, true, { ...CAPTURE_FOR_OPERATOR, LANGFUSE_CAPTURE_CONTENT_USER_IDS: "7,30,32" });
      // Deletion is working, so only who is parsing can keep the text out.
      expect((await purgeExpiredContent()).ok).toBe(true);
      const result = await extractAs(actor, telemetry);
      await flushLangfuse();

      const traces = exported();
      expect(traces).not.toContain("Queen & ABBA");
      expect(traces).not.toContain("Koncert 20.12.");
      expect(traces).not.toContain(CONTENT_OBSERVATION_NAME);
      expect(result.candidates[0]._ai).toMatchObject({ contentCaptured: false });
    } finally {
      await langfuse.close();
    }
  });

  describe("the two approved operators' own parsing workflows", () => {
    // Andrijana works through admin account 30: a manual source (pasted text,
    // a poster or screenshots; the bulk poster upload sends each poster
    // through the same endpoint). Vanesa works through organizer accounts 32
    // and 33: an organizer submission without a URL. Both are text the
    // signed-in operator submitted in that request, whatever her role.
    const ALL_OPERATORS = { LANGFUSE_CAPTURE_CONTENT: "true", LANGFUSE_CAPTURE_CONTENT_USER_IDS: "30,32,33" };
    const manualSourceAs = async (actor: { userId: number; role: string }) => {
      const created = { id: 501 };
      const prisma = { eventSource: { create: jest.fn().mockResolvedValue(created) } };
      const service = new AdminService(prisma as never, {} as never, new AiEventParserService() as never, {} as never, { revalidate: jest.fn() } as never, {} as never, { uploadEventImageFromUrl: async () => null } as never);
      await runWithRequestContext("req-manual-source", () => service.createManualEmail({ rawText: SOURCE, screenshots: [{ base64: SCREENSHOT_BASE64, mediaType: "image/png" }], useLlm: true }), { actor });
      return prisma.eventSource.create.mock.calls[0][0].data.parsedJson as { candidates: { _ai?: Record<string, unknown> }[] };
    };

    it("captures Andrijana's manual source from admin account 30, through the real admin service", async () => {
      const langfuse = await fakeLangfuse();
      try {
        configure(langfuse.baseUrl, true, ALL_OPERATORS);
        expect((await purgeExpiredContent()).ok).toBe(true);
        const parsed = await manualSourceAs({ userId: 30, role: "ADMIN" });
        await flushLangfuse();

        const finished = spans.getFinishedSpans();
        const generation = finished.find((span) => span.name === "event-extraction")!;
        const content = finished.find((span) => span.name === CONTENT_OBSERVATION_NAME)!;
        expect(JSON.stringify(generation.attributes)).toContain("admin.manual_source");
        expect(JSON.stringify(content.attributes)).toContain("Queen & ABBA Pod Svijećama");
        // The stored candidate points at its own parse: corrections score that
        // model call, and the content trace is where its text can be read.
        expect(parsed.candidates[0]._ai).toMatchObject({ traceId: generation.spanContext().traceId, observationId: generation.spanContext().spanId, contentCaptured: true, contentTraceId: content.spanContext().traceId });
        expect(recordedTraces).toEqual([content.spanContext().traceId]);
        // Redaction still applies to captured text.
        const everything = exported() + langfuse.received.map((r) => r.body).join("\n");
        for (const leaked of [SCREENSHOT_BASE64.slice(0, 40), "urednica@example.com", "091 234 5678"]) expect(everything).not.toContain(leaked);
      } finally {
        await langfuse.close();
      }
    });

    it("does not capture the same manual source from an admin who is not an approved operator, even when listed in configuration", async () => {
      const langfuse = await fakeLangfuse();
      try {
        configure(langfuse.baseUrl, true, { ...ALL_OPERATORS, LANGFUSE_CAPTURE_CONTENT_USER_IDS: "8,30,32,33" });
        expect((await purgeExpiredContent()).ok).toBe(true);
        const parsed = await manualSourceAs({ userId: 8, role: "ADMIN" });
        await flushLangfuse();

        expect(exported()).not.toContain("Queen & ABBA");
        expect(exported()).not.toContain(CONTENT_OBSERVATION_NAME);
        expect(parsed.candidates[0]._ai).toMatchObject({ contentCaptured: false });
      } finally {
        await langfuse.close();
      }
    });

    it("does not capture an organizer who is listed in configuration but is not an approved operator", async () => {
      const langfuse = await fakeLangfuse();
      try {
        configure(langfuse.baseUrl, true, { ...ALL_OPERATORS, LANGFUSE_CAPTURE_CONTENT_USER_IDS: "12,30,32,33" });
        expect((await purgeExpiredContent()).ok).toBe(true);
        const result = await extractAs({ userId: 12, role: "ORGANIZER" }, { operation: "organizer.submission", ids: { event_source_id: 92 }, contentOrigin: "request_input" });
        await flushLangfuse();

        expect(exported()).not.toContain("Queen & ABBA");
        expect(exported()).not.toContain(CONTENT_OBSERVATION_NAME);
        expect(result.candidates[0]._ai).toMatchObject({ contentCaptured: false });
      } finally {
        await langfuse.close();
      }
    });

    it("fails closed for Andrijana's manual source when no deletion run has succeeded", async () => {
      const langfuse = await fakeLangfuse();
      try {
        configure(langfuse.baseUrl, true, ALL_OPERATORS);
        // No purgeExpiredContent(): deletion is not known to work.
        const parsed = await manualSourceAs({ userId: 30, role: "ADMIN" });
        await flushLangfuse();

        expect(exported()).not.toContain("Queen & ABBA");
        expect(spans.getFinishedSpans().map((span) => span.name)).not.toContain(CONTENT_OBSERVATION_NAME);
        expect(parsed.candidates[0]._ai).toMatchObject({ contentCaptured: false });
        expect(recordedTraces).toEqual([]);
      } finally {
        await langfuse.close();
      }
    });

    it("does not capture Andrijana's manual source when configuration leaves account 30 out", async () => {
      const langfuse = await fakeLangfuse();
      try {
        configure(langfuse.baseUrl, true, { ...ALL_OPERATORS, LANGFUSE_CAPTURE_CONTENT_USER_IDS: "32,33" });
        expect((await purgeExpiredContent()).ok).toBe(true);
        const parsed = await manualSourceAs({ userId: 30, role: "ADMIN" });
        await flushLangfuse();

        expect(exported()).not.toContain("Queen & ABBA");
        expect(parsed.candidates[0]._ai).toMatchObject({ contentCaptured: false });
      } finally {
        await langfuse.close();
      }
    });

    it.each([32, 33])("captures Vanesa's own submission from organizer account %i, and each parse keeps its own trace", async (userId) => {
      const langfuse = await fakeLangfuse();
      try {
        configure(langfuse.baseUrl, true, ALL_OPERATORS);
        expect((await purgeExpiredContent()).ok).toBe(true);
        const first = await extractAs({ userId, role: "ORGANIZER" }, { operation: "organizer.submission", ids: { event_source_id: 90 }, contentOrigin: "request_input" });
        const second = await extractAs({ userId, role: "ORGANIZER" }, { operation: "organizer.submission", ids: { event_source_id: 91 }, contentOrigin: "request_input" });
        await flushLangfuse();

        const generations = spans.getFinishedSpans().filter((span) => span.name === "event-extraction");
        expect(generations).toHaveLength(2);
        expect(first.candidates[0]._ai).toMatchObject({ contentCaptured: true, traceId: generations[0].spanContext().traceId });
        expect(second.candidates[0]._ai).toMatchObject({ contentCaptured: true, traceId: generations[1].spanContext().traceId });
        expect(first.candidates[0]._ai?.traceId).not.toBe(second.candidates[0]._ai?.traceId);
        expect(first.candidates[0]._ai?.contentTraceId).not.toBe(second.candidates[0]._ai?.contentTraceId);
        expect(recordedTraces).toHaveLength(2);
      } finally {
        await langfuse.close();
      }
    });

    it("scores an editor's correction of Andrijana's captured parse on that parse's trace, and points the example at its content trace", async () => {
      const langfuse = await fakeLangfuse();
      try {
        configure(langfuse.baseUrl, true, ALL_OPERATORS);
        expect((await purgeExpiredContent()).ok).toBe(true);
        const parsed = await manualSourceAs({ userId: 30, role: "ADMIN" });
        const ai = parsed.candidates[0]._ai as { traceId: string; observationId: string; contentCaptured: boolean; contentTraceId: string };
        // The model read the 21st; the source and the editor say the 20th: a
        // confirmed extraction error, so it is also filed as an example.
        const extracted = { title: "Queen & ABBA Pod Svijećama", startsAt: "2026-12-21T19:00:00+01:00", city: "Osijek" };
        const feedback = compareExtraction({ ai: extracted, final: { ...extracted, startsAt: "2026-12-20T19:00:00+01:00" }, decision: "approved_auto", sourceText: SOURCE });
        sendExtractionFeedback({ feedback, ai, ids: { eventSourceId: 501, candidateIndex: 0, eventId: 9 } });
        await new Promise((resolve) => setImmediate(resolve));
        await flushLangfuse();
        for (let i = 0; i < 20 && !langfuse.received.some((r) => r.path.includes("dataset-items")); i++) await new Promise((r) => setTimeout(r, 25));

        const scores = langfuse.received.filter((r) => r.path.includes("/scores")).map((r) => r.body).join("\n");
        expect(scores).toContain("editor_decision");
        expect(scores).toContain(ai.traceId);
        expect(scores).not.toContain(`"traceId":"${ai.contentTraceId}"`);
        const item = langfuse.received.find((r) => r.path.includes("dataset-items"));
        expect(item?.body).toContain(`${ai.traceId}-c0`);
        expect(item?.body).toContain(ai.contentTraceId);
        expect(item?.body).not.toContain("Queen & ABBA");
      } finally {
        await langfuse.close();
      }
    });
  });

  it("files no source text in a dataset example, even from a captured trace: it points at the content trace instead", async () => {
    // Deleting a trace does not delete dataset items, so text copied into one
    // would outlive the retention period.
    const langfuse = await fakeLangfuse();
    try {
      configure(langfuse.baseUrl, true, { LANGFUSE_CAPTURE_CONTENT: "true" });
      const ai = { title: "Božićni koncert Tamburaša", startsAt: "2027-01-05T20:00:00+01:00", city: "Osijek" };
      const feedback = compareExtraction({ ai, final: { ...ai, startsAt: "2026-12-05T20:00:00+01:00" }, decision: "approved_auto", sourceText: "Božićni koncert Tamburaša 5. prosinca, Osijek" });
      sendExtractionFeedback({ feedback, ai: { traceId: "c".repeat(32), observationId: "d".repeat(16), contentCaptured: false }, ids: { eventSourceId: 78, candidateIndex: 0 } });
      await new Promise((resolve) => setImmediate(resolve));
      for (let i = 0; i < 20 && !langfuse.received.some((r) => r.path.includes("dataset-items")); i++) await new Promise((r) => setTimeout(r, 25));

      const item = langfuse.received.find((r) => r.path.includes("dataset-items"));
      expect(item?.body).toContain("2026-12-05");
      expect(item?.body).not.toContain("Tamburaša");
      expect(item?.body).not.toContain("5. prosinca");

      // The same correction from an operator's captured trace: still no text,
      // and the content trace it can be read from while it exists.
      sendExtractionFeedback({ feedback, ai: { traceId: "e".repeat(32), observationId: "f".repeat(16), contentCaptured: true, contentTraceId: "1".repeat(32) }, ids: { eventSourceId: 79, candidateIndex: 0 } });
      for (let i = 0; i < 20 && langfuse.received.filter((r) => r.path.includes("dataset-items")).length < 2; i++) await new Promise((r) => setTimeout(r, 25));
      const captured = langfuse.received.filter((r) => r.path.includes("dataset-items")).find((r) => r.body.includes("e".repeat(32)));
      expect(captured?.body).toContain("2026-12-05");
      expect(captured?.body).toContain("1".repeat(32));
      expect(captured?.body).not.toContain("5. prosinca");
      expect(captured?.body).not.toContain("Tamburaša");
      expect(captured?.body).not.toContain("urednica@example.com");
    } finally {
      await langfuse.close();
    }
  });

  it("waits for a dataset example still being sent when flushed", async () => {
    // Dataset examples are sent fire and forget. A flush that returned before
    // them let a test close its stand-in server under a request still being
    // made: the request failed, and the SDK, which clears its 60-second
    // request timer only on a reply, kept Jest from exiting.
    const langfuse = await fakeLangfuse();
    try {
      configure(langfuse.baseUrl);
      const ai = { title: "Koncert", startsAt: "2027-01-05T20:00:00+01:00", city: "Osijek" };
      const feedback = compareExtraction({ ai, final: { ...ai, startsAt: "2026-12-05T20:00:00+01:00" }, decision: "approved_auto", sourceText: "Koncert 5. prosinca, Osijek" });
      sendExtractionFeedback({ feedback, ai: { traceId: "7".repeat(32) }, ids: { eventSourceId: 81, candidateIndex: 0 } });

      await flushLangfuse();

      expect(langfuse.received.some((r) => r.path.includes("dataset-items"))).toBe(true);
    } finally {
      await langfuse.close();
    }
  });

  it("scores the trace with the editor's decision and files a confirmed error as a dataset example", async () => {
    const langfuse = await fakeLangfuse();
    try {
      configure(langfuse.baseUrl);
      const ai = { title: "Božićni koncert Tamburaša", startsAt: "2027-01-05T20:00:00+01:00", city: "Osijek" };
      const feedback = compareExtraction({ ai, final: { ...ai, startsAt: "2026-12-05T20:00:00+01:00" }, decision: "approved_auto", sourceText: "Božićni koncert Tamburaša 5. prosinca, Osijek" });
      sendExtractionFeedback({ feedback, ai: { traceId: "a".repeat(32), observationId: "b".repeat(16) }, ids: { eventSourceId: 77, candidateIndex: 0, eventId: 9 } });
      await new Promise((resolve) => setImmediate(resolve));
      await flushLangfuse();
      // Dataset creation is chained on a promise; give it a turn to send.
      for (let i = 0; i < 20 && !langfuse.received.some((r) => r.path.includes("dataset-items")); i++) await new Promise((r) => setTimeout(r, 25));

      const scores = langfuse.received.filter((r) => r.path.includes("/scores")).map((r) => r.body).join("\n");
      expect(scores).toContain("editor_decision");
      expect(scores).toContain("approved_with_edits");
      expect(scores).toContain("field_year");
      expect(scores).toContain("a".repeat(32));

      const item = langfuse.received.find((r) => r.path.includes("dataset-items"));
      expect(item?.body).toContain("manifestacije-extraction-corrections");
      expect(item?.body).toContain(`${"a".repeat(32)}-c0`);
      expect(item?.body).toContain("2026-12-05");
      expect(item?.body).toContain("Osijek");
      expect(item?.body).toContain("eventSourceId");
      expect(item?.body).not.toContain("urednica@example.com");
      // Content capture is off by default: no source text and no title wording.
      expect(item?.body).not.toContain("Tamburaša");
    } finally {
      await langfuse.close();
    }
  });

  it("leaves the trace ID in the request context, so a Sentry report of the failure links to it", async () => {
    const langfuse = await fakeLangfuse();
    try {
      configure(langfuse.baseUrl);
      create.mockResolvedValue({ content: [{ type: "text", text: "Nažalost, ne mogu pročitati ovaj sadržaj." }], usage: { input_tokens: 900, output_tokens: 12 } });
      const linked = await runWithRequestContext("req-test-1", async () => {
        await expect(new AiEventParserService().parseBatchWithLlm({ rawText: "Koncert" })).rejects.toThrow();
        return currentLangfuseTraceId();
      });
      await flushLangfuse();

      const [span] = spans.getFinishedSpans();
      expect(linked).toBe(span.spanContext().traceId);
      expect(span.attributes["langfuse.observation.level"]).toBe("ERROR");
      expect(span.attributes["langfuse.observation.status_message"]).toBe("unreadable model JSON");
      // The unreadable reply is model text derived from the submission: its
      // length is kept, its wording only with content capture on.
      expect(exported()).not.toContain("ne mogu pročitati");
      expect(exported()).toContain("rawChars");
    } finally {
      await langfuse.close();
    }
  });

  it("records the editor's PostHog session on the trace, so the AI call links to the session replay", async () => {
    const langfuse = await fakeLangfuse();
    try {
      configure(langfuse.baseUrl);
      const session = "01931c4f-2b6e-7c3a-9f00-0123456789ab";
      await runWithRequestContext("req-test-2", () => extract(), { posthogSessionId: session });
      await flushLangfuse();
      const [span] = spans.getFinishedSpans();
      expect(JSON.stringify(span.attributes)).toContain(session);
      expect(exported()).toContain("posthogSessionId");
    } finally {
      await langfuse.close();
    }
  });

  it("marks a call that fell back from structured outputs", async () => {
    const langfuse = await fakeLangfuse();
    try {
      configure(langfuse.baseUrl);
      const { APIError } = jest.requireActual("@anthropic-ai/sdk");
      const rejected = APIError.generate(400, { type: "error", error: { type: "invalid_request_error", message: "output_config.format.schema: unsupported" } }, undefined, new Headers());
      create.mockRejectedValueOnce(rejected);
      await new AiEventParserService().parseBatchWithLlm({ rawText: "Koncert" });
      await flushLangfuse();
      const [span] = spans.getFinishedSpans();
      expect(span.attributes["langfuse.observation.level"]).toBe("WARNING");
      expect(span.attributes["langfuse.observation.status_message"]).toBe("output schema rejected; retried without structured outputs");
    } finally {
      await langfuse.close();
    }
  });

  it("extracts normally when Langfuse is unreachable", async () => {
    // The real OTLP exporter, pointed at a closed port.
    configure("http://127.0.0.1:9", false);
    const started = Date.now();
    const result = await new AiEventParserService().parseBatchWithLlm({ rawText: "Koncert 20.12. u 19h" });
    expect(result.candidates[0].title).toBe("Queen & ABBA Pod Svijećama");
    expect(Date.now() - started).toBeLessThan(2000);
    await expect(flushLangfuse()).resolves.toBeUndefined();
  });

  it("is off, and adds nothing to candidates, without keys", async () => {
    process.env = { ...originalEnv, ANTHROPIC_API_KEY: "x", LANGFUSE_PUBLIC_KEY: "", LANGFUSE_SECRET_KEY: "" };
    expect(initLangfuse()).toBe(false);
    const result = await new AiEventParserService().parseBatchWithLlm({ rawText: "Koncert 20.12. u 19h" });
    expect(result.candidates[0]._ai).toBeUndefined();
  });
});
