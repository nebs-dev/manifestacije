"use client"

import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react"
import { MapContainer, TileLayer, Marker, Popup, useMap, useMapEvents } from "react-leaflet"
import L from "leaflet"
import {
  APPROXIMATE_LOCATION, buildClusterIndex, CROATIA_BOUNDS, clusterAriaLabel, eventsLabel, clusterExpansionZoom, clustersIn, eventSetKey, isApproximate, MAP_MAX_ZOOM, siteAriaLabel, viewportFor,
  type MapItem,
} from "@/lib/map-clusters"
import { coordsFor, priceLabel, regionName, type CroEvent } from "@/lib/data"
import { PrefetchEventLink } from "./prefetch-event-link"
import { cartoBasemapUrl } from "@/lib/carto-basemap"
import { initialTileState, tileReducer, TILE_TIMEOUT_MS } from "@/lib/tile-status"
import { MapTileNotice } from "./map-tile-status"

const tileUrl = cartoBasemapUrl(process.env.NEXT_PUBLIC_CARTO_BASEMAP_KEY)
if (!tileUrl) {
  console.warn("[mapa] NEXT_PUBLIC_CARTO_BASEMAP_KEY is missing; CARTO tiles are disabled.")
}

/** A dashed, paler pin says the place in the town is not known. */
function markerIcon(active: boolean, count?: number, approximate = false) {
  const fill = active ? "oklch(0.79 0.135 67)" : "oklch(0.38 0.088 256)"
  const scale = active ? "scale(1.15)" : "scale(1)"
  const html = `
    <div style="transform: ${scale}; transform-origin: 50% 100%; transition: transform .15s;">
      <svg width="34" height="44" viewBox="0 0 34 44" fill="none" xmlns="http://www.w3.org/2000/svg">
        <path d="M17 0C7.6 0 0 7.5 0 16.8 0 29.4 17 44 17 44s17-14.6 17-27.2C34 7.5 26.4 0 17 0Z" fill="${fill}"${approximate ? ' fill-opacity="0.55" stroke="' + fill + '" stroke-width="2" stroke-dasharray="4 3"' : ""}/>
        <circle cx="17" cy="16.5" r="${count ? 10 : 6}" fill="white"/>${count ? `<text x="17" y="21" text-anchor="middle" font-size="12" font-weight="700" fill="${fill}" font-family="sans-serif">${count > 99 ? "99+" : count}</text>` : ""}
      </svg>
    </div>`
  return L.divIcon({
    html,
    className: "cro-marker",
    iconSize: [34, 44],
    iconAnchor: [17, 44],
  })
}

function clusterIcon(count: number) {
  const size = count >= 100 ? 52 : count >= 10 ? 46 : 40
  const html = `<div style="width:${size}px;height:${size}px;border-radius:9999px;background:oklch(0.38 0.088 256);color:white;border:3px solid oklch(0.79 0.135 67);display:flex;align-items:center;justify-content:center;font:700 14px sans-serif;box-shadow:0 2px 6px rgb(0 0 0 / .3)">${count}</div>`
  return L.divIcon({ html, className: "cro-cluster", iconSize: [size, size], iconAnchor: [size / 2, size / 2] })
}

function FlyTo({ event }: { event?: CroEvent }) {
  const map = useMap()
  useEffect(() => {
    if (event) {
      map.flyTo(coordsFor(event), Math.max(map.getZoom(), 11), { duration: 0.8 })
    }
  }, [event, map])
  return null
}

/**
 * Fit the viewport to the filtered set, but only when the set itself changes
 * (stable slug key) — never on selection, popup open or re-render. A resolved
 * city search (CityView) owns the viewport while it is active.
 */
function FitToEvents({ events, cityActive }: { events: CroEvent[]; cityActive: boolean }) {
  const map = useMap()
  const key = cityActive ? "city" : eventSetKey(events)
  const applied = useRef<string | null>(null)
  const latest = useRef(events)
  latest.current = events
  useEffect(() => {
    if (applied.current === key) return
    const first = applied.current === null
    applied.current = key
    if (key === "city") return
    const view = viewportFor(latest.current)
    const options = { animate: !first, padding: [40, 40] as [number, number] }
    if (view.kind === "point") map.setView(view.center, view.zoom, { animate: !first })
    else map.fitBounds(view.bounds, { ...options, maxZoom: view.maxZoom })
  }, [key, map])
  return null
}

function CityView({ center }: { center?: [number, number] }) {
  const map = useMap()
  useEffect(() => {
    if (center) map.flyTo(center, 12, { duration: 0.5 })
  }, [center, map])
  return null
}

export default function DiscoveryMap({
  events,
  selected,
  onSelect,
  cityCenter,
}: {
  cityCenter?: [number, number]
  events: CroEvent[]
  selected?: string
  onSelect: (slug: string) => void
}) {
  const selectedEvent = useMemo(() => events.find((e) => e.slug === selected), [events, selected])

  const [tiles, dispatchTile] = useReducer(tileReducer, Boolean(tileUrl), initialTileState)
  // A hung connection fires no tile event at all: report it after a while.
  useEffect(() => {
    if (tiles.phase !== "loading") return
    const timer = setTimeout(() => dispatchTile("timeout"), TILE_TIMEOUT_MS)
    return () => clearTimeout(timer)
  }, [tiles.phase])

  return (
    <div className="relative h-full w-full">
      <MapContainer
        bounds={CROATIA_BOUNDS}
        maxZoom={MAP_MAX_ZOOM}
        scrollWheelZoom
        className="h-full w-full"
        style={{ background: "oklch(0.94 0.01 83)" }}
      >
        {tileUrl && <TileLayer
          attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> &copy; <a href="https://carto.com/attributions">CARTO</a>'
          url={tileUrl}
          eventHandlers={{
            loading: () => dispatchTile("loading"),
            tileload: () => dispatchTile("tileload"),
            tileerror: () => dispatchTile("tileerror"),
            load: () => dispatchTile("load"),
          }}
        />}
        <FlyTo event={selectedEvent} />
        <CityView center={cityCenter} />
        <FitToEvents events={events} cityActive={Boolean(cityCenter)} />
        <ClusteredMarkers events={events} selected={selected} onSelect={onSelect} />
      </MapContainer>
      <MapTileNotice phase={tiles.phase} />
    </div>
  )
}

function EventPopup({ e }: { e: CroEvent }) {
  return (
    <>
      <span className="block font-semibold leading-tight">{e.title}</span>
      <span className="block text-xs text-neutral-500">
        {e.city} · {regionName(e.region)}
      </span>
      {isApproximate(e) && <span className="block text-xs italic text-neutral-500">{APPROXIMATE_LOCATION}</span>}
      <span className="mt-1 block text-xs font-medium">{priceLabel(e)}</span>
      <PrefetchEventLink heroImage={e.heroImage ?? e.image} href={`/eventi/${e.slug}?from=mapa`} className="mt-1 block text-xs font-semibold text-blue-700 underline">
        Pogledaj detalje
      </PrefetchEventLink>
    </>
  )
}

function setLabel(marker: L.Marker, label: string) {
  marker.getElement()?.setAttribute("aria-label", label)
}

function ClusteredMarkers({ events, selected, onSelect }: { events: CroEvent[]; selected?: string; onSelect: (slug: string) => void }) {
  const map = useMap()
  const bySlug = useMemo(() => new Map(events.map((e) => [e.slug, e])), [events])
  // One index per event set; panning and zooming only re-query it.
  const index = useMemo(() => buildClusterIndex(events), [events])
  const read = useCallback((): { bbox: [number, number, number, number]; zoom: number } => {
    const b = map.getBounds().pad(0.2)
    return { bbox: [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()], zoom: map.getZoom() }
  }, [map])
  const [view, setView] = useState(read)
  useMapEvents({ moveend: () => setView(read()), zoomend: () => setView(read()) })
  useEffect(() => { setView(read()) }, [index, read])
  const items = useMemo(() => clustersIn(index, view.bbox, view.zoom), [index, view])

  const renderItem = (item: MapItem) => {
    if (item.kind === "cluster") {
      const label = clusterAriaLabel(item.count)
      return (
        <Marker
          key={`c-${item.id}-${item.count}`}
          position={item.position}
          icon={clusterIcon(item.count)}
          eventHandlers={{
            click: () => map.setView(item.position, clusterExpansionZoom(index, item.id), { animate: true }),
            add: (added) => setLabel(added.target as L.Marker, label),
          }}
        />
      )
    }
    const list = item.slugs.map((slug) => bySlug.get(slug)).filter((e): e is CroEvent => Boolean(e))
    if (list.length > 1) {
      // Several events at one place: a list popup, never a zoom the user
      // cannot finish. The label is set on add and every time the popup opens.
      // One precise event among them does not make the others precise.
      const approximate = list.some(isApproximate)
      const label = siteAriaLabel(list.length, approximate)
      return (
        <Marker
          key={`s-${item.slugs.join(",")}`}
          position={item.position}
          icon={markerIcon(list.some((e) => e.slug === selected), list.length, approximate)}
          eventHandlers={{ add: (added) => setLabel(added.target as L.Marker, label) }}
        >
          <Popup>
            <span className="block font-semibold leading-tight">{eventsLabel(list.length)} {approximate ? `u gradu ${list[0].city}` : "na ovoj lokaciji"}</span>
            {approximate && <span className="block text-xs italic text-neutral-500">{APPROXIMATE_LOCATION}</span>}
            <ul className="mt-1 flex max-h-48 flex-col gap-1.5 overflow-y-auto">
              {list.map((e) => (
                <li key={e.slug}>
                  <PrefetchEventLink heroImage={e.heroImage ?? e.image} href={`/eventi/${e.slug}?from=mapa`} className="block text-xs font-semibold text-blue-700 underline">
                    {e.title}
                  </PrefetchEventLink>
                </li>
              ))}
            </ul>
          </Popup>
        </Marker>
      )
    }
    const e = list[0]
    if (!e) return null
    return (
      <Marker
        key={e.slug}
        position={item.position}
        icon={markerIcon(e.slug === selected, undefined, isApproximate(e))}
        eventHandlers={{
          click: () => onSelect(e.slug),
          // Leaflet gives a keyboard-focusable marker role="button" but no
          // name; the event's title is the name (UX-005, aria-command-name).
          add: (added) => setLabel(added.target as L.Marker, isApproximate(e) ? `${e.title} (približna lokacija)` : e.title),
        }}
      >
        <Popup><EventPopup e={e} /></Popup>
      </Marker>
    )
  }

  // A selected single event stays visible on top even when its marker is
  // currently folded into a cluster (selection comes from the list too).
  const visibleSlugs = new Set(items.flatMap((i) => (i.kind === "site" ? i.slugs : [])))
  const pinned = selected && !visibleSlugs.has(selected) ? bySlug.get(selected) : undefined
  const pinnedSolo = pinned && events.every((e) => {
    if (e.slug === pinned.slug) return true
    const [a, b] = coordsFor(e), [c, d] = coordsFor(pinned)
    return a.toFixed(6) !== c.toFixed(6) || b.toFixed(6) !== d.toFixed(6)
  })
  return (
    <>
      {items.map(renderItem)}
      {pinned && pinnedSolo && renderItem({ kind: "site", slugs: [pinned.slug], position: coordsFor(pinned) })}
    </>
  )
}
