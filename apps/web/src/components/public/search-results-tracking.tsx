"use client"

import { useEffect } from "react"
import { searchResultsParams, trackEvent } from "@/lib/analytics"

/**
 * Searches and filtered views already reported in this visit. In memory only:
 * a visitor who goes back to the same results is not a second search.
 */
const reported = new Set<string>()

/**
 * Reports a search or filtered view of /eventi as search_results: whether it
 * had text and how long, how many filters, how many results. The text itself
 * only forms the in-memory key above; it is never sent (searchResultsParams).
 * Renders nothing.
 */
export function SearchResultsTracking({ query, resultCount, filterCount }: { query: string; resultCount: number; filterCount: number }) {
  useEffect(() => {
    const text = query.trim()
    if (!text && filterCount === 0) return
    const key = JSON.stringify([text.toLocaleLowerCase("hr-HR"), filterCount, resultCount])
    if (reported.has(key)) return
    reported.add(key)
    trackEvent({ name: "search_results", params: searchResultsParams({ query: text, resultCount, filterCount, sourcePage: "/eventi" }) })
  }, [query, resultCount, filterCount])
  return null
}
