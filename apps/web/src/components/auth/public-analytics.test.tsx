// @vitest-environment jsdom
import React, { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { PublicAnalytics, resetPublicAnalyticsForTests } from "./public-analytics"
import { resetGoogleTagForTests } from "@/lib/google-tag"
import { resetGoogleAnalyticsForTests, trackEvent } from "@/lib/analytics"
import { rememberLandingAttribution, resetLandingAttributionForTests } from "@/lib/attribution"

const nav = vi.hoisted(() => ({ path: "/eventi", query: "" }))
vi.mock("next/navigation", () => ({ usePathname: () => nav.path, useSearchParams: () => new URLSearchParams(nav.query) }))
vi.mock("next/script", () => ({ default: () => null }))
vi.mock("@/lib/consent", () => ({ getConsent: () => ({ analytics: true }) }))
vi.mock("@/lib/posthog/client", () => ({ captureAnalytics: vi.fn() }))

type Command = unknown[]
const commands = (): Command[] => ((window as unknown as { dataLayer?: IArguments[] }).dataLayer ?? []).map((args) => Array.from(args))
const pageViews = () => commands().filter((c) => c[0] === "event" && c[1] === "page_view")

let container: HTMLDivElement, root: Root
const show = async (url: string) => {
  window.history.replaceState(null, "", url)
  const parsed = new URL(url, window.location.origin)
  nav.path = parsed.pathname
  nav.query = parsed.searchParams.toString()
  await act(async () => root.render(<PublicAnalytics gaId="G-TEST" />))
}

describe("PublicAnalytics", () => {
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
    delete (window as unknown as { dataLayer?: unknown }).dataLayer
    resetPublicAnalyticsForTests(); resetGoogleTagForTests(); resetGoogleAnalyticsForTests(); resetLandingAttributionForTests()
    container = document.createElement("div"); document.body.append(container); root = createRoot(container)
  })
  afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals() })

  it("queues the landing campaign, then the configuration, then the page view, then the events the page held", async () => {
    // Landed from an ad, then moved on before consenting: the URL no longer carries the campaign.
    rememberLandingAttribution("https://manifestacije.hr/?utm_source=fb&utm_campaign=advent")
    window.history.replaceState(null, "", "/eventi?q=Ivana%20Horvat")
    // A page's own tracking runs before the tag mounts: it is held, not lost.
    trackEvent({ name: "search_results", params: { source_page: "/eventi", has_text: true, query_length: "11+", result_count: 3, zero_results: false, filter_count: 0 } })
    await show("/eventi?q=Ivana%20Horvat")
    const order = commands().map((c) => (c[0] === "event" ? `event:${c[1]}` : String(c[0])))
    expect(commands()[0]).toEqual(["set", { campaign_source: "fb", campaign_name: "advent" }])
    expect(order.indexOf("set")).toBeLessThan(order.indexOf("config"))
    expect(order.indexOf("config")).toBeLessThan(order.indexOf("event:page_view"))
    expect(order.indexOf("event:page_view")).toBeLessThan(order.indexOf("event:search_results"))
    expect(commands().find((c) => c[0] === "config")?.[2]).toMatchObject({ send_page_view: false })
    expect(JSON.stringify(commands())).not.toMatch(/Ivana|Horvat/)
  })

  it("sends a page view when a listing filter changes, not when only the search text does", async () => {
    await show("/eventi?q=jazz")
    await show("/eventi?q=blues")
    await show("/eventi?q=blues&kategorija=glazba")
    expect(pageViews().map((c) => (c[2] as { page_location: string }).page_location)).toEqual([
      `${window.location.origin}/eventi`,
      `${window.location.origin}/eventi?kategorija=glazba`,
    ])
  })

  it("reports the page again after the tag is unmounted and mounted on it (consent withdrawn, then given)", async () => {
    await show("/eventi")
    await act(async () => root.render(null))
    await show("/eventi")
    expect(pageViews()).toHaveLength(2)
  })

  it("mounts nothing on an excluded route", async () => {
    await show("/organizer/events?token=x")
    expect(commands()).toEqual([])
  })
})
