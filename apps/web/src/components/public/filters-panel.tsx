"use client"

import { useState } from "react"
import { SlidersHorizontal, X } from "lucide-react"
import { EventFilters, EventSearchBox } from "@/components/public/event-filters"
import type { PublicCategory } from "@/lib/public-api"

export function FiltersPanel({
  categories,
  categoryCounts,
}: {
  categories?: PublicCategory[]
  categoryCounts?: Record<string, number>
}) {
  const [open, setOpen] = useState(false)

  return (
    <>
      {/* Desktop */}
      <aside className="hidden md:block">
        <div className="sticky top-24 rounded-2xl border border-border bg-card p-5 shadow-poster">
          <EventFilters categories={categories} categoryCounts={categoryCounts} />
        </div>
      </aside>

      {/* Phone: the search is a visible input above the results and needs no
          drawer; "Filtri" opens the remaining filters. One search per screen:
          the drawer leaves its own out, and the sidebar above is md and up. */}
      <div data-testid="events-mobile-search" className="flex flex-col items-start gap-3 md:hidden">
        <div className="w-full"><EventSearchBox /></div>
        <button
          onClick={() => setOpen(true)}
          className="inline-flex min-h-11 items-center gap-2 rounded-full border border-border bg-card px-4 py-2 text-sm font-medium shadow-poster"
        >
          <SlidersHorizontal className="size-4" aria-hidden />
          Filtri
        </button>
      </div>

      {/* Mobile drawer */}
      {open && (
        <div className="fixed inset-0 z-50 md:hidden">
          <button
            className="absolute inset-0 bg-ink/50 backdrop-blur-sm"
            aria-label="Zatvori filtre"
            onClick={() => setOpen(false)}
          />
          <div className="absolute inset-y-0 left-0 flex w-[88%] max-w-sm flex-col bg-background shadow-poster-lg">
            <div className="flex items-center justify-between border-b border-border px-5 py-4">
              <span className="font-heading text-lg font-semibold">Filtri</span>
              <button onClick={() => setOpen(false)} aria-label="Zatvori" className="inline-flex size-11 items-center justify-center rounded-full hover:bg-muted">
                <X className="size-5" aria-hidden />
              </button>
            </div>
            <div className="flex-1 overflow-y-auto px-5 py-6">
              <EventFilters categories={categories} categoryCounts={categoryCounts} hideSearch />
            </div>
            <div className="border-t border-border p-4">
              <button
                onClick={() => setOpen(false)}
                className="min-h-11 w-full rounded-full bg-primary py-3 text-sm font-semibold text-primary-foreground"
              >
                Prikaži rezultate
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  )
}
