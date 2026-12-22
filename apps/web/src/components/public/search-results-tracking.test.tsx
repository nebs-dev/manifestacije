// @vitest-environment jsdom
import React, { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@/lib/analytics", async (original) => ({ ...(await original<typeof import("@/lib/analytics")>()), trackEvent: vi.fn() }))
import { trackEvent } from "@/lib/analytics"
import { resetSearchTrackingForTests, SearchResultsTracking } from "./search-results-tracking"

let container: HTMLDivElement, root: Root
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  container = document.createElement("div")
  document.body.append(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.mocked(trackEvent).mockReset()
  vi.unstubAllGlobals()
  resetSearchTrackingForTests()
})

describe("search results tracking on /eventi", () => {
  it("reports a search once, with its result count and length bucket but not its text", async () => {
    await act(async () => { root.render(<SearchResultsTracking query="ivana horvat koncert" filterKey="grad:osijek" resultCount={0} filterCount={1} />) })
    expect(trackEvent).toHaveBeenCalledTimes(1)
    const event = vi.mocked(trackEvent).mock.calls[0][0]
    expect(event).toEqual({ name: "search_results", params: { source_page: "/eventi", has_text: true, query_length: "11+", result_count: 0, zero_results: true, filter_count: 1 } })
    expect(JSON.stringify(event)).not.toMatch(/ivana|horvat/i)
  })

  it("does not repeat a search the visitor returns to in the same visit, but reports a new one", async () => {
    await act(async () => { root.render(<SearchResultsTracking query="jazz" filterKey="" resultCount={4} filterCount={0} />) })
    act(() => root.unmount())
    root = createRoot(container)
    await act(async () => { root.render(<SearchResultsTracking query="jazz" filterKey="" resultCount={4} filterCount={0} />) })
    await act(async () => { root.render(<SearchResultsTracking query="rock" filterKey="" resultCount={2} filterCount={0} />) })
    expect(vi.mocked(trackEvent).mock.calls.map(([event]) => (event.params as { result_count: number }).result_count)).toEqual([4, 2])
  })

  it("reports each filtered view, even when two of them find nothing", async () => {
    await act(async () => { root.render(<SearchResultsTracking query="" filterKey="kategorija:kazaliste" resultCount={0} filterCount={1} />) })
    await act(async () => { root.render(<SearchResultsTracking query="" filterKey="kategorija:sport" resultCount={0} filterCount={1} />) })
    expect(trackEvent).toHaveBeenCalledTimes(2)
  })

  it("reports nothing for the unfiltered list", async () => {
    await act(async () => { root.render(<SearchResultsTracking query="" filterKey="" resultCount={140} filterCount={0} />) })
    expect(trackEvent).not.toHaveBeenCalled()
  })
})
