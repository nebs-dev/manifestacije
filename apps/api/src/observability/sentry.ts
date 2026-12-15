import * as Sentry from "@sentry/nestjs";
import type { ErrorEvent } from "@sentry/nestjs";
import { redactDeep, redactString } from "./redact";

/**
 * Error monitoring only. Tracing, profiling and replay stay off: they are not
 * needed to find a failing request and they spend the free quota.
 *
 * Returns false (and does nothing) without SENTRY_DSN, so local runs, tests
 * and CI never send anything.
 */
export function initSentry(): boolean {
  const dsn = process.env.SENTRY_DSN?.trim();
  if (!dsn) return false;
  Sentry.init({
    dsn,
    environment: process.env.SENTRY_ENVIRONMENT || process.env.RAILWAY_ENVIRONMENT_NAME || process.env.NODE_ENV || "development",
    release: process.env.SENTRY_RELEASE || process.env.RAILWAY_GIT_COMMIT_SHA || undefined,
    // Explicit, not the v11 defaults: those collect request bodies (submitted
    // text, base64 screenshots), headers, cookies and local variables.
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: false,
      httpBodies: [],
      urlQueryParams: false,
      graphQL: { document: false, variables: false },
      genAI: { inputs: false, outputs: false },
      mcp: { inputs: false, outputs: false },
      databaseQueryData: false,
      queues: false,
      stackFrameVariables: false,
    },
    includeLocalVariables: false,
    maxBreadcrumbs: 30,
    beforeSend: scrubEvent,
    beforeBreadcrumb: (breadcrumb) => (breadcrumb.message ? { ...breadcrumb, message: redactString(breadcrumb.message) } : breadcrumb),
  });
  return true;
}

/**
 * For the health endpoint. "on" means the SDK has a working transport, not
 * that any event reached Sentry. "misconfigured": a DSN is set but the SDK
 * rejected it, so nothing can be sent.
 */
export function sentryState(): "on" | "off" | "misconfigured" {
  if (Sentry.isEnabled()) return "on";
  return process.env.SENTRY_DSN?.trim() ? "misconfigured" : "off";
}

/** Last pass over every event: drop request payloads and redact strings. */
export function scrubEvent(event: ErrorEvent): ErrorEvent {
  if (event.request) {
    event.request = { method: event.request.method, url: event.request.url?.split("?")[0] };
  }
  if (event.user) event.user = event.user.id ? { id: event.user.id } : undefined;
  if (event.message) event.message = redactString(event.message);
  for (const ex of event.exception?.values ?? []) {
    // Prisma puts the arguments of the failed call, i.e. submitted text, in
    // its messages. Keep the class (and code, tagged by report.ts) only.
    if (ex.type?.startsWith("PrismaClient")) ex.value = `${ex.type} (message removed: it contains query arguments)`;
    else if (ex.value) ex.value = redactString(ex.value);
    for (const frame of ex.stacktrace?.frames ?? []) delete frame.vars;
  }
  if (event.extra) event.extra = redactDeep(event.extra);
  if (event.contexts) event.contexts = redactDeep(event.contexts);
  if (event.breadcrumbs) event.breadcrumbs = redactDeep(event.breadcrumbs);
  return event;
}
