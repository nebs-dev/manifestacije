"use client"

import { useEffect } from "react"
import { searchResultsParams, trackEvent } from "@/lib/analytics"

/**
 * Searches and filtered views already reported in this visit. In memory only:
 * a visitor who goes back to the same results is not a second search.
 */
const reported = new Set<string>()

export function resetSearchTrackingForTests(): void {
  reported.clear()
}

/**
 * Reports a search or filtered view of /eventi as search_results: whether it
 * had text and how long, how many filters, how many results. The text and
 * which filters were chosen (filterKey) only form the in-memory key above;
 * neither is sent (searchResultsParams). Renders nothing.
 */
export function SearchResultsTracking({ query, filterKey, resultCount, filterCount }: { query: string; filterKey: string; resultCount: number; filterCount: number }) {
  useEffect(() => {
    const text = query.trim()
    if (!text && filterCount === 0) return
    const key = JSON.stringify([text.toLocaleLowerCase("hr-HR"), filterKey, resultCount])
    if (reported.has(key)) return
    reported.add(key)
    trackEvent({ name: "search_results", params: searchResultsParams({ query: text, resultCount, filterCount, sourcePage: "/eventi" }) })
  }, [query, filterKey, resultCount, filterCount])
  return null
}
