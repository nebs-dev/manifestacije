import { describe, expect, it } from "vitest"
import { events, type CroEvent } from "./data"
import {
  buildClusterIndex, CROATIA_BOUNDS, eventSetKey, eventsLabel, clusterAriaLabel, siteAriaLabel, viewportFor, clustersIn, clusterExpansionZoom, MAP_MAX_ZOOM,
} from "./map-clusters"

const at = (slug: string, lat: number, lng: number): CroEvent => ({ ...events[0], slug, title: `T ${slug}`, lat, lng })
const WORLD: [number, number, number, number] = [-180, -85, 180, 85]

describe("eventsLabel", () => {
  it("uses Croatian plural forms", () => {
    expect([1, 2, 4, 5, 11, 12, 21, 22, 25].map(eventsLabel)).toEqual([
      "1 događaj", "2 događaja", "4 događaja", "5 događaja", "11 događaja", "12 događaja", "21 događaj", "22 događaja", "25 događaja",
    ])
  })
  it("gives clusters and venue groups an accessible name", () => {
    expect(clusterAriaLabel(12)).toBe("12 događaja — prikaži")
    expect(siteAriaLabel(3)).toBe("3 događaja na ovoj lokaciji — prikaži")
    expect(siteAriaLabel(3, true)).toBe("3 događaja u ovom gradu, približna lokacija — prikaži")
  })
})

describe("viewportFor", () => {
  it("keeps a Croatia-wide view for no events", () => {
    expect(viewportFor([])).toEqual({ kind: "bounds", bounds: CROATIA_BOUNDS, maxZoom: 8 })
  })
  it("centres on a single event at zoom 12", () => {
    expect(viewportFor([at("a", 45.5, 18.7)])).toEqual({ kind: "point", center: [45.5, 18.7], zoom: 12 })
  })
  it("centres on one site when several events share coordinates", () => {
    expect(viewportFor([at("a", 45.5, 18.7), at("b", 45.5, 18.7)])).toEqual({ kind: "point", center: [45.5, 18.7], zoom: 12 })
  })
  it("fits bounds with a zoom cap for many", () => {
    const v = viewportFor([at("a", 45.0, 16.0), at("b", 46.0, 19.0)])
    expect(v).toEqual({ kind: "bounds", bounds: [[45.0, 16.0], [46.0, 19.0]], maxZoom: 14 })
  })
})

describe("eventSetKey", () => {
  it("is order-independent and changes only with the set", () => {
    const a = at("a", 1, 1), b = at("b", 2, 2)
    expect(eventSetKey([a, b])).toBe(eventSetKey([b, { ...a, title: "other" }]))
    expect(eventSetKey([a])).not.toBe(eventSetKey([a, b]))
  })
})

describe("cluster index", () => {
  const cluster = [at("a", 45.8, 16.0), at("b", 45.8001, 16.0001), at("c", 45.8002, 16.0002)]
  it("clusters nearby events at low zoom with an event count", () => {
    const index = buildClusterIndex(cluster)
    const items = clustersIn(index, WORLD, 6)
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ kind: "cluster", count: 3 })
  })
  it("splits them at the cap zoom", () => {
    const items = clustersIn(buildClusterIndex(cluster), WORLD, MAP_MAX_ZOOM)
    expect(items.map((i) => i.kind)).toEqual(["site", "site", "site"])
  })
  it("never separates events at identical coordinates: one site with all slugs, even at max zoom", () => {
    const same = [at("a", 45.8, 16.0), at("b", 45.8, 16.0), at("c", 45.8, 16.0), at("d", 46.3, 17.0)]
    const index = buildClusterIndex(same)
    const items = clustersIn(index, WORLD, MAP_MAX_ZOOM)
    const site = items.find((i) => i.kind === "site" && i.slugs.length > 1)
    expect(site).toMatchObject({ kind: "site", slugs: ["a", "b", "c"] })
    const low = clustersIn(index, WORLD, 3)
    expect(low.reduce((n, i) => n + (i.kind === "cluster" ? i.count : i.slugs.length), 0)).toBe(4)
  })
  it("reports an expansion zoom for a cluster", () => {
    const index = buildClusterIndex(cluster)
    const [item] = clustersIn(index, WORLD, 6)
    expect(item.kind === "cluster" && clusterExpansionZoom(index, item.id)).toBeGreaterThan(6)
  })
})
