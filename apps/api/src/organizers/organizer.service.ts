import { LocationsService } from "../locations/locations.service";
import { RevalidateService } from "../admin/revalidate.service";
import { BadRequestException, ForbiddenException, Injectable, Logger, Optional, ServiceUnavailableException } from "@nestjs/common";
import { EventRevisionsService } from "../event-revisions/event-revisions.service";
import { EventStatus, EventSourceStatus, EventSourceType, EmailContactSource } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { assertManualTitle, EventsService } from "../events/events.service";
import { recordEventDeletion } from "../events/event-deletion";
import { AiEventParserService, MAX_PARSE_IMAGES, ParsedEventCandidate, ParsedSourceResult } from "../ai-parser/ai-event-parser.service";
import { candidateNeedsReview } from "../ai-parser/date-evidence";
import { dropPastCandidates, flagAlreadyImported } from "../ai-parser/candidate-filters";
import { parseFailureReason, parsedWithEvidence, pendingSourceJson, readEvidence, SCREENSHOT_MEDIA_TYPES, submissionKey, withoutInlinePoster } from "../ai-parser/source-evidence";
import { DuplicatesService } from "../duplicates/duplicates.service";
import { EmailService } from "../email/email.service";
import { formatHrDate } from "../email/format-date";
import { ResendContactsService } from "../contacts/resend-contacts.service";
import { OrganizerEventDto, OrganizerProfileDto, SubmitSourceDto, pickOrganizerEventInput } from "./organizer.dto";
import { fetchSourcePage, isFacebookUrl } from "../ai-intake/source-page";

/** Same organizer + same content within this window is treated as a retry of one submission. */
const SUBMISSION_DEDUPE_MS = 24 * 60 * 60 * 1000;

@Injectable()
export class OrganizerService {
  private readonly logger = new Logger("OrganizerService");
  constructor(
    private readonly prisma: PrismaService,
    private readonly events: EventsService,
    private readonly parser: AiEventParserService,
    private readonly duplicates: DuplicatesService,
    private readonly email: EmailService,
    private readonly contacts: ResendContactsService,
    private readonly revalidate: RevalidateService,
    @Optional() private readonly revisions?: EventRevisionsService,
    @Optional() private readonly locations?: LocationsService,
  ) {}

  profile(organizerId: number) {
    return this.prisma.organizer.findUnique({ where: { id: organizerId } });
  }

  async updateProfile(organizerId: number, dto: OrganizerProfileDto) {
    const result = await this.prisma.organizer.update({ where: { id: organizerId }, data: dto });
    await this.revalidate.revalidate("events");
    return result;
  }

  listEvents(organizerId: number) {
    return this.prisma.event.findMany({
      where: { organizerId },
      include: {
        city: true,
        category: true,
        venue: true,
        categories: { include: { category: true } },
        occurrences: { orderBy: [{ startsAt: "asc" }, { id: "asc" }] },
        revisions: { where: { status: "PENDING" }, select: { id: true, version: true, submittedAt: true }, take: 1 },
      },
      orderBy: { startsAt: "asc" },
    });
  }

  /** organizerId always comes from the authenticated user, never the body;
   *  status is derived from that organizer's own trust level. */
  async createEvent(organizerId: number, dto: OrganizerEventDto, organizerEmail?: string, userId?: number) {
    assertManualTitle(dto.title, "create");
    const organizer = await this.prisma.organizer.findUniqueOrThrow({ where: { id: organizerId } });
    const status = organizer.status === "TRUSTED" ? EventStatus.PUBLISHED : EventStatus.PENDING_REVIEW;
    const event = await this.events.createFromDto(pickOrganizerEventInput(dto), { organizerId, status, sourceType: "ORGANIZER_FORM", createdByUserId: userId });

    await this.notifyEventCreated(event, organizer.name, status, organizerEmail);

    // ResendContactsService guarantees this never throws; the try/catch here
    // is a second guard so event creation can never fail even if that
    // guarantee is ever broken.
    try {
      await this.contacts.syncEventSubmitter(organizerEmail, EmailContactSource.EVENT_SUBMISSION, organizer, userId);
    } catch {
      // intentionally swallowed — see comment above
    }

    return event;
  }

  /**
   * Notices for events an organizer created from one AI-first submission.
   * One event is announced exactly as a hand-filled form announces it; a
   * batch gets one summary to the organizer and one to the admins instead of
   * an e-mail per event. Never throws.
   */
  async notifyIntakeEvents(
    events: { id: number; title: string; slug: string; startsAt: Date; cityName: string | null }[],
    organizer: { id: number; name: string; status: string },
    status: typeof EventStatus.PUBLISHED | typeof EventStatus.PENDING_REVIEW,
    organizerEmail?: string,
    userId?: number,
  ): Promise<void> {
    try {
      if (events.length === 1) {
        await this.notifyEventCreated(events[0], organizer.name, status, organizerEmail);
      } else if (events.length > 1) {
        const first = events[0];
        const label = `${events.length} događaja (${first.title} i drugi)`;
        const sends: Promise<unknown>[] = [];
        if (organizerEmail) {
          sends.push(this.email.sendEventSubmitted(organizerEmail, { eventTitle: label, organizerEventUrl: `${this.email.webUrl}/organizer/events`, webUrl: this.email.webUrl }, first.id));
        }
        sends.push(status === EventStatus.PENDING_REVIEW
          ? this.email.sendAdminNewSubmission({
              titleOrSource: label, entityLabel: "unos", organizerLabel: organizer.name, sourceTypeLabel: "Organizator — AI unos",
              adminReviewUrl: `${this.email.webUrl}/admin/events`, webUrl: this.email.webUrl,
            }, first.id)
          : this.email.sendAdminAutoPublished({
              title: label, organizerName: organizer.name, adminEventUrl: `${this.email.webUrl}/admin/events`,
              publicEventUrl: `${this.email.webUrl}/eventi/${first.slug}`, webUrl: this.email.webUrl,
            }, first.id));
        await Promise.allSettled(sends);
      }
      await this.contacts.syncEventSubmitter(organizerEmail, EmailContactSource.EVENT_SUBMISSION, organizer, userId);
    } catch {
      // notification and contact failures never fail the events already created
    }
  }

  /** Never throws — organizer/admin notification failures must never fail event creation.
   *  The two emails are independent, so they go out together: one failing must
   *  not cost the other, and awaiting them in turn added a provider round-trip
   *  to every submission. */
  private async notifyEventCreated(
    event: { id: number; title: string; slug: string; startsAt: Date; cityName: string | null },
    organizerName: string,
    status: typeof EventStatus.PUBLISHED | typeof EventStatus.PENDING_REVIEW,
    organizerEmail?: string
  ): Promise<void> {
    const toOrganizer = async () => {
      if (!organizerEmail) return;
      const emailData = {
        eventTitle: event.title,
        eventDateLabel: formatHrDate(event.startsAt),
        eventLocationLabel: event.cityName || undefined,
        webUrl: this.email.webUrl,
      };
      if (status === EventStatus.PUBLISHED) {
        await this.email.sendEventPublished(
          organizerEmail,
          { ...emailData, publicEventUrl: `${this.email.webUrl}/eventi/${event.slug}` },
          event.id
        );
      } else {
        await this.email.sendEventSubmitted(
          organizerEmail,
          { ...emailData, organizerEventUrl: `${this.email.webUrl}/organizer/events/${event.id}` },
          event.id
        );
      }
    };
    const toAdmin = async () => {
      if (status === EventStatus.PENDING_REVIEW) {
        await this.email.sendAdminNewSubmission(
          {
            titleOrSource: event.title,
            entityLabel: "događaj",
            organizerLabel: organizerName,
            sourceTypeLabel: "Organizator — ručni unos",
            adminReviewUrl: `${this.email.webUrl}/admin/events/${event.id}`,
            webUrl: this.email.webUrl,
          },
          event.id
        );
      } else {
        await this.email.sendAdminAutoPublished({ title: event.title, organizerName,
          adminEventUrl: `${this.email.webUrl}/admin/events/${event.id}`,
          publicEventUrl: `${this.email.webUrl}/eventi/${event.slug}`, webUrl: this.email.webUrl }, event.id);
      }
    };
    // EmailService.send* already catches provider errors; allSettled guards
    // against an unexpected failure in the data prepared above.
    await Promise.allSettled([toOrganizer(), toAdmin()]);
  }

  async deleteEvent(organizerId: number, id: number, userId?: number) {
    const event = await this.prisma.event.findFirst({ where: { id, organizerId } });
    if (!event) throw new BadRequestException("Event not found for organizer");
    if (event.status !== "PENDING_REVIEW" && event.status !== "DRAFT") {
      throw new ForbiddenException("Možete obrisati samo evente na pregledu ili nacrte.");
    }
    // An organizer deleting their own submission is counted the same way an
    // admin deletion is, and attributed to them. Unlinking the sources runs
    // inside the same transaction: a failed delete must not leave sources
    // detached from an event that still exists.
    return this.prisma.$transaction(async (tx) => {
      await tx.eventSource.updateMany({ where: { eventId: id }, data: { eventId: null } });
      await recordEventDeletion(tx, id, userId);
      return tx.event.delete({ where: { id } });
    });
  }

  async updateEvent(organizerId: number, id: number, dto: OrganizerEventDto, userId?: number) {
    assertManualTitle(dto.title, "edit");
    const event = await this.prisma.event.findFirst({ where: { id, organizerId } });
    if (!event) throw new BadRequestException("Event not found for organizer");
    if (this.revisions) return this.revisions.saveOrganizerEdit(id, organizerId, userId, pickOrganizerEventInput(dto));
    if (event.status === EventStatus.PUBLISHED || event.publishedAt) throw new ServiceUnavailableException("Pregled izmjena trenutačno nije dostupan.");
    return this.events.updateEvent(id, { ...pickOrganizerEventInput(dto), status: EventStatus.PENDING_REVIEW });
  }

  async submitSource(organizerId: number, dto: SubmitSourceDto, organizerEmail?: string, userId?: number) {
    const sourceUrl = dto.sourceUrl?.trim() || undefined;
    let rawText = dto.rawText?.trim() || undefined;
    // One or more posters/screenshots (EVT-07); the legacy single fields map to the first.
    const screenshots = [
      ...(dto.screenshotBase64 && dto.screenshotMediaType ? [{ base64: dto.screenshotBase64, mediaType: dto.screenshotMediaType, imageUrl: dto.sourceImageUrl || undefined }] : []),
      ...(dto.screenshots ?? []).map((shot) => ({ base64: shot.base64, mediaType: shot.mediaType, imageUrl: shot.imageUrl || undefined })),
    ].filter((shot, index, all) => all.findIndex((other) => other.base64 === shot.base64) === index).slice(0, MAX_PARSE_IMAGES);
    const hasScreenshot = screenshots.length > 0;
    const isFacebook = isFacebookUrl(sourceUrl);

    if (isFacebook && !rawText && !hasScreenshot) {
      throw new BadRequestException("Facebook link se ne može pouzdano pročitati. Uploadajte screenshot/plakat ili zalijepite tekst opisa.");
    }

    if (!sourceUrl && !rawText && !hasScreenshot) {
      throw new BadRequestException("Dodajte link, tekst ili screenshot/plakat.");
    }

    // Fetch URL content unless it's Facebook (parser handles FB warning itself).
    // A listing page (many event sub-links, no dates in text) is read through
    // its event pages instead.
    let rawHtml: string | undefined;
    const fetchWarnings: string[] = [];
    if (sourceUrl && !isFacebook) {
      const page = await fetchSourcePage(this.parser, sourceUrl, { crawlListing: !hasScreenshot, logger: this.logger, logLabel: "organizer submission" });
      rawHtml = page.rawHtml;
      if (page.rawText) rawText = page.rawText;
      fetchWarnings.push(...page.warnings);
    }

    const useLlm = Boolean(dto.useLlm || hasScreenshot || isFacebook);
    const sourceImageUrls = screenshots.map((shot) => shot.imageUrl).filter((url): url is string => Boolean(url));
    const key = submissionKey({ sourceUrl, rawText: dto.rawText?.trim() || undefined, screenshots: screenshots.map((shot) => shot.base64), sourceImageUrls });

    // Persist before parsing (P1-B): an AI outage, timeout or bad response must
    // never lose what the organizer sent. The same content from the same
    // organizer within a day resolves to one row, so retries and double
    // submits cannot create duplicates.
    const { source: stored, created } = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`source:${organizerId}:${key}`}, 0))`;
      const existing = await tx.eventSource.findFirst({
        where: { organizerId, createdAt: { gte: new Date(Date.now() - SUBMISSION_DEDUPE_MS) }, parsedJson: { path: ["submissionKey"], equals: key } },
        orderBy: { id: "desc" },
      });
      if (existing) return { source: existing, created: false };
      const source = await tx.eventSource.create({
        data: {
          organizerId,
          type: sourceUrl ? EventSourceType.URL : EventSourceType.MANUAL,
          sourceUrl,
          rawText,
          rawHtml,
          parsedJson: pendingSourceJson(sourceUrl, { submissionKey: key, sourceImageUrls }) as object,
          confidence: 0,
          status: EventSourceStatus.NEW,
        },
      });
      return { source, created: true };
    });

    const evidence = readEvidence(stored.parsedJson);
    // A retry only re-runs a parse that previously failed; a parsed or
    // in-flight submission is returned as it is.
    if (!created && !evidence.parseError) return { ...stored, parseStatus: stored.status === EventSourceStatus.NEW ? "processing" : "parsed", alreadySubmitted: true };

    // Images without a stored copy are kept inline so review, supplements and
    // retries can re-read them (EVT-07/08); uploaded ones are re-read by URL.
    const unstored = screenshots.filter((shot) => !shot.imageUrl && SCREENSHOT_MEDIA_TYPES.has(shot.mediaType)).map(({ base64, mediaType }) => ({ base64, mediaType }));
    const keptEvidence = { ...evidence, pendingScreenshots: unstored.length ? unstored : evidence.pendingScreenshots };

    let source: typeof stored;
    let parseStatus: "parsed" | "pending_review";
    try {
      let result = (!hasScreenshot && rawHtml && this.parser.extractJsonLdEvents(rawHtml, sourceUrl ?? ""))
        || (useLlm
          ? await this.parser.parseBatchWithLlm({
              rawText,
              rawHtml,
              sourceUrl,
              screenshots: screenshots.map(({ base64, mediaType }) => ({ base64, mediaType })),
              contextHint: dto.contextHint,
              telemetry: { operation: "organizer.submission", ids: { event_source_id: stored.id }, contentOrigin: sourceUrl ? "third_party" : "request_input" },
            })
          : await this.parser.parseBatch({ rawText, rawHtml, sourceUrl }));
      result = dropPastCandidates(result);
      result = await flagAlreadyImported(this.prisma, this.duplicates, result);
      result = (await this.locations?.placeCandidates(result)) ?? result;

      if (fetchWarnings.length) {
        result.candidates.forEach((c) => c.warnings.push(...fetchWarnings));
      }

      const { confidence, status } = this.sourceMetaFromResult(result, isFacebook);
      source = await this.prisma.eventSource.update({
        where: { id: stored.id },
        data: { parsedJson: parsedWithEvidence(result, keptEvidence) as object, confidence, status },
      });
      parseStatus = "parsed";
    } catch (error) {
      // Keep the submission for manual review or an admin re-parse. Poster
      // bytes are kept only when there is no uploaded copy to re-read.
      const pendingScreenshots = keptEvidence.pendingScreenshots;
      source = await this.prisma.eventSource.update({
        where: { id: stored.id },
        data: {
          parsedJson: pendingSourceJson(sourceUrl, { ...evidence, pendingScreenshots, parseError: parseFailureReason(error) }) as object,
          confidence: 0,
          status: EventSourceStatus.NEEDS_REVIEW,
        },
      });
      parseStatus = "pending_review";
    }

    if (!created) return { ...source, parseStatus, alreadySubmitted: true };

    const firstCandidate = parseStatus === "parsed" ? (source.parsedJson as ParsedSourceResult).candidates[0] : undefined;
    const titleOrSource = firstCandidate?.title || sourceUrl || "Zaprimljeni sadržaj";

    await this.notifySourceSubmitted(source.id, organizerId, titleOrSource, firstCandidate, sourceUrl, organizerEmail);

    if (organizerEmail) {
      try {
        const organizer = await this.prisma.organizer.findUnique({ where: { id: organizerId } });
        await this.contacts.syncEventSubmitter(organizerEmail, EmailContactSource.SOURCE_SUBMISSION, organizer, userId);
      } catch {
        // ResendContactsService guarantees this never throws; this try/catch
        // is a second guard so source submission can never fail even if that
        // guarantee is ever broken.
      }
    }

    return { ...source, parseStatus, alreadySubmitted: false };
  }

  /** Never throws — organizer/admin notification failures must never fail source submission. */
  private async notifySourceSubmitted(
    sourceId: number,
    organizerId: number,
    titleOrSource: string,
    firstCandidate: ParsedEventCandidate | undefined,
    sourceUrl: string | undefined,
    organizerEmail?: string
  ): Promise<void> {
    try {
      if (organizerEmail) {
        await this.email.sendEventSubmitted(
          organizerEmail,
          {
            eventTitle: titleOrSource,
            eventDateLabel: firstCandidate?.startsAt ? formatHrDate(new Date(firstCandidate.startsAt)) : undefined,
            eventLocationLabel: firstCandidate?.city || undefined,
            organizerEventUrl: `${this.email.webUrl}/organizer/events`,
            webUrl: this.email.webUrl,
          }
        );
      }

      const organizer = await this.prisma.organizer.findUnique({ where: { id: organizerId } });
      await this.email.sendAdminNewSubmission(
        {
          titleOrSource,
          entityLabel: "događaj",
          organizerLabel: organizer?.name,
          sourceTypeLabel: sourceUrl ? "Organizator — poveznica" : "Organizator — sadržaj",
          adminReviewUrl: `${this.email.webUrl}/admin/sources/${sourceId}`,
          warningsCount: firstCandidate?.warnings.length,
          webUrl: this.email.webUrl,
        },
        sourceId
      );
    } catch {
      // EmailService.send* already catches provider errors; this guards against
      // an unexpected failure in the data prepared above so it can never bubble up.
    }
  }

  async listSources(organizerId: number) {
    const sources = await this.prisma.eventSource.findMany({
      where: { organizerId },
      select: {
        id: true,
        sourceUrl: true,
        rawText: true,
        status: true,
        confidence: true,
        createdAt: true,
        parsedJson: true,
      },
      orderBy: { createdAt: "desc" },
    });
    // Old computed hints may predate disclosure rules. Never return another
    // organizer's private record ID from historical parser metadata.
    // AI-first submissions the organizer reviews themself are listed apart
    // (GET organizer/ai-intake), not as requests waiting for the admin. Filtered
    // here, not in SQL: a JSON-path NOT would also drop rows without the key.
    return sources.filter(source => (source.parsedJson as { intake?: { reviewer?: unknown } } | null)?.intake?.reviewer !== "organizer").map(source => {
      const parsed = withoutInlinePoster(source.parsedJson) as { candidates?: Record<string, unknown>[]; _existingEventId?: unknown } | null;
      if (!parsed || typeof parsed !== "object") return source;
      const { _existingEventId: _rootHint, ...safeParsed } = parsed;
      if (!Array.isArray(parsed.candidates)) return { ...source, parsedJson: safeParsed };
      return { ...source, parsedJson: { ...safeParsed, candidates: parsed.candidates.map(candidate => {
        const { _existingEventId: _hint, ...content } = candidate; return content;
      }) } };
    });
  }

  private sourceMetaFromResult(result: ParsedSourceResult, forceReview = false): { confidence: number; status: "PARSED" | "NEEDS_REVIEW" } {
    const confidence = result.candidates.length
      ? result.candidates.reduce((sum, candidate) => sum + candidate.confidence, 0) / result.candidates.length
      : 0;
    // Same bar as the admin ingestion path: an unconfirmed or ambiguous
    // date/time is flagged even when every required field came through.
    const needsReview = forceReview || result.candidates.some(candidateNeedsReview);
    return { confidence, status: needsReview ? "NEEDS_REVIEW" : "PARSED" };
  }
}
