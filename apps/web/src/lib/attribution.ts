import type { CaptureResult } from "posthog-js"

/**
 * The campaign a visitor arrived with, held in memory until analytics is
 * allowed to use it.
 *
 * Google Analytics and PostHog start only after the visitor accepts analytics
 * (`lib/consent.ts`), and each reads the campaign from the page's own URL when
 * it starts. A visitor from an ad who opens an event before answering the
 * banner consents on a page whose URL no longer carries `utm_*`, and the visit
 * is counted as direct. This keeps the landing page's five `utm_*` values in a
 * module variable (never in storage, never sent anywhere) and hands them to
 * the tools once, and only once, they may run.
 *
 * Only the standard campaign keys are kept: click identifiers such as
 * `fbclid`/`gclid` and every other parameter (a search text, a token) are not.
 */

export const UTM_KEYS = ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term"] as const
export type UtmKey = (typeof UTM_KEYS)[number]
export type Attribution = Partial<Record<UtmKey, string>>

/** Longer values are not campaign names; they are dropped rather than cut. */
const MAX_VALUE_LENGTH = 100

export function attributionFromUrl(href: string): Attribution | null {
  let params: URLSearchParams
  try {
    params = new URL(href, "https://placeholder.invalid").searchParams
  } catch {
    return null
  }
  const found: Attribution = {}
  for (const key of UTM_KEYS) {
    const value = params.get(key)?.trim()
    if (value && value.length <= MAX_VALUE_LENGTH) found[key] = value
  }
  return Object.keys(found).length ? found : null
}

/** undefined: not yet read; null: the landing page carried no campaign. */
let landing: Attribution | null | undefined

/** Reads the landing page's campaign. The first call of a page load wins. */
export function rememberLandingAttribution(href = typeof window === "undefined" ? "" : window.location.href): void {
  if (landing !== undefined || !href) return
  landing = attributionFromUrl(href)
}

export function landingAttribution(): Attribution | null {
  return landing ?? null
}

/**
 * The landing campaign when the current URL has lost it; null when the tool
 * will read it from the URL itself, or when there was none.
 */
export function pendingAttribution(currentHref: string): Attribution | null {
  if (!landing) return null
  return attributionFromUrl(currentHref) ? null : landing
}

const GA_FIELD: Record<UtmKey, string> = {
  utm_source: "campaign_source",
  utm_medium: "campaign_medium",
  utm_campaign: "campaign_name",
  utm_content: "campaign_content",
  utm_term: "campaign_term",
}

/** The Google tag's campaign fields; setting them overrides the URL's utm_ values. */
export function gaCampaignFields(attribution: Attribution): Record<string, string> {
  return Object.fromEntries(
    UTM_KEYS.flatMap((key) => (attribution[key] ? [[GA_FIELD[key], attribution[key] as string]] : [])),
  )
}

/**
 * Queues `gtag('set', {campaign_*})` ahead of the Google tag's own `config`,
 * so its first page view carries the landing campaign. The tag processes its
 * queue in order once it loads. Returns whether anything was queued.
 */
export function queueGoogleCampaign(host: { dataLayer?: unknown[] }, currentHref: string): boolean {
  const pending = pendingAttribution(currentHref)
  if (!pending) return false
  const dataLayer = (host.dataLayer = host.dataLayer || [])
  // The Google tag reads `arguments` objects as commands, which is what gtag() pushes.
  const gtag = function (..._args: unknown[]) {
    dataLayer.push(arguments)
  }
  gtag("set", gaCampaignFields(pending))
  return true
}

/** A PostHog event with the landing campaign added when it carries none of its own. */
export function withLandingAttribution(event: CaptureResult | null): CaptureResult | null {
  // Replay snapshots skip the string redaction (posthog/privacy.ts), so a
  // campaign value holding an e-mail address would reach PostHog unredacted.
  if (!event || !landing || event.event === "$snapshot") return event
  const properties = event.properties ?? {}
  if (UTM_KEYS.some((key) => properties[key])) return event
  return { ...event, properties: { ...properties, ...landing } }
}

export function resetLandingAttributionForTests(): void {
  landing = undefined
}
