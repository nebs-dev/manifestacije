import { addBreadcrumb } from "@sentry/nextjs"
import { captureAnalytics } from "@/lib/posthog/client"
import { sanitizeUrl } from "@/lib/posthog/privacy"

/**
 * Turns an API error response into text an editor can act on.
 *
 * 4xx is the API refusing as designed: its message is shown as is. 5xx and
 * unreadable responses are faults: a Croatian message plus the request ID, so
 * a screenshot of the toast is enough to find the incident in Sentry and the
 * Railway logs. Raw JSON, English framework text and stack traces never reach
 * the screen.
 */

export const UNEXPECTED_ERROR_TEXT = "Dogodila se neočekivana greška. Pokušajte ponovno."

export type ApiError = { status: number; message: string; requestId?: string; unexpected: boolean }

export async function readApiError(res: Response): Promise<ApiError> {
  const status = typeof res.status === "number" ? res.status : 500
  const headerId = res.headers?.get?.("x-request-id") ?? undefined
  let text = ""
  try { text = await res.text() } catch { /* unreadable body: treated as unexpected below */ }

  let message: string | undefined
  let requestId = headerId
  try {
    const body = JSON.parse(text) as { message?: unknown; requestId?: unknown }
    if (Array.isArray(body.message)) message = body.message.filter((m) => typeof m === "string").join(" ")
    else if (typeof body.message === "string") message = body.message
    if (typeof body.requestId === "string") requestId = body.requestId
  } catch {
    // Plain text is a deliberate message (e.g. throttling) unless it is markup.
    if (text && !/^\s*</.test(text)) message = text.trim()
  }

  const unexpected = status >= 500
  // Every handled 5xx the API sends is Croatian; anything else on a 5xx is
  // framework or proxy text (Nest's "Internal server error", a gateway page)
  // and not for editors.
  if (unexpected && (!message || message === "Internal server error" || !/[čćžšđ]|Pokušajte|greška|nije/i.test(message))) {
    message = UNEXPECTED_ERROR_TEXT
  }
  if (!message) message = `Zahtjev nije uspio (HTTP ${status}).`
  return { status, message, requestId, unexpected }
}

/** Ties a later browser error to the API call that failed before it. The API
 *  reports its own 5xx; this only leaves a breadcrumb, never a second incident.
 *  With analytics consent, the failure is also a PostHog event carrying the
 *  request ID, so a session replay leads straight to the server's side. */
export function recordFailedApiCall(method: string | undefined, path: string, res: Response) {
  if (res.ok) return
  const requestId = res.headers?.get?.("x-request-id") ?? undefined
  addBreadcrumb({
    category: "api",
    level: res.status >= 500 ? "error" : "warning",
    message: `${method ?? "GET"} ${path.split("?")[0]} → ${res.status}`,
    data: { requestId },
  })
  captureAnalytics("api_request_failed", { method: method ?? "GET", path: sanitizeUrl(path), status: res.status, request_id: requestId })
}

/** One line for a toast or an inline error. */
export async function apiErrorText(res: Response): Promise<string> {
  const error = await readApiError(res)
  if (error.unexpected && error.requestId && !error.message.includes(error.requestId)) {
    return `${error.message} Referentni broj: ${error.requestId}`
  }
  return error.message
}
