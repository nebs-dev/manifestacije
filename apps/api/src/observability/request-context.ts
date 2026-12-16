import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

/** The parts of Express' request/response this module touches. */
export type HttpRequest = { header(name: string): string | undefined; requestId?: string };
type HttpResponse = { setHeader(name: string, value: string): unknown };

export type RequestContext = { requestId: string; phase?: string; langfuseTraceId?: string };

const storage = new AsyncLocalStorage<RequestContext>();
const VALID_ID = /^[A-Za-z0-9._:-]{6,128}$/;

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
  storage.run({ requestId }, () => next());
}

/** Gives background work (cron ticks, scripts) the same context a request has,
 *  so its reports carry an ID and a pipeline phase. */
export function runWithRequestContext<T>(requestId: string, fn: () => T): T {
  return storage.run({ requestId }, fn);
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
