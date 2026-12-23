import type { CroEvent } from "./data"
import { normalizeCity } from "./discovery-filters"
import { eventHasEnded } from "./event-schedule"
import { rankRelatedEvents } from "./related-events"
import { citySlugForEvent, cityLocationPhrase } from "./seo-taxonomy"
import { currentWeekendDisplayRange } from "./weekend"
import { zagrebDateKey } from "./event-end"

/**
 * What an event page offers next. About half of all visits begin on an event
 * page (growth report 2026-12-22), so this is where a visitor who found one
 * event looks for the rest of their day or weekend:
 *
 * 1. more in the same town, soonest first, with a link to the town's listing;
 * 2. the same day (or the same Friday–Sunday weekend) within reach, closest
 *    first, with a link to that day's listing;
 * 3. when the town has little else, the soonest upcoming events in towns
 *    within reach, with a link to the region;
 * 4. when all of that lists fewer than three events (a small town far from
 *    others), the previous ranking (related-events.ts) tops the list up.
 *
 * Pure and synchronous: it works on the public feed the page already fetched
 * (cached, shared by every event page), so it adds no request and no query.
 */

export type DiscoverySectionData = {
  id: RelatedSection
  title: string
  events: CroEvent[]
  link?: { href: string; label: string }
}

const PER_SECTION = 4
/** Below this many events in all, the general ranking tops the list up. */
const MIN_LISTED = 3
/** About 45 minutes by car on Slavonian roads. */
const NEARBY_KM = 60
const SAME_DAY_KM = 50
/** A run longer than this (exhibitions, ice rinks) is on "every day" and says nothing about one. */
const SHORT_EVENT_DAYS = 2

type Point = { lat: number; lng: number }

function km(a: Point, b: Point): number {
  const dLat = (b.lat - a.lat) * 111
  const dLng = (b.lng - a.lng) * 111 * Math.cos((a.lat * Math.PI) / 180)
  return Math.hypot(dLat, dLng)
}

/** Which discovery block an event was listed under; reported with related clicks. */
export type RelatedSection = "same_town" | "same_day" | "nearby" | "fallback"

// normalizeCity folds case, diacritics and spacing; it serves titles as well as town names.
const foldText = normalizeCity
const townKey = (event: CroEvent) => foldText(event.citySlug || event.city)
const pointOf = (event: CroEvent): Point | null => (event.lat != null && event.lng != null ? { lat: event.lat, lng: event.lng } : null)

function dayNumber(isoDate: string): number {
  return Math.round(Date.UTC(Number(isoDate.slice(0, 4)), Number(isoDate.slice(5, 7)) - 1, Number(isoDate.slice(8, 10))) / 86400000)
}

/** 0 Sunday … 6 Saturday, for a calendar date (no time zone involved). */
function weekday(isoDate: string): number {
  return new Date(dayNumber(isoDate) * 86400000).getUTCDay()
}

function addDays(isoDate: string, days: number): string {
  return new Date((dayNumber(isoDate) + days) * 86400000).toISOString().slice(0, 10)
}

/** The Friday–Sunday window a date belongs to, or null on a weekday. */
function weekendOf(isoDate: string): { from: string; to: string } | null {
  const day = weekday(isoDate)
  if (day === 5) return { from: isoDate, to: addDays(isoDate, 2) }
  if (day === 6) return { from: addDays(isoDate, -1), to: addDays(isoDate, 1) }
  if (day === 0) return { from: addDays(isoDate, -2), to: isoDate }
  return null
}

/**
 * Measured from the event's real first day: `date` moves to today while a
 * range is running (public-api toCroEvent), which would make a month-long
 * exhibition look like a one-day event on its last day.
 */
function isShort(event: CroEvent): boolean {
  const firstDay = event.startsAtISO?.slice(0, 10) ?? event.startDate ?? event.date
  return !event.endDate || dayNumber(event.endDate) - dayNumber(firstDay) <= SHORT_EVENT_DAYS
}

function byStart(a: CroEvent, b: CroEvent): number {
  return a.date.localeCompare(b.date) || Number(!isShort(a)) - Number(!isShort(b)) || a.time.localeCompare(b.time) || a.slug.localeCompare(b.slug)
}

/** Where the event is: its own coordinates, else the middle of its town's other events. */
function originOf(current: CroEvent, candidates: CroEvent[]): Point | null {
  const own = pointOf(current)
  if (own) return own
  const town = townKey(current)
  const points = candidates.filter((event) => town && townKey(event) === town).map(pointOf).filter((point): point is Point => point !== null)
  if (!points.length) return null
  return { lat: points.reduce((sum, p) => sum + p.lat, 0) / points.length, lng: points.reduce((sum, p) => sum + p.lng, 0) / points.length }
}

export function buildEventDiscovery(current: CroEvent, candidates: CroEvent[], now = new Date()): DiscoverySectionData[] {
  const identity = (event: CroEvent) => `${foldText(event.title)}|${townKey(event)}|${event.date}|${event.time}`
  const seenSlugs = new Set([current.slug])
  const seenIdentities = new Set([identity(current)])
  const pool: CroEvent[] = []
  for (const event of [...candidates].sort(byStart)) {
    if (seenSlugs.has(event.slug) || seenIdentities.has(identity(event)) || eventHasEnded(event, now)) continue
    seenSlugs.add(event.slug)
    seenIdentities.add(identity(event))
    pool.push(event)
  }
  if (!pool.length) return []

  const used = new Set<string>()
  const take = (events: CroEvent[]) => {
    const chosen = events.filter((event) => !used.has(event.slug)).slice(0, PER_SECTION)
    for (const event of chosen) used.add(event.slug)
    return chosen
  }
  const sections: DiscoverySectionData[] = []
  const town = townKey(current)
  const origin = originOf(current, pool)
  const distance = (event: CroEvent) => {
    const point = pointOf(event)
    return origin && point ? km(origin, point) : Number.POSITIVE_INFINITY
  }
  const reachable = (event: CroEvent, limit: number) => {
    if (town && townKey(event) === town) return true
    if (origin && pointOf(event)) return distance(event) <= limit
    // Without coordinates on either side, the region is the only reach we know.
    return !origin && current.region !== "nepoznato" && event.region === current.region
  }

  if (town) {
    const sameTown = take(pool.filter((event) => townKey(event) === town))
    if (sameTown.length) {
      const slug = citySlugForEvent(current)
      const locative = cityLocationPhrase(slug, current.city)
      sections.push({
        id: "same_town",
        title: locative.startsWith("gradu ") ? `Još događanja: ${current.city}` : `Još u ${locative}`,
        events: sameTown,
        link: { href: `/gradovi/${slug}`, label: `Sva događanja: ${current.city}` },
      })
    }
  }

  if (!eventHasEnded(current, now)) {
    const day = current.date
    const weekend = weekendOf(day)
    const from = weekend?.from ?? day
    const to = weekend?.to ?? day
    const onTheDay = pool
      .filter((event) => isShort(event) && event.date <= to && (event.endDate ?? event.date) >= from && reachable(event, SAME_DAY_KM))
      .sort((a, b) => distance(a) - distance(b) || byStart(a, b))
    const sameDay = take(onTheDay)
    if (sameDay.length) {
      const today = zagrebDateKey(now)
      const thisWeekend = currentWeekendDisplayRange(now)
      // The link names what the block lists: a weekend block opens the weekend.
      const link = weekend && weekend.from === thisWeekend.startKey
        ? { href: "/ovaj-vikend", label: "Sva događanja ovaj vikend" }
        : !weekend && day === today
          ? { href: "/danas", label: "Sva događanja danas" }
          : { href: `/kalendar?pogled=tjedan&datum=${day}`, label: "Taj tjedan u kalendaru" }
      sections.push({ id: "same_day", title: weekend ? "Isti vikend u blizini" : "Isti dan u blizini", events: sameDay, link })
    }
  }

  const townCount = sections.find((section) => section.id === "same_town")?.events.length ?? 0
  if (townCount < 2) {
    const nearby = take(pool.filter((event) => townKey(event) !== town && reachable(event, NEARBY_KM)))
    if (nearby.length) {
      sections.push({
        id: "nearby",
        title: "Uskoro u blizini",
        events: nearby,
        ...(current.region !== "nepoznato" ? { link: { href: `/regije/${current.region}`, label: "Sva događanja u regiji" } } : {}),
      })
    }
  }

  const listed = sections.reduce((total, section) => total + section.events.length, 0)
  if (listed < MIN_LISTED) {
    const related = take(rankRelatedEvents(current, pool, now))
    if (related.length) sections.push({ id: "fallback", title: "Moglo bi te zanimati", events: related, link: { href: "/eventi", label: "Sva događanja" } })
  }
  return sections
}
