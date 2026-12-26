import { randomUUID } from "crypto";
import { Injectable, Logger } from "@nestjs/common";
import { Cron, CronExpression } from "@nestjs/schedule";
import { EventStatus, LocationResolution, LocationStatus, Prisma } from "@prisma/client";
import { hasPublicEventOutput, RevalidateService } from "../admin/revalidate.service";
import type { ParsedSourceResult } from "../ai-parser/ai-event-parser.service";
import { captureServerEvent } from "../observability/posthog";
import { reportError } from "../observability/report";
import { runWithRequestContext } from "../observability/request-context";
import { PrismaService } from "../prisma/prisma.service";
import { Geocoder, GeocoderError } from "./geocoder";
import { LATER_RETRY_MINUTES, locationState, RETRY_MINUTES } from "./location-messages";
import { candidatePlace, cleanAddress, clipText, farFromTown, isLocatable, normalizeText, placeKey, samePoint, validPoint, type Place, type Point } from "./place";
import { lookupQueries, matchPlaces, type Match } from "./place-match";

type Db = Prisma.TransactionClient;
type Town = { lat: number | null; lng: number | null } | null | undefined;
/** A settled place. The street is known only right after a lookup: Google's text is not kept. */
type Resolved = LocationResolution & { street?: string };

/** Google allows coordinates to be kept for 30 days; renewed with a margin for a missed night. */
const REFRESH_AFTER_DAYS = 25;
const DAY_MS = 86_400_000;
/** Distinct places looked up for one parsed source, and per scheduled pass. */
const MAX_PER_SOURCE = 40;
const MAX_PER_PASS = 40;

export const eventPlaceSelect = {
  id: true, status: true, publishedAt: true, lat: true, lng: true, address: true, cityId: true, cityName: true, venueId: true,
  venue: { select: { name: true, address: true } },
  city: { select: { name: true, lat: true, lng: true } },
} satisfies Prisma.EventSelect;
export type EventPlaceRow = Prisma.EventGetPayload<{ select: typeof eventPlaceSelect }>;

export function placeOf(event: { address?: string | null; cityName?: string | null; venue?: { name: string; address?: string | null } | null; city?: { name: string } | null }): Place {
  return { venueName: event.venue?.name, address: event.address || event.venue?.address, cityName: event.city?.name || event.cityName };
}

/** Published, waiting or in preparation, and not over yet. */
export function currentEventsWhere(now = new Date()): Prisma.EventWhereInput {
  const since = new Date(now.getTime() - DAY_MS);
  return {
    status: { in: [EventStatus.PUBLISHED, EventStatus.PENDING_REVIEW, EventStatus.DRAFT] },
    OR: [
      { startsAt: { gte: since } },
      { endsAt: { gte: since } },
      { occurrences: { some: { OR: [{ startsAt: { gte: since } }, { endsAt: { gte: since } }] } } },
    ],
  };
}

/**
 * Where events are. The rule it keeps: an event whose place can be looked up
 * is looked up, by itself, whichever way the event was entered; it either
 * gets coordinates or an explicit reason why it has none.
 *
 *   onRecord  what is already stored for a place, or that it is needed, in the
 *             caller's transaction; asks nobody
 *   settle    looks up what an event needs, after the save, and applies it
 *   scheduled retries failures and applies what a stopped process left behind
 *
 * A save never waits for the provider. Coordinates are only ever written to
 * an event that has none and still names the same place.
 */
@Injectable()
export class LocationsService {
  private readonly logger = new Logger(LocationsService.name);
  private readonly inFlight = new Map<string, Promise<Resolved>>();
  private readonly background = new Set<Promise<unknown>>();
  private passRunning = false;

  constructor(private readonly prisma: PrismaService, private readonly geocoder: Geocoder, private readonly revalidate: RevalidateService) {}

  /**
   * The stored point of a place, or null. A place not on record yet is put
   * there, to be looked up; one that cannot be looked up is not.
   */
  async onRecord(place: Place, db: Db = this.prisma): Promise<Point | null> {
    if (!isLocatable(place)) return null;
    const row = await db.locationResolution.findUnique({ where: { key: placeKey(place) } });
    if (!row) await db.locationResolution.createMany({ data: [this.row(place)], skipDuplicates: true });
    return row?.status === LocationStatus.RESOLVED ? validPoint(row.lat, row.lng) : null;
  }

  /** Looks up what these events need, in the background: the caller's answer does not wait for it. */
  settleSoon(...eventIds: number[]): void {
    const job = this.settle(eventIds).catch((error: unknown) => {
      this.logger.warn(`location lookup failed: ${error instanceof Error ? error.name : "error"}`);
      reportError(error, { operation: "locations.settle" });
    });
    this.background.add(job);
    void job.finally(() => this.background.delete(job));
  }

  /** Waits for the background lookups in flight (tests, scripts). */
  async idle(): Promise<void> {
    while (this.background.size) await Promise.all(this.background);
  }

  async settle(eventIds: number[]): Promise<void> {
    const events = await this.prisma.event.findMany({ where: { id: { in: eventIds }, lat: null }, select: eventPlaceSelect });
    await this.settleEvents(events);
  }

  private async settleEvents(events: EventPlaceRow[]): Promise<number> {
    const groups = this.group(events);
    let applied = 0;
    let publicChange = false;
    const outcomes = await Promise.allSettled([...groups.values()].map(async ({ place, events: group }) => {
      const row = await this.resolve(place, group[0].city);
      const point = row.status === LocationStatus.RESOLVED ? validPoint(row.lat, row.lng) : null;
      if (!point) return;
      for (const event of group) {
        if (!(await this.apply(event, point, row.street))) continue;
        applied += 1;
        publicChange ||= hasPublicEventOutput(event);
        await this.applyToVenue(event, point, row.street);
      }
    }));
    // One place that failed does not hide what the others changed.
    if (publicChange) await this.revalidate.revalidate("events");
    for (const outcome of outcomes) if (outcome.status === "rejected") throw outcome.reason;
    return applied;
  }

  /** Events by the place they name; those that name none are left out. */
  group<T extends EventPlaceRow>(events: T[]): Map<string, { place: Place; events: T[] }> {
    const groups = new Map<string, { place: Place; events: T[] }>();
    for (const event of events) {
      const place = placeOf(event);
      if (!isLocatable(place)) continue;
      const key = placeKey(place);
      const group = groups.get(key);
      if (group) group.events.push(event);
      else groups.set(key, { place, events: [event] });
    }
    return groups;
  }

  /**
   * Gives an event the point of its place. The condition is the whole safety
   * of it: the event still has no coordinates (a person's are never touched),
   * still names the same place, and no organizer revision is waiting on its
   * present state. Raw SQL, so `updatedAt` and everything else stay as they are.
   */
  async apply(event: EventPlaceRow, point: Point, street?: string, db: Db = this.prisma): Promise<boolean> {
    if (farFromTown(point, event.city)) return false;
    // An event entered with only the venue's name gets its street as well.
    const address = !event.address && !event.venue?.address && street ? street : null;
    const count = await db.$executeRaw`
      UPDATE "Event" SET "lat" = ${point.lat}, "lng" = ${point.lng}, "address" = COALESCE("address", ${address})
      WHERE "id" = ${event.id} AND "lat" IS NULL AND "lng" IS NULL
        AND "address" IS NOT DISTINCT FROM ${event.address} AND "venueId" IS NOT DISTINCT FROM ${event.venueId}
        AND "cityId" IS NOT DISTINCT FROM ${event.cityId} AND "cityName" IS NOT DISTINCT FROM ${event.cityName}
        AND NOT EXISTS (SELECT 1 FROM "EventRevision" r WHERE r."eventId" = "Event"."id" AND r."status" = 'PENDING')`;
    return count === 1;
  }

  /** The venue remembers its point too, when it has none and the event is at the venue's own address. */
  private async applyToVenue(event: EventPlaceRow, point: Point, street?: string): Promise<void> {
    const venue = event.venue;
    if (!event.venueId || !venue) return;
    const address = (value: string | null) => normalizeText(cleanAddress({ venueName: venue.name, address: value, cityName: event.city?.name }));
    if (event.address && address(event.address) !== address(venue.address)) return;
    await this.prisma.$executeRaw`
      UPDATE "Venue" SET "lat" = ${point.lat}, "lng" = ${point.lng}, "address" = COALESCE("address", ${street ?? null})
      WHERE "id" = ${event.venueId} AND "lat" IS NULL AND "lng" IS NULL AND "address" IS NOT DISTINCT FROM ${venue.address}
        AND NOT EXISTS (SELECT 1 FROM "EventRevision" r JOIN "Event" e ON e."id" = r."eventId" WHERE e."venueId" = "Venue"."id" AND r."status" = 'PENDING')`;
  }

  /**
   * The settled answer for a place: from the table when there is one, else
   * from the provider. The same place asked for twice at once is one lookup.
   */
  async resolve(place: Place, town?: Town): Promise<Resolved> {
    const key = placeKey(place);
    const running = this.inFlight.get(key);
    if (running) return running;
    const job = this.lookup(key, place, town).finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, job);
    return job;
  }

  private async lookup(key: string, place: Place, town: Town): Promise<Resolved> {
    const existing = await this.prisma.locationResolution.findUnique({ where: { key } });
    if (existing && !this.isDue(existing)) return existing;
    const attempts = (existing?.attempts ?? 0) + 1;
    let data: Omit<Prisma.LocationResolutionUncheckedCreateInput, "key" | "cityName">;
    let street: string | undefined;
    try {
      const match = await this.ask(place, town);
      if (match.status === "RESOLVED") street = match.street;
      data = match.status === "RESOLVED"
        ? { status: "RESOLVED", reason: null, placeId: match.placeId ?? null, lat: match.point.lat, lng: match.point.lng, nextAttemptAt: null }
        : { status: match.status, reason: match.reason, placeId: null, lat: null, lng: null, nextAttemptAt: null };
    } catch (error) {
      if (!(error instanceof GeocoderError)) throw error;
      // A refused key is ours to fix, not something a retry solves: say so once.
      if (error.kind === "denied") reportError(error, { operation: "locations.lookup" });
      const wait = RETRY_MINUTES[attempts - 1] ?? LATER_RETRY_MINUTES;
      data = { status: "PROVIDER_ERROR", reason: error.kind, nextAttemptAt: new Date(Date.now() + wait * 60_000) };
    }
    captureServerEvent("location_resolved", { status: data.status, reason: data.reason ?? undefined, provider: this.geocoder.provider, attempt: attempts });
    const settled = { ...data, attempts, provider: this.geocoder.provider, checkedAt: new Date() };
    return { ...(await this.prisma.locationResolution.upsert({ where: { key }, update: settled, create: { ...this.row(place), ...settled } })), street };
  }

  private isDue(row: LocationResolution, now = new Date()): boolean {
    if (row.status === LocationStatus.PENDING) return true;
    return row.status === LocationStatus.PROVIDER_ERROR && row.nextAttemptAt !== null && row.nextAttemptAt <= now;
  }

  /** Asks the provider, by address and by venue, until one answer is certain. */
  async ask(place: Place, town?: Town): Promise<Match> {
    const near = validPoint(town?.lat, town?.lng);
    let best: Match = { status: "NO_RESULT", reason: "not_found" };
    for (const query of lookupQueries({ venueName: clipText(place.venueName), address: clipText(place.address), cityName: place.cityName })) {
      let match = matchPlaces(query, place.cityName ?? "", await this.geocoder.search(query.query, near));
      if (match.status === "RESOLVED" && farFromTown(match.point, town)) match = { status: "NO_RESULT", reason: "other_town" };
      if (match.status === "RESOLVED") return match;
      if (best.status === "NO_RESULT" && (match.status === "AMBIGUOUS" || match.reason !== "not_found")) best = match;
    }
    return best;
  }

  private row(place: Place) {
    return { key: placeKey(place), venueName: clipText(place.venueName), address: clipText(place.address), cityName: clipText(place.cityName) ?? "" };
  }

  /**
   * Places the candidates of a parsed source, so the person reviewing them
   * already sees where each one is and creating them costs no lookup. Each
   * distinct place is asked for once, however many candidates share it.
   * `fillAddress` also fills in the street of one that only names its venue.
   * `knownOnly` asks the provider nothing: an answer on record, or a hall we
   * have on the map, is used, and the rest is looked up if an event is made of it.
   * One that needs a person says why, in the words of the correction queue.
   * Never fails a parse: what is not settled here is settled after creation.
   */
  async placeCandidates(parsed: ParsedSourceResult, options: { fillAddress?: boolean; knownOnly?: boolean } = {}): Promise<ParsedSourceResult> {
    const wanted = new Map<string, { place: Place; indexes: number[] }>();
    parsed.candidates.forEach((candidate, index) => {
      const place = candidatePlace(candidate);
      // Decided, or already on the site: nobody will create an event from it.
      const { _status, _existingEventId } = candidate as { _status?: string; _existingEventId?: number };
      if (_existingEventId || (_status && _status !== "pending")) return;
      if (validPoint(candidate.lat, candidate.lng) || !isLocatable(place)) return;
      const entry = wanted.get(placeKey(place));
      if (entry) entry.indexes.push(index);
      else if (wanted.size < MAX_PER_SOURCE) wanted.set(placeKey(place), { place, indexes: [index] });
    });
    if (!wanted.size) return parsed;
    const candidates = [...parsed.candidates];
    try {
      const names = [...new Set([...wanted.values()].map(({ place }) => place.cityName!.trim()))];
      const towns = await this.prisma.city.findMany({ where: { name: { in: names, mode: "insensitive" } }, select: { name: true, lat: true, lng: true } });
      const known = options.fillAddress ? await this.prisma.venue.findMany({ where: { address: { not: null }, city: { name: { in: names, mode: "insensitive" } } }, select: { name: true, address: true, lat: true, lng: true, city: { select: { name: true } } } }) : [];
      const settled = new Map(options.knownOnly ? (await this.prisma.locationResolution.findMany({ where: { key: { in: [...wanted.keys()] } } })).map((row) => [row.key, row]) : []);
      const same = (a?: string | null, b?: string | null) => normalizeText(a) === normalizeText(b);
      await Promise.all([...wanted.values()].map(async ({ place, indexes }) => {
        const town = towns.find((item) => same(item.name, place.cityName));
        const row: Resolved | undefined = options.knownOnly ? settled.get(placeKey(place)) : await this.resolve(place, town);
        const venue = known.find((item) => same(item.name, place.venueName) && same(item.city.name, place.cityName));
        const onRecord = row?.status === LocationStatus.RESOLVED ? validPoint(row.lat, row.lng) : null;
        const point = [onRecord, options.knownOnly && venue && (!place.address || same(venue.address, place.address)) ? validPoint(venue.lat, venue.lng) : null].find((some) => some && !(options.knownOnly && farFromTown(some, town))) ?? null;
        const state = point || !row ? null : locationState(row, true);
        const address = row?.street ?? venue?.address;
        for (const index of indexes) {
          candidates[index] = { ...candidates[index], ...point, locationNote: state && !state.automatic ? state.message : undefined,
            ...(point && options.fillAddress && !candidates[index].address && address ? { address } : {}) };
        }
      }));
    } catch (error) {
      this.logger.warn(`placing candidates failed: ${error instanceof Error ? error.name : "error"}`);
      reportError(error, { operation: "locations.candidates" });
    }
    return { ...parsed, candidates };
  }

  /** What is on record for each of these events that has no coordinates, by event id. */
  async statesOf(events: EventPlaceRow[]): Promise<Map<number, LocationResolution | null>> {
    const groups = this.group(events.filter((event) => !validPoint(event.lat, event.lng)));
    const rows = groups.size ? await this.prisma.locationResolution.findMany({ where: { key: { in: [...groups.keys()] } } }) : [];
    const byKey = new Map(rows.map((row) => [row.key, row]));
    // A stored point too far from this event's town was not given to it: the same name, elsewhere.
    const stateOf = (event: EventPlaceRow, row: LocationResolution | undefined): LocationResolution | null => {
      const point = row && validPoint(row.lat, row.lng);
      return row && point && farFromTown(point, event.city) ? { ...row, status: LocationStatus.NO_RESULT, reason: "other_town" } : row ?? null;
    };
    return new Map([...groups].flatMap(([key, group]) => group.events.map((event) => [event.id, stateOf(event, byKey.get(key))] as const)));
  }

  @Cron(CronExpression.EVERY_5_MINUTES)
  async scheduled(): Promise<void> {
    if (this.passRunning) return;
    this.passRunning = true;
    try {
      await runWithRequestContext(`cron-${randomUUID()}`, () => this.retryDue());
    } catch (error) {
      this.logger.warn(`location pass failed: ${error instanceof Error ? error.name : "error"}`);
      reportError(error, { operation: "locations.cron" });
    } finally {
      this.passRunning = false;
    }
  }

  /**
   * One bounded pass: looks up the places that are due and that a current
   * event without coordinates still needs, and gives every such event the
   * point its place already has. Only places on record are touched; events
   * saved before places were recorded are the backfill's.
   */
  async retryDue(now = new Date()): Promise<{ due: number; applied: number }> {
    const events = await this.prisma.event.findMany({ where: { lat: null, ...currentEventsWhere(now) }, select: eventPlaceSelect, orderBy: { id: "asc" } });
    const groups = this.group(events);
    const due = await this.prisma.locationResolution.findMany({
      where: { key: { in: [...groups.keys()] }, OR: [{ status: "PENDING" }, { status: "PROVIDER_ERROR", nextAttemptAt: { lte: now } }] },
      orderBy: { id: "asc" }, take: MAX_PER_PASS,
    });
    await Promise.all(due.map((row) => this.resolve(row, groups.get(row.key)?.events[0].city)));
    const settled = await this.prisma.locationResolution.findMany({ where: { key: { in: [...groups.keys()] }, status: "RESOLVED" }, select: { key: true } });
    const applied = await this.settleEvents(settled.flatMap(({ key }) => groups.get(key)?.events ?? []));
    return { due: due.length, applied };
  }

  /** Nightly: renews Google coordinates before their 30 days are up. */
  @Cron("20 4 * * *", { timeZone: "Europe/Zagreb" })
  async nightly(): Promise<void> {
    await runWithRequestContext(`cron-${randomUUID()}`, () => this.refreshExpiring());
  }

  async refreshExpiring(now = new Date()): Promise<{ renewed: number; moved: number; dropped: number }> {
    const report = { renewed: 0, moved: 0, dropped: 0 };
    const rows = await this.prisma.locationResolution.findMany({
      where: { status: "RESOLVED", provider: "google", placeId: { not: null }, checkedAt: { lt: new Date(now.getTime() - REFRESH_AFTER_DAYS * DAY_MS) } },
      orderBy: { checkedAt: "asc" }, take: 200,
    });
    try {
      for (const row of rows) {
        const old = validPoint(row.lat, row.lng);
        const at = { lat: row.lat, lng: row.lng };
        const used = old && ((await this.prisma.event.count({ where: at })) + (await this.prisma.venue.count({ where: at }))) > 0;
        if (!used) {
          // Asked again when next needed.
          await this.prisma.locationResolution.deleteMany({ where: { id: row.id } });
          report.dropped += 1;
          continue;
        }
        let placeId = row.placeId;
        const town = await this.prisma.city.findFirst({ where: { name: { equals: row.cityName, mode: "insensitive" } }, select: { lat: true, lng: true } });
        let fresh = await this.geocoder.locate(row.placeId!);
        if (!fresh || farFromTown(fresh, town)) {
          // Google no longer knows the place by this id, or knows another by it: asked for again by name.
          const match = await this.ask(row, town);
          if (match.status !== "RESOLVED") {
            // Its events keep the last known point; a new one at this place waits for a person.
            await this.prisma.locationResolution.update({ where: { id: row.id }, data: { status: match.status, reason: match.reason, lat: null, lng: null, placeId: null, checkedAt: now } });
            report.dropped += 1;
            continue;
          }
          fresh = match.point;
          placeId = match.placeId ?? null;
        }
        const point = fresh;
        const moved = !samePoint(old, point);
        // A revision waiting for a decision is compared with the event as it was: moved once that is decided.
        if (moved && (await this.prisma.eventRevision.count({ where: { status: "PENDING", event: { OR: [at, { venue: at }] } } })) > 0) continue;
        await this.prisma.$transaction(async (tx) => {
          if (moved) {
            await tx.$executeRaw`UPDATE "Event" SET "lat" = ${point.lat}, "lng" = ${point.lng} WHERE "lat" = ${row.lat} AND "lng" = ${row.lng}`;
            await tx.$executeRaw`UPDATE "Venue" SET "lat" = ${point.lat}, "lng" = ${point.lng} WHERE "lat" = ${row.lat} AND "lng" = ${row.lng}`;
            report.moved += 1;
          }
          await tx.locationResolution.update({ where: { id: row.id }, data: { ...point, placeId, checkedAt: now } });
        });
        report.renewed += 1;
      }
    } catch (error) {
      // The rest waits for the next night; the margin covers several.
      if (!(error instanceof GeocoderError)) reportError(error, { operation: "locations.refresh" });
      this.logger.warn(`location refresh stopped: ${error instanceof GeocoderError ? error.kind : "error"}`);
    }
    if (report.moved) await this.revalidate.revalidate("events");
    return report;
  }
}
