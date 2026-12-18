import type { CaptureResult, PostHogConfig } from "posthog-js"
import { redactString } from "@/lib/sentry-options"

/**
 * Everything that decides what PostHog may record in the browser. Kept apart
 * from the SDK so it can be read, and tested, as one policy:
 *
 * - nothing at all from password-reset and profile-claim pages, whose URLs
 *   carry one-time tokens
 * - no query string or fragment on any URL
 * - errors as their type and stack frames, never their message
 * - autocapture without element text or attributes
 * - session replay with every input masked, all other text passed through
 *   the same redaction as Sentry, and fully masked on pages that list people
 * - no network bodies, headers, timings or console output in replays, and
 *   no query string on any address a replay holds: the page's, a request's,
 *   or a link's in the recorded page
 */

export const POSTHOG_PROXY_PATH = "/ingest"
export const POSTHOG_EU_UI_HOST = "https://eu.posthog.com"

const SENSITIVE_PATH = /^\/(reset-password|forgot-password|preuzmi-profil)(\/|$)/
const CLAIM_PATH = /\/preuzmi(\/|$)/
/** Admin screens whose content is mostly people: names, e-mails, phones. */
const PERSONAL_DATA_PATH = /^\/admin\/(users|organizers|organizer-claims|email-deliveries)(\/|$)/

export function isSensitivePath(pathname: string): boolean {
  return SENSITIVE_PATH.test(pathname) || CLAIM_PATH.test(pathname)
}

/** The URL without its query and fragment. Works on absolute and relative URLs. */
export function sanitizeUrl(url: string): string {
  return url.split(/[?#]/, 1)[0]
}

function pathnameOf(properties: Record<string, unknown>): string {
  if (typeof properties.$pathname === "string") return properties.$pathname
  const url = properties.$current_url
  if (typeof url !== "string") return ""
  try {
    return new URL(url, "https://placeholder.invalid").pathname
  } catch {
    return ""
  }
}

const URL_KEY = /(url|referrer|href|pathname)$/i
/** Attributes of a recorded page that hold an address a visitor navigates to. */
const NAVIGATION_ATTRIBUTE = /^(href|action|formaction|xlink:href)$/i
const SENSITIVE_PLACEHOLDER = "/[sensitive]"

/**
 * A URL or path as an event may carry it: no query or fragment, and a
 * password or claim page reduced to a placeholder. Later events repeat the
 * session's entry page, the previous page and the first-seen page, so the
 * page a visitor came from is otherwise sent long after it was left.
 */
function sanitizeLocation(value: string): string {
  const clean = sanitizeUrl(value)
  try {
    const parsed = new URL(clean, "https://placeholder.invalid")
    if (!isSensitivePath(parsed.pathname)) return clean
    return /^[a-z][a-z0-9+.-]*:\/\//i.test(clean) ? `${parsed.origin}${SENSITIVE_PLACEHOLDER}` : SENSITIVE_PLACEHOLDER
  } catch {
    return clean
  }
}

function sanitizeUrlKeys<T extends Record<string, unknown> | undefined>(values: T): T {
  if (!values) return values
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(values)) out[key] = typeof value === "string" && URL_KEY.test(key) ? sanitizeLocation(value) : value
  return out as T
}

function redactStrings(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return redactString(value)
  if (value === null || typeof value !== "object" || depth > 8) return value
  if (Array.isArray(value)) return value.map((v) => redactStrings(v, depth + 1))
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactStrings(v, depth + 1)]))
}

const EXCEPTION_MESSAGE_KEY = /^\$(sentry_)?exception_(message|values)$|^\$sentry_exception$/

/**
 * A captured error as it may leave the browser: its type and stack frames,
 * never its message. A message can quote whatever the code was handed — a
 * title being saved, a value typed into a form — and no pattern can tell a
 * title from any other text. A frame's file is a URL, and for an inline
 * script it is the page itself, so it loses its query like any other URL.
 */
function withoutExceptionMessages(properties: Record<string, unknown>): Record<string, unknown> {
  const out = Object.fromEntries(Object.entries(properties).filter(([key]) => !EXCEPTION_MESSAGE_KEY.test(key)))
  const list = properties.$exception_list
  if (!Array.isArray(list)) return out
  out.$exception_list = list.map((entry) => {
    if (entry === null || typeof entry !== "object") return entry
    const { type, stacktrace } = entry as { type?: unknown; stacktrace?: { frames?: unknown } }
    const name = typeof type === "string" && /^[A-Za-z_$][\w$.]{0,80}$/.test(type) ? type : "Error"
    const frames = Array.isArray(stacktrace?.frames)
      ? stacktrace.frames.map((frame) => (frame !== null && typeof frame === "object" ? sanitizeFrameFiles(frame as Record<string, unknown>) : frame))
      : undefined
    return { ...entry, value: `${name} (message withheld)`, ...(frames ? { stacktrace: { ...stacktrace, frames } } : {}) }
  })
  return out
}

function sanitizeFrameFiles(frame: Record<string, unknown>): Record<string, unknown> {
  const out = { ...frame }
  for (const key of ["filename", "abs_path"]) if (typeof out[key] === "string") out[key] = sanitizeLocation(out[key] as string)
  return out
}

/** The last step before an event is queued. Returns null to drop it. */
export function beforeSend(event: CaptureResult | null): CaptureResult | null {
  if (!event) return null
  const properties = event.event === "$exception" ? withoutExceptionMessages(event.properties ?? {}) : (event.properties ?? {})
  if (isSensitivePath(pathnameOf(properties))) return null
  // Replay snapshots are large and already masked at the source; only their URLs are touched.
  const cleaned = event.event === "$snapshot" ? properties : (redactStrings(properties) as typeof properties)
  return {
    ...event,
    properties: sanitizeUrlKeys(cleaned),
    ...(event.$set ? { $set: sanitizeUrlKeys(event.$set) } : {}),
    ...(event.$set_once ? { $set_once: sanitizeUrlKeys(event.$set_once) } : {}),
  }
}

/** Text as session replay records it. */
export function maskReplayText(text: string, element?: HTMLElement | null, pathname = typeof window === "undefined" ? "" : window.location.pathname): string {
  if (PERSONAL_DATA_PATH.test(pathname) || element?.closest?.("[data-ph-sensitive]")) return "*".repeat(text.length)
  return redactString(text)
}

export function posthogConfig({ apiUrl, replay }: { apiUrl: string; replay: boolean }): Partial<PostHogConfig> {
  let apiHostname: string | undefined
  try {
    apiHostname = new URL(apiUrl).hostname
  } catch {
    apiHostname = undefined
  }
  return {
    api_host: POSTHOG_PROXY_PATH,
    ui_host: POSTHOG_EU_UI_HOST,
    // localStorage only: no PostHog cookie is set at all.
    persistence: "localStorage",
    person_profiles: "identified_only",
    capture_pageview: "history_change",
    capture_pageleave: true,
    autocapture: true,
    mask_all_text: true,
    mask_all_element_attributes: true,
    capture_exceptions: true,
    capture_performance: false,
    disable_surveys: true,
    disable_product_tours: true,
    disable_conversations: true,
    disable_web_experiments: true,
    // PostHog starts only after a person clicks to consent, which crawlers
    // never do; the bot filter would only drop the automated browser tests
    // that prove this code (navigator.webdriver is set there).
    opt_out_useragent_filter: true,
    enable_recording_console_log: false,
    disable_session_recording: !replay,
    session_recording: {
      maskAllInputs: true,
      maskTextSelector: "*",
      maskTextFn: (text, element) => maskReplayText(text, element),
      // Local previews of uploaded posters can show phone numbers and faces.
      blockSelector: "img[src^='data:'], img[src^='blob:'], [data-ph-block]",
      recordHeaders: false,
      recordBody: false,
      // The recorder writes the page's address into the recording itself, at
      // every full snapshot and on each navigation, where beforeSend never
      // looks; it passes each of those, and each network request's URL,
      // through this callback (posthog-js 1.458, lazy recorder).
      maskCapturedNetworkRequestFn: (request) => ({ ...request, name: sanitizeLocation(request.name) }),
      // The recorder keeps every attribute of the page, and links carry the
      // page's own query onward (the calendar's returnTo). Image addresses
      // keep theirs: they hold rendering parameters, not the page's state.
      maskAttributeFn: (name, value) => (NAVIGATION_ATTRIBUTE.test(name) ? sanitizeLocation(value) : value),
    },
    // X-POSTHOG-SESSION-ID and X-POSTHOG-DISTINCT-ID on calls to the API
    // only, so a server event and a Sentry report link to this session.
    tracing_headers: apiHostname ? [apiHostname] : [],
    before_send: beforeSend,
  }
}
