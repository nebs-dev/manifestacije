import { createHash } from "crypto";
import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException, Optional } from "@nestjs/common";
import { Cron } from "@nestjs/schedule";
import { ContentFindingStatus, EventStatus, LocationStatus, Prisma } from "@prisma/client";
import { hasPublicEventOutput, RevalidateService } from "../admin/revalidate.service";
import { keepImage, UploadsService } from "../admin/uploads.service";
import { AiEventParserService, type ParsedEventCandidate, type ParsedSourceResult } from "../ai-parser/ai-event-parser.service";
import { plainText } from "../common/rich-text";
import { slugify } from "../common/slug";
import { safeHttpUrlOrUndefined } from "../common/safe-url";
import { formatZagrebIso, parseZagrebWallTime, zagrebDateKey } from "../common/zagreb-time";
import { discoveryKeysOf } from "../monitored-sources/discovery-identity";
import { coreTitleSimilarity, probableDuplicate } from "../duplicates/duplicate-matching";
import { freeSlug } from "../events/event-slugs";
import type { EventUpsertDto } from "../events/event.dto";
import { EventsService } from "../events/events.service";
import { LocationsService, placeOf } from "../locations/locations.service";
import { cleanAddress, distanceKm, farFromTown, normalizeText, normalizeTown, placeKey, validPoint } from "../locations/place";
import { politeFetch } from "../monitored-sources/source-fetch";
import { reportError } from "../observability/report";
import { PrismaService } from "../prisma/prisma.service";
import { exhibitionRange } from "../schedule/schedule-rules";
import { factsIn } from "./facts";

/** Fields an event may be completed with. Never its title or date: those are decisions. */
export const FILLABLE = ["description", "isFree", "priceText", "ticketUrl", "sourceUrl", "imageUrl", "venueName", "address", "organizerName", "category"] as const;
/** What a text states in so many words may be written unattended; where it is, who holds it and what kind it is are for a person. */
const UNATTENDED: readonly Fillable[] = ["isFree", "priceText", "ticketUrl"];
export type Fillable = (typeof FILLABLE)[number];
export type FillValues = Partial<{ [K in Fillable]: K extends "isFree" ? boolean | null : string | null }>;
type Proposal = { value: string | boolean; evidence?: string };
type Proposals = Partial<Record<Fillable, Proposal>>;

const eventSelect = {
  id: true, title: true, slug: true, status: true, publishedAt: true, description: true, startsAt: true, endsAt: true, isAllDay: true,
  isFree: true, priceText: true, ticketUrl: true, sourceUrl: true, imageUrl: true, address: true, lat: true, lng: true,
  venueId: true, cityId: true, cityName: true, organizerId: true,
  city: { select: { name: true, lat: true, lng: true } }, venue: { select: { name: true, address: true, lat: true, lng: true } },
  category: { select: { slug: true } }, occurrences: { select: { startsAt: true, endsAt: true, isAllDay: true }, orderBy: { startsAt: "asc" } },
} satisfies Prisma.EventSelect;
export type EnrichableEvent = Prisma.EventGetPayload<{ select: typeof eventSelect }>;

const MIN_DESCRIPTION = 40;
/** Source pages are read again once a week: one slot of the 28 passes a week per event. */
const PASS_HOURS = 6;
const SLOTS = 28;
const PAGES_PER_PASS = 25;
/** A link to a profile or a video says nothing about where the event was announced. */
const NOT_A_SOURCE = /(?:^|\.)(?:youtube\.com|youtu\.be|instagram\.com|tiktok\.com|spotify\.com|maps\.app\.goo\.gl|google\.[a-z.]+|wa\.me)$/i;

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 24);

type Completable = Pick<EnrichableEvent, "title" | "description" | "isFree" | "priceText" | "ticketUrl" | "sourceUrl" | "imageUrl" | "address" | "venueId" | "venue" | "city" | "cityName" | "organizerId" | "category">;

/** Whether this value has somewhere to go: the event has none of its own, and it says something new. */
export function isOpen(event: Completable, field: Fillable, value: unknown): boolean {
  const text = String(value ?? "").trim();
  if (!text) return false;
  const own = plainText(event.description);
  switch (field) {
    case "description": return (!own || normalizeText(own) === normalizeText(event.title)) && text.length >= MIN_DESCRIPTION;
    // A price and "free" are one statement.
    case "isFree": return event.isFree === null && !(value === true && event.priceText?.trim());
    case "priceText": return !event.priceText?.trim() && event.isFree !== true;
    // "Mjesto: Osijek" names the town the event already has, not a venue in it.
    case "venueName": return !event.venueId && normalizeTown(text) !== normalizeTown(placeOf(event).cityName);
    case "address": return !event.address?.trim() && !event.venue?.address;
    case "organizerName": return !event.organizerId;
    case "category": return event.category.slug === "ostalo" && text !== "ostalo";
    default: return !event[field];
  }
}

/** The fields this event lacks, out of the ones offered. A value an event already has always stands. */
export function missingValues(event: Completable, offered: Proposals): Proposals {
  const missing = Object.fromEntries(FILLABLE.filter((field) => offered[field] && isOpen(event, field, offered[field]!.value)).map((field) => [field, offered[field]])) as Proposals;
  if (missing.isFree?.value === true) delete missing.priceText;
  // An event with an address of its own is placed; which venue that is, is asked only by itself.
  if (missing.venueName && Object.keys(offered).length > 1 && cleanAddress(placeOf(event))) delete missing.venueName;
  return missing;
}

/** What a read candidate offers an existing event. An unknown price stays unknown. */
export function offeredBy(candidate: Partial<ParsedEventCandidate> & { sourceUrl?: string | null }): Proposals {
  const text = (value?: string | null) => (value?.trim() ? { value: value.trim() } : undefined);
  const url = (value?: string | null, contact = false) => text(safeHttpUrlOrUndefined(value, { allowContactLinks: contact }));
  const offered: Proposals = {
    description: text(candidate.description), priceText: text(candidate.priceText), ticketUrl: url(candidate.ticketUrl, true),
    sourceUrl: url(candidate.sourceUrl), imageUrl: url(candidate.imageUrl), venueName: text(candidate.venueName), address: text(candidate.address),
    organizerName: text(candidate.organizerName), category: text(candidate.category),
    ...(typeof candidate.isFree === "boolean" ? { isFree: { value: candidate.isFree } } : {}),
  };
  return Object.fromEntries(Object.entries(offered).filter(([, proposal]) => proposal)) as Proposals;
}

/**
 * Completes events that already exist, with a record of what was written,
 * from where, and what stood there before (`ContentFinding`).
 *
 * Automatically: only what the event's own text states in one way, into a
 * field that is empty, and a point that is provably in another town. All
 * else is a suggestion a person accepts or refuses, once.
 */
@Injectable()
export class EnrichmentService {
  private readonly logger = new Logger(EnrichmentService.name);
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly events: EventsService,
    private readonly revalidate: RevalidateService,
    private readonly parser: AiEventParserService,
    @Optional() private readonly locations?: LocationsService,
    @Optional() private readonly uploads?: UploadsService,
  ) {}

  /**
   * Writes the missing ones of these values. `userId` is the person who asked;
   * without one it is the automation, which writes only what `UNATTENDED`
   * lists, and never a field that was filled before or refused: one that is
   * empty again was emptied by a person. `together` is the decision this
   * belongs to: it commits with the write, or neither does.
   */
  async fill(eventId: number, offered: Proposals, meta: { source: string; userId?: number }, together?: (tx: Prisma.TransactionClient) => Promise<void>): Promise<{ filled: Fillable[] }> {
    const image = offered.imageUrl?.value ? await keepImage(this.uploads, String(offered.imageUrl.value)) : undefined;
    const outcome = await this.prisma.$transaction(async (tx) => {
      await together?.(tx);
      await tx.$queryRaw`SELECT "id" FROM "Event" WHERE "id" = ${eventId} FOR UPDATE`;
      const event = await tx.event.findUnique({ where: { id: eventId }, select: eventSelect });
      if (!event) throw new NotFoundException("Događaj nije pronađen.");
      let missing = missingValues(event, offered);
      if (!meta.userId) {
        const decided = await tx.contentFinding.findMany({ where: { eventId, code: "field", status: { in: [ContentFindingStatus.DISMISSED, ContentFindingStatus.APPLIED] } }, select: { field: true, fingerprint: true, status: true } });
        missing = Object.fromEntries(Object.entries(missing).filter(([field, proposal]) => UNATTENDED.includes(field as Fillable)
          && !decided.some((row) => row.field === field && (row.status === ContentFindingStatus.APPLIED || row.fingerprint === hash(proposal!.value))))) as Proposals;
      }
      const { organizerName, category, ...plain } = missing;
      const [organizerId, categoryId] = [organizerName && (await this.knownOrganizer(String(organizerName.value), tx))?.id, category && (await tx.category.findUnique({ where: { slug: String(category.value) }, select: { id: true } }))?.id];
      if (!organizerId) delete missing.organizerName;
      if (!categoryId) delete missing.category;
      const fields = Object.keys(missing) as Fillable[];
      if (!fields.length) return { event, fields };
      // An organizer's change waiting for review compares itself with the event as it is.
      if (await tx.eventRevision.count({ where: { eventId, status: "PENDING" } })) {
        if (!meta.userId) return { event, fields: [] };
        throw new ConflictException("Organizator je predložio izmjene ovog događaja. Najprije ih odobrite ili odbijte.");
      }
      const dto = Object.fromEntries(Object.entries(plain).map(([field, proposal]) => [field, proposal!.value])) as Partial<EventUpsertDto>;
      if (missing.imageUrl && image) dto.imageUrl = image;
      if (organizerId) dto.organizerId = organizerId;
      if (categoryId) Object.assign(dto, { categoryId, categoryIds: [categoryId] });
      await this.write(event, dto, tx);
      const previous: Record<Fillable, unknown> = {
        description: event.description, isFree: event.isFree, priceText: event.priceText, ticketUrl: event.ticketUrl, sourceUrl: event.sourceUrl,
        imageUrl: event.imageUrl, venueName: event.venue?.name ?? null, address: event.address, organizerName: null, category: event.category.slug,
      };
      for (const field of fields) {
        const { value, evidence } = missing[field]!;
        await this.record(tx, { eventId, code: "field", field, fingerprint: hash(value) }, {
          status: ContentFindingStatus.APPLIED, proposal: { value }, previous: { value: previous[field] ?? null } as Prisma.InputJsonObject,
          evidence: evidence ?? null, source: meta.source, decidedByUserId: meta.userId ?? null,
        });
      }
      return { event, fields };
    }, { timeout: 20_000 });
    if (outcome.fields.length) await this.afterWrite(outcome.event);
    return { filled: outcome.fields };
  }

  /**
   * Completes the event and nothing else: other events are held at its venue,
   * its point may have been set by hand, and an address is not a move to
   * another town.
   */
  private async write(event: EnrichableEvent, dto: Partial<EventUpsertDto>, tx: Prisma.TransactionClient) {
    // A venue named alone brings its own address along, unless the event's is stated again.
    if (dto.venueName && !dto.address && event.address?.trim()) dto = { ...dto, address: event.address };
    const { address, ...rest } = dto;
    const known = address && dto.venueName && event.cityId
      ? await tx.venue.findUnique({ where: { slug_cityId: { slug: slugify(dto.venueName), cityId: event.cityId } }, select: { address: true } }) : null;
    // An address given together with a venue would become the venue's own.
    if (known && address !== event.address) {
      await this.events.updateEvent(event.id, rest, tx);
      if (normalizeText(known.address) !== normalizeText(address)) await this.events.updateEvent(event.id, { address }, tx);
    } else {
      await this.events.updateEvent(event.id, dto, tx);
    }
    if (!address && !dto.venueName) return;
    const after = await tx.event.findUniqueOrThrow({ where: { id: event.id }, select: { cityId: true } });
    if (event.cityId && after.cityId !== event.cityId) throw new ConflictException("Adresa je u drugom gradu nego događaj. Provjerite grad i upišite adresu u uređivaču.");
    const point = validPoint(event.lat, event.lng);
    if (point && !farFromTown(point, event.city)) await tx.event.update({ where: { id: event.id }, data: point });
  }

  private async knownOrganizer(name: string, db: Pick<Prisma.TransactionClient, "organizer"> = this.prisma) {
    const wanted = normalizeText(name);
    return (await db.organizer.findMany({ select: { id: true, name: true } })).find((row) => wanted && normalizeText(row.name) === wanted);
  }

  /** Records what a source adds to an event, for a person to accept. Known and decided ones are left as they are. */
  async suggest(eventId: number, offered: Proposals, source: string): Promise<number> {
    const event = await this.prisma.event.findUnique({ where: { id: eventId }, select: eventSelect });
    if (!event) return 0;
    const missing = missingValues(event, offered);
    // Only an organizer we have: a new one is entered by a person.
    if (missing.organizerName && !(await this.knownOrganizer(String(missing.organizerName.value)))) delete missing.organizerName;
    const rows = Object.entries(missing).map(([field, proposal]) => ({
      eventId, code: "field", field, fingerprint: hash(proposal!.value), proposal: { value: proposal!.value }, evidence: proposal!.evidence ?? null, source,
    }));
    return rows.length ? (await this.prisma.contentFinding.createMany({ data: rows, skipDuplicates: true })).count : 0;
  }

  /**
   * The source now gives another date than the event has. Only ever a
   * question, and a whole one: a source without an hour moves the day and
   * keeps the event's hour, one without an end keeps its length.
   */
  async suggestSchedule(eventId: number, schedule: { startsAt: string; endsAt?: string | null; isAllDay?: boolean }, source: string): Promise<boolean> {
    const event = await this.prisma.event.findUnique({ where: { id: eventId }, select: { startsAt: true, endsAt: true, isAllDay: true, occurrences: { select: { startsAt: true } } } });
    const stated = new Date(schedule.startsAt);
    if (!event || !Number.isFinite(stated.getTime()) || event.occurrences.length || event.startsAt.getTime() === stated.getTime()) return false;
    const [day, present] = [zagrebDateKey(stated), zagrebDateKey(event.startsAt)];
    const severalDays = Boolean(event.endsAt && zagrebDateKey(event.endsAt) !== present);
    if (schedule.isAllDay ? day === present : event.isAllDay && severalDays) return false;
    const start = schedule.isAllDay && !event.isAllDay ? new Date(parseZagrebWallTime(day, formatZagrebIso(event.startsAt).slice(11))) : stated;
    if (!Number.isFinite(start.getTime())) return false;
    const isAllDay = event.isAllDay && Boolean(schedule.isAllDay);
    const statedEnd = schedule.endsAt && (isAllDay || !schedule.isAllDay) ? new Date(schedule.endsAt) : null;
    const end = statedEnd && statedEnd >= start ? statedEnd
      : event.endsAt && event.isAllDay === isAllDay ? new Date(start.getTime() + event.endsAt.getTime() - event.startsAt.getTime()) : null;
    const value = { startsAt: start.toISOString(), endsAt: end?.toISOString() ?? null, isAllDay };
    return (await this.prisma.contentFinding.createMany({ data: [{ eventId, code: "source_schedule", fingerprint: hash(value), proposal: value, source }], skipDuplicates: true })).count > 0;
  }

  /** An editor says a candidate of a source is an event we have: what is missing there is filled in, and the candidate is settled. */
  async fillFromCandidate(sourceId: number, candidateIndex: number, eventId: number, userId: number, edited: Partial<ParsedEventCandidate> = {}) {
    const source = await this.prisma.eventSource.findUnique({ where: { id: sourceId } });
    const candidate = (source?.parsedJson as ParsedSourceResult | null)?.candidates?.[candidateIndex];
    if (!source || !candidate) throw new NotFoundException("Kandidat nije pronađen.");
    if (candidate._status === "created" || candidate._status === "ignored") throw new ConflictException("O ovom je kandidatu već odlučeno.");
    const offered = offeredBy({ ...candidate, sourceUrl: candidate.sourceUrl || source.sourceUrl || "", ...Object.fromEntries(Object.entries(edited).filter(([, value]) => value !== undefined)) });
    const { filled } = await this.fill(eventId, offered, { source: `source:${sourceId}`, userId }, async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "EventSource" WHERE "id" = ${sourceId} FOR UPDATE`;
      const current = await tx.eventSource.findUniqueOrThrow({ where: { id: sourceId } });
      const parsed = current.parsedJson as unknown as ParsedSourceResult;
      const target = parsed.candidates[candidateIndex];
      if (!target || target._status === "created" || target._status === "ignored") throw new ConflictException("O ovom je kandidatu već odlučeno.");
      const candidates = parsed.candidates.map((row, index) => (index === candidateIndex ? { ...row, _status: "created" as const, _eventId: eventId, _enriched: true } : row));
      const done = candidates.every((row) => row._status === "created" || row._status === "ignored");
      await tx.eventSource.update({ where: { id: sourceId }, data: { parsedJson: { ...parsed, candidates } as object, status: done ? "LINKED" : "PARSED" } });
      await tx.discoveredEvent.updateMany({ where: { identityKey: { in: discoveryKeysOf(target) } }, data: { importedEventId: eventId } });
    });
    return { eventId, filled };
  }

  async accept(findingId: number, userId: number) {
    const finding = await this.open(findingId);
    if (finding.code === "source_schedule") {
      const { startsAt, endsAt, isAllDay } = finding.proposal as { startsAt: string; endsAt: string | null; isAllDay: boolean };
      await this.change(finding.eventId, () => ({ startsAt, endsAt, isAllDay }), { code: finding.code, fingerprint: finding.fingerprint, userId }, (tx) => this.claim(tx, findingId));
      return { filled: ["startsAt"] };
    }
    const { value } = finding.proposal as { value: string | boolean };
    const { filled } = await this.fill(finding.eventId, { [finding.field]: { value, evidence: finding.evidence ?? undefined } }, { source: finding.source ?? "", userId }, (tx) => this.claim(tx, findingId));
    if (!filled.length) throw new ConflictException("Događaj u međuvremenu ima taj podatak. Osvježite stranicu.");
    return { filled };
  }

  async refuse(findingId: number, userId: number) {
    await this.open(findingId);
    return this.prisma.$transaction(async (tx) => {
      await this.claim(tx, findingId);
      return tx.contentFinding.update({ where: { id: findingId }, data: { status: ContentFindingStatus.DISMISSED, decidedByUserId: userId } });
    });
  }

  /** Of two decisions about one suggestion the first stands, and the second changes nothing. */
  private async claim(tx: Prisma.TransactionClient, id: number) {
    await tx.$queryRaw`SELECT "id" FROM "ContentFinding" WHERE "id" = ${id} FOR UPDATE`;
    await this.open(id, tx);
  }

  private async open(id: number, db: Pick<Prisma.TransactionClient, "contentFinding"> = this.prisma) {
    const finding = await db.contentFinding.findUnique({ where: { id } });
    if (!finding) throw new NotFoundException("Prijedlog nije pronađen.");
    if (finding.status !== ContentFindingStatus.SUGGESTED) throw new ConflictException("O ovom je prijedlogu već odlučeno.");
    return finding;
  }

  /** "This is fine as it is": the finding stays away until its content changes. */
  async dismissIssue(eventId: number, code: string, fingerprint: string, userId: number) {
    await this.record(this.prisma, { eventId, code, field: "", fingerprint }, { status: ContentFindingStatus.DISMISSED, decidedByUserId: userId });
    return { eventId, code };
  }

  /** One-click repairs an editor asked for on the quality screen. */
  async fix(eventId: number, code: string, userId: number) {
    if (code === "placeholder_slug") return this.change(eventId, async (event, tx) => ({ slug: await freeSlug(tx, event.title, eventId) }), { code, userId });
    if (code === "exhibition_timed") {
      return this.change(eventId, (event) => {
        const range = exhibitionRange({ ...event, category: event.category.slug });
        if (!range) throw new ConflictException("Raspored je u međuvremenu promijenjen. Osvježite stranicu.");
        const { note: _note, ...schedule } = range;
        return schedule;
      }, { code, userId });
    }
    throw new BadRequestException("Za ovaj nalaz nema automatskog ispravka.");
  }

  /** `repair` works on the event as it is under the lock, not as it was on the editor's screen. */
  private async change(eventId: number, repair: (event: EnrichableEvent, tx: Prisma.TransactionClient) => Partial<EventUpsertDto> | Promise<Partial<EventUpsertDto>>,
    meta: { code: string; fingerprint?: string; userId: number }, together?: (tx: Prisma.TransactionClient) => Promise<void>) {
    const { event, dto } = await this.prisma.$transaction(async (tx) => {
      await together?.(tx);
      await tx.$queryRaw`SELECT "id" FROM "Event" WHERE "id" = ${eventId} FOR UPDATE`;
      const current = await tx.event.findUnique({ where: { id: eventId }, select: eventSelect });
      if (!current) throw new NotFoundException("Događaj nije pronađen.");
      const dto = await repair(current, tx);
      if (await tx.eventRevision.count({ where: { eventId, status: "PENDING" } })) throw new ConflictException("Organizator je predložio izmjene ovog događaja. Najprije ih odobrite ili odbijte.");
      await this.events.updateEvent(eventId, dto, tx);
      const previous = Object.fromEntries(Object.keys(dto).map((key) => [key, (current as unknown as Record<string, unknown>)[key] ?? null]));
      await this.record(tx, { eventId, code: meta.code, field: "", fingerprint: meta.fingerprint ?? hash(dto) },
        { status: ContentFindingStatus.APPLIED, proposal: dto as Prisma.InputJsonObject, previous: JSON.parse(JSON.stringify(previous)), decidedByUserId: meta.userId });
      return { event: current, dto };
    }, { timeout: 20_000 });
    await this.afterWrite(event);
    return { eventId, changed: Object.keys(dto) };
  }

  private record(db: Pick<Prisma.TransactionClient, "contentFinding">, key: { eventId: number; code: string; field: string; fingerprint: string },
    data: Omit<Prisma.ContentFindingUncheckedCreateInput, "eventId" | "code" | "field" | "fingerprint">) {
    return db.contentFinding.upsert({ where: { eventId_code_field_fingerprint: key }, update: data, create: { ...key, ...data } });
  }

  private async afterWrite(event: Pick<EnrichableEvent, "id" | "status" | "publishedAt">) {
    await this.events.afterTransactionalUpdate(event.id);
    if (hasPublicEventOutput(event)) await this.revalidate.revalidate("events");
  }

  @Cron(`20 */${PASS_HOURS} * * *`)
  async scheduled() {
    try { await this.pass(); } catch (error) {
      this.logger.warn(`enrichment pass failed: ${error instanceof Error ? error.name : "error"}`);
      reportError(error, { operation: "enrichment.pass" });
    }
  }

  /**
   * Goes through the events that have not ended. No model calls: the event's
   * own text on every pass, its source page once a week.
   */
  async pass(now = new Date()): Promise<{ checked: number; filled: number; suggested: number; moved: number; failed: number }> {
    const totals = { checked: 0, filled: 0, suggested: 0, moved: 0, failed: 0 };
    if (this.running) return totals;
    this.running = true;
    try {
      const since = new Date(now.getTime() - 86_400_000);
      const events = await this.prisma.event.findMany({
        where: { status: { in: [EventStatus.PUBLISHED, EventStatus.PENDING_REVIEW] }, OR: [{ startsAt: { gte: since } }, { endsAt: { gte: since } }, { occurrences: { some: { startsAt: { gte: since } } } }] },
        select: eventSelect, orderBy: { startsAt: "asc" }, take: 1000,
      });
      const slot = Math.floor(now.getTime() / (PASS_HOURS * 3_600_000)) % SLOTS;
      let pages = 0;
      for (const event of events) {
        totals.checked += 1;
        try {
          const own = await this.fromOwnText(event);
          totals.filled += own.filled;
          totals.suggested += own.suggested;
          if (await this.moveToOwnTown(event)) totals.moved += 1;
          if (event.id % SLOTS === slot) totals.suggested += await this.fromExtraction(event);
          if (event.sourceUrl && event.id % SLOTS === slot && pages < PAGES_PER_PASS) {
            pages += 1;
            totals.suggested += await this.fromSourcePage(event);
          }
        } catch (error) {
          totals.failed += 1;
          reportError(error, { operation: "enrichment.event" });
        }
      }
      this.logger.log(`enrichment: ${JSON.stringify(totals)}`);
      return totals;
    } finally {
      this.running = false;
    }
  }

  private async fromOwnText(event: EnrichableEvent) {
    const { link, address, venueName, ...facts } = factsIn(event.description);
    const { filled } = Object.keys(missingValues(event, facts)).length ? await this.fill(event.id, facts, { source: "description" }) : { filled: [] };
    // A link in the text may be the performer's as well as the announcement's.
    const usable = link && !NOT_A_SOURCE.test(new URL(link.value).hostname) && !event.ticketUrl && !facts.ticketUrl ? link : undefined;
    const category = this.parser.guessCategory(event.title);
    const asked = Object.fromEntries(Object.entries({ address, venueName, sourceUrl: usable, category: category ? { value: category, evidence: event.title } : undefined }).filter(([, fact]) => fact)) as Proposals;
    return { filled: filled.length, suggested: Object.keys(missingValues(event, asked)).length ? await this.suggest(event.id, asked, "description") : 0 };
  }

  /** What was read when the event was found (a page, a poster, a PDF programme) and never reached it. Costs nothing: the result is stored. */
  private async fromExtraction(event: EnrichableEvent): Promise<number> {
    const sources = await this.prisma.eventSource.findMany({
      where: { OR: [{ eventId: event.id }, { discoveredEvents: { some: { importedEventId: event.id } } }] },
      select: { id: true, parsedJson: true }, orderBy: { id: "desc" }, take: 3,
    });
    let suggested = 0;
    for (const { id, parsedJson } of sources) {
      const read = (parsedJson as ParsedSourceResult | null)?.candidates?.find((candidate) => candidate._eventId === event.id);
      if (read) suggested += await this.suggest(event.id, offeredBy(read), `source:${id}`);
    }
    return suggested;
  }

  /** A point over 80 km from the event's own town is wrong; it is replaced only by one found in that town. */
  private async moveToOwnTown(event: EnrichableEvent): Promise<boolean> {
    const old = validPoint(event.lat, event.lng);
    if (!old || !event.city || !farFromTown(old, event.city) || !this.locations) return false;
    // Moved from here once already: whoever put it back meant it.
    if (await this.prisma.contentFinding.count({ where: { eventId: event.id, code: "wrong_town_point", fingerprint: hash(old) } })) return false;
    const place = placeOf(event);
    const row = await this.locations.resolve(place, event.city);
    const point = row.status === LocationStatus.RESOLVED ? validPoint(row.lat, row.lng) : null;
    if (!point || farFromTown(point, event.city)) return false;
    const moved = await this.prisma.$transaction(async (tx) => {
      const count = await tx.$executeRaw`
        UPDATE "Event" SET "lat" = ${point.lat}, "lng" = ${point.lng}
        WHERE "id" = ${event.id} AND "lat" = ${old.lat} AND "lng" = ${old.lng}
          AND "cityId" IS NOT DISTINCT FROM ${event.cityId} AND "address" IS NOT DISTINCT FROM ${event.address} AND "venueId" IS NOT DISTINCT FROM ${event.venueId}
          AND NOT EXISTS (SELECT 1 FROM "EventRevision" r WHERE r."eventId" = "Event"."id" AND r."status" = 'PENDING')`;
      if (count !== 1) return false;
      await this.record(tx, { eventId: event.id, code: "wrong_town_point", field: "", fingerprint: hash(old) }, {
        status: ContentFindingStatus.APPLIED, proposal: point, previous: old, source: `place:${placeKey(place)}`,
        evidence: `Točka je bila ${Math.round(distanceKm(old, { lat: event.city!.lat!, lng: event.city!.lng! }))} km od grada ${event.city!.name}.`,
      });
      return true;
    });
    if (moved) await this.afterWrite(event);
    return moved;
  }

  /** The announcement itself, read again without a model: its structured data, or its text when the page is about this event alone. */
  private async fromSourcePage(event: EnrichableEvent): Promise<number> {
    const url = event.sourceUrl!;
    if (NOT_A_SOURCE.test(new URL(url).hostname) || /(?:^|\.)facebook\.com$/i.test(new URL(url).hostname)) return 0;
    const page = await politeFetch(url).catch(() => null);
    const html = page && "body" in page ? page.body : undefined;
    if (!html) return 0;
    const town = event.city?.name ?? event.cityName ?? "";
    const record = { ...event, cityName: town };
    const structured = this.parser.extractJsonLdEvents(html, url)?.candidates ?? [];
    const same = structured.filter((candidate) => probableDuplicate({ ...candidate, cityName: candidate.city || town, city: undefined } as never, record as never)?.kind === "same");
    if (same.length === 1) return this.suggest(event.id, offeredBy(same[0]), url);
    if (structured.length === 1 && structured[0].startsAt && coreTitleSimilarity(structured[0].title, event.title, town) >= 0.9 && (!structured[0].city || normalizeTown(structured[0].city) === normalizeTown(town))) {
      return Number(await this.suggestSchedule(event.id, structured[0], url));
    }
    const heading = /<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(html)?.[1].replace(/<[^>]+>/g, " ") ?? "";
    if (coreTitleSimilarity(heading, event.title, town) < 0.9) return 0;
    const { link: _link, ...facts } = factsIn(this.parser.textForFingerprint(html));
    return this.suggest(event.id, facts, url);
  }
}
