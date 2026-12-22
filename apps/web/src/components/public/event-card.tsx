import { eventTimeLabel } from "@/lib/event-end"
import { plainExcerpt } from "@/lib/excerpt"
import { MapPin } from "lucide-react"
import type { CroEvent } from "@/lib/data"
import { EventPoster } from "@/components/public/event-poster"
import { DateBadge } from "@/components/public/date-badge"
import { CategoryBadge, PriceBadge } from "@/components/public/badges"
import { publicAddressLine } from "@/lib/location-display"
import { cn } from "@/lib/utils"
import { eventCardDateDisplay } from "./event-card-display"
import { visibleCardCategories } from "./card-chips"
import { PrefetchEventLink } from "./prefetch-event-link"

interface EventCardProps {
  event: CroEvent
  className?: string
  displayDate?: string
  priorityImage?: boolean
  imageSizes?: string
  returnTo?: string
  related?: boolean
  /** Shown in the past events archive (PUB-06). */
  ended?: boolean
}

export function EventCard({ event, className, displayDate, priorityImage, imageSizes, returnTo, related, ended }: EventCardProps) {
  const dateForCard = eventCardDateDisplay(event.date, displayDate)
  const locationLabel = publicAddressLine(event.address, event.city, event.venue) ?? event.city
  const href = returnTo ? `/eventi/${event.slug}?returnTo=${encodeURIComponent(returnTo)}` : `/eventi/${event.slug}`
  const { shown, hidden, hiddenLabel } = visibleCardCategories(
    event.categories.length > 0 ? event.categories : [{ slug: event.category, name: event.category }],
  )
  return (
    <PrefetchEventLink
      href={href}
      relatedEventSlug={related ? event.slug : undefined}
      heroImage={event.heroImage ?? event.image}
      className={cn(
        "group flex h-full flex-col overflow-hidden rounded-3xl border border-border bg-card text-card-foreground shadow-poster transition-all duration-300 [contain-intrinsic-size:420px] [content-visibility:auto] hover:-translate-y-1 hover:shadow-poster-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        className,
      )}
    >
      <div className="relative aspect-[4/3] overflow-hidden">
        <div className="absolute inset-0 transition-transform duration-500 group-hover:scale-105">
          <EventPoster
            image={event.image}
            title={event.title}
            alt={event.title}
            category={event.category}
            priority={priorityImage}
            sizes={imageSizes}
          />
        </div>
        {event.image && (
          <div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/45 via-transparent to-transparent" />
        )}
        <div className="absolute left-4 top-4">
          <DateBadge date={dateForCard.date} size="md" />
        </div>
        <div className="absolute right-4 top-4">
          {ended && <span className="rounded-full bg-ink/80 px-3 py-1 text-xs font-semibold text-ink-foreground backdrop-blur">Završeno</span>}
        </div>
      </div>

      <div className="flex flex-1 flex-col gap-3 p-5">
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <span className="shrink-0 font-medium text-accent-foreground/90">
            {dateForCard.weekday}
          </span>
          {!event.allDay && (
            <>
              <span aria-hidden>·</span>
              <span className="shrink-0">{eventTimeLabel(event)}</span>
            </>
          )}
          {!ended && (
            <div className="ml-auto min-w-0 max-w-[60%]">
              <PriceBadge free={event.free} price={event.price} clamp />
            </div>
          )}
        </div>

        <h3 className="line-clamp-2 break-words font-heading text-xl font-semibold leading-snug text-pretty transition-colors group-hover:text-primary">
          {event.title}
        </h3>

        <div className="flex items-center gap-1.5 text-sm text-muted-foreground">
          <MapPin className="size-4 shrink-0 text-primary/70" />
          <span className="truncate">
            {locationLabel}
          </span>
        </div>

        <p className="line-clamp-2 text-sm leading-relaxed text-muted-foreground">
          {plainExcerpt(event.description, 220)}
        </p>

        <div className="mt-auto flex min-w-0 flex-nowrap items-center gap-2 overflow-hidden pt-2">
          {shown.map((c) => (
            <CategoryBadge key={c.slug} category={c.slug} label={c.name} className="min-w-0 shrink" />
          ))}
          {hidden > 0 && (
            <span className="inline-flex shrink-0 items-center rounded-full border border-border bg-secondary px-2.5 py-1 text-xs font-medium text-secondary-foreground">
              <span aria-hidden>+{hidden}</span>
              <span className="sr-only">{hiddenLabel}</span>
            </span>
          )}
        </div>
      </div>
    </PrefetchEventLink>
  )
}
