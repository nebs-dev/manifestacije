import { ArrowRight, MapPin } from "lucide-react"
import type { DiscoverySectionData } from "@/lib/event-discovery"
import { eventTimeLabel } from "@/lib/event-end"
import { DateBadge } from "./date-badge"
import { PrefetchEventLink } from "./prefetch-event-link"
import { RelatedListingLink } from "./related-listing-link"

/**
 * An event page's "what else" block (lib/event-discovery.ts). Compact rows
 * instead of poster cards: up to eight events fit in less height on a phone
 * than the three large cards it replaces, and no extra image is downloaded.
 */
export function RelatedEventsSection({ eventSlug, sections }: { eventSlug: string; sections: DiscoverySectionData[] }) {
  if (!sections.length) return null
  return (
    <section aria-labelledby="related-events-heading" className="mt-16 border-t border-border pt-12">
      <h2 id="related-events-heading" className="sr-only">Još događanja</h2>
      <div className="grid grid-cols-1 gap-10 lg:grid-cols-2">
        {sections.map((section) => (
          <section key={section.id} aria-labelledby={`related-${section.id}`}>
            <h3 id={`related-${section.id}`} className="mb-4 font-heading text-xl font-semibold">{section.title}</h3>
            <ul className="divide-y divide-border rounded-2xl border border-border bg-card">
              {section.events.map((event, index) => (
                <li key={event.slug}>
                  <PrefetchEventLink
                    href={`/eventi/${event.slug}`}
                    heroImage={event.heroImage ?? event.image}
                    related={{ eventSlug: event.slug, section: section.id, position: index + 1 }}
                    className="group flex min-h-[4.5rem] items-center gap-4 px-4 py-3 transition-colors hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  >
                    <DateBadge date={event.date} size="sm" className="shrink-0 shadow-none ring-1 ring-border" />
                    <span className="min-w-0 flex-1">
                      <span className="line-clamp-2 font-medium leading-snug text-pretty group-hover:text-primary">{event.title}</span>
                      <span className="mt-0.5 flex items-center gap-1 text-sm text-muted-foreground">
                        <MapPin className="size-3.5 shrink-0" aria-hidden />
                        <span className="truncate">
                          {event.city}
                          {!event.allDay && event.time ? ` · ${eventTimeLabel(event)}` : ""}
                        </span>
                      </span>
                    </span>
                  </PrefetchEventLink>
                </li>
              ))}
            </ul>
            {section.link && (
              <RelatedListingLink
                href={section.link.href}
                eventSlug={eventSlug}
                section={section.id}
                className="mt-3 inline-flex min-h-11 items-center gap-1.5 text-sm font-semibold text-primary hover:underline"
              >
                {section.link.label} <ArrowRight className="size-4" aria-hidden />
              </RelatedListingLink>
            )}
          </section>
        ))}
      </div>
    </section>
  )
}
