import { analyticsPageLocation, analyticsReferrer } from "@/lib/analytics-location"

/**
 * The Google tag's command queue, without @next/third-parties' loader.
 *
 * That loader runs `gtag('config', id)` with its defaults, which sends a
 * page_view carrying the browser's full address — `/eventi?q=<typed text>`
 * included — and lets the tag read that same address for every later hit.
 * Here the configuration turns the automatic page view off and hands the tag
 * a cleaned `page_location` instead (lib/analytics-location.ts); page views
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

/** Queues one command, exactly as Google's snippet does: the tag reads `arguments` objects. */
export function gtag(..._args: unknown[]): void {
  const target = host()
  if (!target) return
  const dataLayer = (target.dataLayer = target.dataLayer || [])
  // eslint-disable-next-line prefer-rest-params -- the tag only accepts an Arguments object
  dataLayer.push(arguments)
}

let lastLocation = ""

/** The configuration command: no automatic page view, the cleaned address. */
export function configureGoogleTag(gaId: string, href: string, referrer: string, origin: string): void {
  gtag("js", new Date())
  gtag("config", gaId, {
    send_page_view: false,
    page_location: analyticsPageLocation(href),
    page_referrer: analyticsReferrer(referrer, origin),
  })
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

export function resetGoogleTagForTests(): void {
  lastLocation = ""
}
