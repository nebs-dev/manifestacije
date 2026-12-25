import { DuplicateInput, duplicateSlots, probableDuplicate, publicDuplicate, titleSimilarity } from "./duplicate-matching";
import { ConflictException, Injectable } from "@nestjs/common";
import { DuplicateStatus, Prisma } from "@prisma/client";
import { lockDuplicateDecision } from "./decision-lock";
import { PrismaService } from "../prisma/prisma.service";

@Injectable()
export class DuplicatesService {
  constructor(private readonly prisma: PrismaService) {}

  async candidates(input: DuplicateInput, excludeId?: number) {
    if (input.cityId && !input.cityName) {
      const city = await this.prisma.city.findUnique({ where: { id: input.cityId }, select: { name: true } });
      input = { ...input, cityName: city?.name };
    }
    const slots = duplicateSlots(input);
    if (!input.title?.trim() || !slots.length) return [];
    const from = new Date(Math.min(...slots.map(row => row.start.getTime())) - 86400000);
    const to = new Date(Math.max(...slots.map(row => row.end.getTime())) + 86400000);
    const events = await this.prisma.event.findMany({ where: {
      ...(excludeId ? { id: { not: excludeId } } : {}),
      AND: [
        { status: { not: "REJECTED" } },
        { OR: [{ status: { not: "ARCHIVED" } }, { publishedAt: { not: null } }] },
        { OR: [
          { startsAt: { gte: from, lte: to } }, { startsAt: { lte: to }, endsAt: { gte: from } },
          { occurrences: { some: { OR: [{ startsAt: { gte: from, lte: to } }, { startsAt: { lte: to }, endsAt: { gte: from } }] } } },
        ] },
      ],
    }, include: { venue: true, city: true, occurrences: true } });
    return events.flatMap(event => { const match = probableDuplicate(input, event); return match ? [{ event, ...match }] : []; })
      .sort((a, b) => b.score - a.score || a.event.id - b.event.id);
  }

  /** Read-only. Private matches produce only a boolean, never IDs, scores,
   * reasons, dates, location or counts in an organizer response. */
  async check(input: DuplicateInput, organizerId?: number) {
    const found = await this.candidates(input);
    const visible = found.filter(row => organizerId === undefined || publicDuplicate(row.event) || row.event.organizerId === organizerId);
    return { matches: visible.slice(0, 5).map(({ event, score, reasons, startsAt, endsAt, isAllDay, kind }) => ({
      id: event.id, title: event.title, startsAt, endsAt, isAllDay,
      cityName: event.city?.name || event.cityName || null, venueName: event.venue?.name || null,
      address: event.venue?.address || event.address || null, score, reasons, kind,
      href: organizerId === undefined ? `/admin/events/${event.id}` : event.organizerId === organizerId ? `/organizer/events/${event.id}` : `/eventi/${encodeURIComponent(event.slug)}`,
    })), hiddenMatch: visible.length < found.length };
  }

  async detectForEvent(eventId: number) {
    const event = await this.prisma.event.findUnique({ where: { id: eventId }, include: { venue: true, city: true, occurrences: true } });
    if (!event || event.status === "REJECTED") return [];
    const matches = await this.candidates({ ...event, cityName: event.city?.name || event.cityName, venueName: event.venue?.name }, eventId);
    if (!matches.length) return [];
    const rows = matches.map(({ event: other, score, reasons }) => ({ eventAId: Math.min(event.id, other.id), eventBId: Math.max(event.id, other.id), score, reason: reasons.join(" · ") }));
    // One statement for all pairs. A decision is never changed here, and a
    // merged pair keeps its reason: it records which event was archived and
    // which one stayed.
    return this.prisma.$queryRaw<{ id: number }[]>`
      INSERT INTO "EventDuplicateCandidate" AS pair ("eventAId", "eventBId", "score", "reason", "updatedAt")
      VALUES ${Prisma.join(rows.map((row) => Prisma.sql`(${row.eventAId}, ${row.eventBId}, ${row.score}, ${row.reason}, now() AT TIME ZONE 'UTC')`))}
      ON CONFLICT ("eventAId", "eventBId") DO UPDATE SET
        "score" = EXCLUDED."score",
        "reason" = CASE WHEN pair."status" = 'MERGED' THEN pair."reason" ELSE EXCLUDED."reason" END,
        "updatedAt" = EXCLUDED."updatedAt"
      RETURNING pair."id"`;
  }

  list() {
    return this.prisma.eventDuplicateCandidate.findMany({ include: { eventA: true, eventB: true }, orderBy: { createdAt: "desc" } });
  }

  merge(id: number) {
    return this.decide(id, DuplicateStatus.MERGED);
  }

  dismiss(id: number) {
    return this.decide(id, DuplicateStatus.DISMISSED);
  }

  /**
   * A queue decision, under the same per-event locks as the content-quality
   * screen: it waits for a decision under way, and a pair already decided the
   * other way is refused, never silently overruled. Repeating it is harmless.
   */
  private decide(id: number, status: DuplicateStatus) {
    return this.prisma.$transaction(async (tx) => {
      const row = await tx.eventDuplicateCandidate.findUniqueOrThrow({ where: { id }, select: { eventAId: true, eventBId: true } });
      await lockDuplicateDecision(tx, row.eventAId, row.eventBId);
      const current = await tx.eventDuplicateCandidate.findUniqueOrThrow({ where: { id } });
      if (current.status === status) return current;
      if (current.status !== DuplicateStatus.OPEN) {
        throw new ConflictException(current.status === DuplicateStatus.MERGED
          ? "Ovaj par je već riješen kao duplikat. Osvježite stranicu."
          : "Ovaj par je već označen kao „nisu duplikati”. Osvježite stranicu.");
      }
      return tx.eventDuplicateCandidate.update({ where: { id }, data: { status } });
    });
  }

  titleSimilarity(a: string, b: string) { return titleSimilarity(a, b); }
}
