import { BadRequestException, ConflictException, Injectable, NotFoundException, Optional } from "@nestjs/common";
import { lockDuplicateDecision } from "../duplicates/decision-lock";
import { createHash } from "crypto";
import { ContentFindingStatus, DuplicateStatus, EventStatus, Prisma } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { AdminService } from "../admin/admin.service";
import { locationState } from "../locations/location-messages";
import { LocationsService, placeOf } from "../locations/locations.service";
import { isLocatable } from "../locations/place";
import { assessEvent, findDuplicatePairs, issueState, pairKey, type IssueCode, type IssueState, type QualityEvent, type QualityIssue } from "./content-quality";

/** Upcoming events reviewed at once; far above today's ~150, and a guard on the page's cost. */
const MAX_EVENTS = 1000;

/** Automatic corrections stay on the screen this long. */
const CORRECTED_DAYS = 30;
/** The same finding on the same content: what a dismissal applies to. */
const issueFingerprint = (issue: QualityIssue) => createHash("sha256").update(issue.message).digest("hex").slice(0, 24);

const qualitySelect = {
  id: true, title: true, slug: true, status: true, description: true, startsAt: true, endsAt: true, isAllDay: true,
  isFree: true, priceText: true, ticketUrl: true, sourceUrl: true, imageUrl: true, address: true, lat: true, lng: true,
  sourceType: true, cityId: true, cityName: true, venueId: true, organizerId: true, publishedAt: true, createdAt: true,
  city: { select: { name: true, slug: true, lat: true, lng: true } },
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
  constructor(private readonly prisma: PrismaService, private readonly admin: AdminService, @Optional() private readonly locations?: LocationsService) {}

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
    const findings = await this.prisma.contentFinding.findMany({
      where: { eventId: { in: rows.map((row) => row.id) }, OR: [
        { status: { in: [ContentFindingStatus.DISMISSED, ContentFindingStatus.SUGGESTED] } },
        { status: ContentFindingStatus.APPLIED, decidedByUserId: null, updatedAt: { gte: new Date(now.getTime() - CORRECTED_DAYS * 86_400_000) } },
      ] },
      orderBy: { updatedAt: "desc" },
    });
    const dismissed = new Set(findings.filter((row) => row.status === ContentFindingStatus.DISMISSED).map((row) => `${row.eventId}:${row.code}:${row.fingerprint}`));
    const byId = new Map(rows.map((row) => [row.id, row]));
    // Only while the field is still empty: an editor may have filled it since.
    const EMPTY: Record<string, (row: (typeof rows)[number]) => boolean> = {
      isFree: (row) => row.isFree === null, priceText: (row) => !row.priceText && row.isFree !== true, ticketUrl: (row) => !row.ticketUrl, sourceUrl: (row) => !row.sourceUrl,
      imageUrl: (row) => !row.imageUrl, venueName: (row) => !row.venueId, address: (row) => !row.address,
      description: (row) => row.description.trim().length < 40 || row.description.trim() === row.title.trim(),
    };
    const suggestions = new Map<number, { id: number; code: string; field: string; proposal: unknown; evidence: string | null; source: string | null }[]>();
    for (const { id, eventId, code, field, proposal, evidence, source, status } of findings) {
      if (status !== ContentFindingStatus.SUGGESTED) continue;
      const row = byId.get(eventId)!;
      if (code === "field" && !EMPTY[field]?.(row)) continue;
      if (code === "source_schedule" && new Date((proposal as { startsAt: string }).startsAt).getTime() === row.startsAt.getTime()) continue;
      const list = suggestions.get(eventId) ?? [];
      list.push({ id, code, field, proposal, evidence, source });
      suggestions.set(eventId, list);
    }
    const stateCounts: Record<IssueState, number> = { review: 0, processing: 0, unavailable: 0, failed: 0 };
    const states = await this.locations?.statesOf(rows);
    const decidedKeys = new Set(decided.map((row) => pairKey(row.eventAId, row.eventBId)));
    const duplicates = findDuplicatePairs(events, decidedKeys);
    const counts: Partial<Record<IssueCode | "duplicate", number>> = { duplicate: duplicates.length };
    const assessed = events.map((event) => {
      const location = states && locationState(states.get(event.id), isLocatable(placeOf(event)));
      const issues = assessEvent(event, location)
        .map((issue) => ({ ...issue, state: issueState(issue, location), fingerprint: issueFingerprint(issue) }))
        .filter((issue) => !dismissed.has(`${event.id}:${issue.code}:${issue.fingerprint}`));
      for (const issue of issues) {
        counts[issue.code] = (counts[issue.code] ?? 0) + 1;
        stateCounts[issue.state] += 1;
      }
      return { ...summary(event), issues, suggestions: suggestions.get(event.id) ?? [] };
    });
    return {
      generatedAt: now.toISOString(),
      since: since.toISOString(),
      total: events.length,
      truncated: events.length === MAX_EVENTS,
      counts,
      states: stateCounts,
      corrected: findings.filter((row) => row.status === ContentFindingStatus.APPLIED).map((row) => ({
        id: row.id, eventId: row.eventId, title: byId.get(row.eventId)!.title, code: row.code, field: row.field,
        value: row.proposal, previous: row.previous, evidence: row.evidence, at: row.updatedAt,
      })),
      events: assessed.filter((event) => event.issues.length > 0 || event.suggestions.length > 0),
      duplicates: duplicates.map((pair) => ({ score: Math.round(pair.score * 100) / 100, reasons: pair.reasons, a: summary(pair.a), b: summary(pair.b) })),
    };
  }

  /**
   * An operator's verdict that two events are different. Kept in the same
   * table as the duplicate queue (/admin/duplicates), so either screen stops
   * proposing the pair. Neither event is touched.
   */
  async dismissPair(eventAId: number, eventBId: number) {
    const { low, high } = await this.pair(eventAId, eventBId);
    return this.prisma.$transaction(async (tx) => {
      await this.lockEvents(tx, low, high);
      const existing = await this.decision(tx, low, high);
      // A decision already taken (here, in another tab, or in the duplicate queue) stands.
      if (existing && existing.status !== DuplicateStatus.OPEN) return { eventAId: low, eventBId: high, status: existing.status };
      await this.record(tx, low, high, DuplicateStatus.DISMISSED, "Nije duplikat (Kvaliteta sadržaja)");
      return { eventAId: low, eventBId: high, status: DuplicateStatus.DISMISSED };
    });
  }

  /**
   * An operator's verdict that two events are the same one: the surplus event
   * is archived — never deleted, so it can be restored from the editor — and
   * the pair is recorded as merged. The archive goes through the editor's own
   * status change, which revalidates the public pages. Nothing happens
   * without this explicit request; a pair already judged different is
   * refused rather than overruled from here, and so is keeping an event that
   * is itself archived (a stale screen, or another tab that chose the other
   * survivor), which would leave neither public.
   *
   * Decisions on the same events are serialized: a dismissal or a second
   * archive arriving meanwhile waits, then sees this one.
   */
  async archiveDuplicate({ keepId, archiveId }: { keepId: number; archiveId: number }, userId?: number) {
    const { low, high } = await this.pair(keepId, archiveId);
    return this.prisma.$transaction(async (tx) => {
      await this.lockEvents(tx, low, high);
      const existing = await this.decision(tx, low, high);
      if (existing?.status === DuplicateStatus.DISMISSED) {
        throw new ConflictException("Ovaj par je već označen kao „nisu duplikati”. Višak arhivirajte u uređivaču ako ste se predomislili.");
      }
      const kept = await tx.event.findUniqueOrThrow({ where: { id: keepId }, select: { status: true } });
      if (kept.status === EventStatus.ARCHIVED) {
        throw new ConflictException(`Događaj #${keepId} koji zadržavate već je arhiviran. Osvježite stranicu i provjerite koji događaj ostaje.`);
      }
      // On its own connection: this transaction holds only the advisory locks, never the event's row.
      await this.admin.setEventStatus(archiveId, EventStatus.ARCHIVED, userId);
      await this.record(tx, low, high, DuplicateStatus.MERGED, `Duplikat: arhiviran #${archiveId}, zadržan #${keepId} (Kvaliteta sadržaja)`);
      return { eventAId: low, eventBId: high, status: DuplicateStatus.MERGED, archivedId: archiveId };
    }, { timeout: 20_000 });
  }

  /** One lock per event, taken in id order, so decisions on pairs that share an event never interleave. */
  private lockEvents(tx: Prisma.TransactionClient, low: number, high: number) {
    return lockDuplicateDecision(tx, low, high);
  }

  private decision(tx: Prisma.TransactionClient, low: number, high: number) {
    return tx.eventDuplicateCandidate.findUnique({ where: { eventAId_eventBId: { eventAId: low, eventBId: high } }, select: { status: true } });
  }

  private async pair(eventAId: number, eventBId: number) {
    if (eventAId === eventBId) throw new BadRequestException("Događaj ne može biti duplikat samog sebe.");
    const [low, high] = eventAId < eventBId ? [eventAId, eventBId] : [eventBId, eventAId];
    const found = await this.prisma.event.count({ where: { id: { in: [low, high] } } });
    if (found !== 2) throw new NotFoundException("Događaj nije pronađen.");
    return { low, high };
  }

  /** An archive's reason names the event archived and the one kept, so it replaces the matcher's on an existing row; a dismissal leaves that one in place. */
  private record(tx: Prisma.TransactionClient, low: number, high: number, status: DuplicateStatus, reason: string) {
    return tx.eventDuplicateCandidate.upsert({
      where: { eventAId_eventBId: { eventAId: low, eventBId: high } },
      update: status === DuplicateStatus.MERGED ? { status, reason } : { status },
      create: { eventAId: low, eventBId: high, score: 0, reason, status },
    });
  }
}
