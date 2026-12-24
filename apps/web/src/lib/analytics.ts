import { gtag } from "@/lib/google-tag"
import { analyticsPageLocation } from "@/lib/analytics-location"
import { captureAnalytics } from "@/lib/posthog/client"
import { getConsent } from "@/lib/consent"

export type DiscoveryDestination = "/kalendar" | "/mapa" | "/ovaj-vikend"
export type DiscoverySourceComponent =
  | "hero_quick_link"
  | "calendar_teaser"
  | "map_teaser"
  | "quick_filter"
  | "navigation"

type DiscoveryParams = {
  source_page: string
  source_component: DiscoverySourceComponent
  destination: DiscoveryDestination
}

/** Where on an event page a related-event link sits (RelatedEventsSection). */
import type { RelatedSection } from "./event-discovery"

export type { RelatedSection }

export type SearchQueryLength = "0" | "1-2" | "3-5" | "6-10" | "11+"

// Event names and params for Google Analytics and PostHog; the catalogue,
// recommended key events and reports are in docs/analytics/tracking-plan.md.
// Keeping them here (instead of inline calls scattered through components)
// means every call site sends the same param shape, so reports can rely on a
// fixed schema. No event parameter carries what a visitor typed: search text
// is reduced to a length bucket (searchResultsParams), and the page address
// Google Analytics receives keeps only allowlisted parameters
// (lib/analytics-location.ts, lib/google-tag.ts), so /eventi?q=… is reported
// as /eventi.
type AnalyticsEvent =
  | { name: "home_search"; params: { has_text: boolean; has_city: boolean } }
  | { name: "filter_change"; params: { source_page: string; filter: string; action: "apply" | "remove" } }
  | { name: "filter_reset"; params: { source_page: string } }
  | { name: "calendar_date_select"; params: { view: string } }
  | { name: "map_city_search"; params: { result_count: number } }
  | { name: "search_results"; params: { source_page: string; has_text: boolean; query_length: SearchQueryLength; result_count: number; zero_results: boolean; filter_count: number } }
  | { name: "related_event_click"; params: { event_slug: string; section: RelatedSection; position: number } }
  | { name: "related_listing_click"; params: { event_slug: string; section: RelatedSection; destination: string } }
  | { name: "view_event_detail"; params: { event_slug: string; event_title: string } }
  | { name: "click_ticket_or_source"; params: { event_slug: string; event_title: string; link_type: "ticket" | "source"; url: string } }
  | { name: "click_map_or_directions"; params: { event_slug: string; event_title: string } }
  | { name: "share_event"; params: { event_slug: string; event_title: string; method: "native_share" | "copy_link" } }
  | { name: "calendar_clicked"; params: { event_slug: string; event_title: string } }
  | { name: "calendar_provider_selected"; params: { event_slug: string; event_title: string; provider: "google" | "ics" } }
  | { name: "newsletter_signup"; params: { location: string } }
  | { name: "submit_event_started"; params: { method: "manual" | "url" | "ai" } }
  | { name: "submit_event_completed"; params: { method: "manual" | "url" | "ai"; event_count?: number } }
  | { name: "organizer_registered"; params: Record<string, never> }
  | { name: "calendar_click"; params: DiscoveryParams }
  | { name: "map_click"; params: DiscoveryParams }
  | { name: "weekend_click"; params: DiscoveryParams }

/**
 * Sent to Google Analytics only. PostHog already counts a completed
 * submission on the server, for every organizer and whatever their consent
 * (`event_submitted`, apps/api organizer.controller.ts); a browser copy would
 * count the same submission twice there.
 */
const GOOGLE_ONLY = new Set<AnalyticsEvent["name"]>(["submit_event_completed"])

type Params = Record<string, string | number | boolean>

/**
 * Where on the site a visitor found an event, in a handful of fixed values:
 * the page type they clicked it on, or how they arrived when the event page is
 * where the visit began. Derived from our own route names only.
 */
export type DiscoveryContext =
  | "home" | "search" | "listing" | "calendar" | "map" | "city" | "region" | "category"
  | "related" | "event_page" | "organizer_page" | "other_page" | "external" | "direct"

/** Low-cardinality facts about the event an event-page action concerns. */
export type EventDimensions = { event_city: string; event_region: string; event_category: string }

/** The page type a pathname belongs to (`hasSearch`: the listing carried a search). */
export function discoveryContextForPath(pathname: string, hasSearch = false): DiscoveryContext {
  if (pathname === "/") return "home"
  if (pathname === "/eventi") return hasSearch ? "search" : "listing"
  if (/^\/(danas|ovaj-vikend|kamo-za-vikend|prosli-dogadaji)(\/|$)/.test(pathname)) return "listing"
  if (/^\/kalendar(\/|$)/.test(pathname)) return "calendar"
  if (/^\/mapa(\/|$)/.test(pathname)) return "map"
  if (/^\/gradovi\//.test(pathname)) return "city"
  if (/^\/regije\//.test(pathname)) return "region"
  if (/^\/kategorije\//.test(pathname)) return "category"
  if (/^\/organizatori\//.test(pathname)) return "organizer_page"
  if (/^\/eventi\/[^/]+/.test(pathname)) return "event_page"
  return "other_page"
}

/** The context of the click that is taking the visitor to an event page, until that page reports its view. */
let pendingEventNavigation: { slug: string; context: DiscoveryContext } | null = null
/** The event page now open, so its actions carry the same dimensions as its view. */
let currentEvent: { slug: string; params: EventDimensions & { discovery_context: DiscoveryContext } } | null = null

/** Called when a visitor clicks a link to an event page (PrefetchEventLink). */
export function noteEventNavigation(href: string, related: boolean): void {
  if (typeof window === "undefined") return
  const slug = /^\/eventi\/([^/?#]+)/.exec(href.replace(/^https?:\/\/[^/]+/, ""))?.[1]
  if (!slug) return
  const context = related ? "related" : discoveryContextForPath(window.location.pathname, new URLSearchParams(window.location.search).has("q"))
  pendingEventNavigation = { slug: decodeURIComponent(slug), context }
}

/** How the visit reached this event page, when no click on our site was seen. */
function arrivalContext(referrer: string, origin: string): DiscoveryContext {
  if (!referrer) return "direct"
  try {
    const url = new URL(referrer)
    if (url.origin !== origin) return "external"
    return discoveryContextForPath(url.pathname, url.searchParams.has("q"))
  } catch {
    return "direct"
  }
}

/** Called by EventDetailTracking before the page view of an event is sent. */
export function setCurrentEvent(slug: string, dimensions: EventDimensions): void {
  if (typeof window === "undefined") return
  const context = pendingEventNavigation?.slug === slug
    ? pendingEventNavigation.context
    : arrivalContext(document.referrer, window.location.origin)
  pendingEventNavigation = null
  currentEvent = { slug, params: { ...dimensions, discovery_context: context } }
}

export function resetEventContextForTests(): void {
  pendingEventNavigation = null
  currentEvent = null
}

/** Event-page actions that get the event's dimensions. */
const EVENT_SCOPED = new Set<AnalyticsEvent["name"]>([
  "view_event_detail", "click_ticket_or_source", "click_map_or_directions", "share_event",
  "calendar_clicked", "calendar_provider_selected",
])

/**
 * The Google tag mounts a render after the page itself on a fresh load (the
 * consent store reads as "undecided" while the page hydrates), so a page's
 * own tracking, which runs as it mounts, would reach a tag that is not there
 * yet and be lost: the landing page's view_event_detail above all. Events are
 * held in memory until the tag mounts, and only while the stored decision is
 * yes. Once mounted, the tag stays loaded for the rest of the visit; a
 * withdrawal switches it off (privacy-tools.tsx).
 */
let googleReady = false
/** On a page where the tag never mounts (/organizer, /admin, auth): nothing waits for it. */
let googleAbsent = false
const heldForGoogle: [string, Params][] = []
const MAX_HELD = 20

function sendToGoogle(name: string, eventParams: Params) {
  // The cleaned address of the page the event happened on, taken now: after
  // a client-side navigation the page's own events run before the new page
  // view is sent, and the tag would otherwise report the previous page.
  const params = typeof window !== "undefined" && window.location?.href
    ? { ...eventParams, page_location: analyticsPageLocation(window.location.href) }
    : eventParams
  if (googleReady) {
    gtag("event", name, params)
    return
  }
  if (googleAbsent) return
  if (heldForGoogle.length < MAX_HELD && getConsent()?.analytics === true) heldForGoogle.push([name, params])
}

/**
 * Called by PublicAnalytics on a route where the tag is not mounted. If the
 * tag loaded earlier in the visit it is still there and events keep going to
 * it; otherwise they are dropped instead of being held for a later public
 * page, where they would be reported under the wrong address.
 */
export function markGoogleAnalyticsAbsent(): void {
  if (googleReady) return
  googleAbsent = true
  heldForGoogle.length = 0
}

/** Called by PublicAnalytics once the tag has mounted. */
export function markGoogleAnalyticsReady(): void {
  googleReady = true
  googleAbsent = false
  const held = heldForGoogle.splice(0)
  if (getConsent()?.analytics !== true) return
  for (const [name, params] of held) {
    try {
      gtag("event", name, params)
    } catch { /* never blocks the page */ }
  }
}

export function resetGoogleAnalyticsForTests(): void {
  googleReady = false
  googleAbsent = false
  heldForGoogle.length = 0
}

/** An address as analytics may carry it: no query, no fragment. */
export function withoutQuery(url: string): string {
  return url.split(/[?#]/, 1)[0]
}

/**
 * Both tools are no-ops until the visitor accepts analytics: the Google tag
 * is not mounted and nothing is queued for it and PostHog is not started
 * (lib/posthog/client.ts).
 */
export function trackEvent(event: AnalyticsEvent): void {
  if (typeof window === "undefined") return
  const params: Params = { ...event.params }
  if (typeof params.url === "string") params.url = withoutQuery(params.url)
  if (EVENT_SCOPED.has(event.name) && currentEvent && params.event_slug === currentEvent.slug) Object.assign(params, currentEvent.params)
  try {
    sendToGoogle(event.name, params)
  } catch {
    // Analytics must never block navigation or another primary user action.
  }
  if (GOOGLE_ONLY.has(event.name)) return
  try {
    captureAnalytics(event.name, params)
  } catch {
    // Same rule for PostHog.
  }
}

function queryLengthBucket(length: number): SearchQueryLength {
  if (length === 0) return "0"
  if (length <= 2) return "1-2"
  if (length <= 5) return "3-5"
  if (length <= 10) return "6-10"
  return "11+"
}

/** A search's shape for analytics: whether there was text and how long, never the text. */
export function searchResultsParams({ query, resultCount, filterCount, sourcePage }: { query: string; resultCount: number; filterCount: number; sourcePage: string }) {
  const length = query.trim().length
  return {
    source_page: sourcePage,
    has_text: length > 0,
    query_length: queryLengthBucket(length),
    result_count: resultCount,
    zero_results: resultCount === 0,
    filter_count: filterCount,
  }
}

export function trackDiscoveryNavigation(params: DiscoveryParams): void {
  if (params.destination === "/kalendar") {
    trackEvent({ name: "calendar_click", params })
  } else if (params.destination === "/mapa") {
    trackEvent({ name: "map_click", params })
  } else {
    trackEvent({ name: "weekend_click", params })
  }
}

export function analyticsSourcePage(pathname: string | null): string {
  return pathname === "/" ? "home" : pathname || "unknown"
}
