import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

/** The parts of Express' request/response this module touches. */
export type HttpRequest = { header(name: string): string | undefined; requestId?: string };
type HttpResponse = { setHeader(name: string, value: string): unknown };

export type RequestContext = {
  requestId: string;
  phase?: string;
  langfuseTraceId?: string;
  /** The browser's PostHog session (sent only after analytics consent), so a
   *  server event and a Sentry report land next to the session replay. */
  posthogSessionId?: string;
  /** An anonymous browser's PostHog ID. Never a user ID: a header cannot
   *  prove who is asking, so authenticated events use req.user instead. */
  posthogAnonymousId?: string;
  /** The signed-in user, recorded by JwtAuthGuard from the user row it loaded
   *  once the request passed its role check. Absent for anonymous requests
   *  and background work. AI tracing reads it to decide content capture. */
  actor?: { userId: number; role: string };
};

const storage = new AsyncLocalStorage<RequestContext>();
const VALID_ID = /^[A-Za-z0-9._:-]{6,128}$/;
/** PostHog session and anonymous IDs are UUIDs (v7 today). Anything else is
 *  dropped rather than forwarded, so a header cannot inject arbitrary text. */
const POSTHOG_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function posthogUuid(value: string | undefined): string | undefined {
  return value && POSTHOG_UUID.test(value) ? value.toLowerCase() : undefined;
}

/** The correlation ID of the request being served, if any. */
export function currentRequestId(): string | undefined {
  return storage.getStore()?.requestId;
}

/** Records how far the current request got ("ai_extraction", "persist"…), so
 *  a report says which stage failed. A no-op outside a request. */
export function setPipelinePhase(phase: string): void {
  const store = storage.getStore();
  if (store) store.phase = phase;
}

export function currentPipelinePhase(): string | undefined {
  return storage.getStore()?.phase;
}

/**
 * Gives every request one ID, shown to the editor on failure and attached to
 * every Sentry event it produces. Railway's edge ID is reused when present so
 * its HTTP logs line up with ours. A client-sent X-Request-Id is not trusted
 * (anyone could reuse another editor's reference), and anything that does not
 * look like an ID is replaced, never echoed.
 */
export function requestContextMiddleware(req: HttpRequest, res: HttpResponse, next: () => void) {
  const edge = req.header("x-railway-request-id");
  const incoming = edge && VALID_ID.test(edge) ? edge : undefined;
  const requestId = incoming ?? randomUUID();
  req.requestId = requestId;
  res.setHeader("X-Request-Id", requestId);
  storage.run({
    requestId,
    posthogSessionId: posthogUuid(req.header("x-posthog-session-id")),
    posthogAnonymousId: posthogUuid(req.header("x-posthog-distinct-id")),
  }, () => next());
}

/** Records the signed-in user on the current request. A no-op outside a request. */
export function setRequestActor(actor: { userId: number; role: string }): void {
  const store = storage.getStore();
  if (store) store.actor = actor;
}

/** Gives background work (cron ticks, scripts) the same context a request has,
 *  so its reports carry an ID and a pipeline phase. */
export function runWithRequestContext<T>(requestId: string, fn: () => T, extra: Omit<Partial<RequestContext>, "requestId"> = {}): T {
  return storage.run({ ...extra, requestId }, fn);
}

export function requestIdOf(req: unknown): string | undefined {
  return (req as { requestId?: string } | undefined)?.requestId ?? currentRequestId();
}

/** Links a Sentry report from this request to the Langfuse trace of its AI call. */
export function setLangfuseTraceId(traceId: string): void {
  const store = storage.getStore();
  if (store) store.langfuseTraceId = traceId;
}

export function currentLangfuseTraceId(): string | undefined {
  return storage.getStore()?.langfuseTraceId;
}

/** The whole context of the current request, for telemetry. */
export function currentRequestContext(): Readonly<RequestContext> | undefined {
  return storage.getStore();
}
