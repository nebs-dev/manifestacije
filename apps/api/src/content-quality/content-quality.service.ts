import { BadRequestException, Injectable, NotFoundException } from "@nestjs/common";
import { DuplicateStatus, EventStatus } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { assessEvent, findDuplicatePairs, pairKey, type IssueCode, type QualityEvent } from "./content-quality";

/** Upcoming events reviewed at once; far above today's ~150, and a guard on the page's cost. */
const MAX_EVENTS = 1000;

const qualitySelect = {
  id: true, title: true, slug: true, status: true, description: true, startsAt: true, endsAt: true, isAllDay: true,
  isFree: true, priceText: true, ticketUrl: true, sourceUrl: true, imageUrl: true, address: true, lat: true, lng: true,
  sourceType: true, cityId: true, cityName: true, organizerId: true, publishedAt: true, createdAt: true,
  city: { select: { name: true, slug: true } },
  venue: { select: { name: true, address: true, lat: true, lng: true } },
  organizer: { select: { name: true, websiteUrl: true } },
  category: { select: { slug: true, name: true } },
  categories: { select: { category: { select: { slug: true, name: true } } } },
  occurrences: { select: { startsAt: true, endsAt: true, isAllDay: true }, orderBy: { startsAt: "asc" as const } },
} as const;

function summary(event: QualityEvent) {
  return {
    id: event.id, title: event.title, slug: event.slug, status: event.status,
    startsAt: event.startsAt, endsAt: event.endsAt, isAllDay: event.isAllDay,
    city: event.city?.name || event.cityName || null,
    venue: event.venue?.name || null, address: event.venue?.address || event.address || null,
    organizer: event.organizer?.name || null,
    isFree: event.isFree, priceText: event.priceText, ticketUrl: event.ticketUrl, sourceUrl: event.sourceUrl,
    sourceType: event.sourceType, hasImage: Boolean(event.imageUrl),
    createdAt: event.createdAt, publishedAt: event.publishedAt,
    href: `/admin/events/${event.id}`,
  };
}

@Injectable()
export class ContentQualityService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Published and waiting events that have not ended (one query with its
   * relations, no per-event lookups), each with its findings, and the
   * probable duplicates among them. Read-only.
   */
  async report(now = new Date()) {
    const since = new Date(now.getTime() - 86_400_000);
    const [rows, decided] = await Promise.all([
      this.prisma.event.findMany({
        where: {
          status: { in: [EventStatus.PUBLISHED, EventStatus.PENDING_REVIEW] },
          OR: [
            { startsAt: { gte: since } },
            { endsAt: { gte: since } },
            { occurrences: { some: { OR: [{ startsAt: { gte: since } }, { endsAt: { gte: since } }] } } },
          ],
        },
        select: qualitySelect,
        orderBy: [{ startsAt: "asc" }, { id: "asc" }],
        take: MAX_EVENTS,
      }),
      this.prisma.eventDuplicateCandidate.findMany({ where: { status: { in: [DuplicateStatus.DISMISSED, DuplicateStatus.MERGED] } }, select: { eventAId: true, eventBId: true } }),
    ]);
    const events: QualityEvent[] = rows;
    const decidedKeys = new Set(decided.map((row) => pairKey(row.eventAId, row.eventBId)));
    const duplicates = findDuplicatePairs(events, decidedKeys);
    const counts: Partial<Record<IssueCode | "duplicate", number>> = { duplicate: duplicates.length };
    const assessed = events.map((event) => {
      const issues = assessEvent(event);
      for (const issue of issues) counts[issue.code] = (counts[issue.code] ?? 0) + 1;
      return { ...summary(event), issues };
    });
    return {
      generatedAt: now.toISOString(),
      since: since.toISOString(),
      total: events.length,
      truncated: events.length === MAX_EVENTS,
      counts,
      events: assessed.filter((event) => event.issues.length > 0),
      duplicates: duplicates.map((pair) => ({ score: Math.round(pair.score * 100) / 100, reasons: pair.reasons, a: summary(pair.a), b: summary(pair.b) })),
    };
  }

  /**
   * An operator's verdict that two events are different. Kept in the same
   * table as the duplicate queue (/admin/duplicates), so either screen stops
   * proposing the pair. Neither event is touched.
   */
  async dismissPair(eventAId: number, eventBId: number) {
    if (eventAId === eventBId) throw new BadRequestException("Događaj ne može biti duplikat samog sebe.");
    const [low, high] = eventAId < eventBId ? [eventAId, eventBId] : [eventBId, eventAId];
    const found = await this.prisma.event.count({ where: { id: { in: [low, high] } } });
    if (found !== 2) throw new NotFoundException("Događaj nije pronađen.");
    const key = { eventAId_eventBId: { eventAId: low, eventBId: high } };
    // A decision already taken in the duplicate queue (/admin/duplicates) stands.
    const existing = await this.prisma.eventDuplicateCandidate.findUnique({ where: key, select: { status: true } });
    if (existing && existing.status !== DuplicateStatus.OPEN) return { eventAId: low, eventBId: high, status: existing.status };
    await this.prisma.eventDuplicateCandidate.upsert({
      where: key,
      update: { status: DuplicateStatus.DISMISSED },
      create: { eventAId: low, eventBId: high, score: 0, reason: "Nije duplikat (Kvaliteta sadržaja)", status: DuplicateStatus.DISMISSED },
    });
    return { eventAId: low, eventBId: high, status: DuplicateStatus.DISMISSED };
  }
}
