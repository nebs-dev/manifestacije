import { sanitizeDescriptionInput } from "../common/rich-text";
import { BadRequestException, Injectable, NotFoundException, Optional } from "@nestjs/common";
import { EventStatus, EventSourceKind, OrganizerStatus, Prisma } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { slugify } from "../common/slug";
import { assertTitled, freeSlug, recordSlugChange, slugAtPublication, slugTaken, UNTITLED } from "./event-slugs";
import { findOrCreateCity } from "../common/city-resolver";
import { LocationsService, placeOf } from "../locations/locations.service";
import { cleanAddress, farFromTown, normalizeText, placeMoved, samePoint, validPoint, type Place, type Point } from "../locations/place";
import { zagrebLocalToUtc } from "../common/weekend";
import { requireSafeHttpUrl } from "../common/safe-url";
import { EventOccurrenceDto, EventUpsertDto } from "./event.dto";
import { DuplicatesService } from "../duplicates/duplicates.service";
import { hasPublicEventOutput, RevalidateService } from "../admin/revalidate.service";

type NormalizedOccurrence = {
  id?: number;
  startsAt: Date;
  endsAt: Date | null;
  isAllDay: boolean;
};

/**
 * A person creating or editing an event by hand must name it. `createFromDto`
 * keeps its "Novi događaj" default for automated paths (AI candidates,
 * imports, monitored sources), where an editor reviews incomplete data.
 * On edit, an absent title leaves the stored one alone; only an explicit
 * empty one is refused.
 */
export function assertManualTitle(title: string | null | undefined, mode: "create" | "edit") {
  if (mode === "edit" && title === undefined) return;
  if (typeof title !== "string" || !title.trim()) throw new BadRequestException("Unesite naziv događaja.");
}

@Injectable()
export class EventsService {
  constructor(private readonly prisma: PrismaService, private readonly duplicates: DuplicatesService, private readonly revalidate: RevalidateService, @Optional() private readonly locations?: LocationsService) {}

  async createFromDto(dto: EventUpsertDto, opts: { organizerId?: number | null; status?: EventStatus; sourceType?: EventSourceKind; createdByUserId?: number }, transaction?: Prisma.TransactionClient) {
    const db = transaction ?? this.prisma;
    const urls = this.safeUrlFields(dto);
    const title = dto.title?.trim() || UNTITLED;
    // Covers AI imports and every other write path, not only DTO-validated bodies (EVT-03).
    const description = (sanitizeDescriptionInput(dto.description) as string | undefined)?.trim() || title;
    const city = await this.resolveCityForWrite(dto, undefined, db, Boolean(transaction));
    this.assertPublishableLocation(opts.status || EventStatus.PENDING_REVIEW, city);
    const category = await this.resolveCategory(dto.categoryId ?? undefined, db);
    const located = await this.locate(db, { venueName: dto.venueName, address: dto.address, given: Boolean(dto.address?.trim()), city, cityName: dto.cityName, confirmed: this.suppliedPoint(dto) ?? null });
    const { point, address, venueId } = located;
    if (opts.status === EventStatus.PUBLISHED && title === UNTITLED) throw new BadRequestException("Unesite naziv događaja prije objave.");
    const slug = await freeSlug(db, title);
    const occurrences = dto.occurrences ? this.normalizeOccurrences(dto.occurrences) : undefined;
    const schedule = occurrences ? this.summarizeOccurrences(occurrences) : null;
    const event = await db.event.create({
      data: {
        title,
        slug,
        description,
        status: opts.status || EventStatus.PENDING_REVIEW,
        organizerId: opts.organizerId || undefined,
        createdByUserId: opts.createdByUserId,
        venueId,
        cityName: city?.name ?? dto.cityName,
        cityId: city?.id,
        countyId: city?.countyId,
        regionId: city?.county.regionId,
        categoryId: category.id,
        startsAt: schedule?.startsAt ?? (dto.startsAt ? new Date(dto.startsAt) : new Date()),
        endsAt: schedule?.endsAt ?? (dto.endsAt ? new Date(dto.endsAt) : undefined),
        isAllDay: schedule?.isAllDay ?? dto.isAllDay ?? false,
        isFree: dto.isFree,
        isFeatured: dto.isFeatured ?? false,
        priceText: dto.priceText,
        ...urls,
        address,
        lat: point?.lat,
        lng: point?.lng,
        sourceType: opts.sourceType || EventSourceKind.MANUAL,
        publishedAt: opts.status === EventStatus.PUBLISHED ? new Date() : undefined,
        occurrences: occurrences ? {
          create: occurrences.map(({ startsAt, endsAt, isAllDay }) => ({ startsAt, endsAt, isAllDay })),
        } : undefined,
      },
      include: { occurrences: { orderBy: [{ startsAt: "asc" }, { id: "asc" }] } },
    });

    // Build EventCategory rows: primary from categoryId, extras from categoryIds
    const allCategoryIds = dto.categoryIds?.length
      ? dto.categoryIds
      : [category.id];
    for (const [idx, catId] of allCategoryIds.entries()) {
      await db.eventCategory.upsert({
        where: { eventId_categoryId: { eventId: event.id, categoryId: catId } },
        update: {},
        create: { eventId: event.id, categoryId: catId, source: "MANUAL" },
      });
    }

    // The caller settles it after its own commit (settleLocation).
    if (transaction) return event;
    if (!point) this.settleLocation(event.id);
    if (hasPublicEventOutput(event) || (venueId && await this.hasPublicVenueEvents(venueId))) await this.revalidate.revalidate("events");
    try { await this.duplicates.detectForEvent(event.id); } catch { /* advisory; creation already succeeded */ }
    return event;
  }

  async updateEvent(id: number, dto: Partial<EventUpsertDto> & { status?: EventStatus }, transaction?: Prisma.TransactionClient) {
    const db = transaction ?? this.prisma;
    const current = await db.event.findUnique({ where: { id }, include: { occurrences: true, venue: true } });
    if (!current) throw new NotFoundException("Event not found");
    const urls = this.safeUrlFields(dto, current);
    const hasScheduleInput = "startsAt" in dto || "endsAt" in dto || "isAllDay" in dto;
    const currentOccurrences = current.occurrences ?? [];
    if (currentOccurrences.length > 0 && dto.occurrences === undefined && hasScheduleInput) {
      throw new BadRequestException("Događaj koristi raspored termina; pošaljite occurrences za promjenu rasporeda.");
    }
    const occurrences = dto.occurrences ? this.normalizeOccurrences(dto.occurrences) : undefined;
    if (occurrences) this.assertOccurrenceOwnership(currentOccurrences.map((item) => item.id), occurrences);
    const schedule = occurrences ? this.summarizeOccurrences(occurrences) : null;
    const city = await this.resolveCityForWrite(dto, current, db, Boolean(transaction));
    this.assertPublishableLocation(dto.status, city, current);

    let slug: string | undefined;
    if (dto.slug !== undefined) {
      const normalized = slugify(dto.slug);
      if (!normalized) throw new BadRequestException("Slug ne može biti prazan.");
      if (normalized !== current.slug) {
        if (await slugTaken(db, normalized, id)) throw new BadRequestException("Taj slug je već zauzet.");
        slug = normalized;
      }
    }
    // Until it is published, the address follows the title it was made from.
    const title = dto.title?.trim() || current.title;
    if (!slug && !current.publishedAt && title !== current.title && current.slug.replace(/-\d+$/, "") === slugify(current.title).replace(/-\d+$/, "")) slug = await freeSlug(db, title, id);
    if (!slug && dto.status === EventStatus.PUBLISHED) slug = await slugAtPublication(db, { ...current, title });
    if (dto.status === EventStatus.PUBLISHED && !current.publishedAt) assertTitled({ title, slug: slug ?? current.slug });

    const data: Record<string, unknown> = {
      title: dto.title,
      slug,
      description: sanitizeDescriptionInput(dto.description) as string | undefined,
      categoryId: dto.categoryId,
      startsAt: schedule?.startsAt ?? (dto.startsAt ? new Date(dto.startsAt) : undefined),
      endsAt: schedule ? schedule.endsAt : dto.endsAt !== undefined ? (dto.endsAt ? new Date(dto.endsAt) : null) : undefined,
      isAllDay: schedule?.isAllDay ?? dto.isAllDay,
      isFree: dto.isFree,
      isFeatured: dto.isFeatured,
      priceText: dto.priceText,
      ...urls,
      address: dto.address,
      status: dto.status,
      publishedAt: dto.status === EventStatus.PUBLISHED ? new Date() : undefined,
    };
    if ("organizerId" in dto) {
      if (dto.organizerId === null) {
        data.organizerId = null;
      } else if (dto.organizerId !== undefined) {
        const organizer = await db.organizer.findUnique({ where: { id: dto.organizerId } });
        if (!organizer) throw new BadRequestException("Unknown organizerId");
        data.organizerId = organizer.id;
      }
    }
    if (city) {
      data.cityName = city.name;
      data.cityId = city.id;
      data.countyId = city.countyId;
      data.regionId = city.county.regionId;
    } else if ("cityName" in dto && dto.cityName) {
      data.cityName = dto.cityName;
    }
    const currentCity = city && city.id === current.cityId ? city : current.cityId ? await db.city.findUnique({ where: { id: current.cityId } }) : null;
    const supplied = this.suppliedPoint(dto, current);
    const currentPoint = validPoint(current.lat, current.lng);
    const located = await this.locate(db, {
      venueName: "venueName" in dto ? dto.venueName || null : undefined,
      venue: current.venue,
      address: dto.address !== undefined ? dto.address : current.address,
      // A form sends the stored address with every save; only a changed one says something about the venue.
      given: Boolean(dto.address?.trim()) && dto.address?.trim() !== current.address?.trim(),
      followVenue: dto.address === undefined,
      city: city ?? currentCity, cityName: dto.cityName || current.cityName,
      // Coordinates equal to the stored ones say nothing new: a form sends them with every save.
      confirmed: supplied && !samePoint(supplied, currentPoint) ? supplied : null,
      before: { place: placeOf({ ...current, city: currentCity }), point: supplied === null ? null : currentPoint },
    });
    if ("venueName" in dto) {
      if (!dto.venueName) data.venueId = null;
      else if (located.venueId) data.venueId = located.venueId;
    }
    const { point } = located;
    if (dto.address === undefined && located.moved && located.address && located.address !== current.address) data.address = located.address;
    // Written on every move, even when none was read: the lookup of the old place may have finished since.
    if (point ? !samePoint(point, currentPoint) : currentPoint || located.moved) {
      data.lat = point?.lat ?? null;
      data.lng = point?.lng ?? null;
    }
    Object.keys(data).forEach((key) => data[key] === undefined && delete data[key]);
    let event;
    if (occurrences) {
      const writeSchedule = async (tx: Prisma.TransactionClient) => {
        if (slug && current.publishedAt) await recordSlugChange(tx, id, slug);
        const retainedIds = occurrences.flatMap((item) => item.id ? [item.id] : []);
        await tx.eventOccurrence.deleteMany({
          where: { eventId: id, ...(retainedIds.length ? { id: { notIn: retainedIds } } : {}) },
        });
        for (const occurrence of occurrences) {
          const occurrenceData = {
            startsAt: occurrence.startsAt,
            endsAt: occurrence.endsAt,
            isAllDay: occurrence.isAllDay,
          };
          if (occurrence.id) {
            await tx.eventOccurrence.update({ where: { id: occurrence.id }, data: occurrenceData });
          } else {
            await tx.eventOccurrence.create({ data: { eventId: id, ...occurrenceData } });
          }
        }
        return tx.event.update({
          where: { id },
          data,
          include: { occurrences: { orderBy: [{ startsAt: "asc" }, { id: "asc" }] } },
        });
      };
      event = transaction ? await writeSchedule(transaction) : await this.prisma.$transaction(writeSchedule);
    } else {
      const save = async (tx: Prisma.TransactionClient) => {
        if (slug && current.publishedAt) await recordSlugChange(tx, id, slug);
        return tx.event.update({ where: { id }, data });
      };
      // The old address and the new one change hands together, or not at all.
      event = slug && current.publishedAt && !transaction ? await this.prisma.$transaction(save) : await save(db as Prisma.TransactionClient);
    }

    // If categoryIds supplied, replace EventCategory rows
    if (dto.categoryIds?.length) {
      await db.eventCategory.deleteMany({ where: { eventId: id } });
      for (const [idx, catId] of dto.categoryIds.entries()) {
        await db.eventCategory.upsert({
          where: { eventId_categoryId: { eventId: id, categoryId: catId } },
          update: {},
          create: { eventId: id, categoryId: catId, source: "MANUAL" },
        });
      }
    }

    // The caller owns transaction commit and post-commit side effects.
    if (transaction) return event;

    if (!point) this.settleLocation(id);
    const changed = Object.keys(data).length > 0 || Boolean(dto.categoryIds?.length) || Boolean(occurrences);
    if ((changed && (hasPublicEventOutput(current) || hasPublicEventOutput(event))) ||
        (typeof data.venueId === "number" && await this.hasPublicVenueEvents(data.venueId))) {
      await this.revalidate.revalidate("events");
    }
    await this.duplicates.detectForEvent(id);
    return event;
  }

  private async hasPublicVenueEvents(venueId: number): Promise<boolean> {
    return (await this.prisma.event.count({ where: { venueId, OR: [
      { status: EventStatus.PUBLISHED },
      { status: EventStatus.ARCHIVED, publishedAt: { not: null } },
    ] } })) > 0;
  }

  /** Used only after a caller-owned transaction has committed. */
  async afterTransactionalUpdate(id: number, checkSharedVenue = false) {
    if (checkSharedVenue) {
      const event = await this.prisma.event.findUnique({ where: { id }, select: { venueId: true } });
      if (event?.venueId && await this.hasPublicVenueEvents(event.venueId)) await this.revalidate.revalidate("events");
    }
    this.settleLocation(id);
    // Duplicate detection is advisory and must not turn a committed revision
    // into a failed request (or trigger an organizer retry of the decision).
    await this.duplicates.detectForEvent(id).catch(() => undefined);
  }

  /** Pure validation/normalization for a proposal. No event, venue, taxonomy,
   * duplicate or cache writes are permitted before review. */
  normalizeRevisionContent(dto: EventUpsertDto, current: {
    ticketUrl: string | null; sourceUrl: string | null; imageUrl: string | null;
    occurrences: { id: number }[];
  }): EventUpsertDto {
    const normalized = { ...dto };
    const urls = this.safeUrlFields(dto, current);
    for (const field of ["ticketUrl", "sourceUrl", "imageUrl"] as const) {
      if (urls[field] !== undefined) normalized[field] = urls[field];
    }
    this.suppliedPoint(dto);
    if (!dto.title?.trim() || !dto.description?.trim()) throw new BadRequestException("Naziv i opis su obavezni.");
    if (typeof dto.isAllDay !== "boolean" || (dto.isFree !== null && typeof dto.isFree !== "boolean")) {
      throw new BadRequestException("Neispravni podaci o događaju.");
    }
    if (dto.occurrences?.length) {
      const rows = this.normalizeOccurrences(dto.occurrences);
      this.assertOccurrenceOwnership(current.occurrences.map(row => row.id), rows);
      const summary = this.summarizeOccurrences(rows);
      normalized.occurrences = rows.map(row => ({ ...row, startsAt: row.startsAt.toISOString(), endsAt: row.endsAt?.toISOString() ?? null }));
      normalized.startsAt = summary.startsAt.toISOString();
      normalized.endsAt = summary.endsAt?.toISOString() ?? null;
      normalized.isAllDay = summary.isAllDay;
    } else {
      const [row] = this.normalizeOccurrences([{ startsAt: dto.startsAt || "", endsAt: dto.endsAt, isAllDay: dto.isAllDay }]);
      normalized.startsAt = row.startsAt.toISOString();
      normalized.endsAt = row.endsAt?.toISOString() ?? null;
    }
    return normalized;
  }

  /** Read-only location preview, using the same address precedence as writes.
   * Unknown city names stay proposals; taxonomy is created only on approval. */
  async previewRevisionLocation(dto: EventUpsertDto, original: EventUpsertDto, db: Prisma.TransactionClient) {
    const addressCity = dto.address && dto.address !== original.address ? await this.findKnownCityInText(dto.address, db) : null;
    const nameChanged = dto.cityName !== original.cityName;
    const city = addressCity ?? (nameChanged && dto.cityName?.trim()
      ? await db.city.findFirst({ where: { OR: [{ name: { equals: dto.cityName.trim(), mode: "insensitive" } }, { slug: slugify(dto.cityName) }] } })
      : null);
    if (city) { dto.cityId = city.id; dto.cityName = city.name; }
  }

  private normalizeOccurrences(input: EventOccurrenceDto[]): NormalizedOccurrence[] {
    if (input.length === 0) throw new BadRequestException("Raspored mora sadržavati barem jedan termin.");
    return input
      .map((item) => {
        const rawStart = new Date(item.startsAt);
        const rawEnd = item.endsAt ? new Date(item.endsAt) : null;
        if (Number.isNaN(rawStart.getTime()) || (rawEnd && Number.isNaN(rawEnd.getTime()))) {
          throw new BadRequestException("Neispravan datum termina.");
        }
        if (item.isAllDay) {
          const start = this.zagrebDayBoundary(rawStart, "start");
          const end = this.zagrebDayBoundary(rawEnd ?? rawStart, "end");
          if (end < start) throw new BadRequestException("Završetak termina mora biti nakon početka.");
          return { id: item.id, startsAt: start, endsAt: end, isAllDay: true };
        }
        if (rawEnd && rawEnd <= rawStart) {
          throw new BadRequestException("Vrijeme završetka mora biti nakon početka.");
        }
        return { id: item.id, startsAt: rawStart, endsAt: rawEnd, isAllDay: false };
      })
      .sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime() || (a.id ?? Number.MAX_SAFE_INTEGER) - (b.id ?? Number.MAX_SAFE_INTEGER));
  }

  private summarizeOccurrences(occurrences: NormalizedOccurrence[]) {
    const startsAt = occurrences[0].startsAt;
    const endpoint = occurrences.reduce((latest, item) => {
      const candidate = item.endsAt ?? item.startsAt;
      return candidate > latest ? candidate : latest;
    }, occurrences[0].endsAt ?? occurrences[0].startsAt);
    return {
      startsAt,
      endsAt: occurrences.length === 1 && occurrences[0].endsAt === null ? null : endpoint,
      isAllDay: occurrences.every((item) => item.isAllDay),
    };
  }

  private assertOccurrenceOwnership(existingIds: number[], occurrences: NormalizedOccurrence[]) {
    const existing = new Set(existingIds);
    const supplied = occurrences.flatMap((item) => item.id ? [item.id] : []);
    if (new Set(supplied).size !== supplied.length || supplied.some((id) => !existing.has(id))) {
      throw new BadRequestException("Termin ne pripada ovom događaju.");
    }
  }

  private zagrebDayBoundary(date: Date, boundary: "start" | "end") {
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Europe/Zagreb",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(date);
    const value = (type: string) => Number(parts.find((part) => part.type === type)?.value ?? 0);
    return zagrebLocalToUtc(
      value("year"),
      value("month"),
      value("day"),
      boundary === "start" ? 0 : 23,
      boundary === "start" ? 0 : 59,
      boundary === "start" ? 0 : 59,
      boundary === "start" ? 0 : 999,
    );
  }

  /** Looks up, in the background, the place of an event saved without coordinates. Call it only after the commit. */
  settleLocation(id: number): void {
    this.locations?.settleSoon(id);
  }

  /**
   * The coordinates a caller sent: undefined when it sent none, null when it
   * cleared them. A revision can carry only the half that changed; the other
   * half is then the stored one. Anything else that is not a point is refused.
   */
  private suppliedPoint(dto: Partial<EventUpsertDto>, current?: { lat: number | null; lng: number | null }): Point | null | undefined {
    const { lat, lng } = dto as { lat?: number | null; lng?: number | null };
    if (lat == null && lng == null) return lat === null || lng === null ? null : undefined;
    const point = validPoint(lat ?? current?.lat, lng ?? current?.lng);
    if (!point) throw new BadRequestException("Neispravne koordinate lokacije.");
    return point;
  }

  /**
   * Where an event being saved is, from what is already known; it never asks
   * the provider, so a save takes no longer for it. In order: the point a
   * person chose, the event's own as long as the event did not move, the
   * venue's as long as it is at the same address, and the stored answer for
   * the place. With none of them the place is put on record to be looked up,
   * in the caller's transaction, and the event is saved without coordinates:
   * never with the town's centre or another town's point.
   */
  private async locate(db: Prisma.TransactionClient, input: {
    /** null: the venue is removed; undefined: the write does not name one. */
    venueName?: string | null;
    /** The event's venue as stored. */
    venue?: { id: number; slug: string; cityId: number; name: string; address: string | null; lat: number | null; lng: number | null } | null;
    address?: string | null;
    /** The address was stated now, not carried along: a venue named with it is there. */
    given: boolean;
    /** The write says nothing of the address, so another known venue brings its own. */
    followVenue?: boolean;
    city?: { id: number; name: string; lat: number | null; lng: number | null } | null;
    cityName?: string | null;
    confirmed: Point | null;
    before?: { place: Place; point: Point | null };
  }): Promise<{ point: Point | null; address?: string; venueId?: number; moved: boolean }> {
    const { city } = input;
    const key = input.venueName && city ? { slug: slugify(input.venueName), cityId: city.id } : null;
    const stored = input.venueName === null ? null : input.venue;
    const existing = key && !(stored?.slug === key.slug && stored.cityId === key.cityId) ? await db.venue.findUnique({ where: { slug_cityId: key } }) : stored;
    const venueName = input.venueName || stored?.name;
    const another = existing && existing !== stored;
    const address = (input.followVenue && another && existing.address) || input.address?.trim() || existing?.address || undefined;
    const place: Place = { venueName, address, cityName: city?.name ?? input.cityName };
    const bare = (value?: string | null) => normalizeText(cleanAddress({ ...place, address: value }));
    const venueMoved = Boolean(existing && bare(address) && bare(existing.address) !== bare(address));
    const near = (point: Point | null | undefined) => (point && !farFromTown(point, city) ? point : null);

    const { before } = input;
    const moved = Boolean(before && placeMoved(before.place, place));
    const point = near(input.confirmed)
      ?? near(before && !moved ? before.point : null)
      ?? near(existing && !venueMoved ? validPoint(existing.lat, existing.lng) : null)
      ?? near(await this.locations?.onRecord(place, db));
    if (!key || !input.venueName) return { point, address, moved };
    // Other events are held here too: a write that states no address leaves the venue as it is.
    if (existing && !input.given && !input.confirmed) return { point, address, moved, venueId: existing.id };

    // The venue follows the address last given for it, and its point follows
    // that address; an unchanged venue keeps its own unless a person moved it.
    // One remembered by its point alone keeps it until the address given now is placed.
    const remembered = existing && validPoint(existing.lat, existing.lng);
    const keep = remembered && !input.confirmed && (!venueMoved || (!existing.address && !point));
    const venuePoint = keep ? remembered : point;
    const venue = await db.venue.upsert({
      where: { slug_cityId: key },
      update: { address: keep && venueMoved ? undefined : address, lat: venuePoint?.lat ?? null, lng: venuePoint?.lng ?? null },
      create: { name: input.venueName, ...key, address, lat: point?.lat, lng: point?.lng },
    });
    return { point, address, moved, venueId: venue.id };
  }

  /** Every event write funnels through here, so URL safety holds even for
   *  callers that bypass the DTO pipe. Blank/null values keep their "clear
   *  this field" meaning. On update, a value identical to the stored one is
   *  left untouched: legacy rows that predate validation (e.g. ticketUrl
   *  "racesmanager") must not block saving unrelated changes. Such values are
   *  never rendered as links (the web sanitizes on output). */
  private safeUrlFields(
    dto: Partial<EventUpsertDto>,
    current?: { ticketUrl: string | null; sourceUrl: string | null; imageUrl: string | null },
  ) {
    const unchanged = (field: "ticketUrl" | "sourceUrl" | "imageUrl") => {
      const value = dto[field];
      const stored = current?.[field];
      return current !== undefined && (value === stored || (typeof value === "string" && typeof stored === "string" && value.trim() === stored.trim()));
    };
    return {
      ticketUrl: unchanged("ticketUrl") ? undefined : requireSafeHttpUrl(dto.ticketUrl, "Poveznica za ulaznice", { allowContactLinks: true }),
      sourceUrl: unchanged("sourceUrl") ? undefined : requireSafeHttpUrl(dto.sourceUrl, "Poveznica na događaj"),
      imageUrl: unchanged("imageUrl") ? undefined : requireSafeHttpUrl(dto.imageUrl, "Slika"),
    };
  }

  private async resolveCityForWrite(
    dto: Partial<EventUpsertDto>,
    current?: { cityId?: number | null; cityName?: string | null; regionId?: number | null; status?: EventStatus },
    db: Prisma.TransactionClient = this.prisma,
    transactional = false,
  ) {
    const hasPreciseLocationChange = "address" in dto || "lat" in dto || "lng" in dto || Boolean(dto.countyName || dto.regionSlug);
    const addressCity = dto.address && hasPreciseLocationChange
      ? await this.findKnownCityInText(dto.address, db)
      : null;
    const explicitCityName = dto.cityName?.trim();
    const preferCityName = Boolean(addressCity || explicitCityName);

    if (!preferCityName && dto.cityId) {
      return this.resolveCity({ cityId: dto.cityId }, db, transactional);
    }

    const cityName = addressCity?.name ?? explicitCityName ?? (
      !current?.cityId && dto.venueName ? current?.cityName ?? undefined : undefined
    );

    if (cityName) {
      return this.resolveCity({
        cityName,
        countyName: dto.countyName,
        regionSlug: dto.regionSlug,
      }, db, transactional);
    }

    if (!hasPreciseLocationChange && current?.cityId) {
      return null;
    }

    return null;
  }

  private async resolveCity(dto: Pick<EventUpsertDto, "cityId" | "cityName" | "countyName" | "regionSlug">, db: Prisma.TransactionClient = this.prisma, transactional = false) {
    if (dto.cityId) {
      const city = await db.city.findUnique({ where: { id: dto.cityId }, include: { county: true } });
      if (!city) throw new BadRequestException("Unknown cityId");
      return city;
    }
    const name = dto.cityName?.trim() || "Nepoznato";
    return findOrCreateCity(db, name, dto.countyName, dto.regionSlug, transactional ? undefined : async () => {
      await this.revalidate.revalidate("events");
      await this.revalidate.revalidate("taxonomy");
    });
  }

  private async resolveCategory(categoryId?: number, db: Prisma.TransactionClient = this.prisma) {
    if (categoryId) {
      const category = await db.category.findUnique({ where: { id: categoryId } });
      if (!category) throw new BadRequestException("Unknown categoryId");
      return category;
    }
    return db.category.upsert({
      where: { slug: "ostalo" },
      update: {},
      create: { name: "Ostalo", slug: "ostalo", sortOrder: 999 },
    });
  }

  private async findKnownCityInText(value: string, db: Prisma.TransactionClient = this.prisma) {
    const text = this.normalizeKey(value);
    if (!text) return null;
    const cities = await db.city.findMany({ include: { county: true } });
    return cities
      .sort((a, b) => b.name.length - a.name.length)
      // As a whole word: "Ulica grada Vukovara" is a street in many towns.
      .find((city) => new RegExp(`(?:^|[\\s,])${this.normalizeKey(city.name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![a-z0-9])`).test(text))
      ?? null;
  }

  private normalizeKey(value: string) {
    return value
      .trim()
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/đ/g, "d")
      .replace(/\s+/g, " ");
  }

  private assertPublishableLocation(
    nextStatus?: EventStatus,
    city?: { id: number; county?: { regionId?: number | null } } | null,
    current?: { cityId?: number | null; regionId?: number | null; status?: EventStatus },
  ) {
    const willBePublished = nextStatus === EventStatus.PUBLISHED || (!nextStatus && current?.status === EventStatus.PUBLISHED);
    if (!willBePublished) return;
    if (!city && current?.cityId && current.regionId) return;
    if (!city?.county?.regionId) throw new BadRequestException("Lokacija nije mapirana na grad/regiju.");
  }
}
