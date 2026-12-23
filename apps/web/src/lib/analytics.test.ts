import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@next/third-parties/google", () => ({ sendGAEvent: vi.fn() }))
vi.mock("@/lib/posthog/client", () => ({ captureAnalytics: vi.fn() }))
const consent = vi.hoisted(() => ({ analytics: true }))
vi.mock("@/lib/consent", () => ({ getConsent: () => ({ analytics: consent.analytics, replay: false, decidedAt: "2026-12-22T10:00:00.000Z", version: 1 }) }))

import { sendGAEvent } from "@next/third-parties/google"
import { captureAnalytics } from "@/lib/posthog/client"
import { analyticsSourcePage, markGoogleAnalyticsAbsent, markGoogleAnalyticsReady, resetGoogleAnalyticsForTests, searchResultsParams, trackDiscoveryNavigation, trackEvent } from "./analytics"

const send = vi.mocked(sendGAEvent)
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
