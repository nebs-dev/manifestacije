import { PostHog } from "posthog-node";
import type { EventMessage } from "posthog-node";
import { redactDeep, redactString } from "./redact";
import { currentRequestContext } from "./request-context";

/**
 * PostHog (Cloud, EU region by default) for server-side editor workflow
 * events and errors. Its purpose is diagnosing what went wrong for an editor
 * in production, not marketing. Off unless POSTHOG_PROJECT_API_KEY is set.
 *
 * Legal basis: legitimate interest (GDPR Art. 6(1)(f)) in keeping the
 * editorial tools working. Nothing here reads or writes the editor's device,
 * so no consent is involved; the browser SDK, which does, runs only after
 * consent (apps/web/src/lib/posthog). Data is minimised to match: internal
 * IDs, enums, counts and durations, never titles, descriptions, submitted
 * text, screenshots, e-mail addresses or names; no GeoIP.
 *
 * Every function here is fire-and-forget and never throws. The SDK batches in
 * the background, so a slow, unreachable or over-quota PostHog costs dropped
 * events, never a request.
 */

export const POSTHOG_EU_HOST = "https://eu.i.posthog.com";

let client: PostHog | undefined;
let misconfigured = false;

/** Strings longer than this are not identifiers or enums: they are cut. */
const MAX_PROPERTY_STRING = 120;
const PROPERTY_NAME = /^\$?[a-z_][a-z0-9_]{0,63}$/;

export function initPosthog(): boolean {
  const key = process.env.POSTHOG_PROJECT_API_KEY?.trim();
  misconfigured = false;
  if (!key) return false;
  // A personal API key (phx_) is a secret with account-wide access; a project
  // key (phc_) is write-only and the only kind this code may hold.
  if (!key.startsWith("phc_")) {
    misconfigured = true;
    console.warn("[posthog] POSTHOG_PROJECT_API_KEY is not a project API key (phc_…); server events are off.");
    return false;
  }
  try {
    client = new PostHog(key, {
      host: process.env.POSTHOG_HOST?.trim() || POSTHOG_EU_HOST,
      flushAt: 20,
      flushInterval: 5_000,
      requestTimeout: 5_000,
      fetchRetryCount: 1,
      disableGeoip: true,
      // Uncaught errors reach reportError through Nest's filter and the cron
      // wrappers; process-wide listeners would change crash behaviour.
      enableExceptionAutocapture: false,
      // Second line of defence; callers already send sanitised values.
      beforeSend: scrubPosthogEvent,
    });
    return true;
  } catch {
    console.warn("[posthog] the client did not start: POSTHOG_PROJECT_API_KEY or POSTHOG_HOST was refused; server events are off.");
    misconfigured = true;
    client = undefined;
    return false;
  }
}

/** For the health endpoint: "on" means the client started, not that any event arrived. */
export function posthogState(): "on" | "off" | "misconfigured" {
  if (client) return "on";
  return misconfigured ? "misconfigured" : "off";
}

export function posthogEnabled(): boolean {
  return client !== undefined;
}

export type Actor = { userId?: number | string | null; role?: string | null };

/**
 * The person an event belongs to: the authenticated user's internal ID, else
 * the browser's anonymous PostHog ID, else nobody: without a distinct ID the
 * SDK sends a personless event (as for a cron tick).
 */
function distinctIdFor(actor: Actor | undefined): string | undefined {
  if (actor?.userId !== undefined && actor.userId !== null && /^\d{1,12}$/.test(String(actor.userId))) return `user:${actor.userId}`;
  return currentRequestContext()?.posthogAnonymousId;
}

/**
 * Keeps only values that can describe an action without carrying its
 * content: numbers, booleans, short redacted strings, and short lists of
 * those. Objects, long text and badly named keys are dropped, not sent.
 */
export function safeProperties(input: Record<string, unknown> | undefined): Record<string, string | number | boolean | string[]> {
  const out: Record<string, string | number | boolean | string[]> = {};
  for (const [key, value] of Object.entries(input ?? {})) {
    if (!PROPERTY_NAME.test(key)) continue;
    if (typeof value === "number" && Number.isFinite(value)) out[key] = value;
    else if (typeof value === "boolean") out[key] = value;
    else if (typeof value === "string" && value.length <= MAX_PROPERTY_STRING) out[key] = redactString(value);
    else if (Array.isArray(value) && value.length <= 20 && value.every((v) => typeof v === "string" && v.length <= 64)) {
      out[key] = (value as string[]).map((v) => redactString(v));
    }
  }
  return out;
}

/** Links every event to the request, the browser session and the AI trace. */
function correlation(): Record<string, string> {
  const ctx = currentRequestContext();
  const out: Record<string, string> = { source: "api" };
  const environment = process.env.POSTHOG_ENVIRONMENT || process.env.RAILWAY_ENVIRONMENT_NAME || process.env.NODE_ENV;
  if (environment) out.environment = environment;
  const release = process.env.RAILWAY_GIT_COMMIT_SHA;
  if (release) out.release = release;
  if (ctx?.requestId) out.request_id = ctx.requestId;
  if (ctx?.posthogSessionId) out.$session_id = ctx.posthogSessionId;
  if (ctx?.langfuseTraceId) out.langfuse_trace_id = ctx.langfuseTraceId;
  if (ctx?.phase) out.pipeline_phase = ctx.phase;
  return out;
}

/** One server-side event. Never throws, never waits. */
export function captureServerEvent(event: string, properties: Record<string, unknown>, actor?: Actor): void {
  if (!client) return;
  try {
    const distinctId = distinctIdFor(actor);
    const role = actor?.role && /^[A-Z_]{2,20}$/.test(actor.role) ? actor.role : undefined;
    client.capture({
      distinctId,
      event,
      properties: {
        ...safeProperties(properties),
        ...(role ? { actor_role: role } : {}),
        ...correlation(),
        ...(role && distinctId?.startsWith("user:") ? { $set: { role } } : {}),
      },
    });
  } catch { /* telemetry never fails the caller */ }
}

/**
 * An error as PostHog may see it: the class and the stack frames, never the
 * message. A message can quote whatever the failing code was handed — a
 * title, a pasted listing, Prisma's query arguments, an upstream response —
 * and no pattern can tell a title from any other text. The message, redacted,
 * goes to Sentry only; `request_id` links the two.
 */
function safeError(error: unknown): Error {
  const original = error instanceof Error ? error : new Error("Non-Error thrown");
  const name = /^[A-Za-z_$][\w$]{0,80}$/.test(original.name ?? "") ? original.name : "Error";
  const message = `${name} (message withheld: it can quote submitted text; read it in Sentry by request_id)`;
  const copy = new Error(message);
  copy.name = name;
  copy.stack = [`${name}: ${message}`, ...framesBelowMessage(original)].join("\n");
  return copy;
}

/**
 * The stack's frames, read only below its header and only as long as they
 * run. V8 writes the header (`name: message`, as `String(error)` reads them
 * when `stack` is first read) above the frames, so a message that spans lines
 * can hold a line shaped like a frame (`    at Title (/file.js:1:1)`). A stack
 * that does not start with the error's current header is not read at all:
 * its message was changed after the stack was written, and there is no
 * telling where the old one ends. Frames stop at the first line that is not
 * one, so a section appended below them (`Caused by: <message>`) goes too.
 *
 * Known limit: a message cut short at a line break after the stack was
 * written still heads the stack, and what was cut off then reads as frames.
 * Nothing on the Error tells the two apart, and no code in this API assigns
 * to `error.message`; closing it would take a global `Error.prepareStackTrace`
 * hook, which is a larger risk than the case.
 */
function framesBelowMessage(error: Error): string[] {
  const stack = typeof error.stack === "string" ? error.stack : "";
  const name = error.name === undefined ? "Error" : String(error.name);
  const message = error.message === undefined ? "" : String(error.message);
  const header = !name ? message : !message ? name : `${name}: ${message}`;
  if (!stack.startsWith(header)) return [];
  const lines = stack.slice(header.length).split("\n");
  if (lines.shift() !== "") return [];
  const frames: string[] = [];
  for (const line of lines) {
    if (!/^\s+at\s/.test(line)) break;
    frames.push(line);
  }
  return frames;
}

export type ExceptionContext = {
  operation?: string;
  route?: string;
  httpStatus?: number;
  requestId?: string;
  phase?: string;
  userId?: number | string;
  ids?: Record<string, string | number | undefined | null>;
  prismaCode?: string;
};

/**
 * A system or library error code ("ECONNREFUSED", "UND_ERR_CONNECT_TIMEOUT",
 * "P2002"): it names the fault without quoting anything, so it stands in for
 * the withheld message. Read from the error or, for fetch, from its cause.
 */
function errorCode(error: unknown): string | undefined {
  for (const candidate of [error, (error as { cause?: unknown } | null)?.cause]) {
    const code = (candidate as { code?: unknown } | null)?.code;
    if (typeof code === "string" && /^[A-Z][A-Z0-9_]{1,40}$/.test(code)) return code;
  }
  return undefined;
}

/** Called from reportError only, which already rate-limits repeats. */
export function capturePosthogException(error: unknown, context: ExceptionContext): void {
  if (!client) return;
  try {
    const distinctId = distinctIdFor({ userId: context.userId });
    const ids = Object.fromEntries(Object.entries(context.ids ?? {}).filter(([, v]) => v !== undefined && v !== null));
    client.captureException(safeError(error), {
      distinctId,
      properties: {
        ...safeProperties({
          operation: context.operation,
          route: context.route,
          http_status: context.httpStatus,
          prisma_code: context.prismaCode,
          error_code: errorCode(error),
          ...ids,
        }),
        ...correlation(),
        ...(context.requestId ? { request_id: context.requestId } : {}),
        ...(context.phase ? { pipeline_phase: context.phase } : {}),
      },
    });
  } catch { /* telemetry never fails the caller */ }
}

/**
 * Last pass over every event before it is queued: every string redacted.
 * Keys PostHog owns ($exception_list…) keep their shape; their strings are
 * redacted like everything else.
 */
export function scrubPosthogEvent(event: EventMessage): EventMessage | null {
  try {
    return { ...event, properties: event.properties ? redactDeep(event.properties) : event.properties };
  } catch {
    return null;
  }
}

/** For scripts and tests. Never awaited on a request path. */
export async function flushPosthog(): Promise<void> {
  try { await client?.flush(); } catch { /* best effort */ }
}

/** Test hook: stop the client and forget it. */
export async function resetPosthogForTests(): Promise<void> {
  const current = client;
  client = undefined;
  misconfigured = false;
  try { await current?.shutdown(2_000); } catch { /* best effort */ }
}
