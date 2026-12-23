import { createHash } from "crypto";
import { BadRequestException, ConflictException, HttpException, HttpStatus, Injectable, Logger, NotFoundException } from "@nestjs/common";
import { EmailContactSource, EventSourceStatus, EventSourceType, EventStatus, Prisma } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { AiEventParserService, MAX_PARSE_IMAGES, ParsedEventCandidate, ParsedSourceResult } from "../ai-parser/ai-event-parser.service";
import { candidateNeedsReview } from "../ai-parser/date-evidence";
import { dropPastCandidates, flagAlreadyImported } from "../ai-parser/candidate-filters";
import { parseFailureReason, parsedWithEvidence, pendingSourceJson, readEvidence, SCREENSHOT_MEDIA_TYPES, submissionKey, withoutInlinePoster } from "../ai-parser/source-evidence";
import { DuplicatesService } from "../duplicates/duplicates.service";
import { assertManualTitle, EventsService } from "../events/events.service";
import { RevalidateService } from "../admin/revalidate.service";
import { AdminService } from "../admin/admin.service";
import { OrganizerService } from "../organizers/organizer.service";
import { OrganizerEventDto, pickOrganizerEventInput } from "../organizers/organizer.dto";
import { ScreenshotInputDto } from "../ai-parser/screenshot.dto";
import { compareExtraction, sendExtractionFeedback } from "../observability/extraction-feedback";
import { afterCommitTelemetry } from "../observability/after-commit";
import { estimateCostUsd, type UsageInfo } from "../observability/ai-trace";
import { captureServerEvent } from "../observability/posthog";
import { PDF_LIMITS, readPdf, textChunks, type PdfReading } from "./pdf-document";
import { fetchSourcePage, isFacebookUrl } from "./source-page";
import { correctedFields, fieldOrigins } from "./field-origins";
import { dailyLimitMessage, isStaleRun, MEDIA_TEXT_CHARS, organizerDailyLimit, PDF_SUPPLEMENT_CHARS, zagrebDayStart } from "./intake-limits";
import type { AdminIntakeSubmitDto, OrganizerIntakeItemDto, StartIntakeDto } from "./ai-intake.dto";

/** Who asks. An organizer acts only for the organizer on their account; an admin for anyone. */
export type IntakeActor =
  | { channel: "organizer"; organizerId: number; userId: number; email?: string }
  | { channel: "admin"; userId: number };

/** Same content from the same person within this window is one submission (a resend, a double tap). */
const SUBMISSION_DEDUPE_MS = 24 * 60 * 60 * 1000;
/** Duplicate checks run per pending candidate on every read; beyond this they are skipped and said so. */
const MAX_DUPLICATE_CHECKS = 30;

type IntakeMeta = {
  channel: "organizer" | "admin";
  /** Who reviews the candidates: the organizer themself, or the admin queue. */
  reviewer: "organizer" | "admin";
  userId: number;
  inputs: { images: number; pdf: boolean; url: boolean; text: boolean };
  /** What the person should know about how their input was read (a part not read, and why). */
  notices?: string[];
};

type StoredCandidate = ParsedSourceResult["candidates"][number];

export type IntakeItemResult = {
  candidateIndex: number;
  status: "created" | "already" | "failed";
  eventId?: number;
  eventStatus?: string;
  error?: string;
};

const sha = (value: string) => createHash("sha256").update(value).digest("hex");

function inputKind(meta: IntakeMeta["inputs"]): string {
  const kinds = [meta.images ? "image" : "", meta.pdf ? "pdf" : "", meta.url ? "url" : "", meta.text ? "text" : ""].filter(Boolean);
  return kinds.length === 1 ? kinds[0] : "mixed";
}

/** A short failure code for telemetry; never the provider's message. */
function errorCode(error: unknown): string {
  const status = error && typeof error === "object" && "getStatus" in error && typeof (error as { getStatus: unknown }).getStatus === "function"
    ? (error as { getStatus: () => number }).getStatus() : undefined;
  if (status === 422) return "refused";
  if (status === 502) return "unreadable";
  if (status === 503) return "unavailable";
  if (status === 400) return "rejected_input";
  const name = error instanceof Error ? error.name : "";
  if (/timeout/i.test(name) || /timed? ?out/i.test(error instanceof Error ? error.message : "")) return "timeout";
  return "error";
}

/**
 * AI-first event creation: one path from a source (poster, screenshots, PDF,
 * link, text) to reviewed events, shared by organizers and admins.
 *
 *   start   → persist the source (and the PDF) first, count the run against
 *             the daily limit, answer at once; the model runs after the answer
 *   read    → state (processing / ready / failed), candidates with what was
 *             extracted, uncertain and missing, duplicate warnings, quota
 *   retry   → a failed run again, under the same limit
 *   submit  → selected candidates become events, each in its own transaction,
 *             idempotent per candidate (a resend reports "already")
 *
 * The organizer path never changes moderation: events are created exactly as
 * a hand-filled organizer form creates them (pending review, or published for
 * a trusted organizer), through the same notifications. The admin path reuses
 * the source review's own import, one candidate at a time.
 */
@Injectable()
export class AiIntakeService {
  private readonly logger = new Logger("AiIntakeService");
  /** Runs in flight in this process, so tests (and shutdown) can wait for them. */
  private readonly inFlight = new Map<number, Promise<void>>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly parser: AiEventParserService,
    private readonly duplicates: DuplicatesService,
    private readonly events: EventsService,
    private readonly organizers: OrganizerService,
    private readonly admin: AdminService,
    private readonly revalidate: RevalidateService,
  ) {}

  // ---------------------------------------------------------------- start

  async start(actor: IntakeActor, dto: StartIntakeDto, document?: { buffer: Buffer; mimetype?: string; size?: number }) {
    const sourceUrl = dto.sourceUrl?.trim() || undefined;
    const text = dto.text?.trim() || undefined;
    const screenshots = (dto.screenshots ?? [])
      .filter((shot, index, all) => all.findIndex((other) => other.base64 === shot.base64) === index)
      .slice(0, MAX_PARSE_IMAGES);
    if (document && document.mimetype && document.mimetype !== "application/pdf") throw new BadRequestException("Podržan je samo PDF dokument.");
    if (!sourceUrl && !text && !screenshots.length && !document) throw new BadRequestException("Dodajte plakat, PDF, poveznicu ili tekst.");
    // Read together with an image or a PDF, text has a smaller budget; it is refused, never cut.
    if (text && document && text.length > PDF_SUPPLEMENT_CHARS) {
      throw new BadRequestException("Uz PDF tekst može imati najviše 8.000 znakova. Skratite ga ili ga pošaljite zasebno.");
    }
    if (text && text.length > MEDIA_TEXT_CHARS && screenshots.length) {
      throw new BadRequestException("Uz sliku tekst može imati najviše 12.000 znakova. Skratite ga ili ga pošaljite zasebno.");
    }
    if (isFacebookUrl(sourceUrl) && !text && !screenshots.length && !document) {
      throw new BadRequestException("Facebook poveznicu nije moguće pouzdano pročitati. Dodajte snimku zaslona ili plakat, ili zalijepite tekst objave.");
    }

    // A PDF is read and checked before anything is stored or counted: a file
    // over the limits is refused with its reason, and costs nothing.
    const pdf: PdfReading | undefined = document ? await readPdf(document.buffer) : undefined;
    // With images, the PDF goes to the model as the document itself, in the
    // same call as the images (a text-only reading would leave them out).
    if (pdf && screenshots.length && pdf.pageCount > PDF_LIMITS.maxVisualPages) {
      throw new BadRequestException(`Uz slike PDF može imati najviše ${PDF_LIMITS.maxVisualPages} stranica. Pošaljite PDF bez slika ili ga podijelite.`);
    }

    const sourceImageUrls = screenshots.map((shot) => shot.imageUrl).filter((url): url is string => Boolean(url));
    const contentKey = submissionKey({ sourceUrl, rawText: text, screenshots: screenshots.map((shot) => shot.base64), sourceImageUrls });
    const key = sha(`${contentKey}:${pdf?.sha256 ?? ""}:${dto.contextHint?.trim() ?? ""}`);
    const meta: IntakeMeta = {
      channel: actor.channel,
      reviewer: actor.channel,
      userId: actor.userId,
      inputs: { images: screenshots.length, pdf: Boolean(pdf), url: Boolean(sourceUrl), text: Boolean(text) },
    };
    // Images without a stored copy are kept inline, so a retry or a manual
    // fallback can still show them.
    const unstored = screenshots.filter((shot) => !shot.imageUrl && SCREENSHOT_MEDIA_TYPES.has(shot.mediaType)).map(({ base64, mediaType }) => ({ base64, mediaType }));

    const outcome = await this.prisma.$transaction(async (tx) => {
      const owner = actor.channel === "organizer" ? `o${actor.organizerId}` : `a${actor.userId}`;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`ai-intake:${owner}:${key}`}, 0))`;
      const existing = await tx.eventSource.findFirst({
        where: {
          createdAt: { gte: new Date(Date.now() - SUBMISSION_DEDUPE_MS) },
          AND: [
            { parsedJson: { path: ["submissionKey"], equals: key } },
            { parsedJson: { path: ["intake", "userId"], equals: actor.userId } },
          ],
          ...(actor.channel === "organizer" ? { organizerId: actor.organizerId } : { organizerId: null }),
        },
        orderBy: { id: "desc" },
      });
      if (existing) return { sourceId: existing.id, created: false as const };

      await this.reserveRun(tx, actor);
      const source = await tx.eventSource.create({
        data: {
          organizerId: actor.channel === "organizer" ? actor.organizerId : null,
          type: sourceUrl ? EventSourceType.URL : EventSourceType.MANUAL,
          sourceUrl,
          rawText: text,
          parsedJson: { ...pendingSourceJson(sourceUrl, { submissionKey: key, sourceImageUrls, pendingScreenshots: unstored }), intake: meta, contextHint: dto.contextHint?.trim() || undefined } as object,
          confidence: 0,
          status: EventSourceStatus.NEW,
        },
      });
      if (pdf && document) {
        await tx.sourceDocument.create({
          data: {
            eventSourceId: source.id, mediaType: "application/pdf", sizeBytes: pdf.sizeBytes, pageCount: pdf.pageCount,
            sha256: pdf.sha256, readMode: pdf.readMode, textChars: pdf.textChars, bytes: new Uint8Array(document.buffer),
          },
        });
      }
      const run = await tx.aiIntakeRun.create({
        data: {
          eventSourceId: source.id, organizerId: actor.channel === "organizer" ? actor.organizerId : null, userId: actor.userId,
          channel: actor.channel, inputKind: inputKind(meta.inputs), status: "running",
        },
      });
      return { sourceId: source.id, runId: run.id, created: true as const };
    });

    if (outcome.created) {
      captureServerEvent("ai_intake_started", { channel: actor.channel, input_kind: inputKind(meta.inputs), image_count: screenshots.length, has_pdf: Boolean(pdf), pdf_pages: pdf?.pageCount, pdf_read_mode: pdf?.readMode, has_url: Boolean(sourceUrl), has_text: Boolean(text) }, { userId: actor.userId });
      this.launch(outcome.sourceId, outcome.runId, screenshots, pdf, document?.buffer);
    }
    return { ...(await this.read(actor, outcome.sourceId)), alreadySubmitted: !outcome.created };
  }

  /**
   * Counts the run against the organizer's daily limit, under a per-organizer
   * lock so two concurrent submissions cannot both take the last one. Every
   * run counts, failed ones too: each one may have cost a model call.
   */
  private async reserveRun(tx: Prisma.TransactionClient, actor: IntakeActor) {
    if (actor.channel !== "organizer") return;
    const limit = organizerDailyLimit();
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`ai-intake-quota:${actor.organizerId}`}, 0))`;
    const used = await tx.aiIntakeRun.count({ where: { organizerId: actor.organizerId, createdAt: { gte: zagrebDayStart() } } });
    if (used >= limit) {
      captureServerEvent("ai_intake_limit_reached", { channel: "organizer", limit, used }, { userId: actor.userId });
      throw new HttpException({ statusCode: HttpStatus.TOO_MANY_REQUESTS, message: dailyLimitMessage(limit), code: "ai_daily_limit" }, HttpStatus.TOO_MANY_REQUESTS);
    }
  }

  async quota(actor: IntakeActor) {
    if (actor.channel !== "organizer") return null;
    const limit = organizerDailyLimit();
    const used = await this.prisma.aiIntakeRun.count({ where: { organizerId: actor.organizerId, createdAt: { gte: zagrebDayStart() } } });
    return { limit, used, remaining: Math.max(0, limit - used) };
  }

  // -------------------------------------------------------------- process

  private launch(sourceId: number, runId: number, screenshots?: ScreenshotInputDto[], pdf?: PdfReading, pdfBytes?: Buffer) {
    const job = this.process(sourceId, runId, screenshots, pdf, pdfBytes)
      .catch((error) => this.logger.error(`ai intake ${sourceId} crashed: ${error instanceof Error ? error.message : String(error)}`))
      .finally(() => this.inFlight.delete(sourceId));
    this.inFlight.set(sourceId, job);
  }

  /** Waits for a run started in this process; resolves at once when there is none. */
  async settled(sourceId: number): Promise<void> {
    await this.inFlight.get(sourceId);
  }

  private async process(sourceId: number, runId: number, screenshotsIn?: ScreenshotInputDto[], pdfIn?: PdfReading, pdfBytesIn?: Buffer) {
    const started = Date.now();
    const source = await this.prisma.eventSource.findUniqueOrThrow({ where: { id: sourceId }, include: { document: true } });
    const json = (source.parsedJson ?? {}) as Record<string, unknown>;
    const meta = json.intake as IntakeMeta;
    const evidence = readEvidence(source.parsedJson);
    const contextHint = typeof json.contextHint === "string" ? json.contextHint : undefined;

    // A retry reads what was stored: inline images and the PDF.
    const screenshots = screenshotsIn?.length
      ? screenshotsIn.map(({ base64, mediaType }) => ({ base64, mediaType }))
      : [...(evidence.pendingScreenshots ?? []), ...(await this.storedImages(evidence.sourceImageUrls ?? []))].slice(0, MAX_PARSE_IMAGES);
    let pdf = pdfIn;
    let pdfBytes = pdfBytesIn;
    if (!pdf && source.document) {
      pdfBytes = Buffer.from(source.document.bytes);
      pdf = await readPdf(pdfBytes);
    }

    let modelCalls = 0;
    let costUsd = 0;
    let costKnown = true;
    const telemetry = {
      operation: `${meta.channel}.ai_intake`,
      ids: { event_source_id: sourceId },
      contentOrigin: (source.sourceUrl && !source.rawText && !screenshots.length && !pdf ? "third_party" : "request_input") as "third_party" | "request_input",
      onUsage: (info: UsageInfo) => {
        modelCalls += 1;
        const cost = estimateCostUsd(info.model, info.usage);
        if (cost) costUsd += cost.total; else costKnown = false;
      },
    };

    try {
      const sourceUrl = source.sourceUrl ?? undefined;
      let rawText = source.rawText ?? undefined;
      let rawHtml: string | undefined;
      const warnings: string[] = [];
      const notices: string[] = [];
      if (sourceUrl && !isFacebookUrl(sourceUrl)) {
        const page = await fetchSourcePage(this.parser, sourceUrl, { crawlListing: !screenshots.length && !pdf, logger: this.logger, logLabel: "ai intake" });
        rawHtml = page.rawHtml;
        if (page.rawText) rawText = [source.rawText, page.rawText].filter(Boolean).join("\n\n---\n\n");
        warnings.push(...page.warnings);
      }

      let result: ParsedSourceResult;
      const longText = !pdf && !screenshots.length && rawText && rawText.length > PDF_LIMITS.windowChars ? textChunks(rawText) : undefined;
      if (longText && longText.length > PDF_LIMITS.maxWindows) {
        throw new BadRequestException(`Tekst je predug za jednu obradu. Podijelite ga na manje dijelove; ništa se ne skraćuje automatski.`);
      }
      if (longText) {
        result = await this.parser.parseTextWindowsWithLlm({ windows: longText, contextHint, telemetry });
      } else if (pdf?.readMode === "text" && !screenshots.length) {
        // The PDF's own text, read window by window; what the person typed
        // and the page behind a link go along as supplementary context.
        const fullSupplement = [source.rawText, rawHtml ? this.parser.textForFingerprint(rawHtml) : undefined].filter(Boolean).join("\n\n");
        if (fullSupplement.length > PDF_SUPPLEMENT_CHARS) notices.push("Uz PDF je pročitan samo početak stranice s poveznice (prvih 8.000 znakova).");
        const supplement = fullSupplement.slice(0, PDF_SUPPLEMENT_CHARS) || undefined;
        result = await this.parser.parseTextWindowsWithLlm({ windows: pdf.windows, supplementText: supplement, contextHint, telemetry });
      } else {
        if ((screenshots.length || pdf) && (rawText?.length ?? 0) > MEDIA_TEXT_CHARS) {
          notices.push("Uz slike ili PDF pročitan je samo početak teksta stranice (prvih 12.000 znakova).");
        }
        result = (!screenshots.length && !pdf && rawHtml && this.parser.extractJsonLdEvents(rawHtml, sourceUrl ?? ""))
          || await this.parser.parseBatchWithLlm({
            rawText, rawHtml, sourceUrl, contextHint, telemetry,
            screenshots,
            documents: pdf && pdfBytes ? [{ base64: pdfBytes.toString("base64") }] : undefined,
          });
      }
      result = dropPastCandidates(result);
      result = await flagAlreadyImported(this.prisma, this.duplicates, result);
      if (warnings.length) result.candidates.forEach((candidate) => candidate.warnings.push(...warnings));

      const confidence = result.candidates.length ? result.candidates.reduce((sum, c) => sum + c.confidence, 0) / result.candidates.length : 0;
      const status = result.candidates.some(candidateNeedsReview) ? EventSourceStatus.NEEDS_REVIEW : EventSourceStatus.PARSED;
      const durationMs = Date.now() - started;
      const current = await this.finishRun(sourceId, runId,
        { parsedJson: { ...parsedWithEvidence(result, { ...evidence, parseError: undefined }), intake: { ...meta, notices: notices.length ? notices : undefined }, contextHint } as object, confidence, status },
        { status: "succeeded", candidateCount: result.candidates.length, modelCalls, durationMs, costUsd: costKnown && modelCalls ? costUsd : null, finishedAt: new Date() });
      if (!current) return;
      const origins = result.candidates.map(fieldOrigins);
      captureServerEvent("ai_intake_processed", {
        channel: meta.channel, input_kind: inputKind(meta.inputs), outcome: "succeeded",
        candidates: result.candidates.length, duration_ms: durationMs, model_calls: modelCalls,
        cost_usd: costKnown && modelCalls ? Math.round(costUsd * 10000) / 10000 : undefined,
        pdf_read_mode: pdf?.readMode, pdf_pages: pdf?.pageCount,
        missing_fields: origins.reduce((sum, o) => sum + o.missing.length, 0),
        uncertain_fields: origins.reduce((sum, o) => sum + o.uncertain.length, 0),
        year_assumed: origins.filter((o) => o.yearAssumed).length,
        already_imported: result.candidates.filter((c) => (c as StoredCandidate)._existingEventId).length,
      }, { userId: meta.userId });
    } catch (error) {
      const durationMs = Date.now() - started;
      const code = errorCode(error);
      // The source stays, with everything needed for a retry or for the
      // manual form: only the reason is recorded, never the provider's text.
      const current = await this.finishRun(sourceId, runId,
        { parsedJson: { ...pendingSourceJson(source.sourceUrl ?? undefined, { ...evidence, parseError: parseFailureReason(error) }), intake: meta, contextHint } as object, confidence: 0, status: EventSourceStatus.NEEDS_REVIEW },
        { status: "failed", errorCode: code, modelCalls, durationMs, costUsd: costKnown && modelCalls ? costUsd : null, finishedAt: new Date() });
      if (!current) return;
      captureServerEvent("ai_intake_processed", { channel: meta.channel, input_kind: inputKind(meta.inputs), outcome: "failed", error_code: code, duration_ms: durationMs, model_calls: modelCalls }, { userId: meta.userId });
    }
  }

  /**
   * Writes a run's outcome only while it is still the source's live run. A run
   * declared stale and retried may still finish later; its result must not
   * overwrite the newer run's candidates (or events already linked to them).
   * Returns false when the result was discarded.
   */
  private async finishRun(sourceId: number, runId: number, source: Prisma.EventSourceUpdateInput, run: Prisma.AiIntakeRunUpdateInput): Promise<boolean> {
    const written = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "EventSource" WHERE "id" = ${sourceId} FOR UPDATE`;
      const latest = await tx.aiIntakeRun.findFirst({ where: { eventSourceId: sourceId }, orderBy: { id: "desc" }, select: { id: true, status: true } });
      if (latest?.id !== runId || latest.status !== "running") return false;
      await tx.eventSource.update({ where: { id: sourceId }, data: source });
      await tx.aiIntakeRun.update({ where: { id: runId }, data: run });
      return true;
    });
    if (!written) {
      // The cost was spent all the same; it stays on the (already failed) run.
      await this.prisma.aiIntakeRun.update({ where: { id: runId }, data: { modelCalls: run.modelCalls, costUsd: run.costUsd, durationMs: run.durationMs } }).catch(() => undefined);
      captureServerEvent("ai_intake_processed", { outcome: "discarded_late" }, undefined);
    }
    return written;
  }

  /** Stored posters, re-read for a retry; one that can no longer be fetched is skipped. */
  private async storedImages(urls: string[]) {
    const images: { base64: string; mediaType: string }[] = [];
    for (const url of urls.slice(0, MAX_PARSE_IMAGES)) {
      const image = await this.admin.fetchStoredPoster(url);
      if (image) images.push(image);
    }
    return images;
  }

  // ------------------------------------------------------------------ read

  private async loadOwned(actor: IntakeActor, id: number, db: Prisma.TransactionClient = this.prisma) {
    const source = await db.eventSource.findUnique({
      where: { id },
      include: { document: { select: { pageCount: true, sizeBytes: true, readMode: true } }, intakeRuns: { orderBy: { id: "desc" }, take: 1 } },
    });
    const intake = (source?.parsedJson as Record<string, unknown> | null)?.intake as IntakeMeta | undefined;
    // Another organizer's source is "not found", not "forbidden": its existence is not theirs to learn.
    if (!source || !intake) throw new NotFoundException("Unos nije pronađen.");
    if (actor.channel === "organizer" && source.organizerId !== actor.organizerId) throw new NotFoundException("Unos nije pronađen.");
    return source;
  }

  async read(actor: IntakeActor, id: number) {
    const source = await this.loadOwned(actor, id);
    const json = (withoutInlinePoster(source.parsedJson) ?? {}) as Record<string, unknown>;
    const evidence = readEvidence(source.parsedJson);
    const run = source.intakeRuns[0];
    const stale = isStaleRun(run);
    const state = run?.status === "running" && !stale ? "processing" : evidence.parseError || stale ? "failed" : "ready";
    const candidates = Array.isArray(json.candidates) ? (json.candidates as StoredCandidate[]) : [];
    let checks = 0;
    const view = await Promise.all(candidates.map(async (candidate, index) => {
      const pending = !candidate._status || candidate._status === "pending";
      const check = pending && state === "ready" && checks++ < MAX_DUPLICATE_CHECKS && candidate.title && candidate.startsAt
        ? await this.duplicates.check({
            title: candidate.title, startsAt: candidate.startsAt, endsAt: candidate.endsAt || undefined, isAllDay: candidate.isAllDay,
            occurrences: candidate.occurrences?.map((o) => ({ startsAt: o.startsAt, endsAt: o.endsAt ?? undefined, isAllDay: o.isAllDay })),
            cityName: candidate.city || undefined, venueName: candidate.venueName || undefined, address: candidate.address || undefined,
          }, actor.channel === "organizer" ? actor.organizerId : undefined).catch(() => ({ matches: [], hiddenMatch: false }))
        : { matches: [], hiddenMatch: false };
      return {
        index,
        status: candidate._status ?? "pending",
        eventId: candidate._eventId,
        title: candidate.title, description: candidate.description, startsAt: candidate.startsAt, endsAt: candidate.endsAt,
        isAllDay: candidate.isAllDay ?? false, occurrences: candidate.occurrences ?? [],
        city: candidate.city, venueName: candidate.venueName, address: candidate.address, category: candidate.category,
        isFree: candidate.isFree, priceText: candidate.priceText, ticketUrl: candidate.ticketUrl, imageUrl: candidate.imageUrl,
        sourceUrl: candidate.sourceUrl, lat: candidate.lat, lng: candidate.lng,
        warnings: candidate.warnings ?? [],
        origins: fieldOrigins(candidate),
        duplicates: check.matches,
        hiddenDuplicate: check.hiddenMatch,
      };
    }));
    const meta = json.intake as IntakeMeta;
    return {
      id: source.id,
      state,
      error: state === "failed" ? evidence.parseError ?? "Obrada je prekinuta. Pokušajte ponovno ili unesite događaj ručno." : undefined,
      channel: meta.channel,
      inputs: meta.inputs,
      notices: state === "ready" ? meta.notices ?? [] : [],
      sourceUrl: source.sourceUrl,
      text: source.rawText,
      images: evidence.sourceImageUrls ?? [],
      inlineImages: (evidence.pendingScreenshots ?? []).length,
      document: source.document ? { pageCount: source.document.pageCount, sizeBytes: source.document.sizeBytes, readMode: source.document.readMode } : null,
      createdAt: source.createdAt,
      candidates: view,
      duplicateChecksSkipped: Math.max(0, view.filter((c) => c.status === "pending").length - MAX_DUPLICATE_CHECKS),
      quota: await this.quota(actor),
    };
  }

  async documentFile(actor: IntakeActor, id: number) {
    await this.loadOwned(actor, id);
    const doc = await this.prisma.sourceDocument.findUnique({ where: { eventSourceId: id } });
    if (!doc) throw new NotFoundException("Izvor nema PDF.");
    return { bytes: Buffer.from(doc.bytes), mediaType: doc.mediaType };
  }

  /** Image n of those kept without a hosted copy, for the review's preview of the source. */
  async inlineImage(actor: IntakeActor, id: number, n: number) {
    const source = await this.loadOwned(actor, id);
    const image = readEvidence(source.parsedJson).pendingScreenshots?.[n];
    if (!image) throw new NotFoundException("Slika nije pronađena.");
    return { bytes: Buffer.from(image.base64, "base64"), mediaType: image.mediaType };
  }

  // ----------------------------------------------------------------- retry

  async retry(actor: IntakeActor, id: number) {
    const runId = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "EventSource" WHERE "id" = ${id} FOR UPDATE`;
      const source = await this.loadOwned(actor, id, tx);
      const run = source.intakeRuns[0];
      const stale = isStaleRun(run);
      if (run?.status === "running" && !stale) throw new ConflictException("Obrada je već u tijeku.");
      if (!readEvidence(source.parsedJson).parseError && !stale) throw new ConflictException("Ovaj unos je već obrađen.");
      if (stale) await tx.aiIntakeRun.update({ where: { id: run.id }, data: { status: "failed", errorCode: "interrupted", finishedAt: new Date() } });
      await this.reserveRun(tx, actor);
      const meta = (source.parsedJson as Record<string, unknown>).intake as IntakeMeta;
      const created = await tx.aiIntakeRun.create({
        data: { eventSourceId: id, organizerId: actor.channel === "organizer" ? actor.organizerId : null, userId: actor.userId, channel: actor.channel, inputKind: inputKind(meta.inputs), status: "running" },
      });
      return created.id;
    });
    captureServerEvent("ai_intake_retried", { channel: actor.channel }, { userId: actor.userId });
    this.launch(id, runId);
    return this.read(actor, id);
  }

  // ---------------------------------------------------------------- submit

  /**
   * Turns the organizer's selected candidates into events, one transaction
   * per candidate, so one refused event never undoes the others. A candidate
   * that already became an event reports "already" with that event: the
   * request can be repeated safely after a timeout or a partial failure.
   */
  async submitOrganizer(actor: Extract<IntakeActor, { channel: "organizer" }>, id: number, items: OrganizerIntakeItemDto[]) {
    await this.loadOwned(actor, id);
    const organizer = await this.prisma.organizer.findUniqueOrThrow({ where: { id: actor.organizerId } });
    const status = organizer.status === "TRUSTED" ? EventStatus.PUBLISHED : EventStatus.PENDING_REVIEW;
    const results: IntakeItemResult[] = [];
    const created: { id: number; title: string; slug: string; startsAt: Date; cityName: string | null }[] = [];
    let corrected = 0;
    let edited = 0;
    let duplicateOverrides = 0;
    const seen = new Set<number>();

    for (const item of items) {
      if (seen.has(item.candidateIndex)) continue;
      seen.add(item.candidateIndex);
      try {
        const outcome = await this.prisma.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT "id" FROM "EventSource" WHERE "id" = ${id} FOR UPDATE`;
          const source = await this.loadOwned(actor, id, tx);
          const result = source.parsedJson as unknown as ParsedSourceResult;
          const candidate = result.candidates?.[item.candidateIndex] as StoredCandidate | undefined;
          if (!candidate) throw new BadRequestException("Kandidat ne postoji.");
          if (candidate._status === "created") return { already: true as const, eventId: candidate._eventId };
          if (candidate._status === "ignored") throw new ConflictException("Ovaj događaj ste uklonili s popisa.");
          const input = pickOrganizerEventInput(item.event);
          assertManualTitle(input.title, "create");
          const event = await this.events.createFromDto(input, { organizerId: actor.organizerId, status, sourceType: "ORGANIZER_FORM", createdByUserId: actor.userId }, tx);
          const saved = await tx.event.findUniqueOrThrow({ where: { id: event.id }, include: { city: true, category: true, venue: true, occurrences: true } });
          const final = {
            title: saved.title, description: input.description, startsAt: saved.startsAt.toISOString(), endsAt: saved.endsAt?.toISOString() ?? null,
            isAllDay: saved.isAllDay, city: saved.city?.name ?? saved.cityName ?? "", venueName: input.venueName ?? "", address: input.address ?? "",
            category: saved.category?.slug ?? "", isFree: input.isFree ?? null, priceText: input.priceText ?? "", ticketUrl: input.ticketUrl ?? "", imageUrl: input.imageUrl ?? "",
            occurrences: saved.occurrences.map((o) => ({ startsAt: o.startsAt.toISOString() })),
          };
          const changed = correctedFields(candidate, final);
          let feedback;
          try {
            feedback = compareExtraction({ ai: candidate, final, decision: changed.length ? "approved_with_edits" : "approved", sourceText: undefined });
          } catch { feedback = undefined; }
          const candidates = result.candidates.map((c, i) => (i === item.candidateIndex ? { ...c, _status: "created" as const, _eventId: event.id, _corrected: changed, ...(feedback ? { _feedback: feedback } : {}) } : c));
          const allDone = candidates.every((c) => c._status === "created" || c._status === "ignored");
          await tx.eventSource.update({ where: { id }, data: { parsedJson: { ...(source.parsedJson as object), candidates } as object, status: allDone ? EventSourceStatus.LINKED : source.status } });
          return { already: false as const, event, changed, feedback, ai: candidate._ai, flagged: Boolean(candidate._existingEventId) };
        }, { timeout: 60000 });
        if (outcome.already) {
          results.push({ candidateIndex: item.candidateIndex, status: "already", eventId: outcome.eventId });
          continue;
        }
        results.push({ candidateIndex: item.candidateIndex, status: "created", eventId: outcome.event.id, eventStatus: status });
        created.push(outcome.event);
        // The organizer funnel counts every submitted event as event_submitted,
        // whichever way it was entered; the same shape as the manual form's.
        captureServerEvent("event_submitted", { outcome: "success", channel: "organizer", input: "ai_intake", route: "POST /api/organizer/ai-intake/:id/submit", result_id: outcome.event.id, result_status: status }, { userId: actor.userId, role: "ORGANIZER" });
        corrected += outcome.changed.length;
        if (outcome.flagged) duplicateOverrides += 1;
        if (outcome.changed.length) edited += 1;
        if (outcome.feedback) {
          const sent = { feedback: outcome.feedback, ai: outcome.ai, ids: { eventSourceId: id, candidateIndex: item.candidateIndex, eventId: outcome.event.id } };
          afterCommitTelemetry(() => sendExtractionFeedback(sent));
        }
        try { await this.duplicates.detectForEvent(outcome.event.id); } catch { /* advisory */ }
      } catch (error) {
        results.push({ candidateIndex: item.candidateIndex, status: "failed", error: this.itemError(error) });
      }
    }

    // Created inside a transaction, so createFromDto's own revalidation (a
    // published event, or a new event at a venue with public events) is not
    // run; one revalidation covers the whole batch.
    if (created.length) {
      try { await this.revalidate.revalidate("events"); } catch { /* already committed */ }
    }
    if (created.length) await this.organizers.notifyIntakeEvents(created, organizer, status, actor.email, actor.userId);
    const summary = this.summary(results);
    captureServerEvent("ai_intake_submitted", { channel: "organizer", ...summary, corrected_fields: corrected, edited_events: edited, duplicate_overrides: duplicateOverrides, event_status: status }, { userId: actor.userId });
    return { results, summary, source: await this.read(actor, id) };
  }

  /**
   * The admin's batch: each selected candidate through the source review's
   * own import (row lock, organizer, taxonomy, feedback, revalidation,
   * duplicate detection, organizer notice), one at a time.
   */
  async submitAdmin(userId: number, id: number, dto: AdminIntakeSubmitDto) {
    const source = await this.prisma.eventSource.findUnique({ where: { id }, select: { id: true, parsedJson: true } });
    if (!source) throw new NotFoundException("Izvor nije pronađen.");
    if (dto.organizerId && !(await this.prisma.organizer.findUnique({ where: { id: dto.organizerId }, select: { id: true } }))) {
      throw new BadRequestException("Organizator nije pronađen.");
    }
    const results: IntakeItemResult[] = [];
    const seen = new Set<number>();
    for (const item of dto.items) {
      if (seen.has(item.candidateIndex)) continue;
      seen.add(item.candidateIndex);
      try {
        const stored = (source.parsedJson as unknown as ParsedSourceResult | null)?.candidates?.[item.candidateIndex];
        // A date the source does not state (or a year it leaves out) is never
        // published in bulk: the editor confirms it on the candidate itself.
        if (!item.candidate && stored && !(stored as StoredCandidate)._status && fieldOrigins(stored).confirmDate) {
          throw new BadRequestException("Datum nije potvrđen izvorom. Provjerite ga i kreirajte ovaj događaj pojedinačno.");
        }
        const { event } = await this.admin.createEventFromSource(id, item.candidateIndex, item.candidate, dto.publish === true, userId, dto.organizerId);
        results.push({ candidateIndex: item.candidateIndex, status: "created", eventId: event.id, eventStatus: event.status });
      } catch (error) {
        const existing = error instanceof ConflictException ? await this.createdEventId(id, item.candidateIndex) : undefined;
        results.push(existing
          ? { candidateIndex: item.candidateIndex, status: "already", eventId: existing }
          : { candidateIndex: item.candidateIndex, status: "failed", error: this.itemError(error) });
      }
    }
    const summary = this.summary(results);
    captureServerEvent("ai_intake_submitted", { channel: "admin", ...summary, published: dto.publish === true, assigned_organizer: Boolean(dto.organizerId) }, { userId });
    return { results, summary };
  }

  private async createdEventId(id: number, index: number) {
    const source = await this.prisma.eventSource.findUnique({ where: { id }, select: { parsedJson: true } });
    const candidate = (source?.parsedJson as unknown as ParsedSourceResult | null)?.candidates?.[index] as StoredCandidate | undefined;
    return candidate?._status === "created" ? candidate._eventId : undefined;
  }

  /** The person's own words for one refused item: the validation message, or a general one. */
  private itemError(error: unknown): string {
    if (error instanceof HttpException) {
      const response = error.getResponse();
      const message = typeof response === "string" ? response : (response as { message?: unknown }).message;
      const text = Array.isArray(message) ? message.join(" ") : typeof message === "string" ? message : "";
      if (text) return text;
    }
    this.logger.warn(`ai intake item failed: ${error instanceof Error ? error.message : String(error)}`);
    return "Događaj nije spremljen zbog neočekivane greške. Pokušajte ponovno.";
  }

  private summary(results: IntakeItemResult[]) {
    return {
      requested: results.length,
      created: results.filter((r) => r.status === "created").length,
      already: results.filter((r) => r.status === "already").length,
      failed: results.filter((r) => r.status === "failed").length,
    };
  }

  // ---------------------------------------------------------------- ignore

  /** The organizer removes candidates from their list (not events, past ones, already listed…). */
  async ignore(actor: Extract<IntakeActor, { channel: "organizer" }>, id: number, indexes: number[]) {
    const unique = [...new Set(indexes)];
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "EventSource" WHERE "id" = ${id} FOR UPDATE`;
      const source = await this.loadOwned(actor, id, tx);
      const result = source.parsedJson as unknown as ParsedSourceResult;
      if (!Array.isArray(result.candidates)) throw new BadRequestException("Unos nema događaja.");
      for (const index of unique) if (index < 0 || index >= result.candidates.length) throw new BadRequestException("Kandidat ne postoji.");
      const candidates = result.candidates.map((c, i) => (unique.includes(i) && c._status !== "created" ? { ...c, _status: "ignored" as const } : c));
      const allDone = candidates.every((c) => c._status === "created" || c._status === "ignored");
      await tx.eventSource.update({ where: { id }, data: { parsedJson: { ...(source.parsedJson as object), candidates } as object, status: allDone ? EventSourceStatus.LINKED : source.status } });
    });
    captureServerEvent("ai_intake_candidates_removed", { channel: "organizer", count: unique.length }, { userId: actor.userId });
    return this.read(actor, id);
  }

  /** The organizer chose the manual form instead (after a failure, or by choice): recorded for abandonment analysis. */
  async recordManualFallback(actor: IntakeActor, id: number, reason: string) {
    await this.loadOwned(actor, id);
    captureServerEvent("ai_intake_manual_fallback", { channel: actor.channel, reason: /^[a-z_]{1,32}$/.test(reason) ? reason : "other" }, { userId: actor.userId });
    return { ok: true };
  }

  /** For the organizer's list: their recent AI-first submissions with open candidates. */
  async listOpen(actor: Extract<IntakeActor, { channel: "organizer" }>) {
    const sources = await this.prisma.eventSource.findMany({
      where: { organizerId: actor.organizerId, createdAt: { gte: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000) }, parsedJson: { path: ["intake", "channel"], equals: "organizer" } },
      select: {
        id: true, createdAt: true, parsedJson: true, sourceUrl: true,
        intakeRuns: { orderBy: { id: "desc" }, take: 1, select: { status: true, createdAt: true } },
      },
      orderBy: { id: "desc" },
      take: 20,
    });
    const now = Date.now();
    return sources.map((source) => {
      const candidates = ((source.parsedJson as unknown as ParsedSourceResult)?.candidates ?? []) as StoredCandidate[];
      const run = source.intakeRuns[0];
      const processing = run?.status === "running" && !isStaleRun(run, now);
      return {
        id: source.id,
        createdAt: source.createdAt,
        title: candidates[0]?.title || source.sourceUrl || "AI unos",
        candidates: candidates.length,
        open: candidates.filter((c) => !c._status || c._status === "pending").length,
        processing,
        failed: !processing && (Boolean(readEvidence(source.parsedJson).parseError) || run?.status === "running"),
      };
    }).filter((row) => row.open > 0 || row.failed || row.processing);
  }
}

