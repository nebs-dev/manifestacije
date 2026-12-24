import { EventStatus, Prisma } from "@prisma/client";
import { hasPublicEventOutput, RevalidateService } from "../admin/revalidate.service";
import { PrismaService } from "../prisma/prisma.service";
import { fromGoogle, Geocoder, GeocoderError, type GooglePlace, type ProviderPlace } from "./geocoder";
import { currentEventsWhere, eventPlaceSelect, LocationsService, placeOf } from "./locations.service";
import { clipText, normalizeText, placeKey, samePoint, validPoint, type Place, type Point } from "./place";
import type { Match } from "./place-match";

/**
 * One-off placing of the current events that were saved before places were
 * looked up automatically. Three separate steps, so that nothing is written
 * that was not seen first:
 *
 *   plan      asks the provider, writes nothing to the database
 *   apply     writes the plan's certain results, and why the others have none
 *   rollback  takes back exactly what one apply wrote
 *
 * Only events without coordinates are touched, and only their coordinates.
 */
export type PlanEntry = { key: string; place: Place; eventIds: number[]; result: Match | { status: "PROVIDER_ERROR"; reason: string } };
export type Plan = { createdAt: string; provider: string; requests: number; insufficient: number[]; entries: PlanEntry[] };
export type AppliedEvent = { id: number; key: string; before: { lat: null; lng: null }; after: Point };

/** Answers saved from earlier paid requests, by query. The postal code makes no difference to one. */
const queryKey = (query: string) => normalizeText(query.replace(/\b\d{5}\b/g, " "));

/** A geocoder that reads saved answers first and never sends more than `budget` requests. */
export class BudgetedGeocoder extends Geocoder {
  private readonly saved: Map<string, GooglePlace[]>;
  constructor(private readonly budget: number, saved: Record<string, { places?: GooglePlace[] }> = {}) {
    super();
    this.saved = new Map(Object.entries(saved).map(([query, body]) => [queryKey(query), body.places ?? []]));
  }
  async search(query: string, near?: Point | null): Promise<ProviderPlace[]> {
    const saved = this.saved.get(queryKey(query));
    if (saved) return saved.map(fromGoogle).filter((place): place is ProviderPlace => place !== null);
    if (this.requests >= this.budget) throw new GeocoderError("daily_cap");
    return super.search(query, near);
  }
}

export class LocationsBackfill {
  private readonly locations: LocationsService;
  constructor(private readonly prisma: PrismaService, private readonly geocoder: Geocoder, private readonly cache: RevalidateService) {
    this.locations = new LocationsService(prisma, geocoder, cache);
  }

  async plan(now = new Date()): Promise<Plan> {
    const events = await this.prisma.event.findMany({
      where: { ...currentEventsWhere(now), lat: null, lng: null, status: { in: [EventStatus.PUBLISHED, EventStatus.PENDING_REVIEW] } },
      select: eventPlaceSelect, orderBy: { id: "asc" },
    });
    const groups = this.locations.group(events);
    const grouped = new Set([...groups.values()].flatMap((group) => group.events.map((event) => event.id)));
    const entries: PlanEntry[] = [];
    // One after another: the budget is then exact.
    for (const [key, group] of groups) {
      const entry = { key, place: group.place, eventIds: group.events.map((event) => event.id) };
      try {
        entries.push({ ...entry, result: await this.locations.ask(group.place, group.events[0].city) });
      } catch (error) {
        if (!(error instanceof GeocoderError)) throw error;
        entries.push({ ...entry, result: { status: "PROVIDER_ERROR", reason: error.kind } });
      }
    }
    return { createdAt: now.toISOString(), provider: this.geocoder.provider, requests: this.geocoder.requests, insufficient: events.filter((event) => !grouped.has(event.id)).map((event) => event.id), entries };
  }

  async apply(plan: Plan): Promise<{ jobId: number; applied: AppliedEvent[]; skipped: number[] }> {
    const job = await this.prisma.ingestionJob.create({ data: { type: "GEOCODE", status: "RUNNING", payload: plan as unknown as Prisma.InputJsonObject } });
    const applied: AppliedEvent[] = [];
    const skipped: number[] = [];
    let publicChange = false;
    for (const { key, place, eventIds, result } of plan.entries) {
      if (result.status === "PROVIDER_ERROR") continue;
      const written = await this.prisma.$transaction(async (tx) => {
        const done: AppliedEvent[] = [];
        let visible = false;
        if (result.status === "RESOLVED") {
          // Read again: an event edited since the plan is left to the editor.
          const events = await tx.event.findMany({ where: { id: { in: eventIds } }, select: eventPlaceSelect });
          for (const event of events) {
            if (placeKey(placeOf(event)) !== key || !(await this.locations.apply(event, result.point, undefined, tx))) continue;
            done.push({ id: event.id, key, before: { lat: null, lng: null }, after: result.point });
            visible ||= hasPublicEventOutput(event);
          }
        }
        const outcome = {
          status: result.status, provider: plan.provider, attempts: 1, checkedAt: new Date(plan.createdAt), nextAttemptAt: null,
          ...(result.status === "RESOLVED" ? { reason: null, placeId: result.placeId ?? null, ...result.point } : { reason: result.reason, placeId: null, lat: null, lng: null }),
        };
        // In the same transaction as the events, so the audit below misses none.
        await tx.locationResolution.upsert({
          where: { key }, update: outcome,
          create: { key, venueName: clipText(place.venueName), address: clipText(place.address), cityName: clipText(place.cityName) ?? "", ...outcome },
        });
        const all = [...applied, ...done];
        await tx.ingestionJob.update({ where: { id: job.id }, data: { result: { applied: all } as unknown as Prisma.InputJsonObject } });
        return { done, visible };
      });
      applied.push(...written.done);
      publicChange ||= written.visible;
      if (result.status === "RESOLVED") skipped.push(...eventIds.filter((id) => !written.done.some((event) => event.id === id)));
    }
    await this.prisma.ingestionJob.update({ where: { id: job.id }, data: { status: "DONE" } });
    if (publicChange) await this.cache.revalidate("events");
    return { jobId: job.id, applied, skipped };
  }

  /** Clears the points one apply wrote, where they are still the ones it wrote. */
  async rollback(jobId: number): Promise<{ cleared: number[]; kept: number[] }> {
    const job = await this.prisma.ingestionJob.findUniqueOrThrow({ where: { id: jobId } });
    const applied = (job.result as { applied?: AppliedEvent[] } | null)?.applied;
    if (job.type !== "GEOCODE" || !applied) throw new Error(`Job ${jobId} is not a location backfill`);
    // Every answer the plan gave, also one held back from its events: the scheduled pass would apply it later.
    const keys = (job.payload as unknown as Plan).entries.filter((entry) => entry.result.status === "RESOLVED").map((entry) => entry.key);
    const cleared: number[] = [];
    await this.prisma.$transaction(async (tx) => {
      // First, so that the scheduled pass does not put them straight back.
      await tx.locationResolution.updateMany({ where: { key: { in: keys } }, data: { status: "AMBIGUOUS", reason: "rolled_back", lat: null, lng: null, placeId: null } });
      for (const { id, after } of applied) {
        const event = await tx.event.findUnique({ where: { id }, select: { lat: true, lng: true } });
        if (!event || !samePoint(validPoint(event.lat, event.lng), after)) continue;
        if (await tx.$executeRaw`UPDATE "Event" SET "lat" = NULL, "lng" = NULL WHERE "id" = ${id} AND "lat" = ${event.lat} AND "lng" = ${event.lng}`) cleared.push(id);
      }
    });
    await this.cache.revalidate("events");
    return { cleared, kept: applied.map((event) => event.id).filter((id) => !cleared.includes(id)) };
  }
}
