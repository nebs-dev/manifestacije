import { freeSlug, slugAtPublication } from "../events/event-slugs";
import { candidateNeedsReview } from "../ai-parser/date-evidence";
import { currentEventsWhere, LocationsService } from "../locations/locations.service";
import { candidatePlace, pointAfterEdit, validPoint } from "../locations/place";
import { BadRequestException, ConflictException, Injectable, NotFoundException, Optional, ServiceUnavailableException } from "@nestjs/common";
import { DuplicateStatus, EventStatus, EventSourceStatus, EventSourceType, OrganizerStatus, Prisma } from "@prisma/client";
import * as bcrypt from "bcryptjs";
import { PrismaService } from "../prisma/prisma.service";
import { setPipelinePhase } from "../observability/request-context";
import { compareExtraction, sendDecisionReopened, sendExtractionFeedback, type AiTraceRef, type ExtractionFeedback } from "../observability/extraction-feedback";
import { slugify, uniqueSlug } from "../common/slug";
import { formatZagrebIso, zagrebDateKey } from "../common/zagreb-time";
import { findOrCreateCity } from "../common/city-resolver";
import { buildContentStats, buildEntryStats, buildTimeline, buildTrends, ENTRY_PRESETS, EntryPreset, monthRange, presetRange, previousRange, rangeFromDays, startOfZagrebDay } from "./entry-stats";
import { recordEventDeletion } from "../events/event-deletion";
import { venueDuplicateGroups } from "./venue-duplicates";
import { safeHttpUrlOrUndefined } from "../common/safe-url";
import { safeFetch } from "../common/ssrf";

import { afterCommitTelemetry } from "../observability/after-commit";

/** True only when the host really is our Cloudinary delivery domain. */
function isOurCloudinary(url: string): boolean {
  try {
    return new URL(url).hostname === "res.cloudinary.com";
  } catch {
    return false;
  }
}
import { assertManualTitle, EventsService } from "../events/events.service";
import { AiEventParserService, MAX_PARSE_IMAGES, ParsedEventCandidate, ParsedSourceResult } from "../ai-parser/ai-event-parser.service";
import { DuplicatesService } from "../duplicates/duplicates.service";
import { settleCandidates, flagAlreadyImported, proposeFromFresh, retainCandidateDecisions } from "../ai-parser/candidate-filters";
import { InlineImage, MAX_SUPPLEMENTS, parseFailureReason, parsedWithEvidence, pendingSourceJson, readEvidence, SCREENSHOT_MEDIA_TYPES, type SourceEvidence, SourceSupplement, supplementId, supplementText, withoutInlinePoster } from "../ai-parser/source-evidence";
import { EmailService } from "../email/email.service";
import { formatHrDate } from "../email/format-date";
import { AdminEventDto, CandidateOverrideDto, ManualEmailDto, OrganizerAdminDto, ParseUrlDto, SplitWeeklySeriesDto, SupplementDto, UpdateEventSourceDto } from "./admin.dto";
import { hasPublicEventOutput, RevalidateService } from "./revalidate.service";
import { shiftZagrebCalendarDays, zagrebLocalToUtc } from "../common/weekend";
import { UploadsService } from "./uploads.service";

import { NotificationsService } from "./notifications.service";

export type AdminEventListParams = {
  sortBy?: string;
  sortDir?: string;
  search?: string;
  status?: string;
  organizerId?: string;
  createdByUserId?: string;
  startsFrom?: string;
  startsTo?: string;
  createdFrom?: string;
  createdTo?: string;
  page?: string;
  pageSize?: string;
  fieldFilters?: string;
};

/** Characters of derived source text the review screen is given. One screenful
 *  of a long listing is plenty for checking a date against the source, and the
 *  link to the page is on the panel beside it. */
const DERIVED_TEXT_LIMIT = 20_000;

/** Markup beyond this is not read. `politeFetch` caps a fetch at 5 MB, so this
 *  only bites on the largest pages and only costs their tail. */
const DERIVED_HTML_LIMIT = 2_000_000;

/** Filters for the editorial source inbox — see `eventSourceListWhere`. */
export type AdminEventSourceListParams = {
  page?: string;
  pageSize?: string;
  /** An `EventSourceType`: EMAIL, URL, MANUAL or SCRAPE_DISCOVERY. */
  type?: string;
  /** An `EventSourceStatus`. */
  status?: string;
  /** Only rows that still hold at least one undecided candidate. */
  actionable?: boolean;
  /** Only rows this admin has never opened. Implies `actionable`. */
  unviewed?: boolean;
  /** Matches the source URL, e-mail subject or sender, or organizer name. */
  q?: string;
};

type AdminEventFieldFilter = {
  field: string;
  op?: string;
  value?: string;
};

@Injectable()
export class AdminService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly events: EventsService,
    private readonly parser: AiEventParserService,
    private readonly duplicates: DuplicatesService,
    private readonly revalidate: RevalidateService,
    private readonly email: EmailService,
    private readonly uploads: UploadsService,
    @Optional() private readonly notifications?: NotificationsService,
    @Optional() private readonly locations?: LocationsService,
  ) {}

  async pendingCounts(userId: number) {
    return (this.notifications || new NotificationsService(this.prisma)).counts(userId);
  }

  async markItemViewed(userId: number, kind: "event" | "source" | "organizer", id: number) {
    return (this.notifications || new NotificationsService(this.prisma)).readEntity(userId, kind, id);
  }

  async organizer(id: number) {
    return this.prisma.organizer.findUniqueOrThrow({ where: { id } });
  }

  async bulkAssignCategory(eventIds: number[], categoryId: number, action: "add" | "remove") {
    const publicChange = await this.hasPublicEvents(eventIds);
    if (action === "remove") {
      await this.prisma.eventCategory.deleteMany({
        where: { eventId: { in: eventIds }, categoryId },
      });
    } else {
      for (const eventId of eventIds) {
        await this.prisma.eventCategory.upsert({
          where: { eventId_categoryId: { eventId, categoryId } },
          update: {},
          create: { eventId, categoryId, source: "MANUAL" },
        });
      }
    }
    if (publicChange) await this.revalidate.revalidate("events");
  }

  async bulkSetStatus(eventIds: number[], status: EventStatus, userId?: number) {
    const publicChange = await this.hasPublicEvents(eventIds);
    const changedIds = (status === EventStatus.PUBLISHED || status === EventStatus.REJECTED)
      ? (await this.prisma.event.findMany({ where: { id: { in: eventIds }, status: { not: status }, ...(status === EventStatus.PUBLISHED ? { publishedAt: null } : {}) }, select: { id: true } })).map((e) => e.id)
      : [];

    if (status === EventStatus.PUBLISHED) {
      const unpublished = await this.prisma.event.findMany({ where: { id: { in: eventIds }, publishedAt: null }, select: { id: true, title: true, slug: true, publishedAt: true } });
      for (const event of unpublished) {
        const slug = await slugAtPublication(this.prisma, event);
        if (slug) await this.prisma.event.update({ where: { id: event.id }, data: { slug } });
      }
    }

    const result = await this.prisma.event.updateMany({
      where: { id: { in: eventIds } },
      data: { status, publishedAt: status === EventStatus.PUBLISHED ? new Date() : undefined,
        publishedByUserId: status === EventStatus.PUBLISHED ? userId : undefined },
    });
    if (publicChange || (status === EventStatus.PUBLISHED && result.count > 0)) await this.revalidate.revalidate("events");
    if (status === EventStatus.PUBLISHED) this.locations?.settleSoon(...eventIds);

    for (const eventId of changedIds) {
      await this.notifyOrganizerOfStatusChange(eventId, status as typeof EventStatus.PUBLISHED | typeof EventStatus.REJECTED);
    }

    return result;
  }

  async bulkShiftDates(eventIds: number[], days: number) {
    const events = await this.prisma.event.findMany({
      where: { id: { in: eventIds } },
      select: { id: true, startsAt: true, endsAt: true, occurrences: true, status: true, publishedAt: true },
    });
    await this.prisma.$transaction(
      events.flatMap((e) => [
        this.prisma.event.update({
          where: { id: e.id },
          data: {
            startsAt: shiftZagrebCalendarDays(e.startsAt, days),
            endsAt: e.endsAt ? shiftZagrebCalendarDays(e.endsAt, days) : undefined,
          },
        }),
        ...(e.occurrences ?? []).map((occurrence) => this.prisma.eventOccurrence.update({
          where: { id: occurrence.id },
          data: {
            startsAt: shiftZagrebCalendarDays(occurrence.startsAt, days),
            endsAt: occurrence.endsAt ? shiftZagrebCalendarDays(occurrence.endsAt, days) : null,
          },
        })),
      ])
    );
    if (events.some(hasPublicEventOutput)) await this.revalidate.revalidate("events");
    return { count: events.length };
  }

  async pendingEvents(params?: AdminEventListParams) {
    const where = { ...this.eventListWhere(params), status: EventStatus.PENDING_REVIEW };
    return this.paginatedEvents(where, params ?? { sortBy: "startsAt", sortDir: "asc" });
  }

  allEvents(params?: AdminEventListParams) {
    return this.paginatedEvents(this.eventListWhere(params), params);
  }

  event(id: number) {
    return this.prisma.event.findUnique({ where: { id }, include: { ...this.eventInclude(), sources: true, duplicatesA: true, duplicatesB: true } });
  }

  async updateEvent(id: number, dto: AdminEventDto) {
    assertManualTitle(dto.title, "edit");
    const result = await this.events.updateEvent(id, dto);
    return result;
  }

  async createEvent(dto: AdminEventDto, createdByUserId?: number) {
    assertManualTitle(dto.title, "create");
    if (dto.repeatWeeklyUntil) return this.createWeeklySeries(dto, createdByUserId);

    const result = await this.events.createFromDto(dto, { organizerId: dto.organizerId, status: dto.status ?? EventStatus.DRAFT, createdByUserId });
    if (dto.status === EventStatus.PUBLISHED) {
      if (result.organizerId) await this.notifyOrganizerOfStatusChange(result.id, EventStatus.PUBLISHED);
    }
    return result;
  }

  /**
   * "Every Friday until 28.8." was previously entered as one event spanning
   * the whole range with isAllDay set, because there was nowhere else to put
   * a repeat rule. That single event then satisfied "occurs on Saturday" for
   * every Saturday inside the range too — a real data bug on the weekend
   * page, traced back to this being the only way to express a weekly repeat.
   *
   * Rather than add a recurrence rule that every date-range query in the
   * codebase (weekend grouping, calendar, "this weekend") would need to
   * learn to expand, each occurrence becomes its own real, single-day Event
   * row — the shape every existing query already assumes.
   */
  /**
   * The last day of a weekly repeat, as a Zagreb calendar day (YYYY-MM-DD).
   * The admin form sends the chosen date as UTC midnight
   * (`new Date("2027-01-29").toISOString()`); the date part is the day the
   * editor picked, and "Ponavlja se do (uključivo)" includes all of it.
   */
  private repeatUntilDay(value: string | undefined): string {
    const day = /^(\d{4}-\d{2}-\d{2})/.exec(value ?? "")?.[1];
    if (!day || Number.isNaN(new Date(`${day}T12:00:00Z`).getTime())) throw new BadRequestException("Neispravan datum ponavljanja");
    return day;
  }

  /**
   * Weekly occurrences from `first` to `untilDay` inclusive. Every start and
   * every end is the first one's Zagreb wall-clock time moved by whole
   * calendar weeks, each computed from the first occurrence rather than the
   * previous one: a 19:00 event stays at 19:00 after the change to or from
   * summer time, an occurrence that falls in the spring gap does not drag the
   * later weeks with it, and an end typed as 04:30 stays 04:30 whatever the
   * elapsed hours were on the first night. At most 52: a year of weekly
   * repeats is a generous ceiling against a mistyped end date.
   */
  private weeklyOccurrences(first: Date, firstEnd: Date | null, untilDay: string): Array<{ start: Date; end: Date | null }> {
    const MAX_OCCURRENCES = 52;
    const occurrences: Array<{ start: Date; end: Date | null }> = [];
    for (let week = 0; week < MAX_OCCURRENCES; week++) {
      const start = shiftZagrebCalendarDays(first, 7 * week);
      if (zagrebDateKey(start) > untilDay) break;
      const end = firstEnd ? shiftZagrebCalendarDays(firstEnd, 7 * week) : null;
      occurrences.push({ start, end });
    }
    return occurrences;
  }

  private async createWeeklySeries(dto: AdminEventDto, createdByUserId?: number) {
    if (dto.occurrences) throw new BadRequestException("Tjedno ponavljanje podržava jedan početni termin bez occurrences rasporeda");
    if (!dto.startsAt) throw new BadRequestException("startsAt je obavezan za ponavljajući događaj");
    const start = new Date(dto.startsAt);
    if (Number.isNaN(start.getTime())) throw new BadRequestException("Neispravan datum početka");
    const untilDay = this.repeatUntilDay(dto.repeatWeeklyUntil);
    if (untilDay < zagrebDateKey(start)) throw new BadRequestException("Datum ponavljanja ne smije biti prije početka");

    const end = dto.endsAt ? new Date(dto.endsAt) : null;
    if (end && Number.isNaN(end.getTime())) throw new BadRequestException("Neispravan datum završetka");
    const occurrences = this.weeklyOccurrences(start, end, untilDay).map((occurrence) => ({
      startsAt: occurrence.start.toISOString(),
      endsAt: occurrence.end?.toISOString(),
    }));
    if (occurrences.length === 0) throw new BadRequestException("Nijedan termin ne pada u zadani raspon");

    const { repeatWeeklyUntil: _repeatWeeklyUntil, ...base } = dto;
    void _repeatWeeklyUntil;
    const created: Awaited<ReturnType<EventsService["createFromDto"]>>[] = [];
    for (const occurrence of occurrences) {
      created.push(await this.events.createFromDto(
        { ...base, startsAt: occurrence.startsAt, endsAt: occurrence.endsAt },
        { organizerId: dto.organizerId, status: dto.status ?? EventStatus.DRAFT, createdByUserId },
      ));
    }

    if (dto.status === EventStatus.PUBLISHED) {
      for (const event of created) {
        if (event.organizerId) await this.notifyOrganizerOfStatusChange(event.id, EventStatus.PUBLISHED);
      }
    }

    // The frontend expects one event back to redirect to; the first
    // occurrence is the natural one to land on, with the rest linked from it.
    return { ...created[0], _seriesCount: created.length, _seriesEventIds: created.map((e) => e.id) };
  }

  /**
   * Converts an existing event — typically one wrongly modeled as a single
   * all-day range spanning several weeks, because there was previously no
   * other way to express "every Friday" — into a real weekly series.
   *
   * The event's own weekday and calendar data (title, description, venue,
   * price, image, organizer, category…) are read straight off the row, so
   * the admin only supplies what genuinely can't be inferred: a real
   * time-of-day (an all-day event has none) and how far the repeat runs.
   *
   * The first occurrence updates the existing row in place rather than being
   * recreated, so its id and slug — and anything already linking to or
   * indexing that URL — keep working.
   */
  async splitIntoWeeklySeries(id: number, dto: SplitWeeklySeriesDto, createdByUserId?: number) {
    const event = await this.prisma.event.findUnique({ where: { id }, include: this.eventInclude() });
    if (!event) throw new NotFoundException("Event not found");
    if ((event.occurrences ?? []).length > 0) throw new BadRequestException("Događaj s rasporedom termina nije moguće pretvoriti u tjednu seriju");

    const [startHour, startMinute] = this.parseHm(dto.startTime, "startTime");
    const endHm = dto.endTime ? this.parseHm(dto.endTime, "endTime") : null;

    const firstDay = this.parseIsoDate(dto.firstDate);
    const firstStart = zagrebLocalToUtc(firstDay.year, firstDay.month, firstDay.day, startHour, startMinute);
    const firstEnd = endHm ? zagrebLocalToUtc(firstDay.year, firstDay.month, firstDay.day, endHm[0], endHm[1]) : null;
    if (firstEnd && firstEnd <= firstStart) throw new BadRequestException("Vrijeme završetka mora biti nakon početka");

    const untilDay = this.repeatUntilDay(dto.repeatWeeklyUntil);
    if (untilDay < zagrebDateKey(firstStart)) throw new BadRequestException("Datum ponavljanja ne smije biti prije prvog termina");

    const series = this.weeklyOccurrences(firstStart, firstEnd, untilDay);
    if (series.length === 0) throw new BadRequestException("Nijedan termin ne pada u zadani raspon");

    const updatedFirst = await this.prisma.event.update({
      where: { id },
      data: {
        startsAt: series[0].start,
        endsAt: series[0].end,
        isAllDay: false,
      },
    });

    const createdIds = [updatedFirst.id];
    for (const occurrence of series.slice(1)) {
      const clone = await this.events.createFromDto(
        {
          title: event.title,
          description: event.description,
          cityId: event.cityId ?? undefined,
          cityName: event.cityName ?? undefined,
          categoryId: event.categoryId,
          categoryIds: event.categories.map((c) => c.categoryId),
          startsAt: occurrence.start.toISOString(),
          endsAt: occurrence.end?.toISOString(),
          isAllDay: false,
          isFree: event.isFree,
          priceText: event.priceText ?? undefined,
          ticketUrl: safeHttpUrlOrUndefined(event.ticketUrl, { allowContactLinks: true }),
          sourceUrl: safeHttpUrlOrUndefined(event.sourceUrl),
          venueName: event.venue?.name,
          // The event's own place, as one: never one row's address with the other's point.
          address: event.address ?? event.venue?.address ?? undefined,
          lat: event.lat ?? undefined,
          lng: event.lng ?? undefined,
          imageUrl: safeHttpUrlOrUndefined(event.imageUrl),
        },
        { organizerId: event.organizerId, status: event.status, sourceType: event.sourceType, createdByUserId },
      );
      createdIds.push(clone.id);
    }

    if (hasPublicEventOutput(event)) await this.revalidate.revalidate("events");

    return { ...updatedFirst, _seriesCount: createdIds.length, _seriesEventIds: createdIds };
  }

  private parseHm(value: string, field: string): [number, number] {
    const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
    if (!match) throw new BadRequestException(`${field} mora biti u obliku SS:MM`);
    const hour = Number(match[1]);
    const minute = Number(match[2]);
    if (hour > 23 || minute > 59) throw new BadRequestException(`${field} nije valjano vrijeme`);
    return [hour, minute];
  }

  private parseIsoDate(value: string): { year: number; month: number; day: number } {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
    if (!match) throw new BadRequestException("Datum mora biti u obliku GGGG-MM-DD");
    return { year: Number(match[1]), month: Number(match[2]), day: Number(match[3]) };
  }

  async setEventStatus(id: number, status: EventStatus, userId?: number) {
    const current = await this.prisma.event.findUnique({ where: { id }, select: { id: true, title: true, slug: true, status: true, publishedAt: true } });
    const slug = current && status === EventStatus.PUBLISHED ? await slugAtPublication(this.prisma, current) : undefined;
    const statusChanged = current?.status !== status;

    // Publishing is its own decision, often taken by someone other than the
    // person who entered the event, so it carries its own author. Any other
    // status leaves the previous publisher as it was — unpublishing does not
    // erase who had published it.
    const result = await this.prisma.event.update({ where: { id }, data: { status, slug,
      publishedAt: status === EventStatus.PUBLISHED ? new Date() : undefined,
      publishedByUserId: status === EventStatus.PUBLISHED ? userId : undefined } });
    if (hasPublicEventOutput(current) || hasPublicEventOutput(result)) await this.revalidate.revalidate("events");
    if (status === EventStatus.PUBLISHED) this.locations?.settleSoon(id);

    // Only notify on an actual transition — repeated approve/publish clicks on an
    // already-published event (or repeated reject) must not send duplicate emails.
    // Awaited (not voided) because notifyOrganizerOfStatusChange never throws — it
    // catches its own errors internally — so awaiting it can't fail this operation,
    // and doing so keeps status-change notifications deterministic for tests.
    // The publication email (with share links) is sent once, on first
    // publication; re-publishing after an unpublish does not announce it again.
    const firstPublication = status === EventStatus.PUBLISHED && !current?.publishedAt;
    if (statusChanged && (firstPublication || status === EventStatus.REJECTED)) {
      await this.notifyOrganizerOfStatusChange(result.id, status);
    }

    return result;
  }

  /** Never throws — a failure here (missing organizer, missing email, DB error,
   *  or delivery error) must never break the caller's status-change operation. */
  private async notifyOrganizerOfStatusChange(eventId: number, status: typeof EventStatus.PUBLISHED | typeof EventStatus.REJECTED): Promise<void> {
    try {
      const event = await this.prisma.event.findUnique({ where: { id: eventId }, include: { organizer: { include: { users: { where: { role: "ORGANIZER" }, orderBy: { id: "asc" }, select: { id: true, email: true } } } } } });
      const organizerEmail = event?.organizer?.users.find(user => user.id === event.createdByUserId)?.email
        || event?.organizer?.users[0]?.email;
      if (!event || !organizerEmail) return;

      const shared = {
        eventTitle: event.title,
        eventDateLabel: formatHrDate(event.startsAt),
        eventLocationLabel: event.cityName || undefined,
        webUrl: this.email.webUrl,
      };

      if (status === EventStatus.PUBLISHED) {
        await this.email.sendEventPublished(organizerEmail, { ...shared, publicEventUrl: `${this.email.webUrl}/eventi/${event.slug}` }, event.id);
      } else {
        // Schema has no rejection-reason field today — template falls back to neutral wording.
        await this.email.sendEventRejected(organizerEmail, { eventTitle: event.title, webUrl: this.email.webUrl }, event.id);
      }
    } catch {
      // EmailService.send* already catches provider errors; this guards against
      // an unexpected failure in the prisma lookup above so it can never bubble up.
    }
  }

  async duplicateEvent(id: number, createdByUserId?: number) {
    const current = await this.prisma.event.findUnique({
      where: { id },
      include: { categories: true, occurrences: true },
    });
    if (!current) throw new NotFoundException("Event not found");

    const title = `${current.title} (kopija)`;
    const slug = await freeSlug(this.prisma, title);
    const duplicated = await this.prisma.event.create({
      data: {
        title,
        slug,
        description: current.description,
        status: EventStatus.DRAFT,
        organizerId: current.organizerId,
        venueId: current.venueId,
        cityId: current.cityId,
        countyId: current.countyId,
        regionId: current.regionId,
        categoryId: current.categoryId,
        startsAt: current.startsAt,
        endsAt: current.endsAt,
        isAllDay: current.isAllDay,
        isFree: current.isFree,
        isFeatured: false,
        priceText: current.priceText,
        ticketUrl: current.ticketUrl,
        sourceUrl: current.sourceUrl,
        imageUrl: current.imageUrl,
        address: current.address,
        lat: current.lat,
        lng: current.lng,
        sourceType: current.sourceType,
        createdByUserId,
        extractionConfidence: current.extractionConfidence,
        occurrences: current.occurrences?.length ? {
          create: current.occurrences.map((occurrence) => ({
            startsAt: occurrence.startsAt,
            endsAt: occurrence.endsAt,
            isAllDay: occurrence.isAllDay,
          })),
        } : undefined,
      },
    });

    for (const category of current.categories) {
      await this.prisma.eventCategory.create({
        data: {
          eventId: duplicated.id,
          categoryId: category.categoryId,
          source: category.source,
          confidence: category.confidence,
        },
      });
    }

    if (duplicated.lat == null) this.locations?.settleSoon(duplicated.id);
    return duplicated;
  }

  async organizers(userId?: number) {
    const organizers = await this.prisma.organizer.findMany({
      include: { _count: { select: { users: true, events: true } } },
      orderBy: { createdAt: "desc" },
    });
    // hasUser is the real "claimed" signal — OrganizerStatus (VERIFIED/TRUSTED)
    // is an independent trust badge admins can set without the organizer
    // ever having actually registered.
    const reads = userId ? await this.prisma.$queryRaw<{ entityId: number; readAt: Date | null; createdAt: Date }[]>`
      SELECT n."entityId", n."createdAt", r."readAt" FROM "ActiveAdminNotification" n
      LEFT JOIN "AdminNotificationRead" r ON r."key" = n."key" AND r."userId" = ${userId} WHERE n."kind" = 'organizer'` : [];
    const byId = new Map(reads.map(row => [row.entityId, row.readAt]));
    const registeredAt = new Map(reads.map(row => [row.entityId, row.createdAt]));
    return organizers.map(({ _count, ...organizer }) => ({ ...organizer,
      ...(userId ? { registeredAt: registeredAt.get(organizer.id) ?? null, adminViewedAt: byId.has(organizer.id) ? byId.get(organizer.id) : organizer.createdAt } : {}),
      hasUser: _count.users > 0, eventCount: _count.events }));
  }

  async eventCreatorReport(params: AdminEventListParams = {}) {
    // Compare all creators for the selected period/other filters. The creator
    // selector narrows the event list, not this comparison's population.
    const where = this.eventListWhere(params);
    delete where.createdByUserId;
    const [groups, users, organizer] = await this.prisma.$transaction(async tx => {
      const groups = await tx.event.groupBy({ by: ["createdByUserId"], orderBy: { createdByUserId: "asc" }, where, _count: { _all: true } });
      const users = await tx.user.findMany({ select: { id: true, name: true, email: true, role: true, organizer: { select: { id: true, name: true } } }, orderBy: [{ name: "asc" }, { id: "asc" }] });
      const organizer = typeof where.organizerId === "number" ? await tx.organizer.findUnique({ where: { id: where.organizerId }, select: { id: true, name: true } }) : null;
      return [groups, users, organizer] as const;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
    const counts = new Map(groups.map(group => [group.createdByUserId, group._count._all]));
    const creators = users.map(user => ({ ...user, count: counts.get(user.id) ?? 0 }));
    const unknownCount = counts.get(null) ?? 0;
    return { creators, unknownCount, organizer, total: groups.reduce((sum, group) => sum + group._count._all, 0),
      adminCount: creators.filter(user => user.role === "ADMIN").reduce((sum, user) => sum + user.count, 0),
      organizerCount: creators.filter(user => user.role === "ORGANIZER").reduce((sum, user) => sum + user.count, 0) };
  }

  async createOrganizer(dto: OrganizerAdminDto) {
    const slug = await uniqueSlug(dto.name, async (s) => !!(await this.prisma.organizer.findUnique({ where: { slug: s } })));
    return this.prisma.organizer.create({ data: { ...dto, slug, status: OrganizerStatus.UNCLAIMED, adminViewedAt: new Date() } });
  }

  async updateOrganizer(id: number, dto: OrganizerAdminDto) {
    const result = await this.prisma.organizer.update({ where: { id }, data: dto });
    await this.revalidate.revalidate("events");
    return result;
  }

  async setOrganizerStatus(id: number, status: OrganizerStatus) {
    const result = await this.prisma.organizer.update({ where: { id }, data: { status } });
    await this.revalidate.revalidate("events");
    return result;
  }

  async resetOrganizerPassword(organizerId: number, password: string) {
    const users = await this.prisma.user.findMany({ where: { organizerId, role: "ORGANIZER" }, select: { id: true }, take: 2 });
    if (!users.length) throw new NotFoundException("Korisnik za ovog organizatora nije pronađen");
    if (users.length !== 1) throw new BadRequestException("Organizator ima više korisničkih računa. Za promjenu lozinke koristite poveznicu Zaboravili ste lozinku za željenu email adresu.");
    const user = users[0];
    const passwordHash = await bcrypt.hash(password, 10);
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${user.id} AND "organizerId" = ${organizerId} AND "role" = 'ORGANIZER' FOR UPDATE`;
      const updated = await tx.user.updateMany({ where: { id: user.id, organizerId, role: "ORGANIZER" }, data: { passwordHash, authVersion: { increment: 1 } } });
      if (updated.count !== 1) throw new NotFoundException("Korisnik za ovog organizatora nije pronađen");
      await tx.passwordResetToken.deleteMany({ where: { userId: user.id, usedAt: null } });
    });
    return { ok: true };
  }

  async deleteOrganizer(id: number) {
    const count = await this.prisma.event.count({ where: { organizerId: id } });
    if (count > 0) throw new ConflictException(`Organizator ima ${count} događaja — nije moguće obrisati.`);
    // User.organizerId is ON DELETE SET NULL, not CASCADE — without this,
    // deleting the Organizer leaves the linked User's account behind
    // (orphaned, organizerId=null), permanently blocking that email from
    // registering again with "Email already registered".
    return this.prisma.$transaction([
      this.prisma.user.deleteMany({ where: { organizerId: id } }),
      this.prisma.organizer.delete({ where: { id } }),
    ]).then(([, organizer]) => organizer);
  }

  users() {
    return this.prisma.user.findMany({
      select: {
        id: true,
        email: true,
        name: true,
        role: true,
        organizerId: true,
        organizer: { select: { id: true, name: true, slug: true, status: true } },
        _count: { select: { createdEvents: true } },
        createdAt: true,
      },
      orderBy: { createdAt: "desc" },
    });
  }

  async deleteUser(id: number, currentUserId: number) {
    if (id === currentUserId) throw new BadRequestException("Ne možete obrisati vlastiti račun.");
    return this.prisma.user.delete({ where: { id } });
  }

  async deleteEvent(id: number, userId?: number) {
    const result = await this.prisma.$transaction(async (tx) => {
      await tx.eventSource.updateMany({ where: { eventId: id }, data: { eventId: null } });
      await tx.eventDuplicateCandidate.deleteMany({
        where: { OR: [{ eventAId: id }, { eventBId: id }] },
      });
      await recordEventDeletion(tx, id, userId);
      return tx.event.delete({ where: { id } });
    });
    if (hasPublicEventOutput(result)) await this.revalidate.revalidate("events");
    return result;
  }

  deleteEventSource(id: number) {
    return this.prisma.eventSource.delete({ where: { id } });
  }

  /**
   * The editorial inbox filter.
   *
   * The queue only grows — 928 rows in production, 38 pages of 25 — and the
   * three kinds of source are interleaved, so "show me the discovery
   * candidates nobody has looked at" meant paging through everything. 290 of
   * 325 discovery rows were never opened once.
   *
   * "Actionable" is a property of the row: not yet linked to an event, still
   * open, and holding at least one candidate that is neither created nor
   * ignored. It deliberately does **not** come from the
   * `ActiveAdminNotification` view, although that view encodes something
   * similar — the view's trigger only records a notification for a monitored
   * batch or an organizer's submission (`type = 'SCRAPE_DISCOVERY' OR
   * organizerId IS NOT NULL`), because an admin pasting a URL does not need
   * to be notified about their own paste. Filtering on the view therefore hid
   * every source an editor had entered by hand, which is the one thing they
   * are certain to be looking for.
   *
   * `unviewed` is a different question — "has this admin opened it" — and that
   * one genuinely lives in the notification tables, so it is an additional
   * join rather than a replacement.
   */
  private async eventSourceListWhere(
    params: AdminEventSourceListParams | undefined,
    userId?: number,
  ): Promise<Prisma.EventSourceWhereInput> {
    const and: Prisma.EventSourceWhereInput[] = [];

    if (params?.type && Object.values(EventSourceType).includes(params.type as EventSourceType)) {
      and.push({ type: params.type as EventSourceType });
    }
    if (params?.status && Object.values(EventSourceStatus).includes(params.status as EventSourceStatus)) {
      and.push({ status: params.status as EventSourceStatus });
    }
    const search = params?.q?.trim();
    if (search) {
      and.push({
        OR: [
          { sourceUrl: { contains: search, mode: "insensitive" } },
          { rawEmailSubject: { contains: search, mode: "insensitive" } },
          { rawEmailFrom: { contains: search, mode: "insensitive" } },
          { organizer: { name: { contains: search, mode: "insensitive" } } },
        ],
      });
    }

    const wantsActionable = params?.actionable === true || params?.unviewed === true;
    if (wantsActionable) {
      // One candidate is enough to make a row actionable, and the array has to
      // be walked to know that — which Prisma's JSON filters cannot express,
      // hence the raw query. Both candidate shapes are handled: the batch
      // format, and the legacy single-candidate one still in the oldest rows.
      // An organizer's AI-first submission is the organizer's to review until
      // they submit its events (ActiveAdminNotification applies the same rule).
      const openCandidates = Prisma.sql`
        es."eventId" IS NULL
        AND es."status" IN ('NEW', 'PARSED', 'NEEDS_REVIEW')
        AND COALESCE(es."parsedJson"->'intake'->>'reviewer', '') <> 'organizer'
        AND CASE WHEN jsonb_typeof(es."parsedJson"->'candidates') = 'array' THEN
              EXISTS (
                SELECT 1 FROM jsonb_array_elements(es."parsedJson"->'candidates') c
                WHERE COALESCE(c->>'_status', '') NOT IN ('created', 'ignored')
              )
            ELSE COALESCE(es."parsedJson"->>'_status', '') NOT IN ('created', 'ignored') END`;

      // "Never opened" is per-admin and does live in the notification tables.
      // A row the trigger never recorded counts as seen — that is also what
      // the table's own bold-row rule does with it — so this narrows the set
      // rather than replacing it. Without a caller there is no read state to
      // consult, and it degrades to plain actionable instead of silently
      // showing another admin's.
      const unviewedOnly = params?.unviewed === true && userId
        ? Prisma.sql`
            AND EXISTS (
              SELECT 1 FROM "ActiveAdminNotification" n
              LEFT JOIN "AdminNotificationRead" r ON r."key" = n."key" AND r."userId" = ${userId}
              WHERE n."kind" IN ('source', 'discovery') AND n."entityId" = es."id" AND r."key" IS NULL
            )`
        : Prisma.empty;

      const rows = await this.prisma.$queryRaw<{ id: number }[]>(
        Prisma.sql`SELECT es."id" FROM "EventSource" es WHERE ${openCandidates}${unviewedOnly}`
      );
      and.push({ id: { in: rows.length ? rows.map((row) => row.id) : [-1] } });
    }

    return and.length ? { AND: and } : {};
  }

  /** Paginated because the list only grows: every parsed URL, screenshot and
   *  monitored-source check adds a row, and the flat take: 200 it replaces
   *  both truncated silently and shipped 200 rows to the browser at once. */
  async eventSources(params?: AdminEventSourceListParams, userId?: number) {
    const page = this.parsePositiveInt(params?.page, 1, 1, 10_000);
    const pageSize = this.parsePositiveInt(params?.pageSize, 25, 10, 100);
    const where = await this.eventSourceListWhere(params, userId);
    const [items, total] = await this.prisma.$transaction([
      this.prisma.eventSource.findMany({
        where,
        include: { event: true, organizer: true },
        orderBy: { createdAt: "desc" },
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      this.prisma.eventSource.count({ where }),
    ]);
    if (userId) {
      const reads = await this.prisma.$queryRaw<{ entityId: number; readAt: Date | null }[]>`
        SELECT n."entityId", r."readAt" FROM "ActiveAdminNotification" n
        LEFT JOIN "AdminNotificationRead" r ON r."key" = n."key" AND r."userId" = ${userId}
        WHERE n."kind" IN ('source', 'discovery') AND n."entityId" IN (${Prisma.join(items.length ? items.map(item => item.id) : [-1])})`;
      const byId = new Map(reads.map(row => [row.entityId, row.readAt]));
      for (const item of items) item.adminViewedAt = byId.has(item.id) ? byId.get(item.id)! : item.createdAt;
    }
    // Inline poster bytes (failed-parse fallback) are only needed on the detail page.
    for (const item of items) item.parsedJson = withoutInlinePoster(item.parsedJson);
    return { items, total, page, pageSize, pageCount: Math.max(1, Math.ceil(total / pageSize)) };
  }

  /**
   * One source, with text the review screen can actually show.
   *
   * A monitored-source check stores the page it fetched in `rawHtml` and never
   * fills `rawText` — so on exactly the rows the editorial inbox exists for,
   * the panel that compares the AI's reading against the source had nothing to
   * compare against. The text is derived here, from markup already on the row,
   * with the same extractor the parser itself reads with, so what an editor
   * sees is what the model saw. Nothing is written, so this works for rows
   * that already exist and needs no migration.
   *
   * `rawHtml` itself is left out of the response: no client reads it, it is
   * untrusted markup, and a discovery row carries hundreds of kilobytes of it.
   */
  async getSource(id: number) {
    const source = await this.prisma.eventSource.findUnique({ where: { id }, include: { event: true, organizer: true } });
    if (!source) return source;
    const { rawHtml, ...rest } = source;
    return { ...rest, rawText: rest.rawText || this.textFromStoredHtml(rawHtml) };
  }

  /** Readable text from stored markup, bounded at both ends. */
  private textFromStoredHtml(rawHtml: string | null): string | null {
    if (!rawHtml) return null;
    let text: string;
    try {
      // The cap is on the markup, not the text: extraction walks the whole
      // string, and a stored page is only bounded by the 5 MB fetch limit.
      text = this.parser.textForFingerprint(rawHtml.slice(0, DERIVED_HTML_LIMIT)).trim();
    } catch {
      // Malformed stored markup must not take down the review screen.
      return null;
    }
    if (!text) return null;
    return text.length > DERIVED_TEXT_LIMIT
      ? `${text.slice(0, DERIVED_TEXT_LIMIT)}\n\n[tekst skraćen — otvorite izvor za ostatak]`
      : text;
  }

  updateEventSource(id: number, dto: UpdateEventSourceDto) {
    return this.prisma.eventSource.update({
      where: { id },
      data: { sourceUrl: dto.sourceUrl?.trim() || null },
    });
  }

  async createManualEmail(dto: ManualEmailDto) {
    // A rule parser cannot read image bytes, regardless of the UI toggle.
    const screenshots = (dto.screenshots ?? []).map(({ base64, mediaType }) => ({ base64, mediaType }));
    const sourceImageUrls = (dto.screenshots ?? []).map(shot => shot.imageUrl).filter((url): url is string => Boolean(url));
    const read = (dto.useLlm || dto.screenshotBase64 || screenshots.length)
      ? await this.parser.parseBatchWithLlm({ rawText: dto.rawText, sourceUrl: dto.sourceUrl, screenshotBase64: dto.screenshotBase64, screenshotMediaType: dto.screenshotMediaType, screenshots, contextHint: dto.contextHint, telemetry: { operation: "admin.manual_source", contentOrigin: "request_input" } })
      : await this.parser.parseBatch({ rawText: dto.rawText, sourceUrl: dto.sourceUrl });
    const parsed = (await this.locations?.placeCandidates(read)) ?? read;
    // Screenshots stay attached for review and later re-parsing (EVT-07): by
    // URL when uploaded, otherwise inline.
    const unstored = (dto.screenshots ?? []).filter(shot => !shot.imageUrl).map(({ base64, mediaType }) => ({ base64, mediaType }));
    const result = sourceImageUrls.length || unstored.length ? parsedWithEvidence(parsed, { sourceImageUrls, pendingScreenshots: unstored }) : parsed;
    const { confidence, status } = this.sourceMetaFromResult(result);
    setPipelinePhase("persist");
    return this.prisma.eventSource.create({
      data: {
        type: EventSourceType.EMAIL,
        sourceUrl: dto.sourceUrl,
        rawText: dto.rawText,
        rawEmailSubject: dto.rawEmailSubject || dto.contextHint || undefined,
        adminViewedAt: new Date(),
        parsedJson: result as object,
        confidence,
        status,
      },
    });
  }

  async parseUrl(dto: ParseUrlDto) {
    let rawHtml = "";
    const fetchWarnings: string[] = [];

    // Facebook: skip fetch, LLM will return a helpful warning
    const skipFetch = dto.useLlm && this.isFacebookUrl(dto.sourceUrl);

    if (!skipFetch) {
      try {
        const response = await safeFetch(dto.sourceUrl, {
          headers: { "User-Agent": "Manifestacije/1.0 event-ingestion-bot (+https://manifestacije.hr)" },
          timeoutMs: 12_000,
        });
        if (response.ok) {
          rawHtml = await response.text();
        } else {
          fetchWarnings.push(`HTTP ${response.status} when fetching URL`);
        }
      } catch (err) {
        fetchWarnings.push(`Failed to fetch URL: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // If listing page (many event sub-links, no dates), crawl sub-pages
    let subPageRawText: string | undefined;
    let subPageWarning: string | undefined;
    if (rawHtml && !skipFetch) {
      const crawl = await this.parser.crawlListingSubPages(rawHtml, dto.sourceUrl);
      if (crawl.subTexts.length > 0) {
        subPageRawText = crawl.subTexts.join("\n\n---\n\n");
        if (crawl.totalFound > crawl.fetched) {
          subPageWarning = `Stranica sadrži ${crawl.totalFound} događaja; obrađeno prvih ${crawl.fetched}.`;
        }
      }
    }

    const effectiveHtml = subPageRawText ? undefined : rawHtml || undefined;
    let result = (effectiveHtml && this.parser.extractJsonLdEvents(effectiveHtml, dto.sourceUrl))
      || (dto.useLlm
        ? await this.parser.parseBatchWithLlm({ rawText: subPageRawText, rawHtml: effectiveHtml, sourceUrl: dto.sourceUrl, telemetry: { operation: "admin.parse_url", contentOrigin: "third_party" } })
        : await this.parser.parseBatch({ rawText: subPageRawText, rawHtml: effectiveHtml, sourceUrl: dto.sourceUrl }));
    result = settleCandidates(result);
    result = await flagAlreadyImported(this.prisma, this.duplicates, result);
    result = (await this.locations?.placeCandidates(result)) ?? result;

    if (fetchWarnings.length) {
      result.candidates.forEach((c) => c.warnings.push(...fetchWarnings));
    }
    if (subPageWarning) {
      result.candidates.forEach((c) => c.warnings.push(subPageWarning!));
    }

    const { confidence, status } = this.sourceMetaFromResult(result);

    return this.prisma.eventSource.create({
      data: {
        type: EventSourceType.URL,
        sourceUrl: dto.sourceUrl,
        rawHtml: rawHtml || undefined,
        adminViewedAt: new Date(),
        parsedJson: result as object,
        confidence,
        status,
      },
    });
  }

  async reparseSource(id: number) {
    const source = await this.prisma.eventSource.findUnique({ where: { id } });
    if (!source) throw new NotFoundException("Source not found");
    const input = await this.sourceParseInput(source);

    let result: ParsedSourceResult;
    try {
      result = (!input.screenshots.length && !input.supplementText && input.rawHtml && this.parser.extractJsonLdEvents(input.rawHtml, input.sourceUrl ?? ""))
        || await this.parser.parseBatchWithLlm({ ...input, telemetry: { operation: "admin.source_reparse", ids: { event_source_id: id }, contentOrigin: "stored_source" } });
    } catch (error) {
      // Keep everything (including supplements) and record why, so the editor can retry.
      await this.prisma.$transaction(async tx => {
        await tx.$queryRaw`SELECT "id" FROM "EventSource" WHERE "id" = ${id} FOR UPDATE`;
        const current = await tx.eventSource.findUniqueOrThrow({ where: { id } });
        const json = (current.parsedJson && typeof current.parsedJson === "object" ? current.parsedJson : {}) as Record<string, unknown>;
        await tx.eventSource.update({ where: { id }, data: { parsedJson: { ...json, parseError: parseFailureReason(error) } as object } });
      });
      throw error;
    }
    result = settleCandidates(result);
    result = await flagAlreadyImported(this.prisma, this.duplicates, result);
    result = (await this.locations?.placeCandidates(result)) ?? result;
    return this.prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT "id" FROM "EventSource" WHERE "id" = ${id} FOR UPDATE`;
      const current = await tx.eventSource.findUniqueOrThrow({ where: { id } });
      // Open candidates are never overwritten: changes arrive as per-field proposals (EVT-08).
      const merged = parsedWithEvidence(proposeFromFresh(current.parsedJson, result), readEvidence(current.parsedJson));
      const { confidence, status } = this.sourceMetaFromResult(merged);
      const allDone = merged.candidates.length > 0 && merged.candidates.every(c => c._status === "created" || c._status === "ignored");
      return tx.eventSource.update({ where: { id }, data: { parsedJson: merged as object, confidence,
        status: current.eventId || allDone ? "LINKED" : status } });
    });
  }

  /**
   * Adds editor information (text and/or images) to a source and re-parses it
   * (EVT-08). The supplement is stored first, so a failed parse can be retried
   * without re-uploading; identical supplements are stored once.
   */
  async supplementSource(id: number, dto: SupplementDto, userId?: number) {
    const entry = this.supplementEntry(dto, userId);
    await this.prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT "id" FROM "EventSource" WHERE "id" = ${id} FOR UPDATE`;
      const current = await tx.eventSource.findUnique({ where: { id } });
      if (!current) throw new NotFoundException("Izvor nije pronađen.");
      if (dto.expectedUpdatedAt && current.updatedAt.toISOString() !== dto.expectedUpdatedAt) {
        throw new ConflictException("Izvor je u međuvremenu promijenjen. Osvježite stranicu i pokušajte ponovno.");
      }
      const json = (current.parsedJson && typeof current.parsedJson === "object" ? current.parsedJson : {}) as Record<string, unknown>;
      const supplements = readEvidence(json).supplements ?? [];
      if (supplements.some(item => item.id === entry.id)) return;
      if (supplements.length >= MAX_SUPPLEMENTS) throw new BadRequestException("Izvor već ima najveći broj dopuna.");
      await tx.eventSource.update({ where: { id }, data: { parsedJson: { candidates: [], sourceType: "single", sourceUrl: current.sourceUrl ?? "", ...json, supplements: [...supplements, entry] } as object } });
    });
    try {
      return await this.reparseSource(id);
    } catch (error) {
      if (error instanceof NotFoundException) throw error;
      throw new ServiceUnavailableException("Dopuna je spremljena, ali automatska obrada nije uspjela. Pokušajte ponovno za nekoliko minuta.");
    }
  }

  /**
   * AI proposal for improving an existing event from editor-supplied text and
   * images (EVT-08). Nothing on the event changes: the editor reviews the
   * returned field proposals and saves through the normal editor. The inputs
   * and result are kept on a linked source row for traceability.
   */
  async supplementEvent(eventId: number, dto: SupplementDto, userId?: number) {
    const event = await this.prisma.event.findUnique({ where: { id: eventId }, include: { venue: true, city: true, category: true } });
    if (!event) throw new NotFoundException("Događaj nije pronađen.");
    const entry = this.supplementEntry(dto, userId);
    const key = `event:${eventId}:${entry.id}`;
    const screenshots = [...(entry.inlineImages ?? []), ...(await Promise.all(entry.imageUrls.map(url => this.fetchStoredPoster(url)))).filter((image): image is InlineImage => Boolean(image))];

    const row = await this.prisma.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
      const existing = await tx.eventSource.findFirst({ where: { eventId, parsedJson: { path: ["submissionKey"], equals: key } }, orderBy: { id: "desc" } });
      if (existing) return existing;
      return tx.eventSource.create({ data: {
        eventId, type: EventSourceType.MANUAL, rawText: dto.text?.trim() || null, adminViewedAt: new Date(), status: "LINKED",
        parsedJson: pendingSourceJson(undefined, { submissionKey: key, sourceImageUrls: entry.imageUrls, supplements: [entry] }) as object,
      } });
    });

    const current = [
      `Naziv: ${event.title}`,
      `Opis: ${event.description}`,
      `Početak: ${formatZagrebIso(event.startsAt)}`,
      event.endsAt ? `Završetak: ${formatZagrebIso(event.endsAt)}` : null,
      event.venue?.name ? `Mjesto: ${event.venue.name}` : null,
      event.address ? `Adresa: ${event.address}` : null,
      (event.cityName || event.city?.name) ? `Grad: ${event.cityName || event.city?.name}` : null,
      `Kategorija: ${event.category.slug}`,
      event.isFree === true ? "Ulaz: besplatno" : event.isFree === false ? `Ulaz: naplata${event.priceText ? ` (${event.priceText})` : ""}` : null,
      event.ticketUrl ? `Ulaznice: ${event.ticketUrl}` : null,
    ].filter(Boolean).join("\n");
    let result: ParsedSourceResult;
    try {
      result = await this.parser.parseBatchWithLlm({
        rawText: `TRENUTAČNI PODACI DOGAĐAJA:\n${current}`,
        supplementText: dto.text,
        screenshots,
        contextHint: "Ovo je dopuna JEDNOG postojećeg događaja: vrati točno jedan kandidat s potpunim, ažuriranim podacima tog događaja.",
        telemetry: { operation: "admin.event_supplement", ids: { event_id: eventId, event_source_id: row.id }, contentOrigin: "stored_source" },
      });
    } catch (error) {
      await this.prisma.eventSource.update({ where: { id: row.id }, data: { parsedJson: { ...(row.parsedJson as object), parseError: parseFailureReason(error) } as object } });
      throw new ServiceUnavailableException("Dopuna je spremljena, ali automatska obrada nije uspjela. Pokušajte ponovno za nekoliko minuta.");
    }
    const fresh = result.candidates[0];
    const proposal: Record<string, unknown> = {};
    if (fresh) {
      const existing: Record<string, unknown> = {
        title: event.title, description: event.description, venueName: event.venue?.name ?? "", address: event.address ?? "",
        city: event.cityName || event.city?.name || "", isFree: event.isFree, priceText: event.priceText ?? "", ticketUrl: event.ticketUrl ?? "",
        isAllDay: event.isAllDay,
      };
      for (const field of ["title", "description", "venueName", "address", "city", "isFree", "priceText", "ticketUrl", "isAllDay"] as const) {
        const value = (fresh as Record<string, unknown>)[field];
        if (value !== undefined && value !== null && value !== "" && JSON.stringify(value) !== JSON.stringify(existing[field])) proposal[field] = value;
      }
      if (fresh.startsAt && new Date(fresh.startsAt).getTime() !== event.startsAt.getTime()) proposal.startsAt = fresh.startsAt;
      if (fresh.endsAt && new Date(fresh.endsAt).getTime() !== event.endsAt?.getTime()) proposal.endsAt = fresh.endsAt;
    }
    const json = { ...(row.parsedJson as Record<string, unknown>), ...parsedWithEvidence(result, readEvidence(row.parsedJson)), proposal };
    delete (json as Record<string, unknown>).parseError;
    await this.prisma.eventSource.update({ where: { id: row.id }, data: { parsedJson: json as object } });
    return { sourceId: row.id, proposal, warnings: fresh?.warnings ?? [], missingFields: fresh?.missingFields ?? [] };
  }

  private supplementEntry(dto: SupplementDto, userId?: number): SourceSupplement {
    const text = dto.text?.trim() || undefined;
    const shots = (dto.screenshots ?? []).filter((shot, index, all) => all.findIndex(other => other.base64 === shot.base64) === index);
    if (!text && !shots.length) throw new BadRequestException("Dodajte tekst ili barem jednu sliku.");
    const imageUrls = shots.map(shot => shot.imageUrl).filter((url): url is string => Boolean(url));
    const inlineImages = shots.filter(shot => !shot.imageUrl).map(({ base64, mediaType }) => ({ base64, mediaType }));
    return {
      id: supplementId({ text, images: shots.map(shot => shot.base64), imageUrls }),
      at: new Date().toISOString(),
      ...(userId ? { byUserId: userId } : {}),
      ...(text ? { text } : {}),
      imageUrls,
      ...(inlineImages.length ? { inlineImages } : {}),
    };
  }

  /** Everything a source can be re-parsed from: page/text, stored posters and editor supplements. */
  private async sourceParseInput(source: { rawText: string | null; rawHtml: string | null; sourceUrl: string | null; parsedJson: unknown }) {
    let rawText = source.rawText || undefined;
    let rawHtml = source.rawHtml || undefined;
    const sourceUrl = source.sourceUrl || undefined;

    // Re-fetch URL if we have one (stored rawHtml may be stale or listing-only)
    if (sourceUrl && !this.isFacebookUrl(sourceUrl)) {
      try {
        const res = await safeFetch(sourceUrl, {
          headers: { "User-Agent": "Manifestacije/1.0 event-ingestion-bot (+https://manifestacije.hr)" },
          timeoutMs: 12_000,
        });
        if (res.ok) rawHtml = await res.text();
      } catch { /* use stored rawHtml */ }
    }

    // Sub-page crawl if listing
    if (rawHtml && sourceUrl) {
      const crawl = await this.parser.crawlListingSubPages(rawHtml, sourceUrl);
      if (crawl.subTexts.length > 0) {
        rawText = crawl.subTexts.join("\n\n---\n\n");
        rawHtml = undefined;
      }
    }

    // Stored posters stay the primary evidence on re-parse, as on submit.
    const evidence = readEvidence(source.parsedJson);
    const urls = [...(evidence.sourceImageUrls ?? []), ...(evidence.supplements ?? []).flatMap(item => item.imageUrls)];
    const fetched = (await Promise.all(urls.map(url => this.fetchStoredPoster(url)))).filter((image): image is InlineImage => Boolean(image));
    const screenshots = [...(evidence.pendingScreenshots ?? []), ...(evidence.supplements ?? []).flatMap(item => item.inlineImages ?? []), ...fetched].slice(0, MAX_PARSE_IMAGES);
    return { rawText, rawHtml, sourceUrl, screenshots, supplementText: supplementText(evidence) };
  }

  /** Re-reads an organizer poster only from our own Cloudinary storage, never an arbitrary URL. */
  async fetchStoredPoster(url?: string): Promise<{ base64: string; mediaType: string } | undefined> {
    if (!url) return undefined;
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== "https:" || parsed.hostname !== "res.cloudinary.com") return undefined;
      // safeFetch, not fetch: the hostname check is exact and sound, but a
      // bare fetch still follows redirects wherever they point. Going through
      // the guard re-checks each hop, pins the connection and caps the body.
      const res = await safeFetch(parsed.toString(), { timeoutMs: 12_000, maxBytes: 5 * 1024 * 1024 });
      const mediaType = (res.headers.get("content-type") || "").split(";")[0].trim();
      if (!res.ok || !SCREENSHOT_MEDIA_TYPES.has(mediaType)) return undefined;
      const bytes = Buffer.from(await res.arrayBuffer());
      return bytes.length <= 5 * 1024 * 1024 ? { base64: bytes.toString("base64"), mediaType } : undefined;
    } catch {
      return undefined;
    }
  }

  /** `organizerId` attributes the event to that organizer (an admin's choice in a batch); the source's own, or the parsed organizer name, otherwise. */
  async createEventFromSource(id: number, candidateIndex = 0, candidateOverride?: CandidateOverrideDto, publish = false, createdByUserId?: number, organizerId?: number) {
    const result = await this.prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT "id" FROM "EventSource" WHERE "id" = ${id} FOR UPDATE`;
      return this.importCandidate(tx, id, candidateIndex, candidateOverride, publish, createdByUserId, organizerId);
    }, { timeout: 60000 });
    // External side effects follow commit; retries cannot recreate this candidate.
    this.locations?.settleSoon(result.event.id);
    if (result.feedback) afterCommitTelemetry(() => sendExtractionFeedback({ ...result.feedback!, ids: { eventSourceId: id, candidateIndex, eventId: result.event.id } }));
    for (const tag of ["events", "taxonomy"] as const) { try { await this.revalidate.revalidate(tag); } catch { /* already committed */ } }
    try { await this.duplicates.detectForEvent(result.event.id); } catch { /* advisory */ }
    if (publish && result.event.organizerId) await this.notifyOrganizerOfStatusChange(result.event.id, EventStatus.PUBLISHED);
    return { event: result.event, candidateIndex: result.candidateIndex };
  }

  private async importCandidate(db: Prisma.TransactionClient, id: number, candidateIndex: number, candidateOverride?: CandidateOverrideDto, publish = false, createdByUserId?: number, organizerOverride?: number) {
    const source = await db.eventSource.findUnique({ where: { id } });
    if (!source?.parsedJson) throw new BadRequestException("Izvor nema obrađene podatke.");
    if (source.eventId || source.status === "LINKED") throw new ConflictException("Izvor je već obrađen.");

    const parsedJson = source.parsedJson as Record<string, unknown>;
    let originalCandidate: ParsedSourceResult["candidates"][number];
    let candidate: ParsedEventCandidate;
    let isBatchFormat = false;

    if (Array.isArray((parsedJson as ParsedSourceResult).candidates)) {
      isBatchFormat = true;
      const result = parsedJson as ParsedSourceResult;
      const candidates = result.candidates;
      if (candidateIndex < 0 || candidateIndex >= candidates.length) {
        throw new BadRequestException(`Invalid candidateIndex ${candidateIndex} (source has ${candidates.length} candidates)`);
      }
      const c = candidates[candidateIndex];
      if (c._status === "created") throw new ConflictException("Kandidat već ima kreiran događaj.");
      if (c._status === "ignored") throw new ConflictException("Kandidat je označen kao zanemaren.");
      originalCandidate = c;
    } else {
      // Legacy single-event format
      originalCandidate = parsedJson as unknown as ParsedEventCandidate;
    }

    candidate = { ...originalCandidate, ...this.cleanCandidateOverride(candidateOverride) };
    // Coordinates found for the place as parsed do not follow the candidate to another one.
    const point = pointAfterEdit(candidatePlace(originalCandidate), candidatePlace(candidate), validPoint(originalCandidate.lat, originalCandidate.lng), validPoint(candidate.lat, candidate.lng));

    const city = candidate.city ? await this.findOrCreateCity(candidate.city, candidate.county, candidate.region, db) : null;
    const categoryIds = candidateOverride?.categoryIds?.length ? candidateOverride.categoryIds : undefined;
    const category = categoryIds?.[0]
      ? await db.category.findUnique({ where: { id: categoryIds[0] } })
      : await this.findOrCreateCategory(candidate.category, db);
    if (categoryIds?.[0] && !category) throw new BadRequestException(`Category '${categoryIds[0]}' not found in taxonomy`);

    const organizerId = organizerOverride ?? source.organizerId ?? await this.findOrCreateOrganizerId(candidate.organizerName, db);
    const imageUrl = await this.rehostCandidateImage(candidate.imageUrl);

    const event = await this.events.createFromDto(
      {
        title: candidate.title,
        description: candidate.description || candidate.title,
        cityId: city?.id,
        cityName: candidate.city || undefined,
        countyName: candidate.countyName || candidate.county || undefined,
        regionSlug: candidate.regionSlug || undefined,
        categoryId: category?.id,
        categoryIds,
        startsAt: candidate.startsAt || undefined,
        endsAt: candidate.endsAt || undefined,
        isAllDay: candidate.isAllDay ?? undefined,
        occurrences: candidate.occurrences,
        isFree: candidate.isFree ?? null,
        // Editorial decision taken in the review card before the event
        // exists; dropping it here used to answer 200 and import the event
        // as not featured.
        isFeatured: candidate.isFeatured ?? undefined,
        priceText: candidate.priceText || undefined,
        // Parsed candidates are untrusted (scraped/LLM output): unsafe links
        // are dropped rather than blocking the approval.
        ticketUrl: safeHttpUrlOrUndefined(candidate.ticketUrl, { allowContactLinks: true }),
        // null means the admin explicitly cleared the source URL override —
        // must not fall back to the source's own URL in that case.
        sourceUrl: (candidate.sourceUrl as string | null | undefined) === null
          ? undefined
          : safeHttpUrlOrUndefined(candidate.sourceUrl) || safeHttpUrlOrUndefined(source.sourceUrl),
        venueName: candidate.venueName || undefined,
        address: candidate.address || undefined,
        lat: point?.lat,
        lng: point?.lng,
        imageUrl: imageUrl || undefined,
      },
      { organizerId, status: publish ? EventStatus.PUBLISHED : EventStatus.PENDING_REVIEW, sourceType: "URL_SUBMISSION", createdByUserId }, db
    );

    let feedback: { feedback: ExtractionFeedback; ai?: AiTraceRef; aiEnrich?: AiTraceRef } | undefined;
    if (isBatchFormat) {
      const result = parsedJson as ParsedSourceResult;
      const primaryCategory = categoryIds?.length ? category?.slug ?? candidate.category : candidate.category;
      // What the editor approved against what the model returned: no extra
      // step for the editor, and it never blocks the import.
      try {
        const sourceText = this.feedbackSourceText(source, result);
        // Ticking a category makes it primary, so the model's category can be
        // kept behind another one. Only then are the other slugs read: one
        // small query, and only for feedback.
        const categories = categoryIds && categoryIds.length > 1 && primaryCategory !== originalCandidate.category
          // Primary first, as the editor ordered them; findMany has no order of its own.
          ? (await db.category.findMany({ where: { id: { in: categoryIds } }, select: { id: true, slug: true } }))
            .sort((a, b) => categoryIds.indexOf(a.id) - categoryIds.indexOf(b.id)).map((c) => c.slug)
          : undefined;
        feedback = {
          feedback: compareExtraction({
            ai: originalCandidate,
            // The values the editor approved, not the saved row: the event
            // service derives an all-day end and a multi-date span itself.
            final: { ...candidate, category: primaryCategory, categories },
            decision: "approved_auto",
            sourceText,
          }),
          ai: originalCandidate._ai,
          aiEnrich: originalCandidate._aiEnrich,
        };
      } catch { feedback = undefined; }
      const updatedCandidates = result.candidates.map((c, i) =>
        i === candidateIndex
          ? {
              ...c,
              ...this.cleanCandidateOverride(candidateOverride),
              category: primaryCategory,
              missingFields: c.missingFields,
              warnings: c.warnings,
              _status: "created" as const,
              _eventId: event.id,
              ...(feedback ? { _feedback: feedback.feedback } : {}),
            }
          : c
      );
      const allDone = updatedCandidates.every((c) => c._status === "created" || c._status === "ignored");
      await db.eventSource.update({
        where: { id },
        data: { parsedJson: { ...result, candidates: updatedCandidates } as object, status: allDone ? "LINKED" : "PARSED" },
      });
    } else {
      await db.eventSource.update({ where: { id }, data: { eventId: event.id, status: "LINKED" } });
    }

    // Record the decision against the discovered event, not just this review
    // row: the next check has to recognise that this event is dealt with even
    // though the row it arrived in may later be deleted.
    await this.recordDiscoveryDecision(db, originalCandidate._discoveryKey, { importedEventId: event.id });

    return { event, candidateIndex, feedback };
  }

  /** The text the model read, supplements included, for the evidence checks.
   *  None when it also read an image (a screenshot or a supplement image): an
   *  image is never compared, and never sent anywhere. */
  private feedbackSourceText(source: { rawText: string | null; rawHtml: string | null }, result: ParsedSourceResult): string | undefined {
    const evidence = result as ParsedSourceResult & SourceEvidence;
    if (evidence.sourceImageUrls?.length || evidence.pendingScreenshots?.length) return undefined;
    if (evidence.supplements?.some((item) => item.imageUrls?.length || item.inlineImages?.length)) return undefined;
    const main = source.rawText?.trim() ? source.rawText
      : source.rawHtml ? this.parser.textForFingerprint(source.rawHtml.slice(0, DERIVED_HTML_LIMIT)) : undefined;
    const text = [main, supplementText(evidence)].filter(Boolean).join("\n\n");
    return text || undefined;
  }

  /**
   * Carries an editor's decision back to `DiscoveredEvent`, which is what the
   * monitored-source check consults before queueing an event again.
   *
   * Advisory on purpose: a missing or stale key must never fail an import an
   * editor has already confirmed, so this swallows its own errors. The cost of
   * a miss is one duplicate card on the next check; the cost of throwing here
   * is a published event rolled back.
   */
  private async recordDiscoveryDecision(
    db: Prisma.TransactionClient,
    discoveryKey: string | undefined,
    data: { importedEventId?: number; ignoredAt?: Date | null },
  ) {
    if (!discoveryKey) return;
    try {
      await db.discoveredEvent.updateMany({ where: { identityKey: discoveryKey }, data });
    } catch {
      /* advisory — see the doc comment */
    }
  }

  /** Marks a parsed candidate as ignored, or, with `undo`, puts an ignored one
   *  back on the pending list. Created candidates stay untouched either way. */
  async ignoreCandidate(id: number, candidateIndex: number, undo = false) {
    let rejected: { candidate: ParsedSourceResult["candidates"][number]; feedback: ExtractionFeedback } | undefined;
    let reopened: ParsedSourceResult["candidates"][number] | undefined;
    const updated = await this.prisma.$transaction(async db => {
      await db.$queryRaw`SELECT "id" FROM "EventSource" WHERE "id" = ${id} FOR UPDATE`;
      const source = await db.eventSource.findUnique({ where: { id } });
      if (!source?.parsedJson) throw new BadRequestException("Source has no parsed JSON");

      const parsedJson = source.parsedJson as Record<string, unknown>;
      const result = parsedJson as ParsedSourceResult;
      if (!Array.isArray(result.candidates)) throw new BadRequestException("Source is not in batch format");

      if (candidateIndex < 0 || candidateIndex >= result.candidates.length) {
        throw new BadRequestException(`Invalid candidateIndex ${candidateIndex}`);
      }

      if (result.candidates[candidateIndex]._status === "created") throw new ConflictException("Kandidat već ima kreiran događaj.");
      const nextStatus = undo ? ("pending" as const) : ("ignored" as const);
      const decided = undo ? undefined : compareExtraction({ ai: result.candidates[candidateIndex], final: result.candidates[candidateIndex], decision: "rejected" });
      const updatedCandidates = result.candidates.map((c, i) =>
        i === candidateIndex ? { ...c, _status: nextStatus, _feedback: decided } : c
      );
      if (decided) rejected = { candidate: result.candidates[candidateIndex], feedback: decided };
      else reopened = result.candidates[candidateIndex];
      const allDone = updatedCandidates.every((c) => c._status === "created" || c._status === "ignored");

      await this.recordDiscoveryDecision(db, result.candidates[candidateIndex]._discoveryKey, {
        ignoredAt: undo ? null : new Date(),
      });

      return db.eventSource.update({
        where: { id },
        data: { parsedJson: { ...result, candidates: updatedCandidates } as object, status: allDone ? "LINKED" : "PARSED" },
      });
    });
    const sentRejection = rejected;
    const reopenedTrace = reopened?._ai;
    if (sentRejection) afterCommitTelemetry(() => sendExtractionFeedback({ feedback: sentRejection.feedback, ai: sentRejection.candidate._ai, ids: { eventSourceId: id, candidateIndex } }));
    else if (reopenedTrace) afterCommitTelemetry(() => sendDecisionReopened(reopenedTrace, candidateIndex));
    return updated;
  }

  /**
   * Ignores several candidates of one source in a single transaction.
   *
   * The editor's reason for wanting this is a listing page that produced a
   * dozen entries which are not events at all; doing it one request at a time
   * leaves the row half-decided if one of them fails. The rules are the single
   * candidate's rules, unchanged: a candidate that already has an event is
   * refused rather than quietly skipped, every decision is carried back to
   * `DiscoveredEvent` so the next check does not re-queue it, and the row
   * becomes LINKED only when nothing undecided is left.
   *
   * Bulk *create* is AiIntakeService.submitAdmin: it runs this file's own
   * single-candidate import once per selected candidate, each in its own
   * transaction, so the rules above hold for every event in a batch.
   */
  async ignoreCandidates(id: number, candidateIndexes: number[]) {
    const unique = [...new Set(candidateIndexes)].sort((a, b) => a - b);
    if (unique.length === 0) throw new BadRequestException("Nije odabran nijedan kandidat.");
    const afterCommit: (() => void)[] = [];

    const outcome = await this.prisma.$transaction(async db => {
      await db.$queryRaw`SELECT "id" FROM "EventSource" WHERE "id" = ${id} FOR UPDATE`;
      const source = await db.eventSource.findUnique({ where: { id } });
      if (!source?.parsedJson) throw new BadRequestException("Source has no parsed JSON");

      const result = source.parsedJson as unknown as ParsedSourceResult;
      if (!Array.isArray(result.candidates)) throw new BadRequestException("Source is not in batch format");

      for (const index of unique) {
        if (index < 0 || index >= result.candidates.length) throw new BadRequestException(`Invalid candidateIndex ${index}`);
        if (result.candidates[index]._status === "created") {
          throw new ConflictException(`Kandidat "${result.candidates[index].title || index}" već ima kreiran događaj.`);
        }
      }

      const ignoredAt = new Date();
      const chosen = new Set(unique);
      const rejection = (c: ParsedSourceResult["candidates"][number]) => compareExtraction({ ai: c, final: c, decision: "rejected", now: ignoredAt });
      const updatedCandidates = result.candidates.map((c, i) => (chosen.has(i) ? { ...c, _status: "ignored" as const, _feedback: rejection(c) } : c));
      for (const index of unique) {
        const c = updatedCandidates[index];
        if (c._feedback) afterCommit.push(() => sendExtractionFeedback({ feedback: c._feedback!, ai: c._ai, ids: { eventSourceId: id, candidateIndex: index } }));
      }
      const allDone = updatedCandidates.every((c) => c._status === "created" || c._status === "ignored");

      for (const index of unique) {
        await this.recordDiscoveryDecision(db, result.candidates[index]._discoveryKey, { ignoredAt });
      }

      await db.eventSource.update({
        where: { id },
        data: { parsedJson: { ...result, candidates: updatedCandidates } as object, status: allDone ? "LINKED" : "PARSED" },
      });
      return { ignored: unique.length, candidateIndexes: unique };
    });
    for (const send of afterCommit) afterCommitTelemetry(send);
    return outcome;
  }

  duplicatesList() {
    return this.duplicates.list();
  }

  mergeDuplicate(id: number) {
    return this.duplicates.merge(id);
  }

  dismissDuplicate(id: number) {
    return this.duplicates.dismiss(id);
  }

  regions() {
    return this.prisma.region.findMany({ include: { counties: { include: { cities: true } } }, orderBy: { sortOrder: "asc" } });
  }

  createRegion(dto: import("./admin.dto").RegionDto) {
    return this.prisma.region.create({ data: { name: dto.name, slug: dto.slug, sortOrder: dto.sortOrder ?? 0 } });
  }

  async deleteRegion(id: number) {
    const count = await this.prisma.county.count({ where: { regionId: id } });
    if (count > 0) throw new ConflictException(`Regija ima ${count} županija — prvo obrišite sadržaj.`);
    return this.prisma.region.delete({ where: { id } });
  }

  createCounty(dto: import("./admin.dto").CountyDto) {
    return this.prisma.county.create({ data: { name: dto.name, slug: dto.slug, regionId: dto.regionId } });
  }

  async deleteCounty(id: number) {
    const count = await this.prisma.city.count({ where: { countyId: id } });
    if (count > 0) throw new ConflictException(`Županija ima ${count} gradova — prvo obrišite gradove.`);
    return this.prisma.county.delete({ where: { id } });
  }

  async createCity(dto: import("./admin.dto").CityDto) {
    await this.assertNoDuplicateCity(dto);
    return this.prisma.city.create({ data: { name: dto.name, slug: dto.slug, countyId: dto.countyId, lat: dto.lat, lng: dto.lng } });
  }

  async updateCity(id: number, dto: import("./admin.dto").CityDto) {
    await this.assertNoDuplicateCity(dto, id);
    const result = await this.prisma.city.update({ where: { id }, data: { name: dto.name, slug: dto.slug, lat: dto.lat, lng: dto.lng } });
    await this.revalidate.revalidate("events");
    await this.revalidate.revalidate("taxonomy");
    return result;
  }

  private async assertNoDuplicateCity(dto: import("./admin.dto").CityDto, currentId?: number) {
    const canonicalSlug = slugify(dto.name);
    const duplicate = await this.prisma.city.findFirst({
      where: {
        OR: [
          { slug: dto.slug },
          ...(canonicalSlug ? [{ slug: canonicalSlug }] : []),
          { name: { equals: dto.name, mode: "insensitive" } },
        ],
        ...(currentId ? { NOT: { id: currentId } } : {}),
      },
    });
    if (duplicate) throw new ConflictException(`Grad već postoji: ${duplicate.name} (${duplicate.slug}).`);
  }

  async deleteCity(id: number) {
    const [eventCount, venueEventCount] = await Promise.all([
      this.prisma.event.count({ where: { cityId: id } }),
      this.prisma.event.count({ where: { venue: { cityId: id } } }),
    ]);
    if (eventCount > 0) throw new ConflictException(`Grad ima ${eventCount} događaja — nije moguće obrisati.`);
    if (venueEventCount > 0) throw new ConflictException(`Grad ima ${venueEventCount} događaja preko lokacija — nije moguće obrisati.`);
    return this.prisma.$transaction(async (tx) => {
      await tx.venue.deleteMany({ where: { cityId: id } });
      return tx.city.delete({ where: { id } });
    });
  }

  categories() {
    return this.prisma.category.findMany({ orderBy: { sortOrder: "asc" } });
  }

  createCategory(dto: import("./admin.dto").CategoryDto) {
    return this.prisma.category.create({ data: { name: dto.name, slug: dto.slug, sortOrder: dto.sortOrder ?? 0 } });
  }

  async updateCategory(id: number, dto: import("./admin.dto").CategoryDto) {
    const result = await this.prisma.category.update({ where: { id }, data: { name: dto.name, slug: dto.slug, sortOrder: dto.sortOrder } });
    await this.revalidate.revalidate("events");
    await this.revalidate.revalidate("taxonomy");
    return result;
  }

  async deleteCategory(id: number) {
    const count = await this.prisma.eventCategory.count({ where: { categoryId: id } });
    if (count > 0) throw new ConflictException(`Kategorija se koristi na ${count} događaja — nije moguće obrisati.`);
    return this.prisma.category.delete({ where: { id } });
  }

  partners() {
    return this.prisma.partner.findMany({ orderBy: { sortOrder: "asc" } });
  }

  async createPartner(dto: import("./admin.dto").PartnerDto) {
    const p = await this.prisma.partner.create({
      data: { name: dto.name, logoUrl: dto.logoUrl, websiteUrl: dto.websiteUrl, sortOrder: dto.sortOrder ?? 0, isActive: dto.isActive ?? true },
    });
    await this.revalidate.revalidate("partners");
    return p;
  }

  async updatePartner(id: number, dto: import("./admin.dto").PartnerDto) {
    const p = await this.prisma.partner.update({
      where: { id },
      data: { name: dto.name, logoUrl: dto.logoUrl, websiteUrl: dto.websiteUrl, sortOrder: dto.sortOrder, isActive: dto.isActive },
    });
    await this.revalidate.revalidate("partners");
    return p;
  }

  async deletePartner(id: number) {
    await this.prisma.partner.delete({ where: { id } });
    await this.revalidate.revalidate("partners");
  }

  /** Entry statistics (STAT-01…STAT-07). Only ids and timestamps are read —
   *  never an email address — and the grouping happens in Zagreb days rather
   *  than in SQL, so the same helper that renders a date on the site decides
   *  which day an entry belongs to.
   *
   *  The author of an event is recorded once, at creation (`createdByUserId`),
   *  and editing never changes it. Events with no author (imported before the
   *  field existed, or whose account was deleted) are reported as unknown
   *  rather than attributed to anybody. */
  async entryStats(params: { preset?: string; month?: string; from?: string; to?: string } = {}) {
    const now = new Date();
    const range = await this.resolveStatsRange(params, now);
    const previous = previousRange(range);
    // Today / this week / this month stay on the cards whatever range is
    // selected, so they are counted over their own window — and only that
    // window. Widening it to the selected range once meant "all time" read
    // every event row twice to answer "how many today".
    const currentFrom = [presetRange("this-month", now).from, presetRange("this-week", now).from, presetRange("yesterday", now).from]
      .reduce((earliest, candidate) => (candidate < earliest ? candidate : earliest));
    const select = { createdByUserId: true, createdAt: true } as const;
    const inRange = { gte: new Date(range.from), lt: new Date(range.to) };
    const [rows, currentRows, previousTotal, publishedTotal, deletedTotal, users] = await this.prisma.$transaction([
      this.prisma.event.findMany({ where: { createdAt: inRange }, select }),
      this.prisma.event.findMany({ where: { createdAt: { gte: new Date(currentFrom) } }, select }),
      this.prisma.event.count({ where: { createdAt: { gte: new Date(previous.from), lt: new Date(previous.to) } } }),
      this.prisma.event.count({ where: { publishedAt: inRange } }),
      // Deletions are counted from their own record; events deleted before it
      // existed leave no trace and are not guessed at.
      this.prisma.eventDeletion.count({ where: { deletedAt: inRange } }),
      this.prisma.user.findMany({ select: { id: true, name: true, role: true, organizer: { select: { name: true } } }, orderBy: [{ name: "asc" }, { id: "asc" }] }),
    ]);
    return buildEntryStats({
      rows, currentRows, previousTotal, publishedTotal, deletedTotal, range, now,
      users: users.map(user => ({ id: user.id, name: user.name, role: user.role, organizerName: user.organizer?.name ?? null })),
    });
  }

  /** One editor's entries on one Zagreb day: the chronology behind a number
   *  in the daily table, and the pace of entry around it. This is entry
   *  rhythm, not working hours. */
  async entryTimeline(params: { date: string; userId?: number; gapCapMinutes?: number | null }) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(params.date)) throw new BadRequestException("Datum mora biti u obliku YYYY-MM-DD.");
    const from = startOfZagrebDay(params.date);
    const to = new Date(rangeFromDays(params.date, params.date).to);
    const entries = await this.prisma.event.findMany({
      where: {
        createdAt: { gte: from, lt: to },
        ...(params.userId === undefined ? {} : { createdByUserId: params.userId }),
      },
      select: { id: true, title: true, slug: true, status: true, createdAt: true },
      orderBy: { createdAt: "asc" },
    });
    return buildTimeline({ date: params.date, userId: params.userId ?? null, gapCapMinutes: params.gapCapMinutes ?? null, entries });
  }

  /** Month-by-month entries, plus the weekday and hour shape of the window
   *  the chart covers (STAT-08). A separate call from the main statistics:
   *  it reads a year of timestamps and nobody needs it to open the page. */
  async entryTrends(params: { months?: number } = {}) {
    const now = new Date();
    const months = Math.min(Math.max(Math.trunc(params.months ?? 12), 1), 36);
    const from = new Date(presetRange("this-month", now).from);
    from.setUTCMonth(from.getUTCMonth() - (months - 1));
    const rows = await this.prisma.event.findMany({
      where: { createdAt: { gte: from } },
      select: { createdByUserId: true, createdAt: true },
    });
    return buildTrends({ rows, months, now });
  }

  /** What the portal gained in a period, rather than who entered it
   *  (STAT-09): cities, counties, categories, publication state, how far
   *  ahead events are entered, and what is still missing from them. */
  async contentStats(params: { preset?: string; month?: string; from?: string; to?: string } = {}) {
    const now = new Date();
    const range = await this.resolveStatsRange(params, now);
    const inRange = { gte: new Date(range.from), lt: new Date(range.to) };
    const [rows, cities, counties, categories, pendingDuplicates] = await this.prisma.$transaction([
      this.prisma.event.findMany({
        where: { createdAt: inRange },
        select: { id: true, title: true, status: true, startsAt: true, createdAt: true, publishedAt: true,
          cityId: true, cityName: true, countyId: true, categoryId: true, description: true, imageUrl: true, address: true, venueId: true },
      }),
      this.prisma.city.findMany({ select: { id: true, name: true } }),
      this.prisma.county.findMany({ select: { id: true, name: true } }),
      this.prisma.category.findMany({ select: { id: true, name: true } }),
      // Candidates nobody has decided on yet: merged and dismissed ones are
      // settled and would only inflate the number.
      this.prisma.eventDuplicateCandidate.count({ where: { status: DuplicateStatus.OPEN } }),
    ]);
    return buildContentStats({
      rows, range, pendingDuplicates, now,
      names: {
        cities: new Map(cities.map(city => [city.id, city.name])),
        counties: new Map(counties.map(county => [county.id, county.name])),
        categories: new Map(categories.map(category => [category.id, category.name])),
      },
    });
  }

  private async resolveStatsRange(params: { preset?: string; month?: string; from?: string; to?: string }, now: Date) {
    const day = /^\d{4}-\d{2}-\d{2}$/;
    if (params.from && params.to) {
      if (!day.test(params.from) || !day.test(params.to)) throw new BadRequestException("Razdoblje mora biti u obliku YYYY-MM-DD.");
      if (params.to < params.from) throw new BadRequestException("Kraj razdoblja je prije početka.");
      return rangeFromDays(params.from, params.to);
    }
    if (params.month) {
      if (!/^\d{4}-\d{2}$/.test(params.month)) throw new BadRequestException("Mjesec mora biti u obliku YYYY-MM.");
      return monthRange(params.month, now);
    }
    const preset = (params.preset ?? "this-month") as EntryPreset;
    if (!ENTRY_PRESETS.includes(preset)) throw new BadRequestException(`Nepoznato razdoblje '${params.preset}'.`);
    // "All time" starts at the oldest entry there actually is. Inventing a
    // start would stretch the range over empty years, dividing the daily
    // average by a denominator nobody recognises and drawing a table of
    // thousands of empty rows.
    const first = preset === "all-time"
      ? await this.prisma.event.findFirst({ orderBy: { createdAt: "asc" }, select: { createdAt: true } })
      : null;
    // Opening the page shows the current month without anyone picking a date.
    return presetRange(preset, now, first ? zagrebDateKey(first.createdAt) : undefined);
  }

  /** Every stored venue with how many events point at it (VEN-06). */
  async venues(params: { search?: string } = {}) {
    const search = params.search?.trim();
    const venues = await this.prisma.venue.findMany({
      where: search ? { OR: [{ name: { contains: search, mode: "insensitive" } }, { address: { contains: search, mode: "insensitive" } }] } : undefined,
      include: { city: { select: { id: true, name: true } }, _count: { select: { events: true } } },
      orderBy: [{ name: "asc" }],
      take: 500,
    });
    return venues.map(({ _count, city, ...venue }) => ({ ...venue, cityName: city.name, eventCount: _count.events }));
  }

  /** Venues in one city that look like the same place, for review (VEN-06). */
  async venueDuplicates() {
    return venueDuplicateGroups(await this.venues());
  }

  /**
   * Moves every event from one venue onto another and removes the emptied
   * one (VEN-06).
   *
   * Only within one city: two towns' venues of the same name are two places,
   * and merging across would move events to an address in the wrong town.
   * The surviving venue keeps its own address and point, and only fills in
   * what it is missing from the one being merged away — a merge must not
   * overwrite an address somebody confirmed.
   */
  async mergeVenues(sourceId: number, targetId: number) {
    if (sourceId === targetId) throw new BadRequestException("Mjesto se ne može spojiti sa samim sobom.");
    return this.prisma.$transaction(async (tx) => {
      const [source, target] = await Promise.all([
        tx.venue.findUnique({ where: { id: sourceId } }),
        tx.venue.findUnique({ where: { id: targetId } }),
      ]);
      if (!source || !target) throw new NotFoundException("Mjesto nije pronađeno.");
      if (source.cityId !== target.cityId) throw new BadRequestException("Mjesta su u različitim gradovima — spajanje nije dopušteno.");

      const moved = await tx.event.updateMany({ where: { venueId: sourceId }, data: { venueId: targetId } });
      const filled = {
        address: target.address ?? source.address,
        lat: target.lat ?? source.lat,
        lng: target.lng ?? source.lng,
      };
      const kept = await tx.venue.update({ where: { id: targetId }, data: filled });
      await tx.venue.delete({ where: { id: sourceId } });
      const unplaced = await tx.event.findMany({ where: { venueId: targetId, lat: null, ...currentEventsWhere() }, select: { id: true } });
      return { unplaced, result: { movedEvents: moved.count, venue: kept, removedVenueId: sourceId } };
    }).then(async ({ unplaced, result }) => {
      // Under its new name or address the place may be one that can be found.
      if (unplaced.length) this.locations?.settleSoon(...unplaced.map((event) => event.id));
      // Published pages render the venue's name, address and map pin, so a
      // merge changes public output even though it touches no event field
      // the editor can see.
      await this.revalidate.revalidate("events");
      return result;
    });
  }

  /** Venue memory (VEN-01…VEN-05). Every venue an admin has confirmed once is
   *  already stored, so the next event at the same club should not be typed
   *  again. The name and the address come back as their own fields — the
   *  joined `label` alone could not be split back into form fields — and
   *  venues without coordinates are kept, because an address is reusable on
   *  its own. Matching is case-insensitive: nobody types "Oxygene" twice the
   *  same way.
   *
   *  `cityName` ranks, it does not filter. Two towns can each hold a
   *  "Dvorana", so the event's own city comes first while the others stay
   *  visible — an admin picking the wrong one knowingly is fine, the system
   *  silently filling in another town's address is not. */
  async searchVenues(q: string, opts: { cityName?: string } = {}) {
    const query = q.trim();
    if (query.length < 2) return [];
    const matches: Prisma.VenueWhereInput = {
      OR: [
        { name: { contains: query, mode: "insensitive" } },
        { address: { contains: query, mode: "insensitive" } },
      ],
    };
    const city = opts.cityName?.trim();
    // The event's own city is fetched in its own query. Taking 20 rows in
    // alphabetical order and ranking afterwards could push every venue of
    // this city past the cut-off, and the prefill would then see a single
    // match in another town — the one thing VEN-05 must never allow.
    const [inCity, others] = await this.prisma.$transaction([
      this.prisma.venue.findMany({
        where: city ? { AND: [matches, { city: { name: { equals: city, mode: "insensitive" } } }] } : { id: -1 },
        include: { city: true },
        take: 20,
        orderBy: { name: "asc" },
      }),
      this.prisma.venue.findMany({
        where: city ? { AND: [matches, { NOT: { city: { name: { equals: city, mode: "insensitive" } } } }] } : matches,
        include: { city: true },
        take: 20,
        orderBy: { name: "asc" },
      }),
    ]);
    const venues = [...inCity, ...others];
    const needle = query.toLowerCase();
    const cityKey = city?.toLowerCase();
    // Same city outranks everything; a name that starts with what was typed
    // outranks one that merely contains it.
    const rank = (venue: (typeof venues)[number]) =>
      (cityKey && venue.city.name.toLowerCase() === cityKey ? 0 : 2) + (venue.name.toLowerCase().startsWith(needle) ? 0 : 1);
    return venues
      .sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name, "hr"))
      .slice(0, 8)
      .map((v) => ({
        id: v.id,
        name: v.name,
        address: v.address,
        cityName: v.city.name,
        cityId: v.cityId,
        lat: v.lat,
        lng: v.lng,
        label: [v.name, v.address, v.city.name].filter(Boolean).join(", "),
      }));
  }

  private sourceMetaFromResult(result: ParsedSourceResult): { confidence: number; status: "PARSED" | "NEEDS_REVIEW" } {
    const avgConfidence = result.candidates.length
      ? result.candidates.reduce((s, c) => s + c.confidence, 0) / result.candidates.length
      : 0;
    const needsReview = result.candidates.some(candidateNeedsReview);
    return { confidence: avgConfidence, status: needsReview ? "NEEDS_REVIEW" : "PARSED" };
  }

  private eventInclude() {
    return {
      organizer: true,
      createdBy: { select: { id: true, name: true, email: true } },
      venue: true,
      city: true,
      county: true,
      region: true,
      category: true,
      categories: { include: { category: true } },
      occurrences: { orderBy: [{ startsAt: "asc" }, { id: "asc" }] },
    } satisfies Prisma.EventInclude;
  }

  private async hasPublicEvents(ids: number[]): Promise<boolean> {
    return (await this.prisma.event.count({ where: { id: { in: ids }, OR: [
      { status: EventStatus.PUBLISHED },
      { status: EventStatus.ARCHIVED, publishedAt: { not: null } },
    ] } })) > 0;
  }

  private async paginatedEvents(where: Prisma.EventWhereInput, params?: AdminEventListParams) {
    const page = this.parsePositiveInt(params?.page, 1, 1, 10_000);
    const pageSize = this.parsePositiveInt(params?.pageSize, 25, 10, 100);
    const [items, total] = await this.prisma.$transaction([
      this.prisma.event.findMany({
        where,
        include: this.eventInclude(),
        orderBy: this.eventOrderBy(params),
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      this.prisma.event.count({ where }),
    ]);
    return { items, total, page, pageSize, pageCount: Math.max(1, Math.ceil(total / pageSize)) };
  }

  private parsePositiveInt(value: string | undefined, fallback: number, min: number, max: number) {
    const parsed = Number(value);
    if (!Number.isInteger(parsed)) return fallback;
    return Math.max(min, Math.min(max, parsed));
  }

  private eventListWhere(params?: AdminEventListParams): Prisma.EventWhereInput {
    const where: Prisma.EventWhereInput = {};
    const and: Prisma.EventWhereInput[] = [];

    if (params?.status && Object.values(EventStatus).includes(params.status as EventStatus)) {
      where.status = params.status as EventStatus;
    }

    if (params?.organizerId) where.organizerId = this.filterId(params.organizerId);
    if (params?.createdByUserId) where.createdByUserId = params.createdByUserId === "unknown" ? null : this.filterId(params.createdByUserId);

    const search = params?.search?.trim();
    if (search) {
      and.push({
        OR: [
          { title: { contains: search, mode: "insensitive" } },
          { cityName: { contains: search, mode: "insensitive" } },
          { city: { name: { contains: search, mode: "insensitive" } } },
          { organizer: { name: { contains: search, mode: "insensitive" } } },
          { category: { name: { contains: search, mode: "insensitive" } } },
          { categories: { some: { category: { name: { contains: search, mode: "insensitive" } } } } },
        ],
      });
    }

    const startsAt = this.dateRangeWhere(params?.startsFrom, params?.startsTo);
    if (startsAt) where.startsAt = startsAt;

    const createdAt = this.dateRangeWhere(params?.createdFrom, params?.createdTo);
    if (createdAt) where.createdAt = createdAt;

    const fieldFilters = this.parseFieldFilters(params?.fieldFilters);
    for (const filter of fieldFilters) {
      const condition = this.eventFieldFilterWhere(filter);
      if (condition) and.push(condition);
    }

    if (and.length) where.AND = and;
    return where;
  }

  private parseFieldFilters(value: string | undefined): AdminEventFieldFilter[] {
    if (!value) return [];
    try {
      const parsed = JSON.parse(value) as unknown;
      if (!Array.isArray(parsed)) return [];
      return parsed
        .map((item) => item && typeof item === "object" ? item as Record<string, unknown> : null)
        .filter((item): item is Record<string, unknown> => Boolean(item))
        .map((item) => ({
          field: String(item.field ?? ""),
          op: typeof item.op === "string" ? item.op : undefined,
          value: typeof item.value === "string" ? item.value : undefined,
        }))
        .filter((item) => item.field);
    } catch {
      return [];
    }
  }

  private eventFieldFilterWhere(filter: AdminEventFieldFilter): Prisma.EventWhereInput | undefined {
    const field = filter.field;
    const op = filter.op ?? "contains";
    const rawValue = filter.value?.trim() ?? "";

    if (op === "empty" || op === "notEmpty") {
      return this.emptyFieldWhere(field, op === "notEmpty");
    }

    if (!rawValue) return undefined;

    const text = (path: keyof Prisma.EventWhereInput): Prisma.EventWhereInput => ({
      [path]: op === "equals"
        ? { equals: rawValue, mode: "insensitive" }
        : { contains: rawValue, mode: "insensitive" },
    } as Prisma.EventWhereInput);
    const nullableText = (path: keyof Prisma.EventWhereInput): Prisma.EventWhereInput => text(path);
    const relationText = (relation: "organizer" | "venue" | "city" | "county" | "region" | "category"): Prisma.EventWhereInput => ({
      [relation]: { name: op === "equals" ? { equals: rawValue, mode: "insensitive" } : { contains: rawValue, mode: "insensitive" } },
    } as Prisma.EventWhereInput);
    const date = (path: keyof Prisma.EventWhereInput): Prisma.EventWhereInput | undefined => {
      const parsed = this.parseAdminDate(rawValue, op === "lte" || op === "before" ? "end" : "start");
      if (!parsed) return undefined;
      if (op === "before" || op === "lte") return { [path]: { lte: parsed } } as Prisma.EventWhereInput;
      if (op === "after" || op === "gte") return { [path]: { gte: parsed } } as Prisma.EventWhereInput;
      return { [path]: this.dateRangeWhere(rawValue, rawValue) } as Prisma.EventWhereInput;
    };
    const number = (path: keyof Prisma.EventWhereInput): Prisma.EventWhereInput | undefined => {
      const parsed = Number(rawValue);
      if (!Number.isFinite(parsed)) return undefined;
      if (op === "gte") return { [path]: { gte: parsed } } as Prisma.EventWhereInput;
      if (op === "lte") return { [path]: { lte: parsed } } as Prisma.EventWhereInput;
      return { [path]: parsed } as Prisma.EventWhereInput;
    };
    const bool = (path: keyof Prisma.EventWhereInput): Prisma.EventWhereInput | undefined => {
      const normalized = rawValue.toLowerCase();
      const parsed = normalized === "true" || normalized === "1" || normalized === "da"
        ? true
        : normalized === "false" || normalized === "0" || normalized === "ne"
          ? false
          : undefined;
      return typeof parsed === "boolean" ? { [path]: parsed } as Prisma.EventWhereInput : undefined;
    };

    switch (field) {
      case "id": return number("id");
      case "title": return text("title");
      case "slug": return text("slug");
      case "description": return text("description");
      case "status": {
        const normalizedStatus = rawValue.toUpperCase();
        return Object.values(EventStatus).includes(normalizedStatus as EventStatus) ? { status: normalizedStatus as EventStatus } : undefined;
      }
      case "organizerId": return number("organizerId");
      case "organizer": return relationText("organizer");
      case "createdBy": return { createdBy: { is: { OR: [
        { name: op === "equals" ? { equals: rawValue, mode: "insensitive" } : { contains: rawValue, mode: "insensitive" } },
        { email: op === "equals" ? { equals: rawValue, mode: "insensitive" } : { contains: rawValue, mode: "insensitive" } },
      ] } } };
      case "venueId": return number("venueId");
      case "venue": return relationText("venue");
      case "cityName": return nullableText("cityName");
      case "cityId": return number("cityId");
      case "city": return relationText("city");
      case "countyId": return number("countyId");
      case "county": return relationText("county");
      case "regionId": return number("regionId");
      case "region": return relationText("region");
      case "categoryId": return number("categoryId");
      case "category":
      case "categories": return {
        OR: [
          relationText("category"),
          { categories: { some: { category: { name: op === "equals" ? { equals: rawValue, mode: "insensitive" } : { contains: rawValue, mode: "insensitive" } } } } },
        ],
      };
      case "startsAt": return date("startsAt");
      case "endsAt": return date("endsAt");
      case "allDay":
      case "isAllDay": return bool("isAllDay");
      case "isFree": return rawValue === "null" || rawValue === "UNKNOWN" ? { isFree: null } : bool("isFree");
      case "priceText": return nullableText("priceText");
      case "ticketUrl": return nullableText("ticketUrl");
      case "sourceUrl": return nullableText("sourceUrl");
      case "imageUrl": return nullableText("imageUrl");
      case "address": return nullableText("address");
      case "lat": return number("lat");
      case "lng": return number("lng");
      case "sourceType": return { sourceType: rawValue.toUpperCase() as Prisma.EnumEventSourceKindFilter["equals"] };
      case "confidence":
      case "extractionConfidence": return number("extractionConfidence");
      case "isFeatured": return bool("isFeatured");
      case "publishedAt": return date("publishedAt");
      case "createdAt": return date("createdAt");
      case "updatedAt": return date("updatedAt");
      default: return undefined;
    }
  }

  private emptyFieldWhere(field: string, notEmpty: boolean): Prisma.EventWhereInput | undefined {
    const isNull = notEmpty ? { not: null } : null;
    const nullableScalar = (path: keyof Prisma.EventWhereInput): Prisma.EventWhereInput => ({ [path]: isNull } as Prisma.EventWhereInput);
    const nullableText = (path: keyof Prisma.EventWhereInput): Prisma.EventWhereInput => notEmpty
      ? { [path]: { not: null } } as Prisma.EventWhereInput
      : { OR: [{ [path]: null } as Prisma.EventWhereInput, { [path]: "" } as Prisma.EventWhereInput] };
    switch (field) {
      case "organizerId": return nullableScalar("organizerId");
      case "createdBy": return nullableScalar("createdByUserId");
      case "organizer": return { organizerId: isNull };
      case "venueId": return nullableScalar("venueId");
      case "venue": return { venueId: isNull };
      case "cityName": return nullableText("cityName");
      case "cityId": return nullableScalar("cityId");
      case "city": return { cityId: isNull };
      case "countyId": return nullableScalar("countyId");
      case "county": return { countyId: isNull };
      case "regionId": return nullableScalar("regionId");
      case "region": return { regionId: isNull };
      case "endsAt": return nullableScalar("endsAt");
      case "priceText": return nullableText("priceText");
      case "ticketUrl": return nullableText("ticketUrl");
      case "sourceUrl": return nullableText("sourceUrl");
      case "imageUrl": return nullableText("imageUrl");
      case "address": return nullableText("address");
      case "lat": return nullableScalar("lat");
      case "lng": return nullableScalar("lng");
      case "extractionConfidence": return nullableScalar("extractionConfidence");
      case "publishedAt": return nullableScalar("publishedAt");
      default: return undefined;
    }
  }

  private dateRangeWhere(from?: string, to?: string): Prisma.DateTimeFilter | undefined {
    const gte = this.parseAdminDate(from, "start");
    const lte = this.parseAdminDate(to, "end");
    if (!gte && !lte) return undefined;
    if (gte && lte && gte > lte) throw new BadRequestException("Početak razdoblja mora biti prije završetka.");
    return { ...(gte ? { gte } : {}), ...(lte ? { lte } : {}) };
  }

  private parseAdminDate(value: string | undefined, edge: "start" | "end"): Date | undefined {
    if (!value) return undefined;
    if (typeof value !== "string") throw new BadRequestException("Neispravan datum filtra.");
    const dateOnly = value.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (dateOnly) {
      const year = Number(dateOnly[1]), month = Number(dateOnly[2]), day = Number(dateOnly[3]);
      const calendar = new Date(Date.UTC(year, month - 1, day));
      if (calendar.getUTCFullYear() !== year || calendar.getUTCMonth() !== month - 1 || calendar.getUTCDate() !== day) throw new BadRequestException("Neispravan datum filtra.");
      return zagrebLocalToUtc(year, month, day, edge === "start" ? 0 : 23, edge === "start" ? 0 : 59, edge === "start" ? 0 : 59, edge === "start" ? 0 : 999);
    }
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) throw new BadRequestException("Neispravan datum filtra.");
    return date;
  }

  private filterId(value: string) {
    const id = Number(value);
    if (!Number.isSafeInteger(id) || id <= 0 || id > 2147483647) throw new BadRequestException("Neispravan identifikator filtra.");
    return id;
  }

  private eventOrderBy(params?: AdminEventListParams): Prisma.EventOrderByWithRelationInput[] {
    if (!params?.sortBy) {
      return [{ createdAt: "desc" }, { id: "desc" }];
    }
    const direction = params.sortDir === "desc" ? "desc" : "asc";
    if (params.sortBy === "createdAt") {
      return [{ createdAt: direction }, { id: direction }];
    }
    if (params.sortBy === "startsAt") {
      return [{ startsAt: direction }, { id: "asc" }];
    }
    return [{ createdAt: "desc" }, { id: "desc" }];
  }

  private isFacebookUrl(url: string): boolean {
    try {
      const hostname = new URL(url).hostname.toLowerCase().replace(/^www\./, "");
      return hostname === "fb.me" || hostname === "facebook.com" || hostname.endsWith(".facebook.com");
    }
    catch { return false; }
  }

  private cleanCandidateOverride(candidate?: CandidateOverrideDto): Partial<ParsedEventCandidate> {
    if (!candidate) return {};
    return Object.fromEntries(
      Object.entries(candidate).map(([key, value]) => [
        key,
        typeof value === "string" ? value.trim() : value,
      ]).filter(([key, value]) => key !== "categoryIds" && value !== undefined)
    ) as Partial<ParsedEventCandidate>;
  }

  /** Copies a scraped image onto our own CDN at approval time, so the event
   *  keeps its poster even after the source rotates or deletes the file.
   *  Anything already hosted by us is left alone, and a failed copy silently
   *  keeps the original URL rather than losing the image entirely. */
  private async rehostCandidateImage(imageUrl?: string): Promise<string | undefined> {
    const url = safeHttpUrlOrUndefined(imageUrl);
    // Exact hostname, not a substring: "https://evil.example/res.cloudinary.com/x"
    // contains the string and would have been treated as already ours, leaving
    // an attacker-controlled URL as the stored image.
    if (!url || isOurCloudinary(url)) return url;
    const uploaded = await this.uploads.uploadEventImageFromUrl(url);
    return uploaded?.imageUrl ?? url;
  }

  private async findOrCreateOrganizerId(name?: string, db: Prisma.TransactionClient = this.prisma): Promise<number | undefined> {
    const cleaned = name?.trim();
    if (!cleaned) return undefined;

    const names = this.splitOrganizerNames(cleaned);
    const isCreditLine = names.length > 1;
    const primary = names[0];

    const existing = await this.findOrganizerByName(primary, db);
    if (existing) return existing;

    // A credit line ("A, B & C") names several parties, not one organiser.
    // Minting a row from the whole string is how entries like "Incognito
    // Agency, Entrio i Centar za kulturu Đakovo" ended up in the table
    // alongside a separate "Incognito Agency". If the lead name isn't
    // already known, leave it empty for the admin to resolve.
    if (isCreditLine) return undefined;

    const slug = await uniqueSlug(primary, async (s) => !!(await db.organizer.findUnique({ where: { slug: s } })));
    const organizer = await db.organizer.create({ data: { name: primary, slug, status: OrganizerStatus.UNCLAIMED } });
    return organizer.id;
  }

  /** Matches on a normalised form so casing, diacritics, punctuation and a
   *  trailing legal suffix don't fork one organiser into several rows
   *  ("Centar za kulturu Đakovo" vs "Centar za kulturu Dakovo"). The table is
   *  small enough to compare in memory, and Postgres can't apply this
   *  normalisation in a query without an expression index. */
  private async findOrganizerByName(name: string, db: Prisma.TransactionClient = this.prisma): Promise<number | undefined> {
    const target = this.normalizeOrganizerName(name);
    if (!target) return undefined;
    const all = await db.organizer.findMany({ select: { id: true, name: true } });
    return all.find((o) => this.normalizeOrganizerName(o.name) === target)?.id;
  }

  private normalizeOrganizerName(value: string): string {
    return value
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/đ/g, "d")
      .replace(/\s*\b(j\.?\s*d\.?\s*o\.?\s*o\.?|d\.?\s*o\.?\s*o\.?|d\.?\s*d\.?)\s*$/, "")
      .replace(/[^a-z0-9]+/g, " ")
      .trim();
  }

  /** Splits a credit line into the parties it names. Only strong separators
   *  count: Croatian organiser names routinely contain " i " ("Sport i
   *  rekreacija Slavonija"), so splitting on it would break real names.
   *  Parenthesised asides are dropped first — they list people, not
   *  co-organisers ("Kazalište Grupa (Žijah Sokolović, Dražen Šivak)"). */
  private splitOrganizerNames(value: string): string[] {
    const withoutAsides = value.replace(/\([^)]*\)/g, " ").trim();
    const parts = withoutAsides
      .split(/\s*[,&/+]\s*/)
      .map((part) => part.trim())
      .filter((part) => part.length > 1);
    return parts.length > 1 ? parts : [withoutAsides || value.trim()];
  }

  private findOrCreateCity(name: string, countyName?: string, regionName?: string, db: Prisma.TransactionClient = this.prisma) {
    return findOrCreateCity(db, name, countyName, regionName);
  }

  private async findOrCreateCategory(category?: string | null, db: Prisma.TransactionClient = this.prisma) {
    const cleaned = category?.trim();
    if (cleaned) {
      const existing = await db.category.findFirst({
        where: {
          OR: [
            { slug: { equals: cleaned, mode: "insensitive" } },
            { name: { equals: cleaned, mode: "insensitive" } },
          ],
        },
      });
      if (existing) return existing;
    }
    return db.category.upsert({
      where: { slug: "ostalo" },
      update: {},
      create: { name: "Ostalo", slug: "ostalo", sortOrder: 999 },
    });
  }
}
