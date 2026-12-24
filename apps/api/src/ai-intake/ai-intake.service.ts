import { LocationsService } from "../locations/locations.service";
import { candidatePlace, pointAfterEdit, validPoint } from "../locations/place";
import { createHash } from "crypto";
import { BadRequestException, BeforeApplicationShutdown, ConflictException, HttpException, HttpStatus, Injectable, Logger, NotFoundException, Optional } from "@nestjs/common";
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
import { UploadsService } from "../admin/uploads.service";
import { OrganizerEventDto, pickOrganizerEventInput } from "../organizers/organizer.dto";
import { ScreenshotInputDto } from "../ai-parser/screenshot.dto";
import { compareExtraction, sendExtractionFeedback } from "../observability/extraction-feedback";
import { afterCommitTelemetry } from "../observability/after-commit";
import { estimateCostUsd, type UsageInfo } from "../observability/ai-trace";
import { captureServerEvent } from "../observability/posthog";
import { PDF_LIMITS, readPdf, textChunks, type PdfReading } from "./pdf-document";
import { fetchSourcePage, isFacebookUrl } from "./source-page";
import { correctedFields, fieldOrigins, unconfirmedDate } from "./field-origins";
import { dailyLimitMessage, isStaleRun, MEDIA_TEXT_CHARS, organizerDailyLimit, PDF_SUPPLEMENT_CHARS, zagrebDayStart } from "./intake-limits";
import type { AdminIntakeSubmitDto, OrganizerIntakeItemDto, SharedFieldsDto, StartIntakeDto } from "./ai-intake.dto";
import { applyShared, filledShared, type SharedField } from "./shared-fields";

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
/** An inline image's identity, stable while the list around it changes. */
const imageKey = (base64: string) => sha(base64).slice(0, 24);
/** Hosted copies of inline images, by imageKey. */
function keptImagesOf(parsedJson: unknown): Record<string, string> {
  const kept = (parsedJson as { keptImages?: unknown } | null)?.keptImages;
  return kept && typeof kept === "object" && !Array.isArray(kept) ? (kept as Record<string, string>) : {};
}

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
export class AiIntakeService implements BeforeApplicationShutdown {
  private readonly logger = new Logger("AiIntakeService");
  /** Runs in flight in this process, by source, so tests and shutdown can wait for them. */
  private readonly inFlight = new Map<number, { runId: number; job: Promise<void> }>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly parser: AiEventParserService,
    private readonly duplicates: DuplicatesService,
    private readonly events: EventsService,
    private readonly organizers: OrganizerService,
    private readonly admin: AdminService,
    private readonly revalidate: RevalidateService,
    private readonly uploads: UploadsService,
    @Optional() private readonly locations?: LocationsService,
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

    // An admin can record where pasted text came from (the old manual e-mail
    // form); an organizer's submission never carries it.
    const email = actor.channel === "admin" ? { subject: dto.emailSubject?.trim() || undefined, from: dto.emailFrom?.trim() || undefined } : {};
    const contextHint = dto.contextHint?.trim() || email.subject;
    const sourceImageUrls = screenshots.map((shot) => shot.imageUrl).filter((url): url is string => Boolean(url));
    const contentKey = submissionKey({ sourceUrl, rawText: text, screenshots: screenshots.map((shot) => shot.base64), sourceImageUrls });
    // The sender is appended only when there is one, so every other key stays as it was before e-mail details existed.
    const key = sha(`${contentKey}:${pdf?.sha256 ?? ""}:${contextHint ?? ""}${email.from ? `:${email.from}` : ""}`);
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
          type: email.subject || email.from ? EventSourceType.EMAIL : sourceUrl ? EventSourceType.URL : EventSourceType.MANUAL,
          sourceUrl,
          rawText: text,
          rawEmailSubject: email.subject,
          rawEmailFrom: email.from,
          // The editor sent it: it does not wait in the unread list.
          adminViewedAt: actor.channel === "admin" ? new Date() : undefined,
          parsedJson: { ...pendingSourceJson(sourceUrl, { submissionKey: key, sourceImageUrls, pendingScreenshots: unstored }), intake: meta, contextHint } as object,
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
      // A retry of a stale run replaces the entry; the old job must not remove the new one.
      .finally(() => { if (this.inFlight.get(sourceId)?.runId === runId) this.inFlight.delete(sourceId); });
    this.inFlight.set(sourceId, { runId, job });
  }

  /** Waits for a run started in this process; resolves at once when there is none. */
  async settled(sourceId: number): Promise<void> {
    await this.inFlight.get(sourceId)?.job;
  }

  /**
   * On SIGTERM (a deploy, a restart) the runs this process is still reading
   * would otherwise stay "processing" until the 30-minute stale cut-off. They
   * get a short grace to finish; the rest are marked interrupted at once, with
   * the source kept, so the person can retry straight away. A run that still
   * answers afterwards is discarded by finishRun, like a stale one.
   */
  async beforeApplicationShutdown() {
    await this.interruptInFlight(Number(process.env.AI_INTAKE_SHUTDOWN_GRACE_MS ?? 5000));
  }

  async interruptInFlight(graceMs: number) {
    const running = [...this.inFlight.entries()];
    if (!running.length) return;
    if (graceMs > 0) await Promise.race([Promise.allSettled(running.map(([, entry]) => entry.job)), new Promise((resolve) => setTimeout(resolve, graceMs))]);
    for (const [sourceId, entry] of running) {
      if (this.inFlight.get(sourceId)?.runId !== entry.runId) continue;
      try {
        const source = await this.prisma.eventSource.findUnique({ where: { id: sourceId } });
        if (!source) continue;
        const json = (source.parsedJson ?? {}) as Record<string, unknown>;
        const evidence = readEvidence(source.parsedJson);
        const reason = "Obrada je prekinuta ponovnim pokretanjem poslužitelja. Izvor je spremljen; pokušajte ponovno ili unesite događaj ručno.";
        const written = await this.finishRun(sourceId, entry.runId,
          { parsedJson: { ...pendingSourceJson(source.sourceUrl ?? undefined, { ...evidence, parseError: reason }), intake: json.intake, contextHint: json.contextHint } as object, confidence: 0, status: EventSourceStatus.NEEDS_REVIEW },
          { status: "failed", errorCode: "interrupted", finishedAt: new Date() }, false);
        if (written) captureServerEvent("ai_intake_processed", { outcome: "failed", error_code: "interrupted" }, undefined);
      } catch (error) {
        this.logger.warn(`ai intake ${sourceId}: could not mark interrupted (${error instanceof Error ? error.message : String(error)})`);
      }
    }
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
      result = (await this.locations?.placeCandidates(result)) ?? result;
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
  private async finishRun(sourceId: number, runId: number, source: Prisma.EventSourceUpdateInput, run: Prisma.AiIntakeRunUpdateInput, recordLate = true): Promise<boolean> {
    const written = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "EventSource" WHERE "id" = ${sourceId} FOR UPDATE`;
      const latest = await tx.aiIntakeRun.findFirst({ where: { eventSourceId: sourceId }, orderBy: { id: "desc" }, select: { id: true, status: true } });
      if (latest?.id !== runId || latest.status !== "running") return false;
      // Hosted copies of inline images made while the run was going (manual
      // form) outlive it: the outcome is written over the source's JSON.
      const before = await tx.eventSource.findUniqueOrThrow({ where: { id: sourceId }, select: { parsedJson: true } });
      const kept = keptImagesOf(before.parsedJson);
      const data = Object.keys(kept).length && source.parsedJson && typeof source.parsedJson === "object"
        ? { ...source, parsedJson: { ...(source.parsedJson as Record<string, unknown>), keptImages: kept } as object }
        : source;
      await tx.eventSource.update({ where: { id: sourceId }, data });
      await tx.aiIntakeRun.update({ where: { id: runId }, data: run });
      return true;
    });
    if (!written && recordLate) {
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
    // The run first, then the source: a run's outcome and the source it wrote
    // commit together, so a finished run read first guarantees the source read
    // after it holds that outcome. Read the other way round (an include is a
    // second query), a poll could see a failed run beside the source as it was
    // before the failure, and report "ready" with no candidates.
    const latestRun = await db.aiIntakeRun.findFirst({ where: { eventSourceId: id }, orderBy: { id: "desc" } });
    const found = await db.eventSource.findUnique({
      where: { id },
      include: { document: { select: { pageCount: true, sizeBytes: true, readMode: true } } },
    });
    const source = found && { ...found, intakeRuns: latestRun ? [latestRun] : [] };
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
        sourceUrl: candidate.sourceUrl, lat: candidate.lat, lng: candidate.lng, locationNote: candidate.locationNote,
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
      // The hosted copy of each inline image, once kept for the manual form.
      keptImages: (evidence.pendingScreenshots ?? []).map((image) => keptImagesOf(source.parsedJson)[imageKey(image.base64)] ?? null),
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

  /**
   * A hosted copy of image n of those kept inline (sent when its own upload
   * failed), so the manual form can use it as the event image without the
   * person uploading it again. Kept once per image: a second request gets the
   * stored address. The upload runs outside any transaction; two requests at
   * the same time may both upload, and the one that loses the race under the
   * row lock deletes its own copy and returns the winner's. The inline copy
   * stays for a retry.
   */
  async keepImage(actor: IntakeActor, id: number, n: number): Promise<{ imageUrl: string }> {
    const source = await this.loadOwned(actor, id);
    const image = readEvidence(source.parsedJson).pendingScreenshots?.[n];
    if (!image) throw new NotFoundException("Slika nije pronađena.");
    const key = imageKey(image.base64);
    const known = keptImagesOf(source.parsedJson)[key];
    if (known) return { imageUrl: known };
    const buffer = Buffer.from(image.base64, "base64");
    const uploaded = await this.uploads.uploadEventImage({ buffer, mimetype: image.mediaType, size: buffer.length, originalname: `izvor-${id}-${n}` });
    let stored: string;
    try {
      stored = await this.prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "EventSource" WHERE "id" = ${id} FOR UPDATE`;
        const latest = await tx.eventSource.findUniqueOrThrow({ where: { id }, select: { parsedJson: true } });
        const winner = keptImagesOf(latest.parsedJson)[key];
        if (winner) return winner;
        const json = (latest.parsedJson ?? {}) as Record<string, unknown>;
        await tx.eventSource.update({ where: { id }, data: { parsedJson: { ...json, keptImages: { ...keptImagesOf(latest.parsedJson), [key]: uploaded.imageUrl } } as object } });
        return uploaded.imageUrl;
      });
    } catch (error) {
      // Never leave an upload nothing points to.
      await this.uploads.destroyOwnedImage(uploaded.imageUrl);
      throw error;
    }
    if (stored !== uploaded.imageUrl) {
      await this.uploads.destroyOwnedImage(uploaded.imageUrl);
      return { imageUrl: stored };
    }
    captureServerEvent("ai_intake_image_kept", { channel: actor.channel }, { userId: actor.userId });
    return { imageUrl: stored };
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
          // Coordinates found for the place as read do not follow the event to another one.
          if (!pointAfterEdit(candidatePlace(candidate), input, validPoint(candidate.lat, candidate.lng), validPoint(input.lat, input.lng))) { delete input.lat; delete input.lng; }
          if (unconfirmedDate(candidate, input.startsAt, item.dateConfirmed)) {
            throw new BadRequestException("Potvrdite datum i vrijeme: izvor ih ne navodi pouzdano.");
          }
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
        this.locations?.settleSoon(outcome.event.id);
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
        // created in bulk, nor through an override that repeats it: the
        // editor confirms it on the candidate itself.
        if (stored && !(stored as StoredCandidate)._status && unconfirmedDate(stored, item.candidate?.startsAt, false)) {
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

  /**
   * The admin's shared values for the selected candidates of one source,
   * written to the stored candidates under the source's row lock, so the
   * review card, a reload and the bulk create all see them. A candidate
   * already created or ignored is skipped; one with a different value of its
   * own keeps it and is reported, unless the editor asked to overwrite.
   */
  async applySharedFields(userId: number, id: number, dto: SharedFieldsDto) {
    const values = filledShared(dto);
    if (!Object.keys(values).length) throw new BadRequestException("Upišite barem jednu zajedničku vrijednost.");
    if (values.category && !(await this.prisma.category.findUnique({ where: { slug: values.category }, select: { id: true } }))) {
      throw new BadRequestException("Kategorija ne postoji.");
    }
    const indexes = [...new Set(dto.candidateIndexes)].sort((a, b) => a - b);
    const outcome = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "EventSource" WHERE "id" = ${id} FOR UPDATE`;
      const source = await tx.eventSource.findUnique({ where: { id }, select: { parsedJson: true } });
      if (!source) throw new NotFoundException("Izvor nije pronađen.");
      const result = source.parsedJson as unknown as ParsedSourceResult | null;
      if (!Array.isArray(result?.candidates)) throw new BadRequestException("Izvor nema kandidata.");
      for (const index of indexes) if (index < 0 || index >= result.candidates.length) throw new BadRequestException("Kandidat ne postoji.");
      const updated: { candidateIndex: number; fields: SharedField[] }[] = [];
      const conflicts: { candidateIndex: number; fields: SharedField[]; title: string }[] = [];
      const skipped: number[] = [];
      const candidates = result.candidates.map((candidate, index) => {
        if (!indexes.includes(index)) return candidate;
        if (candidate._status === "created" || candidate._status === "ignored") { skipped.push(index); return candidate; }
        const { next, applied, conflicts: kept } = applyShared(candidate as unknown as Record<string, unknown>, values, dto.overwrite === true);
        if (applied.length) updated.push({ candidateIndex: index, fields: applied });
        if (kept.length) conflicts.push({ candidateIndex: index, fields: kept, title: candidate.title });
        return next as unknown as typeof candidate;
      });
      if (updated.length) await tx.eventSource.update({ where: { id }, data: { parsedJson: { ...(source.parsedJson as object), candidates } as object } });
      return { updated, conflicts, skipped };
    });
    captureServerEvent("source_shared_fields_applied", {
      channel: "admin", selected: indexes.length, updated: outcome.updated.length, conflicts: outcome.conflicts.length, skipped: outcome.skipped.length,
      overwrite: dto.overwrite === true, fields: Object.keys(values).sort().join(","),
    }, { userId });
    return outcome;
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

  /**
   * An event the person completed by hand from this source (the manual form
   * after a failure, or by choice) is linked to it, as a submitted candidate
   * would be: the source then counts as a completed submission (its originals
   * are kept for 12 months, not 30 days) and the editor sees where the event
   * came from. Only the source's owner may link, and an organizer only their
   * own event. A source already linked keeps its first link.
   */
  async linkManualEvent(actor: IntakeActor, id: number, eventId: number): Promise<{ linked: boolean }> {
    await this.loadOwned(actor, id);
    const event = await this.prisma.event.findUnique({ where: { id: eventId }, select: { id: true, organizerId: true } });
    if (!event || (actor.channel === "organizer" && event.organizerId !== actor.organizerId)) throw new NotFoundException("Događaj nije pronađen.");
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "EventSource" WHERE "id" = ${id} FOR UPDATE`;
      const source = await tx.eventSource.findUniqueOrThrow({ where: { id }, select: { eventId: true, parsedJson: true } });
      if (source.eventId) return { linked: source.eventId === eventId };
      const candidates = (source.parsedJson as unknown as ParsedSourceResult | null)?.candidates ?? [];
      const undecided = (candidates as StoredCandidate[]).some((c) => c._status !== "created" && c._status !== "ignored");
      await tx.eventSource.update({ where: { id }, data: { eventId, ...(undecided ? {} : { status: EventSourceStatus.LINKED }) } });
      return { linked: true };
    });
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

