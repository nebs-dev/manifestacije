import { CallHandler, ExecutionContext, HttpException, Injectable, NestInterceptor, SetMetadata } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import type { Observable } from "rxjs";
import { tap } from "rxjs/operators";
import { captureServerEvent } from "./posthog";

/**
 * Editor workflow events: one PostHog event per tracked action (an event
 * created, submitted, approved, published; an image uploaded; a source sent
 * to the AI parser), with its outcome, duration and internal IDs.
 *
 * A handler opts in with @TrackWorkflow. The interceptor never reads the
 * body or the response itself: whatever a handler wants recorded beyond IDs
 * it returns from `describe`/`describeResult`, and safeProperties drops
 * anything that is not a number, a boolean or a short string.
 */

export type WorkflowRequest = {
  body?: any;
  params?: Record<string, string>;
  query?: Record<string, unknown>;
  /** Set by multer on an upload route. */
  file?: { size?: number; mimetype?: string };
};
export type WorkflowSpec = {
  event: string;
  /** Counts and flags about the input, e.g. how many screenshots. Never content. */
  describe?: (req: WorkflowRequest) => Record<string, unknown>;
  /** Counts and flags about the result, e.g. how many candidates the AI found. */
  describeResult?: (result: any) => Record<string, unknown>;
};

export const WORKFLOW_KEY = "observability:workflow";

export const TrackWorkflow = (event: string, spec: Omit<WorkflowSpec, "event"> = {}) =>
  SetMetadata(WORKFLOW_KEY, { event, ...spec } satisfies WorkflowSpec);

type TrackedRequest = WorkflowRequest & {
  method: string;
  baseUrl?: string;
  path?: string;
  route?: { path?: string };
  user?: { id?: number; role?: string };
};

/** Route parameters are internal IDs here; anything non-numeric is left out. */
function numericParams(params: Record<string, string> | undefined) {
  return Object.fromEntries(Object.entries(params ?? {}).filter(([, v]) => /^\d{1,12}$/.test(v)).map(([k, v]) => [k === "id" ? "target_id" : `${k}_id`, Number(v)]));
}

/** The ID and status of what the action produced, when it says. */
function resultSummary(result: unknown) {
  const out: Record<string, unknown> = {};
  if (result && typeof result === "object" && !Array.isArray(result)) {
    const { id, status } = result as { id?: unknown; status?: unknown };
    if (typeof id === "number" && Number.isInteger(id)) out.result_id = id;
    if (typeof status === "string" && /^[A-Z_]{2,30}$/.test(status)) out.result_status = status;
  }
  return out;
}

/** Which fields a ValidationPipe rejection named, never what was in them. */
function invalidFields(error: unknown): string[] | undefined {
  if (!(error instanceof HttpException) || error.getStatus() !== 400) return undefined;
  const response = error.getResponse() as { message?: unknown };
  if (!Array.isArray(response?.message)) return undefined;
  const fields = response.message
    .map((m) => (typeof m === "string" ? /^([A-Za-z][A-Za-z0-9_.]{0,48})\s/.exec(m)?.[1] : undefined))
    .filter((f): f is string => Boolean(f));
  return fields.length ? [...new Set(fields)].slice(0, 20) : undefined;
}

function safely(fn: (() => Record<string, unknown>) | undefined) {
  try { return fn?.() ?? {}; } catch { return {}; }
}

@Injectable()
export class WorkflowEventsInterceptor implements NestInterceptor {
  constructor(private readonly reflector: Reflector) {}

  intercept(ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    const spec = ctx.getType() === "http" ? this.reflector.get<WorkflowSpec | undefined>(WORKFLOW_KEY, ctx.getHandler()) : undefined;
    if (!spec) return next.handle();
    const req = ctx.switchToHttp().getRequest<TrackedRequest>();
    const started = Date.now();
    const base = () => ({
      route: `${req.method} ${req.route?.path ? `${req.baseUrl ?? ""}${req.route.path}` : req.path ?? ""}`,
      ...numericParams(req.params),
      ...safely(spec.describe && (() => spec.describe!(req))),
    });
    const actor = { userId: req.user?.id, role: req.user?.role };
    return next.handle().pipe(tap({
      next: (result) => captureServerEvent(spec.event, {
        outcome: "success",
        duration_ms: Date.now() - started,
        ...base(),
        ...resultSummary(result),
        ...safely(spec.describeResult && (() => spec.describeResult!(result))),
      }, actor),
      error: (error: unknown) => captureServerEvent(spec.event, {
        outcome: "failure",
        duration_ms: Date.now() - started,
        http_status: error instanceof HttpException ? error.getStatus() : 500,
        error_class: error instanceof Error ? error.constructor.name : typeof error,
        invalid_fields: invalidFields(error),
        ...base(),
      }, actor),
    }));
  }
}
