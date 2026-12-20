import * as Sentry from "@sentry/nestjs";
import type { ErrorEvent } from "@sentry/nestjs";
import { JwtService } from "@nestjs/jwt";
import { jwtSecret } from "../auth/jwt-secret";
import { redactDeep, redactString } from "./redact";

type InitOptions = NonNullable<Parameters<typeof Sentry.init>[0]>;
type SamplingContext = Parameters<NonNullable<InitOptions["tracesSampler"]>>[0];
type StreamedSpanJSON = Parameters<NonNullable<InitOptions["beforeSendSpan"]>>[0];

/**
 * Error monitoring, plus sampled performance tracing of API requests (see
 * sampleTrace). Profiling and replay stay off.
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
    tracesSampler: (context) => sampleLocally(sampleTrace(context, readSampleRate(process.env.SENTRY_TRACES_SAMPLE_RATE))),
    beforeSendSpan: scrubSpan,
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

/** Share of public reads traced when SENTRY_TRACES_SAMPLE_RATE is unset. */
export const DEFAULT_READ_SAMPLE_RATE = 0.05;

export function readSampleRate(value: string | undefined): number {
  const rate = Number(value);
  return value?.trim() && Number.isFinite(rate) && rate >= 0 && rate <= 1 ? rate : DEFAULT_READ_SAMPLE_RATE;
}

/**
 * Which requests are traced. The editors' writes under /api/admin/ and
 * /api/organizer/ (event saves, approvals, uploads, AI parsing) are few, slow
 * and exactly what needs explaining, so all of them are kept. Every other
 * request is sampled at the read rate: reads are the bulk of the traffic, the
 * duplicate check fires on every pause while a form is edited, and a write
 * anyone can send unauthenticated (a claim link, the e-mail webhook, a path
 * that does not exist) must not be able to spend the span quota. Health
 * probes and preflights never.
 * Login, registration and password reset are not traced: there is nothing to
 * gain there worth a span about an account action.
 *
 * Only incoming requests start a trace: an outgoing call with no request
 * around it (an analytics or AI-trace flush) is never one. An upstream
 * sampling decision is ignored on purpose: the sentry-trace header comes from
 * the caller, and any public client could set it to have every read traced.
 */
export function sampleTrace(context: Pick<SamplingContext, "name" | "normalizedRequest" | "attributes">, readRate: number): number {
  if (context.attributes?.["sentry.kind"] !== "server" && context.attributes?.["sentry.op"] !== "http.server") return 0;
  const method = String(context.normalizedRequest?.method ?? context.attributes?.["http.request.method"] ?? context.attributes?.["http.method"] ?? context.name.split(" ")[0] ?? "").toUpperCase();
  const path = String(context.normalizedRequest?.url ?? context.attributes?.["url.path"] ?? context.attributes?.["http.target"] ?? context.name.split(" ")[1] ?? "");
  const pathname = path.replace(/^https?:\/\/[^/]+/, "").split("?")[0];
  if (!pathname.startsWith("/api/")) return 0;
  if (pathname.startsWith("/api/health") || pathname.startsWith("/api/auth/") || method === "OPTIONS" || method === "HEAD") return 0;
  const editorsWrite = method !== "GET" && /^\/api\/(admin|organizer)\//.test(pathname) && !/\/duplicates\/check$/.test(pathname)
    && hasSignedSession(context.normalizedRequest?.headers);
  return editorsWrite ? 1 : readRate;
}

/**
 * Whether the request carries a session token this API signed and that has
 * not expired. The sampler runs before the guard, so without this an
 * unauthenticated write to an editor's route would be traced in full and only
 * then refused. Signature only: access is still the guard's decision.
 */
function hasSignedSession(headers: Record<string, string | string[] | undefined> | undefined): boolean {
  const auth = headers?.authorization ?? headers?.Authorization;
  if (typeof auth !== "string" || !auth.startsWith("Bearer ")) return false;
  try {
    const payload = new JwtService({ secret: jwtSecret() }).verify<{ scope?: string }>(auth.slice(7));
    return !payload.scope;
  } catch {
    return false;
  }
}

/**
 * Turns a rate into the decision itself, drawn here. Returned as 0 or 1, the
 * SDK has nothing left to compare: given a fraction, it compares it with a
 * random value it takes from the caller's `baggage` header when there is one
 * (`sentry-sample_rand`), so any client could have a read traced at will.
 */
export function sampleLocally(rate: number, random: () => number = Math.random): 0 | 1 {
  if (rate >= 1) return 1;
  if (rate <= 0) return 0;
  return random() < rate ? 1 : 0;
}

/** Span attributes that may carry a query string, a body, a header, a user or SQL. */
const DROPPED_SPAN_ATTRIBUTE = /(^|\.)(query|body|header|headers|cookie|cookies|user|username|email|statement|db\.query\.text|url\.query|request\.body|response\.body|user_agent|client_ip)($|\.)|^(client\.address|network\.peer\.address|user_agent\.original)$/i;
const URL_ATTRIBUTE = /(^|\.)(url|target|route|path|full)$/i;
/** A raw URL path, in every attribute the HTTP instrumentation may put it. */
const RAW_PATH_ATTRIBUTE = /^(url\.full|url\.path|http\.target|http\.url)$/;

/**
 * Last pass over every span before it leaves: a span keeps its timing, route
 * and status, and loses anything that could hold submitted or personal data.
 * Query strings are cut (an outgoing geocoding call carries a venue address in
 * its query), suspicious attributes are dropped and every other string is
 * redacted like an error event's.
 */
export function scrubSpan(span: StreamedSpanJSON): StreamedSpanJSON {
  const stripQuery = (value: string) => value.replace(/\?[^\s#]*/g, "");
  const attributeValue = (raw: unknown) => (raw && typeof raw === "object" && "value" in raw ? (raw as { value: unknown }).value : raw);
  const kind = attributeValue(span.attributes?.["sentry.kind"]);
  const op = attributeValue(span.attributes?.["sentry.op"]);
  const incoming = kind === "server" || op === "http.server";
  const route = attributeValue(span.attributes?.["http.route"]);
  const method = attributeValue(span.attributes?.["http.request.method"]);
  const attributes: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(span.attributes ?? {})) {
    if (DROPPED_SPAN_ATTRIBUTE.test(key)) continue;
    // No span keeps a raw path. An incoming request keeps its route template
    // (an event's slug can carry a name); an outgoing call keeps its host (a
    // source URL an admin submits can carry a title in its path).
    if (RAW_PATH_ATTRIBUTE.test(key)) continue;
    const value = attributeValue(raw);
    if (typeof value !== "string") { attributes[key] = raw; continue; }
    const cleaned = redactString(URL_ATTRIBUTE.test(key) ? stripQuery(value) : value, 500);
    attributes[key] = value !== raw ? { ...(raw as object), value: cleaned } : cleaned;
  }
  // A request that reached no route (a 404, a body rejected before routing)
  // has no template: its name keeps only the method rather than the raw path.
  // Any other span's name keeps a URL's host only, and loses a bare path.
  const name = incoming && span.name.includes("/") && typeof route !== "string"
    ? (typeof method === "string" ? method : span.name.split(" ")[0])
    : incoming ? span.name
    : span.name.replace(/(https?:\/\/[^/\s?#]+)\S*/g, "$1").replace(/^([A-Z]+) \/\S*$/, "$1");
  return { ...span, name: redactString(stripQuery(name), 300), attributes: attributes as StreamedSpanJSON["attributes"] };
}
