"use client"

import { noteEventNavigation, trackEvent, type RelatedSection } from "@/lib/analytics"
import Link from "next/link"
import type { ComponentProps } from "react"

import { prefetchEventImage } from "@/lib/event-image-prefetch"

type PrefetchEventLinkProps = ComponentProps<typeof Link> & {
  heroImage?: string
  /** Set on links in an event page's discovery section: counted as related_event_click. */
  related?: { eventSlug: string; section: RelatedSection; position: number }
}

export function PrefetchEventLink({
  heroImage,
  related,
  onClick,
  onPointerEnter,
  onFocus,
  onTouchStart,
  ...props
}: PrefetchEventLinkProps) {
  const warmImage = () => prefetchEventImage(heroImage)

  return (
    <Link
      {...props}
      onClick={(event) => {
        onClick?.(event)
        if (!event.defaultPrevented) noteEventNavigation(typeof props.href === "string" ? props.href : props.href.pathname ?? "", Boolean(related))
        if (!event.defaultPrevented && related) trackEvent({ name: "related_event_click", params: { event_slug: related.eventSlug, section: related.section, position: related.position } })
      }}
      onPointerEnter={(event) => {
        onPointerEnter?.(event)
        warmImage()
      }}
      onFocus={(event) => {
        onFocus?.(event)
        warmImage()
      }}
      onTouchStart={(event) => {
        onTouchStart?.(event)
        warmImage()
      }}
    />
  )
}
