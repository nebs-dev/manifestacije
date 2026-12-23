import { analyticsPageLocation, analyticsReferrer } from "@/lib/analytics-location"

/**
 * The Google tag's command queue, without @next/third-parties' loader.
 *
 * That loader runs `gtag('config', id)` with its defaults, which sends a
 * page_view carrying the browser's full address — `/eventi?q=<typed text>`
 * included — and lets the tag read that same address for every later hit.
 * Here the configuration turns the automatic page view off and sets a
 * cleaned `page_location` instead (lib/analytics-location.ts); page views
 * are then sent by PublicAnalytics, one per route, each with the cleaned
 * address and the previous page as referrer.
 *
 * One GA4 setting still decides part of this: "Page changes based on browser
 * history events" in the data stream's enhanced measurement sends its own
 * page view on client-side navigation, outside this code. It has to be off
 * (docs/analytics/tracking-plan.md); the `q` redaction setting stays as a
 * second line.
 */
type DataLayerHost = { dataLayer?: unknown[] }

function host(): DataLayerHost | undefined {
  return typeof window === "undefined" ? undefined : (window as unknown as DataLayerHost)
}

/**
 * The command function for one page's data layer, exactly as Google's snippet
 * defines it: the tag reads `arguments` objects, not arrays.
 */
export function gtagFor(target: { dataLayer?: unknown[] }): (...args: unknown[]) => void {
  return function (..._args: unknown[]) {
    ;(target.dataLayer = target.dataLayer || []).push(arguments)
  }
}

/** Queues one command on this page's tag; nothing on the server. */
export function gtag(...args: unknown[]): void {
  const target = host()
  if (target) gtagFor(target)(...args)
}

let lastLocation = ""

/**
 * The configuration command, with no automatic page view. The cleaned address
 * is `set` before it, not passed in it: a value in `config` outranks every
 * later `set`, so the tag's own events (scroll, engagement) and ours would
 * keep the entry page's address after a client-side navigation.
 */
export function configureGoogleTag(gaId: string, href: string, referrer: string, origin: string): void {
  gtag("set", { page_location: analyticsPageLocation(href), page_referrer: analyticsReferrer(referrer, origin) })
  gtag("js", new Date())
  gtag("config", gaId, { send_page_view: false })
}

/**
 * One page view for the page now shown. The cleaned address is also `set`, so
 * every event sent while this page is open — ours and the tag's own enhanced
 * measurement — reports it instead of the browser's address. Repeated calls
 * for the same cleaned address (a search typed into the same listing) send
 * nothing: they are one page to analytics.
 */
export function sendGooglePageView(href: string, origin: string, initialReferrer: string, title?: string): boolean {
  const location = analyticsPageLocation(href)
  if (location === lastLocation) return false
  const referrer = lastLocation || analyticsReferrer(initialReferrer, origin)
  lastLocation = location
  gtag("set", { page_location: location, page_referrer: referrer })
  gtag("event", "page_view", { page_location: location, page_referrer: referrer, ...(title ? { page_title: title } : {}) })
  return true
}

/**
 * Forgets the page last reported, so the next call reports the page again:
 * used when the tag is unmounted (consent withdrawn, an excluded route), so a
 * visitor who consents again on the same page is counted.
 */
export function forgetGooglePageView(): void {
  lastLocation = ""
}

export const resetGoogleTagForTests = forgetGooglePageView
