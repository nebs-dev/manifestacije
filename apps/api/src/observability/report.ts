import { HttpException } from "@nestjs/common";
import * as Sentry from "@sentry/nestjs";
import { currentLangfuseTraceId, currentPipelinePhase, currentRequestContext, currentRequestId } from "./request-context";
import { redactDeep } from "./redact";
import { capturePosthogException, posthogEnabled } from "./posthog";

export type ReportContext = {
  /** What was being done, e.g. "admin.manual_source.create" or "monitored_source.check". */
  operation?: string;
  /** Pipeline phase: "ai_extraction", "validation", "transform", "persist", "fetch". */
  phase?: string;
  route?: string;
  httpStatus?: number;
  requestId?: string;
  userId?: number | string;
  /** Internal identifiers (event, candidate, source, job). Never content. */
  ids?: Record<string, string | number | undefined | null>;
};

/** An HttpException below 500 is the API answering as designed, not a fault. */
export function isExpectedError(error: unknown): boolean {
  return error instanceof HttpException && error.getStatus() < 500;
}

/** The same failure is sent at most once per window, so an outage (the AI
 *  provider down during a bulk upload, a broken source checked every few
 *  minutes) cannot use up the free monthly quota and hide everything else. */
export const REPEAT_WINDOW_MS = 10 * 60_000;
const lastSent = new Map<string, { at: number; suppressed: number }>();

function repeatKey(error: unknown, context: ReportContext) {
  const name = error instanceof Error ? error.name : typeof error;
  const message = error instanceof Error ? error.message.slice(0, 120) : String(error).slice(0, 120);
  return `${name}|${message}|${context.route ?? context.operation ?? ""}`;
}

/** Test hook. */
export function resetReportRateLimit() {
  lastSent.clear();
}

/**
 * The one place errors are reported, to Sentry and to PostHog. Never throws
 * and never blocks: when either is not configured, out of quota or
 * unreachable, the caller carries on exactly as before. Returns the Sentry
 * event ID when Sentry took it.
 */
export function reportError(error: unknown, context: ReportContext = {}, now = Date.now()): string | undefined {
  try {
    const sentryOn = Sentry.isInitialized();
    if (!sentryOn && !posthogEnabled()) return undefined;
    const key = repeatKey(error, context);
    const previous = lastSent.get(key);
    if (previous && now - previous.at < REPEAT_WINDOW_MS) {
      previous.suppressed++;
      return undefined;
    }
    lastSent.set(key, { at: now, suppressed: 0 });
    if (lastSent.size > 500) lastSent.delete(lastSent.keys().next().value as string);
    const requestId = context.requestId ?? currentRequestId();
    const code = (error as { code?: unknown } | null)?.code;
    const prismaCode = typeof code === "string" && /^P\d{4}$/.test(code) ? code : undefined;
    capturePosthogException(error, {
      operation: context.operation,
      route: context.route,
      httpStatus: context.httpStatus,
      requestId,
      phase: context.phase ?? currentPipelinePhase(),
      userId: context.userId,
      ids: context.ids,
      prismaCode,
    });
    if (!sentryOn) return undefined;
    return Sentry.withScope((scope) => {
      if (requestId) scope.setTag("request_id", requestId);
      if (context.operation) scope.setTag("operation", context.operation);
      const phase = context.phase ?? currentPipelinePhase();
      if (phase) scope.setTag("pipeline_phase", phase);
      if (context.route) scope.setTag("route", context.route);
      if (context.httpStatus) scope.setTag("http_status", String(context.httpStatus));
      if (previous?.suppressed) scope.setExtra("repeats_suppressed", previous.suppressed);
      if (prismaCode) scope.setTag("prisma_code", prismaCode);
      const posthogSessionId = currentRequestContext()?.posthogSessionId;
      if (posthogSessionId) scope.setTag("posthog_session_id", posthogSessionId);
      const langfuseTraceId = currentLangfuseTraceId();
      if (langfuseTraceId) scope.setTag("langfuse_trace_id", langfuseTraceId);
      if (context.userId !== undefined) scope.setUser({ id: String(context.userId) });
      for (const [key, value] of Object.entries(context.ids ?? {})) {
        if (value !== undefined && value !== null) scope.setTag(key, String(value));
      }
      scope.setContext("operation", redactDeep({ ...context, ids: undefined }));
      return Sentry.captureException(error);
    });
  } catch {
    return undefined;
  }
}
