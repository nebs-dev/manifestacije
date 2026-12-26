import type { ErrorEvent, EventHint } from "@sentry/nextjs"

/**
 * Options shared by the browser, Node and edge Sentry SDKs. Error monitoring
 * only: no tracing, profiling or session replay. Without a DSN the SDK is not
 * initialised at all, so local runs, tests and CI send nothing.
 */

const PATTERNS: [RegExp, string][] = [
  [/data:[a-z]+\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=\s]+/gi, "[base64 removed]"],
  [/[A-Za-z0-9+/]{200,}={0,2}/g, "[base64 removed]"],
  [/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [Filtered]"],
  [/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\b/g, "[jwt]"],
  [/\b(sk-ant-[A-Za-z0-9_-]+|sk-lf-[A-Za-z0-9-]+|pk-lf-[A-Za-z0-9-]+|re_[A-Za-z0-9_]{16,})\b/g, "[key]"],
  [/((?:api[_-]?key|secret|password|token|signature)["']?\s*[:=]\s*["']?)[^"'\s&,}]+/gi, "$1[Filtered]"],
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[email]"],
  // Not a request ID (a UUID) that happens to start with 0 and seven more digits.
  [/(?!0\d{7}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}\b)(?:\+385|00385|\b0)\s?\(?\d{1,2}\)?[\s/-]?\d{3}[\s/-]?\d{3,4}\b/g, "[phone]"],
]

export function redactString(value: string): string {
  let out = value
  for (const [pattern, replacement] of PATTERNS) out = out.replace(pattern, replacement)
  return out.length > 4000 ? `${out.slice(0, 4000)}…` : out
}

function redactDeep<T>(value: T, depth = 0): T {
  if (typeof value === "string") return redactString(value) as T
  if (value === null || typeof value !== "object" || depth > 8) return value
  if (Array.isArray(value)) return value.slice(0, 200).map((v) => redactDeep(v, depth + 1)) as T
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) =>
    [k, /authorization|cookie|password|secret|token|api[_-]?key|base64|screenshot/i.test(k) ? "[Filtered]" : redactDeep(v, depth + 1)])) as T
}

/** An API that answered 4xx did its job; that is not an incident. */
function isExpectedHttpError(hint: EventHint): boolean {
  const status = (hint.originalException as { status?: unknown } | undefined)?.status
  return typeof status === "number" && status >= 400 && status < 500
}

/**
 * A request the page cancelled itself (navigation, a superseded search or
 * duplicate check). Next 14 leaves a cancelled router fetch as an unhandled
 * rejection; it is not a failure anyone saw. A TimeoutError is kept.
 */
function isCancelledRequest(event: ErrorEvent, hint: EventHint): boolean {
  const original = hint.originalException as { name?: unknown } | undefined
  if (original && typeof original === "object" && original.name === "AbortError") return true
  const values = event.exception?.values ?? []
  return values.length > 0 && values.every((value) => value.type === "AbortError")
}

export function scrubEvent(event: ErrorEvent, hint: EventHint): ErrorEvent | null {
  if (isExpectedHttpError(hint) || isCancelledRequest(event, hint)) return null
  if (event.request) event.request = { method: event.request.method, url: event.request.url?.split("?")[0] }
  if (event.user) event.user = event.user.id ? { id: event.user.id } : undefined
  if (event.message) event.message = redactString(event.message)
  for (const ex of event.exception?.values ?? []) {
    if (ex.value) ex.value = redactString(ex.value)
    for (const frame of ex.stacktrace?.frames ?? []) delete frame.vars
  }
  if (event.extra) event.extra = redactDeep(event.extra)
  if (event.contexts) event.contexts = redactDeep(event.contexts)
  if (event.breadcrumbs) event.breadcrumbs = redactDeep(event.breadcrumbs)
  return event
}

export function sentryOptions(dsn: string | undefined) {
  return {
    dsn,
    enabled: Boolean(dsn),
    environment: process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT || process.env.NEXT_PUBLIC_VERCEL_ENV || process.env.NODE_ENV,
    // Explicit, not the v11 defaults: those collect bodies, headers, cookies,
    // query strings and local variables.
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
    maxBreadcrumbs: 30,
    beforeSend: scrubEvent,
    beforeBreadcrumb: (breadcrumb: { message?: string; data?: Record<string, unknown> }) => ({
      ...breadcrumb,
      ...(breadcrumb.message ? { message: redactString(breadcrumb.message) } : {}),
      ...(breadcrumb.data ? { data: redactDeep(breadcrumb.data) } : {}),
    }),
  }
}
