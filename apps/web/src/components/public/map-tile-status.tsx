import type { TilePhase } from "@/lib/tile-status"

export const TILES_UNAVAILABLE_MESSAGE = "Podloga karte trenutno nije dostupna. Događaji su i dalje prikazani."

/**
 * A small notice over the map about its background tiles. It never blocks the
 * markers or the map's controls (pointer-events: none) and shows nothing once
 * the tiles are in.
 */
export function MapTileNotice({ phase }: { phase: TilePhase }) {
  if (phase === "ready") return null
  const failed = phase === "failed" || phase === "unavailable"
  return (
    <div className="pointer-events-none absolute inset-x-0 top-3 z-[1000] flex justify-center px-3">
      <p
        role="status"
        className="rounded-full border border-border bg-background/95 px-4 py-1.5 text-center text-xs font-medium text-foreground shadow-poster"
      >
        {failed ? TILES_UNAVAILABLE_MESSAGE : "Učitavanje karte…"}
      </p>
    </div>
  )
}
