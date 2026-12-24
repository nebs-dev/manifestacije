import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@/lib/google-tag", () => ({ gtag: vi.fn() }))
vi.mock("@/lib/posthog/client", () => ({ captureAnalytics: vi.fn() }))
const consent = vi.hoisted(() => ({ analytics: true }))
vi.mock("@/lib/consent", () => ({ getConsent: () => ({ analytics: consent.analytics, replay: false, decidedAt: "2026-12-22T10:00:00.000Z", version: 1 }) }))

import { gtag } from "@/lib/google-tag"
import { captureAnalytics } from "@/lib/posthog/client"
import { analyticsSourcePage, discoveryContextForPath, markGoogleAnalyticsAbsent, markGoogleAnalyticsReady, noteEventNavigation, resetEventContextForTests, resetGoogleAnalyticsForTests, searchResultsParams, setCurrentEvent, trackDiscoveryNavigation, trackEvent } from "./analytics"

const send = vi.mocked(gtag)
const capture = vi.mocked(captureAnalytics)

describe("discovery analytics", () => {
  beforeEach(() => {
    vi.stubGlobal("window", {})
    send.mockReset()
    capture.mockReset()
    markGoogleAnalyticsReady()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it.each([
    ["/kalendar", "calendar_click"],
    ["/mapa", "map_click"],
    ["/ovaj-vikend", "weekend_click"],
  ] as const)("maps %s to %s with exact shared parameters", (destination, name) => {
    trackDiscoveryNavigation({
      source_page: "home",
      source_component: "hero_quick_link",
      destination,
    })

    expect(send).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledWith("event", name, {
      source_page: "home",
      source_component: "hero_quick_link",
      destination,
    })
  })

  it("does nothing during server rendering", () => {
    vi.unstubAllGlobals()
    trackDiscoveryNavigation({
      source_page: "home",
      source_component: "calendar_teaser",
      destination: "/kalendar",
    })
    expect(send).not.toHaveBeenCalled()
  })

  it("swallows analytics failures", () => {
    send.mockImplementationOnce(() => {
      throw new Error("gtag unavailable")
    })
    expect(() => trackDiscoveryNavigation({
      source_page: "home",
      source_component: "map_teaser",
      destination: "/mapa",
    })).not.toThrow()
  })

  it("uses home for root and pathname elsewhere", () => {
    expect(analyticsSourcePage("/")).toBe("home")
    expect(analyticsSourcePage("/eventi")).toBe("/eventi")
    expect(analyticsSourcePage(null)).toBe("unknown")
  })
})

describe("one event, both consented tools", () => {
  beforeEach(() => {
    vi.stubGlobal("window", {})
    send.mockReset()
    capture.mockReset()
    markGoogleAnalyticsReady()
  })
  afterEach(() => vi.unstubAllGlobals())

  it("sends a named event to Google Analytics and PostHog with the same parameters", () => {
    trackEvent({ name: "share_event", params: { event_slug: "advent", event_title: "Advent", method: "copy_link" } })
    expect(send).toHaveBeenCalledWith("event", "share_event", { event_slug: "advent", event_title: "Advent", method: "copy_link" })
    expect(capture).toHaveBeenCalledWith("share_event", { event_slug: "advent", event_title: "Advent", method: "copy_link" })
  })

  it("keeps a completed submission out of PostHog, which counts it on the server as event_submitted", () => {
    trackEvent({ name: "submit_event_completed", params: { method: "manual" } })
    expect(send).toHaveBeenCalledTimes(1)
    expect(capture).not.toHaveBeenCalled()
  })

  it("sends an outbound link without its query or fragment", () => {
    trackEvent({ name: "click_ticket_or_source", params: { event_slug: "a", event_title: "A", link_type: "ticket", url: "https://tickets.example/buy?session=abc&email=x@y.hr#top" } })
    expect(send.mock.calls[0][2]).toMatchObject({ url: "https://tickets.example/buy", link_type: "ticket" })
    expect(capture.mock.calls[0][1]).toMatchObject({ url: "https://tickets.example/buy" })
  })

  it("survives a PostHog failure", () => {
    capture.mockImplementationOnce(() => { throw new Error("down") })
    expect(() => trackEvent({ name: "filter_reset", params: { source_page: "/eventi" } })).not.toThrow()
    expect(send).toHaveBeenCalled()
  })
})

describe("search results, without the search text", () => {
  it.each([
    ["", "0"], ["ab", "1-2"], ["jaz", "3-5"], ["advent u", "6-10"], ["novogodišnji koncert", "11+"],
  ])("buckets %j as %s", (query, bucket) => {
    expect(searchResultsParams({ query, resultCount: 3, filterCount: 0, sourcePage: "/eventi" }).query_length).toBe(bucket)
  })

  it("reports zero results and never carries the text itself", () => {
    const params = searchResultsParams({ query: "  Ivana Horvat 091 234 5678 ", resultCount: 0, filterCount: 2, sourcePage: "/eventi" })
    expect(params).toEqual({ source_page: "/eventi", has_text: true, query_length: "11+", result_count: 0, zero_results: true, filter_count: 2 })
    expect(JSON.stringify(params)).not.toMatch(/Ivana|091/)
  })
})

describe("events tracked before the Google tag has mounted", () => {
  beforeEach(() => {
    vi.stubGlobal("window", {})
    send.mockReset()
    resetGoogleAnalyticsForTests()
    consent.analytics = true
  })
  afterEach(() => vi.unstubAllGlobals())

  it("holds them, with a stored yes, and sends them in order once the tag is there", () => {
    trackEvent({ name: "view_event_detail", params: { event_slug: "a", event_title: "A" } })
    trackEvent({ name: "filter_reset", params: { source_page: "/eventi" } })
    expect(send).not.toHaveBeenCalled()
    markGoogleAnalyticsReady()
    expect(send.mock.calls.map((call) => call[1])).toEqual(["view_event_detail", "filter_reset"])
    markGoogleAnalyticsReady()
    expect(send).toHaveBeenCalledTimes(2)
  })

  it("holds nothing without a yes", () => {
    consent.analytics = false
    trackEvent({ name: "view_event_detail", params: { event_slug: "a", event_title: "A" } })
    consent.analytics = true
    markGoogleAnalyticsReady()
    expect(send).not.toHaveBeenCalled()
  })
  it("drops, rather than carries to a later public page, what a page without the tag tracked", () => {
    // An organizer opens /organizer/register directly: the tag never mounts there.
    markGoogleAnalyticsAbsent()
    trackEvent({ name: "organizer_registered", params: {} })
    markGoogleAnalyticsReady()
    expect(send).not.toHaveBeenCalled()
  })

  it("keeps sending on a page without the tag once the tag loaded earlier in the visit", () => {
    markGoogleAnalyticsReady()
    markGoogleAnalyticsAbsent()
    trackEvent({ name: "organizer_registered", params: {} })
    expect(send.mock.calls.map((call) => call[1])).toEqual(["organizer_registered"])
  })
})

describe("event dimensions and discovery context", () => {
  const dims = { event_city: "dakovo", event_region: "slavonija", event_category: "glazba" }
  beforeEach(() => {
    vi.stubGlobal("window", { location: { pathname: "/eventi", search: "?q=Ivana%20Horvat", origin: "https://manifestacije.hr", href: "https://manifestacije.hr/eventi?q=Ivana%20Horvat&kategorija=glazba" } })
    vi.stubGlobal("document", { referrer: "" })
    send.mockReset()
    capture.mockReset()
    resetEventContextForTests()
    markGoogleAnalyticsReady()
  })
  afterEach(() => vi.unstubAllGlobals())

  it("adds the event's city, region, category and where it was clicked to the view and to later actions on the page", () => {
    noteEventNavigation("/eventi/kune-koncert", false)
    setCurrentEvent("kune-koncert", dims)
    trackEvent({ name: "view_event_detail", params: { event_slug: "kune-koncert", event_title: "Kune" } })
    trackEvent({ name: "share_event", params: { event_slug: "kune-koncert", event_title: "Kune", method: "copy_link" } })
    for (const call of [capture.mock.calls[0][1], capture.mock.calls[1][1]]) {
      expect(call).toMatchObject({ ...dims, discovery_context: "search" })
    }
    // Never the search text: neither in the parameters nor in the reported address.
    expect(JSON.stringify(send.mock.calls)).not.toMatch(/Ivana|Horvat/)
    expect(send.mock.calls[0][2]).toMatchObject({ page_location: "https://manifestacije.hr/eventi?kategorija=glazba" })
  })

  it("marks a related-event click as related and an arrival from another site as external", () => {
    noteEventNavigation("/eventi/a", true)
    setCurrentEvent("a", dims)
    trackEvent({ name: "view_event_detail", params: { event_slug: "a", event_title: "A" } })
    expect(capture.mock.calls[0][1]).toMatchObject({ discovery_context: "related" })

    vi.stubGlobal("document", { referrer: "https://www.google.com/search?q=koncert" })
    setCurrentEvent("b", dims)
    trackEvent({ name: "view_event_detail", params: { event_slug: "b", event_title: "B" } })
    expect(capture.mock.calls[1][1]).toMatchObject({ discovery_context: "external" })
  })

  it("does not put one event's dimensions on another event's action", () => {
    setCurrentEvent("a", dims)
    trackEvent({ name: "share_event", params: { event_slug: "other", event_title: "O", method: "copy_link" } })
    expect(capture.mock.calls[0][1]).not.toHaveProperty("event_city")
  })

  it.each([
    ["/", false, "home"], ["/eventi", true, "search"], ["/eventi", false, "listing"], ["/kalendar", false, "calendar"],
    ["/mapa", false, "map"], ["/gradovi/osijek", false, "city"], ["/kategorije/glazba", false, "category"],
    ["/eventi/neki-dogadaj", false, "event_page"], ["/pravila-privatnosti", false, "other_page"],
  ] as const)("classifies %s (search: %s) as %s", (path, search, context) => {
    expect(discoveryContextForPath(path, search)).toBe(context)
  })
})
