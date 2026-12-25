import Supercluster from "supercluster"
import { coordsFor, type CroEvent } from "./data"

/** The product covers all of Croatia; an empty result keeps this view. */
export const CROATIA_BOUNDS: [[number, number], [number, number]] = [[42.3, 13.4], [46.6, 19.5]]
/** Highest zoom the map offers; clustering is computed up to MAX - 1. */
export const MAP_MAX_ZOOM = 18
export const SINGLE_EVENT_ZOOM = 12
export const FIT_MAX_ZOOM = 14
const CLUSTER_RADIUS = 56

type SiteProps = { slugs: string[]; count: number }
export type MapSite = { slugs: string[]; position: [number, number] }
export type ClusterIndex = Supercluster<SiteProps, SiteProps>
export type MapItem =
  | { kind: "cluster"; id: number; count: number; position: [number, number] }
  | { kind: "site"; slugs: string[]; position: [number, number] }

/**
 * Events at identical coordinates (many events at one venue) are folded into a
 * single "site" before clustering, so zooming can never be the only way to
 * reach them: a site is always one marker listing all its events.
 */
export function groupSites(events: CroEvent[]): MapSite[] {
  const sites = new Map<string, MapSite>()
  for (const event of events) {
    const position = coordsFor(event)
    const key = `${position[0].toFixed(6)},${position[1].toFixed(6)}`
    const site = sites.get(key)
    if (site) site.slugs.push(event.slug)
    else sites.set(key, { slugs: [event.slug], position })
  }
  return [...sites.values()]
}

/** Build once per event set (memoise in the caller). */
export function buildClusterIndex(events: CroEvent[]): ClusterIndex {
  const index = new Supercluster<SiteProps, SiteProps>({
    radius: CLUSTER_RADIUS,
    maxZoom: MAP_MAX_ZOOM - 1,
    map: (props) => ({ slugs: props.slugs, count: props.count }),
    reduce: (acc, props) => { acc.count += props.count },
  })
  index.load(groupSites(events).map((site) => ({
    type: "Feature" as const,
    properties: { slugs: site.slugs, count: site.slugs.length },
    geometry: { type: "Point" as const, coordinates: [site.position[1], site.position[0]] },
  })))
  return index
}

/** bbox is [west, south, east, north] in degrees. */
export function clustersIn(index: ClusterIndex, bbox: [number, number, number, number], zoom: number): MapItem[] {
  return index.getClusters(bbox, Math.floor(zoom)).map((feature): MapItem => {
    const [lng, lat] = feature.geometry.coordinates
    const position: [number, number] = [lat, lng]
    const props = feature.properties
    if ("cluster" in props && props.cluster) return { kind: "cluster", id: props.cluster_id, count: props.count, position }
    return { kind: "site", slugs: (props as SiteProps).slugs, position }
  })
}

export function clusterExpansionZoom(index: ClusterIndex, clusterId: number): number {
  return Math.min(index.getClusterExpansionZoom(clusterId), MAP_MAX_ZOOM)
}

export type MapViewport =
  | { kind: "bounds"; bounds: [[number, number], [number, number]]; maxZoom: number }
  | { kind: "point"; center: [number, number]; zoom: number }

export function viewportFor(events: CroEvent[]): MapViewport {
  if (!events.length) return { kind: "bounds", bounds: CROATIA_BOUNDS, maxZoom: 8 }
  const points = events.map(coordsFor)
  const lats = points.map((p) => p[0]), lngs = points.map((p) => p[1])
  const south = Math.min(...lats), north = Math.max(...lats), west = Math.min(...lngs), east = Math.max(...lngs)
  if (south === north && west === east) return { kind: "point", center: [south, west], zoom: SINGLE_EVENT_ZOOM }
  return { kind: "bounds", bounds: [[south, west], [north, east]], maxZoom: FIT_MAX_ZOOM }
}

/** Stable identity of the filtered set: refit only when this changes. */
export function eventSetKey(events: CroEvent[]): string {
  return events.map((e) => e.slug).sort().join("|")
}

export function eventsLabel(n: number): string {
  const lastTwo = n % 100, last = n % 10
  return `${n} ${last === 1 && lastTwo !== 11 ? "događaj" : "događaja"}`
}
export const clusterAriaLabel = (n: number) => `${eventsLabel(n)} — prikaži`
export const siteAriaLabel = (n: number, approximate = false) => `${eventsLabel(n)} ${approximate ? "u ovom gradu, približna lokacija" : "na ovoj lokaciji"} — prikaži`

export const APPROXIMATE_LOCATION = "Približna lokacija: središte grada"
/** Without a point of its own an event stands at its town's centre. */
export const isApproximate = (event: CroEvent) => event.approximateLocation === true || event.lat == null || event.lng == null
