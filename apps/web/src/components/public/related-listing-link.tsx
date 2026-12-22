"use client"

import Link from "next/link"
import type { ComponentProps } from "react"
import { trackEvent, withoutQuery, type RelatedSection } from "@/lib/analytics"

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
        trackEvent({ name: "related_listing_click", params: { event_slug: eventSlug, section, destination: withoutQuery(href) } })
      }}
    />
  )
}
