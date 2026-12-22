import { LangfuseClient } from "@langfuse/client";
import { LangfuseSpanProcessor } from "@langfuse/otel";
import { setLangfuseTracerProvider } from "@langfuse/tracing";
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";
import type { SpanExporter } from "@opentelemetry/sdk-trace-base";
import { redactDeep } from "./redact";

/**
 * Langfuse (Cloud, EU region by default) for AI extraction traces and editor
 * feedback. Off unless both keys are set; the secret key exists only here, on
 * the API, never in the web app.
 *
 * Uses its own tracer provider, not the global one, so it neither depends on
 * nor disturbs Sentry. Export is batched in the background: a slow,
 * unreachable or over-quota Langfuse costs a dropped trace, never a request.
 */

export const LANGFUSE_EU_BASE_URL = "https://cloud.langfuse.com";
/** Long enough for a model reply; anything longer is cut by redaction. */
const MAX_TRACE_STRING = 20_000;

let processor: LangfuseSpanProcessor | undefined;
let client: LangfuseClient | undefined;
/**
 * Keys were set but tracing could not start (one key missing, or the
 * processor refused the configuration): a configuration error, not "off".
 */
let misconfigured = false;

/**
 * @param testExporter for tests only: Jest cannot run the OTLP exporter's
 * dynamic `import("http")`, so a spec captures the spans in memory instead.
 */
export function initLangfuse(testExporter?: SpanExporter): boolean {
  const publicKey = process.env.LANGFUSE_PUBLIC_KEY?.trim();
  const secretKey = process.env.LANGFUSE_SECRET_KEY?.trim();
  misconfigured = Boolean(publicKey) !== Boolean(secretKey);
  if (misconfigured) {
    // Names only, never a value. Without this a typo in one variable looks
    // exactly like tracing that was never meant to be on.
    console.warn(`[langfuse] ${publicKey ? "LANGFUSE_SECRET_KEY" : "LANGFUSE_PUBLIC_KEY"} is missing; both keys are needed, so AI tracing is off.`);
  }
  if (!publicKey || !secretKey) return false;
  const baseUrl = process.env.LANGFUSE_BASE_URL?.trim() || LANGFUSE_EU_BASE_URL;
  const environment = process.env.LANGFUSE_TRACING_ENVIRONMENT || process.env.RAILWAY_ENVIRONMENT_NAME || process.env.NODE_ENV || "development";
  try {
    processor = new LangfuseSpanProcessor({
      publicKey,
      secretKey,
      baseUrl,
      environment,
      release: process.env.RAILWAY_GIT_COMMIT_SHA || undefined,
      // Screenshots never leave as media; inputs carry only their size.
      mediaUploadEnabled: false,
      flushInterval: 5,
      timeout: 5,
      // Second line of defence; callers already send sanitised values.
      mask: ({ data }) => redactDeep(data, 0, new WeakSet(), MAX_TRACE_STRING),
      ...(testExporter ? { exporter: testExporter } : {}),
    });
    setLangfuseTracerProvider(new NodeTracerProvider({ spanProcessors: [processor] }));
    client = new LangfuseClient({ publicKey, secretKey, baseUrl });
    return true;
  } catch {
    // No error text: it could echo the configuration back.
    console.warn("[langfuse] tracing did not start: the keys or LANGFUSE_BASE_URL were refused, so AI tracing is off.");
    misconfigured = true;
    processor = undefined;
    client = undefined;
    return false;
  }
}

export function langfuseEnabled(): boolean {
  return langfuseState() === "on";
}

/**
 * For the health endpoint. "on" means the exporter started, not that any
 * trace reached Langfuse: wrong keys only show up as failed exports.
 */
export function langfuseState(): "on" | "off" | "misconfigured" {
  if (processor) return "on";
  return misconfigured ? "misconfigured" : "off";
}

/**
 * Whether traces and dataset items may carry free text: the submitted source,
 * the model's raw reply, and a candidate's title, venue, address, quotes and
 * warnings. Off unless LANGFUSE_CAPTURE_CONTENT is exactly "true": the
 * redaction removes keys, e-mails, phone numbers and contact lines, but not a
 * name in running text. With it off, Langfuse still gets every structured
 * value (dates, times, city, category, occurrences), counts, lengths, tokens,
 * cost, verdicts and internal IDs.
 */
export function langfuseCapturesContent(): boolean {
  return process.env.LANGFUSE_CAPTURE_CONTENT === "true";
}

/**
 * The only accounts whose own parsing may ever be captured: the two editorial
 * operators the privacy page describes (/pravila-privatnosti, section 2.e,
 * which does not name them). User 30 is the editor with
 * an admin account; 32 and 33 are the organizer accounts the other operator
 * works through. Checked against production, read-only, on 2026-12-22.
 * Adding anyone is a code change that must update the privacy page with it;
 * configuration alone can never widen this list.
 */
export const APPROVED_CONTENT_CAPTURE_USER_IDS: ReadonlySet<number> = new Set([30, 32, 33]);

/**
 * The operators whose own parsing may be captured: LANGFUSE_CAPTURE_CONTENT_USER_IDS,
 * a comma-separated list of user IDs, kept only where it names an approved
 * account. Anything that is not a positive whole number is ignored, so a typo
 * narrows the list rather than widening it.
 */
export function contentCaptureUserIds(): ReadonlySet<number> {
  const ids = (process.env.LANGFUSE_CAPTURE_CONTENT_USER_IDS ?? "").split(",").map((id) => id.trim());
  return new Set(ids.filter((id) => /^[1-9]\d*$/.test(id)).map(Number).filter((id) => APPROVED_CONTENT_CAPTURE_USER_IDS.has(id)));
}

/**
 * Where the text of a model call came from. Every call site states it:
 * - "request_input": text and images the signed-in user explicitly
 *   submitted for parsing in this request, with no page fetched: an
 *   organizer submission without a URL, or an admin's manual source (pasted
 *   text, screenshots, a poster; the bulk poster upload sends each poster
 *   through it). The role does not matter: an approved operator's own
 *   submission is eligible whether she works through an admin or an
 *   organizer account;
 * - "third_party": a page someone else wrote, fetched from a URL (an admin
 *   URL parse, an organizer submission with a URL);
 * - "stored_source": text read back from the database, which may be anyone's
 *   (a re-parse, a supplement to an existing event's stored details);
 * - "automated": scheduled or automatic ingestion and scripts, whoever
 *   started them (a monitored source's "Run now" included).
 * Only "request_input" can be captured.
 */
export type ContentOrigin = "request_input" | "third_party" | "stored_source" | "automated";

/** A content trace in the ledger (IDs and times only). */
export type ContentLedgerRow = { traceId: string; createdAt: Date; deleteSentAt: Date | null };

/**
 * Where content traces are recorded before any text is sent, so deletion
 * never depends on what Langfuse still lists. The API registers a database
 * ledger at start-up; without one, nothing is captured.
 */
export type ContentLedger = {
  record(traceId: string, at: Date): Promise<void>;
  /** Rows created before `before`, oldest first. */
  due(before: Date, limit: number): Promise<ContentLedgerRow[]>;
  markSent(traceIds: string[], at: Date): Promise<void>;
  forget(traceIds: string[]): Promise<void>;
};
let contentLedger: ContentLedger | undefined;

export function setContentLedger(ledger: ContentLedger | undefined): void {
  contentLedger = ledger;
}

export function currentContentLedger(): ContentLedger | undefined {
  return contentLedger;
}

/** Records a content trace; false (and so no text) when it could not be recorded. Never rejects. */
export function recordContentTrace(traceId: string, at: Date = new Date()): Promise<boolean> {
  if (!contentLedger) return Promise.resolve(false);
  try {
    return contentLedger.record(traceId, at).then(() => true, () => false);
  } catch {
    return Promise.resolve(false);
  }
}

/**
 * Deletion runs hourly (langfuse-content-retention.ts). Without a run that
 * cleared everything due for this long, captured text could outlive its
 * retention period unnoticed, so capture stops until one succeeds.
 */
export const CONTENT_PURGE_MAX_AGE_MS = 3 * 60 * 60 * 1000;
let lastContentPurge: Date | undefined;

/** A deletion run cleared every content trace that was due. */
/** A failed or overdue run: capture stops at once, not when the last good run ages out. */
export function recordContentPurgeFailure(): void {
  lastContentPurge = undefined;
}

export function recordContentPurge(at: Date): void {
  lastContentPurge = at;
}

/** Whether such a run succeeded recently enough for capture to stay on. */
export function contentPurgeFresh(now: Date = new Date()): boolean {
  return lastContentPurge !== undefined && now.getTime() - lastContentPurge.getTime() <= CONTENT_PURGE_MAX_AGE_MS;
}

/**
 * Whether this model call may carry free text. All of: the flag is on; the
 * signed-in user (recorded by JwtAuthGuard from the database, never from a
 * header) is an approved operator whose ID is also on the configured list;
 * that user is an ADMIN or an ORGANIZER; the text is what they supplied in
 * this request ("request_input"); a ledger can record the trace; and deletion
 * of old text is working. A fetched page, text read back from the database
 * (a re-parse, a supplement, a stored source) and
 * automated ingestion are never captured, whoever triggers
 * them, and a call that does not say where its text came from is treated as
 * not capturable. What the operation is called plays no part.
 */
export function capturesContentFor(actor: { userId: number; role: string } | undefined, origin: ContentOrigin | undefined, now: Date = new Date()): boolean {
  if (!langfuseCapturesContent() || !actor || !contentCaptureUserIds().has(actor.userId)) return false;
  if (actor.role !== "ADMIN" && actor.role !== "ORGANIZER") return false;
  return origin === "request_input" && contentLedger !== undefined && contentPurgeFresh(now);
}

/** Scores and dataset items; undefined when Langfuse is off. */
export function langfuseClient(): LangfuseClient | undefined {
  return client;
}

/** Requests sent fire and forget (dataset examples), so a flush can wait for them. */
const inFlight = new Set<Promise<unknown>>();

/** Lets `flushLangfuse` wait for a request nobody awaits. Never rejects. */
export function trackLangfuseRequest(request: Promise<unknown>): void {
  const settled: Promise<unknown> = request.catch(() => undefined).finally(() => inFlight.delete(settled));
  inFlight.add(settled);
}

/** For scripts and tests. Never awaited on a request path. */
export async function flushLangfuse(): Promise<void> {
  // Pending requests first: a content observation ends only once its ledger
  // row is written, and a span that ends after the flush would be left behind.
  await Promise.allSettled([...inFlight]);
  await Promise.allSettled([processor?.forceFlush(), client?.flush()]);
}

/**
 * Test hook: stop and forget the configured exporter. Stopped, not just
 * dropped: a queued score keeps the client's flush timer alive, and a timer
 * left behind fires after the test file is done (late logging, Jest held
 * open, and a later spec's fetch mock spent). Delivery failures here are the
 * fake server already being gone, and are ignored.
 */
export async function resetLangfuseForTests() {
  const [stoppingClient, stoppingProcessor] = [client, processor];
  setLangfuseTracerProvider(null);
  processor = undefined;
  client = undefined;
  misconfigured = false;
  lastContentPurge = undefined;
  contentLedger = undefined;
  await Promise.allSettled([stoppingClient?.shutdown(), stoppingProcessor?.shutdown()]);
}

