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
 * The operators' own parsing: what an admin pastes, uploads or re-parses, and
 * the public pages a monitored source reads. An organizer's submission
 * (`organizer.submission`) is an outside user's content and is never
 * captured, whatever the flag says.
 */
export const CONTENT_CAPTURE_OPERATIONS = ["admin.", "monitored_source."] as const;

/** Whether this model call may carry free text: the flag, and an operator's operation. */
export function capturesContentFor(operation: string): boolean {
  return langfuseCapturesContent() && CONTENT_CAPTURE_OPERATIONS.some((prefix) => operation.startsWith(prefix));
}

/** Scores and dataset items; undefined when Langfuse is off. */
export function langfuseClient(): LangfuseClient | undefined {
  return client;
}

/** For scripts and tests. Never awaited on a request path. */
/** Requests sent fire and forget (dataset examples), so a flush can wait for them. */
const inFlight = new Set<Promise<unknown>>();

/** Lets `flushLangfuse` wait for a request nobody awaits. Never rejects. */
export function trackLangfuseRequest(request: Promise<unknown>): void {
  const settled: Promise<unknown> = request.catch(() => undefined).finally(() => inFlight.delete(settled));
  inFlight.add(settled);
}

export async function flushLangfuse(): Promise<void> {
  await Promise.allSettled([processor?.forceFlush(), client?.flush(), ...inFlight]);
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
  await Promise.allSettled([stoppingClient?.shutdown(), stoppingProcessor?.shutdown()]);
}

