import { describe, expect, it } from "vitest"
import { events, type CroEvent } from "./data"
import { buildEventDiscovery } from "./event-discovery"

// Wednesday 23 Dec 2026, 09:00 in Zagreb.
const NOW = new Date("2026-12-23T08:00:00Z")

const TOWNS = {
  Osijek: { lat: 45.555, lng: 18.695, region: "slavonija" },
  Valpovo: { lat: 45.66, lng: 18.418, region: "slavonija" }, // ~25 km
  Đakovo: { lat: 45.309, lng: 18.41, region: "slavonija" }, // ~35 km
  Vinkovci: { lat: 45.288, lng: 18.805, region: "slavonija" }, // ~31 km
  Požega: { lat: 45.34, lng: 17.685, region: "slavonija" }, // ~82 km
  Split: { lat: 43.508, lng: 16.44, region: "dalmacija" },
} as const

type Town = keyof typeof TOWNS

function make(slug: string, town: Town, date: string, extra: Partial<CroEvent> = {}): CroEvent {
  const place = TOWNS[town]
  return {
    ...events[0],
    slug,
    title: slug,
    city: town,
    citySlug: undefined,
    region: place.region as CroEvent["region"],
    lat: place.lat,
    lng: place.lng,
    date,
    endDate: undefined,
    startsAtISO: `${date}T19:00:00+01:00`,
    endsAtISO: undefined,
    occurrences: [],
    time: "19:00",
    allDay: false,
    category: "glazba",
    categories: [{ slug: "glazba", name: "Glazba" }],
    ...extra,
  }
}

const slugs = (section?: { events: CroEvent[] }) => section?.events.map((event) => event.slug)

describe("event page discovery", () => {
  it("leads with upcoming events in the same town, without the event itself, ended events or duplicate records", () => {
    const current = make("current", "Osijek", "2026-12-26")
    const later = make("osijek-later", "Osijek", "2027-01-08")
    const sooner = make("osijek-sooner", "Osijek", "2026-12-24")
    const ended = make("osijek-ended", "Osijek", "2026-12-20")
    const copy = { ...sooner, slug: "osijek-sooner-copy" }
    const sections = buildEventDiscovery(current, [current, later, sooner, ended, copy, sooner], NOW)
    expect(sections[0]).toMatchObject({ id: "same_town", title: "Još u Osijeku", link: { href: "/gradovi/osijek" } })
    expect(slugs(sections[0])).toEqual(["osijek-sooner", "osijek-later"])
  })

  it("then the same day nearby, closest first, never a far region or an event already shown", () => {
    const current = make("current", "Osijek", "2026-12-29")
    const sections = buildEventDiscovery(current, [
      make("osijek-same-day", "Osijek", "2026-12-29"),
      make("dakovo-same-day", "Đakovo", "2026-12-29"),
      make("valpovo-same-day", "Valpovo", "2026-12-29"),
      make("pozega-same-day", "Požega", "2026-12-29"),
      make("split-same-day", "Split", "2026-12-29"),
      make("valpovo-other-day", "Valpovo", "2026-12-30"),
    ], NOW)
    const sameDay = sections.find((section) => section.id === "same_day")
    expect(slugs(sameDay)).toEqual(["valpovo-same-day", "dakovo-same-day"])
    expect(sameDay?.title).toBe("Isti dan u blizini")
    const all = sections.flatMap((section) => section.events.map((event) => event.slug))
    expect(new Set(all).size).toBe(all.length)
  })

  it("does not take an exhibition running for weeks for a one-day event because its display date moved to today", () => {
    const current = make("current", "Osijek", "2026-12-23")
    const sections = buildEventDiscovery(current, [
      make("valpovo-exhibition", "Valpovo", "2026-12-23", { endDate: "2026-12-23", startsAtISO: "2026-12-01T10:00:00+01:00", endsAtISO: "2026-12-23T18:00:00+01:00", time: "10:00" }),
      make("valpovo-concert", "Valpovo", "2026-12-23"),
    ], NOW)
    expect(slugs(sections.find((section) => section.id === "same_day"))).toEqual(["valpovo-concert"])
  })

  it("treats a weekend as one outing: a Saturday event finds Friday and Sunday ones, and links to this weekend", () => {
    const current = make("current", "Osijek", "2026-12-26")
    const sections = buildEventDiscovery(current, [
      make("valpovo-friday", "Valpovo", "2026-12-25"),
      make("vinkovci-sunday", "Vinkovci", "2026-12-27"),
      make("vinkovci-monday", "Vinkovci", "2026-12-28"),
    ], NOW)
    const weekend = sections.find((section) => section.id === "same_day")
    expect(weekend?.title).toBe("Isti vikend u blizini")
    expect(slugs(weekend)).toEqual(["valpovo-friday", "vinkovci-sunday"])
    expect(weekend?.link?.href).toBe("/ovaj-vikend")
  })

  it("links a later weekday to that week of the calendar", () => {
    const current = make("current", "Osijek", "2027-01-13")
    const sections = buildEventDiscovery(current, [make("valpovo-same", "Valpovo", "2027-01-13")], NOW)
    expect(sections.find((section) => section.id === "same_day")?.link?.href).toBe("/kalendar?pogled=tjedan&datum=2027-01-13")
  })

  it("keeps long exhibitions out of the same-day list, where they would match every day", () => {
    const current = make("current", "Osijek", "2026-12-30")
    const exhibition = make("valpovo-exhibition", "Valpovo", "2026-12-23", { endDate: "2027-02-22", allDay: true })
    const sections = buildEventDiscovery(current, [exhibition], NOW)
    expect(sections.find((section) => section.id === "same_day")).toBeUndefined()
  })

  it("gives a small town with nothing else on the nearest upcoming events in nearby towns, and the region's listing", () => {
    const current = make("current", "Vinkovci", "2026-12-24")
    const sections = buildEventDiscovery(current, [
      make("osijek-next-week", "Osijek", "2026-12-30"),
      make("pozega-soon", "Požega", "2026-12-28"),
      make("split-soon", "Split", "2026-12-27"),
    ], NOW)
    const nearby = sections.find((section) => section.id === "nearby")
    expect(slugs(nearby)).toEqual(["osijek-next-week"])
    expect(nearby).toMatchObject({ title: "Uskoro u blizini", link: { href: "/regije/slavonija" } })
  })

  it("places an event without coordinates by its town's other events", () => {
    const current = make("current", "Osijek", "2026-12-26", { lat: undefined, lng: undefined })
    const sections = buildEventDiscovery(current, [
      make("osijek-other", "Osijek", "2027-01-20"),
      make("valpovo-same-day", "Valpovo", "2026-12-26"),
      make("pozega-same-day", "Požega", "2026-12-26"),
    ], NOW)
    expect(slugs(sections.find((section) => section.id === "same_day"))).toEqual(["valpovo-same-day"])
  })

  it("on an event that has ended, offers what is next in its town instead of its own day", () => {
    const current = make("current", "Osijek", "2026-12-20")
    const sections = buildEventDiscovery(current, [make("osijek-next", "Osijek", "2026-12-28"), make("valpovo-on-20th", "Valpovo", "2026-12-20")], NOW)
    expect(sections.map((section) => section.id)).toEqual(["same_town"])
    expect(slugs(sections[0])).toEqual(["osijek-next"])
  })

  it("falls back to the existing related ranking when nothing is near", () => {
    const current = make("current", "Split", "2026-12-26")
    const sections = buildEventDiscovery(current, [make("osijek-music", "Osijek", "2026-12-30")], NOW)
    expect(sections).toHaveLength(1)
    expect(sections[0]).toMatchObject({ id: "fallback", title: "Moglo bi te zanimati", link: { href: "/eventi" } })
    expect(slugs(sections[0])).toEqual(["osijek-music"])
  })

  it("returns nothing at all when there is nothing upcoming", () => {
    expect(buildEventDiscovery(make("current", "Osijek", "2026-12-26"), [], NOW)).toEqual([])
  })

  it("caps each list so the section stays compact", () => {
    const current = make("current", "Osijek", "2026-12-26")
    const many = Array.from({ length: 9 }, (_, n) => make(`osijek-${n}`, "Osijek", `2027-01-${String(n + 10).padStart(2, "0")}`))
    expect(buildEventDiscovery(current, many, NOW)[0].events).toHaveLength(4)
  })
  it("tops up a small town's short list with the general ranking, never repeating an event", () => {
    // Požega has one other event and nothing within 60 km in the feed.
    const current = make("current", "Požega", "2027-01-15")
    const other = make("pozega-other", "Požega", "2027-01-20")
    const far = [make("split-a", "Split", "2027-01-10"), make("split-b", "Split", "2027-01-11")]
    const sections = buildEventDiscovery(current, [current, other, ...far], NOW)
    expect(sections.map((section) => section.id)).toEqual(["same_town", "fallback"])
    expect(slugs(sections[0])).toEqual(["pozega-other"])
    expect(slugs(sections[1])).toEqual(["split-a", "split-b"])
  })

  it("links a weekend block to this weekend's listing even when the event is today", () => {
    // Saturday 26 Dec 2026, in the morning.
    const saturday = new Date("2026-12-26T08:00:00Z")
    const current = make("current", "Osijek", "2026-12-26")
    const sections = buildEventDiscovery(current, [current, make("valpovo-sunday", "Valpovo", "2026-12-27")], saturday)
    const weekend = sections.find((section) => section.id === "same_day")
    expect(weekend).toMatchObject({ title: "Isti vikend u blizini", link: { href: "/ovaj-vikend" } })
  })
})
