import { HttpException } from "@nestjs/common";
import * as Sentry from "@sentry/nestjs";
import { currentPipelinePhase, currentRequestId } from "./request-context";
import { redactDeep } from "./redact";

export type ReportContext = {
  /** What was being done, e.g. "admin.manual_source.create" or "monitored_source.check". */
  operation?: string;
  /** Pipeline phase: "ai_extraction", "validation", "transform", "persist", "fetch". */
  phase?: string;
  route?: string;
  httpStatus?: number;
  requestId?: string;
  langfuseTraceId?: string;
  userId?: number | string;
  /** Internal identifiers (event, candidate, source, job). Never content. */
  ids?: Record<string, string | number | undefined | null>;
};

/** An HttpException below 500 is the API answering as designed, not a fault. */
export function isExpectedError(error: unknown): boolean {
  return error instanceof HttpException && error.getStatus() < 500;
}

/**
 * The one place errors are sent to Sentry. Never throws and never blocks:
 * when Sentry is not configured, out of quota or unreachable, the caller
 * carries on exactly as before.
 */
export function reportError(error: unknown, context: ReportContext = {}): string | undefined {
  try {
    if (!Sentry.isInitialized()) return undefined;
    const requestId = context.requestId ?? currentRequestId();
    return Sentry.withScope((scope) => {
      if (requestId) scope.setTag("request_id", requestId);
      if (context.operation) scope.setTag("operation", context.operation);
      const phase = context.phase ?? currentPipelinePhase();
      if (phase) scope.setTag("pipeline_phase", phase);
      if (context.route) scope.setTag("route", context.route);
      if (context.httpStatus) scope.setTag("http_status", String(context.httpStatus));
      if (context.langfuseTraceId) scope.setTag("langfuse_trace_id", context.langfuseTraceId);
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
