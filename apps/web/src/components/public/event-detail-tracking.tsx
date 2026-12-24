"use client"

import { useEffect } from "react"
import { setCurrentEvent, trackEvent, type EventDimensions } from "@/lib/analytics"

/**
 * Fires view_event_detail once on mount, with the event's city, region and
 * category and how the visitor found it; the page's later actions carry the
 * same dimensions. Renders nothing.
 */
export function EventDetailTracking({ slug, title, dimensions }: { slug: string; title: string; dimensions: EventDimensions }) {
  useEffect(() => {
    setCurrentEvent(slug, dimensions)
    trackEvent({ name: "view_event_detail", params: { event_slug: slug, event_title: title } })
    // Only re-fire if the underlying event actually changes (e.g. client nav
    // between two event detail pages without a full remount).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slug])

  return null
}
