"use client"

import Link from "next/link"
import type { ComponentProps } from "react"
import { trackEvent, type RelatedSection } from "@/lib/analytics"

type Props = Omit<ComponentProps<typeof Link>, "href"> & {
  href: string
  eventSlug: string
  section: RelatedSection
}

/** "See all" from an event page's discovery block, counted as related_listing_click. */
export function RelatedListingLink({ href, eventSlug, section, onClick, ...props }: Props) {
  return (
    <Link
      {...props}
      href={href}
      onClick={(event) => {
        onClick?.(event)
        // The destination's path only: a calendar date is not a visitor's input, but the rule is one shape everywhere.
        trackEvent({ name: "related_listing_click", params: { event_slug: eventSlug, section, destination: href.split("?", 1)[0] } })
      }}
    />
  )
}
