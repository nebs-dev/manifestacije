import { candidateNeedsReview } from "../ai-parser/date-evidence";
import { createHash } from "node:crypto";
import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException, Optional } from "@nestjs/common";
import { Cron, CronExpression } from "@nestjs/schedule";
import { DiscoveredEvent, DiscoveredItemStatus, EventSourceType, EventStatus, MonitoredSource, MonitoredSourceCheckStatus, MonitoredSourceType, Prisma } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { AiEventParserService, ListingParseStats, ParsedEventCandidate, ParsedSourceResult } from "../ai-parser/ai-event-parser.service";
import { DuplicatesService } from "../duplicates/duplicates.service";
import { settleCandidates, flagAlreadyImported } from "../ai-parser/candidate-filters";
import { imageIsReachable, politeFetch } from "./source-fetch";
import { AiBudget } from "./ai-budget";
import { detailFacts } from "./detail-page";
import { calendarAsHtml, eventsApiAsHtml, feedAsHtml, formatOf, nextPageUrl, programmePdfs, type SourceFormat } from "./source-formats";
import { nextCheckAfter } from "./source-pacing";
import { readPdf } from "../ai-intake/pdf-document";
import { matchDuplicate, normalizeDuplicateText, probableDuplicate, type DuplicateRecord } from "../duplicates/duplicate-matching";
import { EnrichmentService, offeredBy } from "../enrichment/enrichment.service";
import { zagrebLocalToUtc } from "../common/weekend";
import { scheduleKind } from "../schedule/schedule-rules";
import { LocationsService } from "../locations/locations.service";
import { zagrebDateKey } from "../common/zagreb-time";
import { normalizeUrl } from "./url-normalize";
import { decideDiscovery, discoveryScope, discoveryTitleKey, stampCandidates } from "./discovery-identity";
import { contentFingerprint, structuredPayloads } from "./content-fingerprint";

/** Two names for the same place, allowing for casing and diacritics. */
const squashedEqual = (a: string | null | undefined, b: string | null | undefined) =>
  discoveryTitleKey(a) === discoveryTitleKey(b);

/**
 * "This event, at this exact time, in this town, from this site" — the handle
 * used to carry an editor's decision across a change in how identity keys are
 * built.
 *
 * The term is matched exactly, not by day. Matching by day looked tempting
 * and is wrong: a cinema shows the same film twice in an evening, so a
 * decision taken on the 18:00 screening would silently swallow the 20:00 one,
 * and a source that moves an event by an hour would never be able to tell
 * anybody. Exact-term matching bridges the only difference this is meant to
 * bridge — the shape of the key — and nothing else.
 */
const termIdentity = (scope: string, titleKey: string, city: string | null | undefined, startsAt: string | null | undefined) => {
  const instant = startsAt ? new Date(startsAt) : null;
  const term = instant && Number.isFinite(instant.getTime()) ? instant.toISOString() : "";
  return `${scope}|${titleKey}|${discoveryTitleKey(city)}|${term}`;
};
import { CreateMonitoredSourceDto, UpdateMonitoredSourceDto } from "./monitored-sources.dto";
import { isExpectedError, reportError } from "../observability/report";
import { captureServerEvent } from "../observability/posthog";
import { runWithRequestContext } from "../observability/request-context";
import { randomUUID } from "node:crypto";

const MAX_CONSECUTIVE_FAILURES_BEFORE_DISABLE = 10;
const MAX_BACKOFF_MULTIPLIER = 8;
/** When the cron last fired, for /api/health. The tick itself logs nothing
 *  unless a source is due, so this is the only sign that it is running. */
let lastSchedulerTick: Date | null = null;
export function schedulerLastTick(): Date | null { return lastSchedulerTick; }
export function resetSchedulerTickForTests() { lastSchedulerTick = null; }

const STALE_LOCK_MINUTES = 60;
// Run at most this many checks concurrently per cron tick — keeps outbound
// fetches spread out instead of hammering several domains at once.
const CHECK_CONCURRENCY = 3;
// Caps extra per-candidate detail-page fetches during enrichment (§9/§18 of
// the design doc) — one check stays a bounded, polite number of requests.
// Sized to cover a whole listing page rather than part of it: a typical page
// yields ~18-20 events, and stopping at 10 meant the tail never got its
// detail fetch, which is where the street address lives on most sites.
// Checks are daily per source, so this is ~20 requests/day/site.
const MAX_ENRICH_FETCHES = 20;
// Caps AJAX-paginated listing fetches per check — same politeness reasoning
// as the other MAX_* caps, applied to a source's own "page=N" pagination.
const MAX_AJAX_PAGES = 5;
/** Further pages of an ordinary listing; a list of news goes back for years. */
const MAX_LISTING_PAGES = 3;
/** Windows of one listing the model may read. What is left over is reported, never silently dropped. */
const MAX_LISTING_WINDOWS = 6;
const MAX_PROGRAMME_PDFS = 3;
const MAX_POSTERS = 3;
/** A check the AI budget had no room for tries again after this long. */
const POSTPONED_MINUTES = 6 * 60;
/** From this score on, a match is the same event and needs no second card. */
const CERTAIN_MATCH = 0.8;
/** A page with this much text and this few marked-up events lists more than it marks up. */
const FEATURED_ONLY = 3;
const LISTING_TEXT = 1500;
const HOME_REGION = "slavonija-i-baranja";
const STATS_DAYS = 30;
// How long a source may go without a full parse while its fingerprint keeps
// matching. The fingerprint reads the listing only, so a change made on a
// linked detail page is invisible to it; this bounds how long such a change
// can stay hidden. Checks are daily at the default interval, so this is one
// full parse a week for a page that never changes.
const FULL_PARSE_AFTER_DAYS = 7;

const STOPWORDS = new Set([
  "za", "od", "do", "na", "sa", "iz", "kod", "pod", "nad", "pri", "bez",
  "kroz", "prema", "the", "and", "in", "of", "at", "on", "to",
]);

const addUp = (a: Record<string, number>, b: Record<string, number>) => Object.fromEntries([...new Set([...Object.keys(a), ...Object.keys(b)])].map((key) => [key, (a[key] ?? 0) + (b[key] ?? 0)]));
/** A candidate in the shape the duplicate matcher compares against. */
const asRecord = (candidate: ParsedEventCandidate): DuplicateRecord => ({ ...candidate, id: 0, slug: "", status: "PUBLISHED", city: undefined, cityName: candidate.city });
const isCertain = (match?: { kind: string; score: number } | null) => match?.kind === "same" && match.score >= CERTAIN_MATCH;
const sha256Bytes = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const imageType = (bytes: Buffer) => (bytes[0] === 0x89 ? "image/png" : bytes.subarray(8, 12).toString("latin1") === "WEBP" ? "image/webp" : bytes.subarray(0, 3).toString("latin1") === "GIF" ? "image/gif" : "image/jpeg");

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

@Injectable()
export class MonitoredSourcesService {
  private readonly logger = new Logger(MonitoredSourcesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly parser: AiEventParserService,
    private readonly duplicates: DuplicatesService,
    @Optional() private readonly locations?: LocationsService,
    @Optional() private readonly enrichment?: EnrichmentService,
  ) {}

  /** Every source with what it brought over the last 30 days and what it cost. */
  async list() {
    const [sources, checks, decisions] = await Promise.all([
      this.prisma.monitoredSource.findMany({ include: { organizer: true }, orderBy: { nextCheckAt: "asc" } }),
      this.prisma.$queryRaw<{ id: number; checks: number; failed: number; found: number; matched: number; duplicates: number; costUsd: number; postponed: number }[]>`
        SELECT (payload->>'monitoredSourceId')::int AS id, count(*)::int AS checks, (count(*) FILTER (WHERE status = 'FAILED'))::int AS failed,
          coalesce(sum((result->'counts'->>'new')::int), 0)::int AS found,
          coalesce(sum(coalesce((result->'counts'->>'existing')::int, 0) + coalesce((result->'counts'->>'updated')::int, 0)), 0)::int AS matched,
          coalesce(sum((result->'counts'->>'duplicates')::int), 0)::int AS duplicates,
          coalesce(sum((result->'ai'->>'costUsd')::float), 0)::float AS "costUsd",
          coalesce(sum((result->'ai'->>'postponed')::int), 0)::int AS postponed
        FROM "IngestionJob" WHERE type = 'SOURCE_CHECK' AND "createdAt" >= now() - make_interval(days => ${STATS_DAYS}::int) GROUP BY 1`,
      this.prisma.$queryRaw<{ id: number; accepted: number; rejected: number; waiting: number }[]>`
        SELECT "monitoredSourceId" AS id, (count(*) FILTER (WHERE "importedEventId" IS NOT NULL))::int AS accepted,
          (count(*) FILTER (WHERE "importedEventId" IS NULL AND "ignoredAt" IS NOT NULL))::int AS rejected,
          (count(*) FILTER (WHERE "importedEventId" IS NULL AND "ignoredAt" IS NULL AND "lastEventSourceId" IS NOT NULL))::int AS waiting
        FROM "DiscoveredEvent" WHERE "monitoredSourceId" IS NOT NULL AND "timesQueued" > 0 GROUP BY 1`,
    ]);
    const [byCheck, byDecision] = [new Map(checks.map((row) => [row.id, row])), new Map(decisions.map((row) => [row.id, row]))];
    return sources.map((source) => ({
      ...source,
      stats: {
        checks: 0, failed: 0, found: 0, matched: 0, duplicates: 0, costUsd: 0, postponed: 0, ...byCheck.get(source.id),
        accepted: 0, rejected: 0, waiting: 0, ...byDecision.get(source.id), id: undefined,
      },
    }));
  }

  async get(id: number) {
    const source = await this.prisma.monitoredSource.findUnique({ where: { id }, include: { organizer: true } });
    if (!source) throw new NotFoundException("Monitored source not found");
    return source;
  }

  /** Recent check runs for one source — the run log an admin needs to see
   *  *why* a source is failing, not just that it is (§16 of the design doc). */
  runs(id: number, take = 20) {
    return this.prisma.ingestionJob.findMany({
      where: { type: "SOURCE_CHECK", payload: { path: ["monitoredSourceId"], equals: id } },
      orderBy: { createdAt: "desc" },
      take,
    });
  }

  /** The same page is watched once: twice would only show every event twice. */
  private async assertNotWatched(url: string, exceptId?: number) {
    const key = (value: string) => normalizeUrl(value, value)?.replace(/^https?:\/\/(?:www\.)?/, "");
    const wanted = key(url);
    if (!wanted) throw new BadRequestException("Adresa izvora nije ispravna.");
    const known = (await this.prisma.monitoredSource.findMany({ select: { id: true, name: true, url: true } })).find((row) => row.id !== exceptId && key(row.url) === wanted);
    if (known) throw new ConflictException(`Ta se stranica već prati: ${known.name} (#${known.id}).`);
  }

  async create(dto: CreateMonitoredSourceDto) {
    await this.assertNotWatched(dto.url);
    return this.prisma.monitoredSource.create({
      data: {
        name: dto.name.trim(),
        url: dto.url.trim(),
        sourceType: dto.sourceType,
        organizerId: dto.organizerId,
        checkIntervalMinutes: dto.checkIntervalMinutes ?? 1440,
        cityName: dto.cityName?.trim() || null,
        venueName: dto.venueName?.trim() || null,
        isActive: dto.isActive,
        nextCheckAt: new Date(),
      },
    });
  }

  async update(id: number, dto: UpdateMonitoredSourceDto) {
    const current = await this.get(id);
    if (dto.url && dto.url.trim() !== current.url) await this.assertNotWatched(dto.url, id);
    // Resumed: whatever stopped it gets a fresh start, and a check soon.
    const resumed = dto.isActive === true && !current.isActive;
    return this.prisma.monitoredSource.update({
      where: { id },
      data: {
        name: dto.name?.trim(),
        url: dto.url?.trim(),
        sourceType: dto.sourceType,
        organizerId: dto.organizerId,
        checkIntervalMinutes: dto.checkIntervalMinutes,
        isActive: dto.isActive,
        cityName: dto.cityName === undefined ? undefined : dto.cityName?.trim() || null,
        venueName: dto.venueName === undefined ? undefined : dto.venueName?.trim() || null,
        ...(resumed ? { consecutiveFailures: 0, emptyChecks: 0, nextCheckAt: new Date() } : {}),
      },
    });
  }

  async delete(id: number) {
    await this.get(id);
    return this.prisma.monitoredSource.delete({ where: { id } });
  }

  /** Admin "Run now" — bypasses `nextCheckAt`/lock reuse concerns of the cron
   *  batch and checks a single source immediately, still going through the
   *  same claim/release lock so it can't race a concurrently running cron tick. */
  async runNow(id: number) {
    await this.get(id);
    const claimed = await this.claim(id);
    if (!claimed) throw new NotFoundException("Source is already being checked");
    return this.checkClaimedSource(claimed, "manual");
  }

  // Cron entrypoint — every 5 minutes, pick up whatever is due. The interval
  // granularity lives on each MonitoredSource (checkIntervalMinutes), not here;
  // this tick just decides "is anything due right now."
  @Cron(CronExpression.EVERY_5_MINUTES)
  async runDueChecks() {
    lastSchedulerTick = new Date();
    try {
      await this.runDueChecksOnce();
    } catch (err) {
      // Caught here, so the scheduler never sees it: log and report it ourselves.
      this.logger.error("Monitored-source cron tick failed", err instanceof Error ? err.stack : String(err));
      reportError(err, { operation: "monitored_source.cron" });
    }
  }

  private async runDueChecksOnce() {
    const due = await this.dueSources();
    if (due.length === 0) return;
    this.logger.log(`${due.length} monitored source(s) due for check`);

    for (let i = 0; i < due.length; i += CHECK_CONCURRENCY) {
      const batch = due.slice(i, i + CHECK_CONCURRENCY);
      await Promise.all(
        batch.map(async (source) => {
          const claimed = await this.claim(source.id);
          if (!claimed) return; // lost the claim race to another process
          try {
            await runWithRequestContext(`cron-${randomUUID()}`, () => this.checkClaimedSource(claimed));
          } catch (err) {
            this.logger.error(`Unhandled error checking source ${source.id}`, err instanceof Error ? err.stack : String(err));
            reportError(err, { operation: "monitored_source.cron", ids: { monitored_source_id: source.id } });
          }
        }),
      );
    }
  }

  private async dueSources() {
    const now = new Date();
    const staleThreshold = new Date(now.getTime() - STALE_LOCK_MINUTES * 60_000);
    return this.prisma.monitoredSource.findMany({
      where: {
        isActive: true,
        nextCheckAt: { lte: now },
        OR: [{ checkingSince: null }, { checkingSince: { lt: staleThreshold } }],
      },
      orderBy: { nextCheckAt: "asc" },
    });
  }

  /** Atomic claim — the actual overlap-prevention mechanism (§7 of the design
   *  doc). Returns the freshly-claimed row, or null if another process already
   *  has it (lost the race between the due-query and this update). */
  private async claim(id: number) {
    const staleThreshold = new Date(Date.now() - STALE_LOCK_MINUTES * 60_000);
    const result = await this.prisma.monitoredSource.updateMany({
      where: { id, OR: [{ checkingSince: null }, { checkingSince: { lt: staleThreshold } }] },
      data: { checkingSince: new Date() },
    });
    if (result.count !== 1) return null;
    return this.prisma.monitoredSource.findUniqueOrThrow({ where: { id } });
  }

  private async checkClaimedSource(source: NonNullable<Awaited<ReturnType<MonitoredSourcesService["claim"]>>>, trigger: "cron" | "manual" = "cron") {
    const job = await this.prisma.ingestionJob.create({
      data: { type: "SOURCE_CHECK", status: "RUNNING", payload: { monitoredSourceId: source.id, sourceType: source.sourceType, url: source.url } },
    });
    const started = Date.now();
    const budget = new AiBudget(await this.spentToday().catch(() => null));
    // One PostHog event per check, whatever its outcome: counts and IDs only.
    let summary: Record<string, unknown> = { outcome: "failed" };

    try {
      // The staleness floor is the price of judging by the listing alone: a
      // change made only on a detail page moves nothing here, so a source is
      // read in full at least every FULL_PARSE_AFTER_DAYS days regardless,
      // whatever the server or the fingerprint says.
      const stale = !source.lastFullParseAt
        || Date.now() - source.lastFullParseAt.getTime() > FULL_PARSE_AFTER_DAYS * 86_400_000;
      const result = await politeFetch(source.url, stale ? undefined : { etag: source.etag, lastModified: source.lastModified });

      if (result.outcome === "error") {
        await this.recordFailure(source.id, result.error, "httpStatus" in result ? result.httpStatus : undefined);
        await this.prisma.ingestionJob.update({ where: { id: job.id }, data: { status: "FAILED", error: result.error } });
        summary = { outcome: "fetch_failed", http_status: "httpStatus" in result ? result.httpStatus : undefined };
        return;
      }

      if (result.outcome === "not-modified") {
        await this.recordSuccess(source.id, { status: "UNCHANGED", httpStatus: 304 });
        await this.prisma.ingestionJob.update({ where: { id: job.id }, data: { status: "DONE", result: { outcome: "not-modified" } } });
        summary = { outcome: "not_modified", http_status: 304 };
        return;
      }

      const format = formatOf(result);
      const document = format === "pdf" || format === "image" ? result.bytes : undefined;
      const page = document ? { html: "", pages: 1, more: false } : await this.collectHtml(source.url, format, result.body);
      const { html } = page;
      const contentHash = document ? sha256Bytes(document) : sha256(html);
      const fingerprint = document ? contentHash : this.fingerprintOf(source.url, html);

      // A fingerprint over the page's readable content, its event links and
      // its structured payloads, rather than over the raw bytes. Two fetches
      // of the same cinema programme ten minutes apart differed only in a
      // nonce, which the byte hash read as "changed" and which cost a full
      // re-parse and 34 duplicate review cards, twice.
      if (fingerprint === source.contentFingerprint && !stale) {
        await this.recordSuccess(source.id, { status: "UNCHANGED", httpStatus: result.httpStatus, etag: result.etag, lastModified: result.lastModified, contentHash, fingerprint });
        await this.prisma.ingestionJob.update({ where: { id: job.id }, data: { status: "DONE", result: { outcome: "unchanged", reason: "fingerprint" } } });
        summary = { outcome: "unchanged", http_status: result.httpStatus };
        return;
      }

      const outcome = document || source.sourceType === MonitoredSourceType.LISTING_PAGE
        ? await this.processListingPage(source, html, budget, document && { bytes: document, format })
        : await this.processEventPage(source, html, budget);
      const partial = page.more || outcome.partial;
      const report = { ...outcome, format, pages: page.pages, partial, ai: budget.use };

      // What did not fit the budget is read at the next check: the page is not marked as read.
      const read = budget.use.postponed === 0;
      await this.recordSuccess(source.id, { status: "OK", httpStatus: result.httpStatus, ...(read ? { etag: result.etag, lastModified: result.lastModified, contentHash, fingerprint, fullParse: true, upcoming: outcome.upcoming } : { postponed: true }) });
      await this.prisma.ingestionJob.update({ where: { id: job.id }, data: { status: "DONE", result: { ...report, outcome: read ? "changed" : "postponed" } as Prisma.InputJsonObject } });
      summary = {
        outcome: "processed",
        http_status: result.httpStatus,
        items_found: outcome.itemsFound,
        items_new: outcome.itemsNew,
        candidates_found: outcome.candidatesFound,
        candidates_created: outcome.candidatesCreated,
        candidates_skipped: outcome.candidatesSkipped,
        event_source_id: outcome.eventSourceId,
        ai_calls: budget.use.calls,
        ai_cost_usd: budget.use.costUsd,
        ai_postponed: budget.use.postponed,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // First failure of a streak only: a broken source is retried every few
      // minutes, and each retry would otherwise be another report.
      if (!isExpectedError(err) && source.consecutiveFailures === 0) {
        reportError(err, { operation: "monitored_source.check", ids: { monitored_source_id: source.id, ingestion_job_id: job.id } });
      }
      await this.recordFailure(source.id, message);
      await this.prisma.ingestionJob.update({ where: { id: job.id }, data: { status: "FAILED", error: message, result: { ai: budget.use } } }).catch(() => undefined);
    } finally {
      captureServerEvent("ingestion_check", {
        ...summary,
        trigger,
        duration_ms: Date.now() - started,
        monitored_source_id: source.id,
        ingestion_job_id: job.id,
        source_type: source.sourceType,
        failures_before_check: source.consecutiveFailures,
      });
      await this.prisma.monitoredSource.update({ where: { id: source.id }, data: { checkingSince: null } });
    }
  }

  /** What today's checks have spent on the model so far, by their own account. */
  private async spentToday(): Promise<number> {
    const [year, month, day] = zagrebDateKey().split("-").map(Number);
    const [row] = await this.prisma.$queryRaw<{ spent: number }[]>`
      SELECT coalesce(sum((result->'ai'->>'costUsd')::float), 0)::float AS spent FROM "IngestionJob"
      WHERE type = 'SOURCE_CHECK' AND "createdAt" >= ${zagrebLocalToUtc(year, month, day)}`;
    return row?.spent ?? 0;
  }

  /** The whole listing as one document, whatever form and however many pages it comes in; `more` when it goes on past what was read. */
  private async collectHtml(sourceUrl: string, format: SourceFormat, firstBody: string): Promise<{ html: string; pages: number; more: boolean }> {
    if (format === "feed") return { html: feedAsHtml(firstBody), pages: 1, more: false };
    if (format === "calendar") return { html: calendarAsHtml(firstBody), pages: 1, more: false };
    const asHtml = (body: string) => (format === "events-api" ? eventsApiAsHtml(body) : body);
    if (format === "html") {
      const unwrapped = await this.unwrapAjaxListing(sourceUrl, firstBody);
      if (unwrapped !== firstBody) return { html: unwrapped, pages: 1, more: false };
    }
    const bodies = [firstBody];
    const visited = new Set([sourceUrl]);
    let next = nextPageUrl(format, firstBody, sourceUrl);
    while (next && !visited.has(next) && bodies.length < MAX_LISTING_PAGES) {
      visited.add(next);
      const result = await politeFetch(next);
      if (result.outcome !== "ok" || formatOf(result) !== format) break;
      bodies.push(result.body);
      next = nextPageUrl(format, result.body, next);
    }
    return { html: bodies.map(asHtml).join("\n\n---\n\n"), pages: bodies.length, more: Boolean(next && !visited.has(next)) };
  }

  /** Many listing pages (WordPress "WP Event Manager" and similar grid
   *  plugins in particular) render only a skeleton server-side and load the
   *  actual event cards via a JS call to a JSON AJAX endpoint after the page
   *  loads — invisible to a plain HTTP fetch of the page URL. When a
   *  MonitoredSource is pointed at that AJAX endpoint directly instead (a
   *  URL an admin can find via the site's own network requests), the
   *  response is `{ html: "...", max_num_pages: N, ... }` rather than a raw
   *  page — unwrap it, and if the source URL has its own "page" query param
   *  and the endpoint reports more pages, fetch those too (capped) and
   *  concatenate, so the existing link-extraction/parsing code sees the full
   *  listing regardless of how many AJAX pages it's split across. */
  private async unwrapAjaxListing(sourceUrl: string, firstBody: string): Promise<string> {
    const trimmed = firstBody.trim();
    if (!trimmed.startsWith("{")) {
      const expanded = await this.expandAjaxListing(sourceUrl, firstBody);
      return expanded ?? firstBody;
    }

    let data: { html?: unknown; max_num_pages?: unknown };
    try {
      data = JSON.parse(trimmed);
    } catch {
      return firstBody;
    }
    if (typeof data.html !== "string") return firstBody;

    const pages = [data.html];
    let url: URL;
    try {
      url = new URL(sourceUrl);
    } catch {
      return pages.join("\n\n---\n\n");
    }
    if (!url.searchParams.has("page")) return pages.join("\n\n---\n\n");

    const maxPages = Math.min(Number(data.max_num_pages) || 1, MAX_AJAX_PAGES);
    for (let page = 2; page <= maxPages; page++) {
      url.searchParams.set("page", String(page));
      const result = await politeFetch(url.toString());
      if (result.outcome !== "ok") break;
      try {
        const pageData = JSON.parse(result.body.trim()) as { html?: unknown };
        if (typeof pageData.html === "string") pages.push(pageData.html);
        else break;
      } catch {
        break;
      }
    }
    return pages.join("\n\n---\n\n");
  }

  /** The same "the listing is a JS-filled shell" problem as above, but from
   *  the admin's side of it: they point a MonitoredSource at the human-facing
   *  listing URL (the one they can actually see in a browser) rather than at
   *  an AJAX endpoint they'd have to dig out of devtools. WP Event Manager —
   *  common on Croatian tourist-board sites — leaves the query it's about to
   *  run in the container's data-* attributes, so the endpoint can be
   *  reconstructed from the shell itself rather than configured per site. */
  private async expandAjaxListing(sourceUrl: string, html: string): Promise<string | null> {
    const container = html.match(/<div[^>]*\bclass=["'][^"']*\bevent_listings\b[^"']*["'][^>]*>/i);
    if (!container) return null;

    let endpoint: URL;
    try {
      endpoint = new URL("/wp-admin/admin-ajax.php", sourceUrl);
    } catch {
      return null;
    }
    endpoint.searchParams.set("action", "event_manager_get_listings");
    for (const [, key, value] of container[0].matchAll(/\bdata-([a-z_]+)=["']([^"']*)["']/gi)) {
      if (value) endpoint.searchParams.set(key, value);
    }

    const pages: string[] = [];
    let maxPages = 1;
    for (let page = 1; page <= Math.min(maxPages, MAX_AJAX_PAGES); page++) {
      endpoint.searchParams.set("page", String(page));
      const result = await politeFetch(endpoint.toString());
      if (result.outcome !== "ok") break;
      let data: { html?: unknown; max_num_pages?: unknown };
      try {
        data = JSON.parse(result.body.trim());
      } catch {
        break;
      }
      if (typeof data.html !== "string") break;
      pages.push(data.html);
      if (page === 1) maxPages = Math.max(Number(data.max_num_pages) || 1, 1);
    }

    return pages.length > 0 ? pages.join("\n\n---\n\n") : null;
  }

  private async processListingPage(source: MonitoredSource, html: string, budget: AiBudget, document?: { bytes: Buffer; format: SourceFormat }) {
    const links = this.parser.extractEventSubLinks(html, source.url);
    const normalized = [...new Set(links.map((link) => normalizeUrl(link, source.url)).filter((u): u is string => u !== null))];
    // Enrichment matches one already-known candidate to its own detail-page
    // link — it doesn't need "is this a repeated listing pattern" (the
    // grouped `links` above), just "does any link on the page match this
    // title," so use the full unfiltered set (see extractAllPageLinks' doc).
    const allPageLinks = this.parser.extractAllPageLinks(html, source.url);

    let newCount = 0;
    for (const normalizedUrl of normalized) {
      const upserted = await this.prisma.discoveredSourceItem.upsert({
        where: { monitoredSourceId_normalizedUrl: { monitoredSourceId: source.id, normalizedUrl } },
        update: { lastSeenAt: new Date() },
        create: { monitoredSourceId: source.id, normalizedUrl, sourceUrl: normalizedUrl, status: DiscoveredItemStatus.NEW },
      });
      if (upserted.status === DiscoveredItemStatus.NEW && upserted.createdAt.getTime() === upserted.updatedAt.getTime()) newCount++;
    }

    // Try the page's own content first — many listing/calendar pages (e.g. a
    // tourist board's "kalendar manifestacija") already list full event
    // details inline as plain text rather than linking out to separate
    // per-event pages. Crawling sub-links is only worth the extra fetches
    // and a second LLM call when the page itself turns out to be a thin
    // directory of teasers with nothing real on it.
    // JS-rendered sites embed their full event data as JSON in the page and
    // render nothing scrapeable, and schema.org markup states the same facts
    // structurally — either beats anything an LLM can recover from the
    // rendered shell, and costs no LLM call.
    // The page's own structured data costs no model call and states the facts
    // the model would otherwise have to re-derive, so it still goes first. Only
    // when neither is present does the text get read, and then by window: a
    // long listing does not fit in one call, and a blind prefix of it read the
    // wrong third of a month calendar (see `listing-windows.ts`).
    let listing: ListingParseStats | null = null;
    const nothing: ParsedSourceResult = { sourceUrl: source.url, sourceType: "batch", candidates: [] };
    let parsed = document ? await this.readDocument(source.id, source.url, document.bytes, document.format, budget)
      : this.parser.extractEmbeddedEvents(html, source.url) ?? this.parser.extractJsonLdEvents(html, source.url);
    // Some pages mark up only the event they feature and list the rest as text.
    const featured = parsed && parsed.candidates.length <= FEATURED_ONLY && this.parser.textForFingerprint(html).length > LISTING_TEXT ? parsed : null;
    if ((!parsed || featured) && this.parser.textForFingerprint(html).length > 0) {
      const maxWindows = budget.allows() ? budget.room(MAX_LISTING_WINDOWS) : 0;
      if (maxWindows > 0) {
        const read = await this.parser.parseListingWithLlm({ rawHtml: html, sourceUrl: source.url, maxWindows, telemetry: { operation: "monitored_source.listing", ids: { monitored_source_id: source.id }, contentOrigin: "automated", onUsage: budget.onUsage } });
        parsed = featured ? { ...read.result, candidates: [...featured.candidates, ...read.result.candidates.filter((candidate) => !featured.candidates.some((held) => matchDuplicate({ ...candidate, cityName: candidate.city }, asRecord(held))))] } : read.result;
        listing = read.stats;
      }
    }
    parsed ??= nothing;
    if (!document && parsed.candidates.length === 0 && normalized.length >= 3 && budget.allows()) {
      const crawl = await this.parser.crawlListingSubPages(html, source.url, async (url) => {
        const page = await politeFetch(url);
        return page.outcome === "ok" ? page.body : "";
      });
      if (crawl.subTexts.length > 0) {
        parsed = await this.parser.parseBatchWithLlm({ rawText: crawl.subTexts.join("\n\n---\n\n"), sourceUrl: source.url, telemetry: { operation: "monitored_source.subpages", ids: { monitored_source_id: source.id }, contentOrigin: "automated", onUsage: budget.onUsage } });
      }
    }
    let failures = 0;
    const programmes = document ? [] : programmePdfs(html, source.url, Number(zagrebDateKey().slice(0, 4)));
    for (const url of programmes.slice(0, MAX_PROGRAMME_PDFS)) {
      const file = await politeFetch(url);
      if (file.outcome !== "ok" || formatOf(file) !== "pdf") { failures += 1; continue; }
      try {
        const programme = await this.readDocument(source.id, url, file.bytes!, "pdf", budget);
        parsed = { ...parsed, sourceType: "batch", candidates: [...parsed.candidates, ...programme.candidates] };
      } catch (error) {
        if (!isExpectedError(error)) throw error;
        failures += 1;
      }
    }
    const partial = programmes.length > MAX_PROGRAMME_PDFS || Boolean(listing && listing.windowsParsed >= MAX_LISTING_WINDOWS && listing.windowsParsed < listing.windowsTotal);

    // Identity and change-detection are stamped HERE, on the extraction, and
    // never recomputed. Everything below this line fetches over the network,
    // is capped, and merges what it gets back into the candidate — so letting
    // any of it influence identity is what made two checks of one unchanged
    // page queue all 34 events twice.
    parsed = this.stamp(source, parsed);
    const { found, triage, seen, counts } = await this.settle(source, parsed, allPageLinks, budget);

    // Only create a review-queue row when there's actually something to
    // review — a zero-candidate result, or one where every event is already
    // on record unchanged, just means "checked, nothing new" and belongs in
    // this source's own run log, not in the shared admin Izvori queue where
    // it'd be one more row to click through.
    const eventSource = triage.queued.candidates.length > 0
      ? await this.createDiscoverySource(source, html, triage.queued)
      : null;
    await this.recordDiscoveredEvents(source, triage, eventSource?.id, seen);
    await this.prisma.discoveredSourceItem.updateMany({
      where: { monitoredSourceId: source.id, normalizedUrl: { in: normalized } },
      data: { status: DiscoveredItemStatus.PROCESSED, linkedEventSourceId: eventSource?.id },
    });

    return {
      itemsFound: normalized.length,
      itemsNew: newCount,
      candidatesFound: found,
      candidatesCreated: triage.queued.candidates.length,
      candidatesSkipped: found - triage.queued.candidates.length,
      upcoming: found - counts.expired - counts.irrelevant,
      counts: { ...counts, failures },
      partial,
      skipReasons: triage.skipReasons,
      eventSourceId: eventSource?.id,
      // Null whenever the page's own structured data answered and no model
      // call was needed at all.
      listing,
    };
  }

  /** What the page is about when it does not say: a theatre's programme names neither its town nor its hall. Part of the extraction, so it comes before the identity. */
  private stamp(source: MonitoredSource, parsed: ParsedSourceResult): ParsedSourceResult {
    const candidates = parsed.candidates.map((candidate) => {
      const city = !candidate.city?.trim() && source.cityName ? source.cityName : undefined;
      const venueName = !candidate.venueName?.trim() && !candidate.address?.trim() && source.venueName && (city || normalizeDuplicateText(candidate.city) === normalizeDuplicateText(source.cityName ?? "")) ? source.venueName : undefined;
      if (!city && !venueName) return candidate;
      return { ...candidate, ...(city ? { city, missingFields: candidate.missingFields.filter((field) => field !== "city") } : {}), ...(venueName ? { venueName } : {}), _fromSource: [...(city ? ["city"] : []), ...(venueName ? ["venueName"] : [])] };
    });
    return { ...parsed, candidates: stampCandidates(candidates, parsed.sourceUrl || source.url) };
  }

  /**
   * From what a page stated to what an editor has to see. Everything already
   * known or over is set aside first, so requests and model calls are spent
   * only on events that may reach the queue.
   */
  private async settle(source: MonitoredSource, stamped: ParsedSourceResult, links: string[], budget: AiBudget) {
    const found = stamped.candidates.length;
    const known = await this.triageByIdentity(source, stamped);
    const skipped = new Set<unknown>(known.skipped.map((item) => item.candidate));
    let parsed: ParsedSourceResult = { ...stamped, candidates: stamped.candidates.filter((candidate) => !skipped.has(candidate)) };
    const open = parsed.candidates.length;
    parsed = settleCandidates(parsed);
    // A calendar often gives only a title and a day; the picture, the text and
    // the hour are on the event's own page.
    parsed = settleCandidates(await this.enrichThinCandidates(source.id, parsed, links, budget));
    const expired = open - parsed.candidates.length;
    parsed = await this.leaveOutIrrelevant(parsed);
    const irrelevant = open - expired - parsed.candidates.length;
    parsed = this.stripGenericImages(parsed);
    parsed = await this.verifyImages(parsed, source.url);
    parsed = await flagAlreadyImported(this.prisma, this.duplicates, parsed);
    parsed = (await this.locations?.placeCandidates(parsed, { fillAddress: true })) ?? parsed;

    const triage = await this.triageByIdentity(source, parsed);
    const { seen, ...matches } = await this.settleMatches(source, triage);
    const missing = triage.queued.candidates.filter((candidate) => candidate.missingFields.length > 0).length;
    return { found, triage: { ...triage, skipped: [...known.skipped, ...triage.skipped], skipReasons: addUp(known.skipReasons, triage.skipReasons) }, seen,
      counts: { new: triage.queued.candidates.length, incomplete: missing, known: known.skipped.length + triage.skipped.length, expired, irrelevant, ...matches } };
  }

  /** Permanent displays are no event, and an event in a town we know to be in another region is not ours. A town we do not know is left to the editor. */
  private async leaveOutIrrelevant(parsed: ParsedSourceResult): Promise<ParsedSourceResult> {
    const names = [...new Set(parsed.candidates.map((candidate) => candidate.city?.trim()).filter((name): name is string => Boolean(name)))];
    const cities = names.length ? await this.prisma.city.findMany({ where: { name: { in: names, mode: "insensitive" } }, select: { name: true, county: { select: { region: { select: { slug: true } } } } } }) : [];
    const elsewhere = (name?: string) => {
      const same = cities.filter((city) => discoveryTitleKey(city.name) === discoveryTitleKey(name));
      return same.length > 0 && same.every((city) => city.county.region.slug !== HOME_REGION);
    };
    return { ...parsed, candidates: parsed.candidates.filter((candidate) => scheduleKind(candidate) !== "permanent" && !elsewhere(candidate.city)) };
  }

  /**
   * Keeps out of the queue what an editor would only have to dismiss: an
   * event we have, which gets what the source adds offered to it, and one
   * already waiting from another source, whose gaps are filled in. A match
   * that is not certain stays a card with its warning.
   */
  private async settleMatches(source: MonitoredSource, triage: Awaited<ReturnType<MonitoredSourcesService["triageByIdentity"]>>) {
    const seen: { item: (typeof triage.queuedAssessments)[number]; eventId?: number; eventSourceId?: number | null }[] = [];
    const counts = { existing: 0, updated: 0, duplicates: 0 };
    const starts = triage.queuedAssessments.map((item) => new Date(item.candidate.startsAt).getTime()).filter(Number.isFinite);
    if (!starts.length) return { seen, ...counts };
    const [from, to] = [new Date(Math.min(...starts) - 86_400_000), new Date(Math.max(...starts) + 86_400_000)];
    const [pending, twins] = await Promise.all([
      this.prisma.event.findMany({ where: { status: { in: [EventStatus.PENDING_REVIEW, EventStatus.DRAFT] }, startsAt: { lte: to }, OR: [{ startsAt: { gte: from } }, { endsAt: { gte: from } }] }, include: { venue: true, city: true, occurrences: true } }),
      this.prisma.discoveredEvent.findMany({ where: { sourceScope: { not: discoveryScope(source.url) }, importedEventId: null, lastEventSourceId: { not: null }, startsAt: { gte: from, lte: to } } }),
    ]);
    const heldIn = twins.length ? await this.prisma.eventSource.findMany({ where: { id: { in: [...new Set(twins.map((row) => row.lastEventSourceId!))] } }, select: { parsedJson: true } }) : [];
    const waiting = new Map(heldIn.flatMap((row) => ((row.parsedJson as ParsedSourceResult | null)?.candidates ?? []).map((held) => [held._discoveryKey, held] as const)));
    const queued: typeof triage.queuedAssessments = [];
    for (const item of triage.queuedAssessments) {
      const { candidate } = item;
      const input = { ...candidate, cityName: candidate.city };
      if (item.reason === "changed-after-import" && candidate._existingEventId) {
        const differences = await this.differences(candidate._existingEventId, candidate);
        await this.offer(candidate._existingEventId, candidate, source.url);
        if (!differences.length) { seen.push({ item, eventId: candidate._existingEventId }); counts.updated += 1; continue; }
        queued.push({ ...item, candidate: { ...candidate, warnings: [...candidate.warnings, `Razlika prema objavljenom događaju: ${differences.join("; ")}.`] } });
        continue;
      }
      const listed = isCertain(candidate._existingMatch) ? candidate._existingEventId : undefined;
      const entered = pending.map((event) => ({ event, match: probableDuplicate(input, event) })).filter((row) => row.match).sort((a, b) => b.match!.score - a.match!.score)[0];
      const eventId = listed ?? (isCertain(entered?.match) ? entered.event.id : undefined);
      if (eventId) {
        await this.offer(eventId, candidate, source.url);
        seen.push({ item, eventId });
        counts.existing += 1;
        continue;
      }
      const twin = twins.map((row) => ({ row, match: probableDuplicate(input, { id: 0, slug: "", status: "PUBLISHED", title: row.title, startsAt: row.startsAt, cityName: row.cityName, venueName: waiting.get(row.identityKey)?.venueName, address: waiting.get(row.identityKey)?.address, endsAt: waiting.get(row.identityKey)?.endsAt, isAllDay: waiting.get(row.identityKey)?.isAllDay }) }))
        .filter(({ match }) => match).sort((a, b) => b.match!.score - a.match!.score)[0];
      if (twin && isCertain(twin.match) && !twin.row.ignoredAt && await this.completeWaiting(twin.row, candidate)) {
        seen.push({ item, eventSourceId: twin.row.lastEventSourceId });
        counts.duplicates += 1;
        continue;
      }
      // Not certain, or already turned down elsewhere: the editor decides, and is told.
      const hint = entered ? `Možda isti kao događaj #${entered.event.id} koji čeka objavu: „${entered.event.title}”.`
        : twin ? (twin.row.ignoredAt ? `Sličan događaj iz drugog izvora već je odbačen: „${twin.row.title}”.` : `Možda isti događaj već čeka pregled iz drugog izvora: „${twin.row.title}”.`) : "";
      queued.push(hint ? { ...item, candidate: { ...candidate, warnings: [...candidate.warnings, hint] } } : item);
    }
    triage.queuedAssessments = queued;
    triage.queued = { ...triage.queued, candidates: queued.map((item) => item.candidate) };
    return { seen, ...counts };
  }

  /** What the source adds to an event goes to the editor as a suggestion; nothing is written. */
  private async offer(eventId: number, candidate: ParsedEventCandidate, sourceUrl: string): Promise<void> {
    await this.enrichment?.suggest(eventId, offeredBy({ ...candidate, sourceUrl: candidate.sourceUrl || sourceUrl }), candidate.sourceUrl || sourceUrl);
  }

  /** Where the source now says something else than the event does. A gap is not a difference, and neither is another wording. */
  private async differences(eventId: number, candidate: ParsedEventCandidate): Promise<string[]> {
    const event = await this.prisma.event.findUnique({ where: { id: eventId }, select: { startsAt: true, priceText: true, isFree: true, address: true, venue: { select: { name: true, address: true } }, occurrences: { select: { startsAt: true } } } });
    if (!event) return [];
    const other = (own: string | null | undefined, stated: string | null | undefined) => {
      const [a, b] = [normalizeDuplicateText(own ?? ""), normalizeDuplicateText(stated ?? "")];
      return Boolean(a && b && !a.includes(b) && !b.includes(a));
    };
    const found: string[] = [];
    const start = new Date(candidate.startsAt);
    if (!event.occurrences.length && !candidate.occurrences?.length && Number.isFinite(start.getTime()) && start.getTime() !== event.startsAt.getTime()) found.push("termin");
    if (other(event.venue?.name, candidate.venueName)) found.push(`mjesto „${candidate.venueName}”`);
    if (other(event.address || event.venue?.address, candidate.address)) found.push(`adresa „${candidate.address}”`);
    if (other(event.priceText, candidate.priceText)) found.push(`cijena „${candidate.priceText}”`);
    if (typeof candidate.isFree === "boolean" && event.isFree !== null && candidate.isFree !== event.isFree) found.push(candidate.isFree ? "ulaz slobodan" : "ulaz se plaća");
    return found;
  }

  /** The same event waits in the queue from another source: that card gets what it lacks, and no second one appears. */
  private completeWaiting(twin: DiscoveredEvent, candidate: ParsedEventCandidate): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "EventSource" WHERE "id" = ${twin.lastEventSourceId} FOR UPDATE`;
      const row = await tx.eventSource.findUnique({ where: { id: twin.lastEventSourceId! }, select: { parsedJson: true } });
      const parsed = row?.parsedJson as ParsedSourceResult | null | undefined;
      const index = parsed?.candidates?.findIndex((held) => held._discoveryKey === twin.identityKey && (held._status ?? "pending") === "pending") ?? -1;
      if (!parsed || index < 0) return false;
      const held = parsed.candidates[index] as ParsedSourceResult["candidates"][number] & { _alsoAt?: string[] };
      const fields = ["description", "imageUrl", "venueName", "address", "ticketUrl", "priceText", "organizerName", "endsAt"] as const;
      const added = Object.fromEntries(fields.filter((field) => !held[field]?.trim() && candidate[field]?.trim()).map((field) => [field, candidate[field]]));
      // A price says nothing about an event held as free, and the other way round.
      if (held.isFree === true) delete added.priceText;
      const isFree = held.isFree ?? (held.priceText?.trim() && candidate.isFree ? null : candidate.isFree);
      const candidates = parsed.candidates.map((item, at) => (at === index ? { ...held, ...added, isFree, _alsoAt: [...new Set([...(held._alsoAt ?? []), candidate.sourceUrl].filter(Boolean))].slice(0, 10) } : item));
      await tx.eventSource.update({ where: { id: twin.lastEventSourceId! }, data: { parsedJson: { ...parsed, candidates } as object } });
      return true;
    });
  }

  private readPoster(bytes: Buffer, sourceId: number, budget: AiBudget): Promise<ParsedSourceResult> {
    return this.parser.parseBatchWithLlm({ screenshots: [{ base64: bytes.toString("base64"), mediaType: imageType(bytes) }], telemetry: { operation: "monitored_source.poster", ids: { monitored_source_id: sourceId }, contentOrigin: "automated", onUsage: budget.onUsage } });
  }

  /** A PDF programme or a poster. Read once: the same file is never paid for twice. */
  private async readDocument(sourceId: number, url: string, bytes: Buffer, format: SourceFormat, budget: AiBudget): Promise<ParsedSourceResult> {
    const normalizedUrl = normalizeUrl(url, url) ?? url;
    const key = { monitoredSourceId_normalizedUrl: { monitoredSourceId: sourceId, normalizedUrl } };
    const contentHash = sha256Bytes(bytes);
    const result = (candidates: ParsedEventCandidate[]): ParsedSourceResult => ({ sourceUrl: url, sourceType: candidates.length === 1 ? "single" : "batch", candidates: candidates.map((candidate) => ({ ...candidate, sourceUrl: candidate.sourceUrl || url })) });
    const held = await this.prisma.discoveredSourceItem.findUnique({ where: key });
    const stored = held?.contentHash === contentHash ? (held.parsedDetail as { programme?: ParsedEventCandidate[] } | null)?.programme : undefined;
    if (stored) return result(stored);

    const pdf = format === "pdf" ? await readPdf(bytes) : null;
    const calls = pdf?.readMode === "text" ? pdf.windows.length : 1;
    if (!budget.allows(calls)) return result([]);
    const { candidates } = pdf?.readMode === "text" ? await this.parser.parseTextWindowsWithLlm({ windows: pdf.windows, telemetry: { operation: "monitored_source.pdf", ids: { monitored_source_id: sourceId }, contentOrigin: "automated", onUsage: budget.onUsage } })
      : pdf ? await this.parser.parseBatchWithLlm({ documents: [{ base64: bytes.toString("base64") }], telemetry: { operation: "monitored_source.pdf", ids: { monitored_source_id: sourceId }, contentOrigin: "automated", onUsage: budget.onUsage } })
      : await this.readPoster(bytes, sourceId, budget);
    const data = { contentHash, parsedDetail: { programme: candidates } as unknown as object, status: DiscoveredItemStatus.PROCESSED, lastSeenAt: new Date() };
    await this.prisma.discoveredSourceItem.upsert({ where: key, update: data, create: { ...data, monitoredSourceId: sourceId, normalizedUrl, sourceUrl: url } });
    return result(candidates);
  }

  /**
   * Splits a fresh parse into "an editor needs to see this" and "already on
   * record", using the per-event identity in discovery-identity.ts.
   *
   * This is the deduplication. Without it one changed byte on a listing page
   * re-queues every event on that page: production accumulated 3 179 candidate
   * cards for 748 distinct events, 40 cards for one comedy. The identity is
   * deliberately conservative — an undated or untitled candidate gets no key
   * and is queued every time, because over-queueing costs a click and a wrong
   * merge loses an event.
   */
  /**
   * The fingerprint of a fetched page, built from what the parser reads.
   *
   * Kept next to the check so the listing path and the event-page path cannot
   * drift apart: both gate on exactly the text, links and structured payloads
   * that decide what candidates come out.
   */
  private fingerprintOf(sourceUrl: string, html: string): string {
    const text = this.parser.textForFingerprint(html);
    const links = this.parser.extractEventSubLinks(html, sourceUrl);
    return contentFingerprint({ text, links, html, baseUrl: sourceUrl });
  }

  /**
   * Decided identities for the days this extraction covers, indexed by what
   * the event is rather than by its key.
   *
   * Only `importedEventId`/`ignoredAt` rows are loaded: this exists to keep
   * an editor's decision working across a change in how keys are built, not
   * to deduplicate on a looser rule than the key itself.
   */
  private async decidedByDay(scope: string, assessed: { titleKey: string; candidate: { city?: string; startsAt?: string } }[]) {
    const titleKeys = [...new Set(assessed.map((item) => item.titleKey).filter(Boolean))];
    if (!titleKeys.length) return new Map<string, DiscoveredEvent>();

    const rows = await this.prisma.discoveredEvent.findMany({
      where: {
        sourceScope: scope,
        titleKey: { in: titleKeys },
        OR: [{ importedEventId: { not: null } }, { ignoredAt: { not: null } }],
      },
      take: 500,
    });

    const index = new Map<string, DiscoveredEvent>();
    for (const row of rows) {
      const key = termIdentity(scope, row.titleKey, row.cityName, row.startsAt?.toISOString());
      // An imported decision outranks an ignored one for the same term: the
      // event exists on the site, so "already published" is the truer answer.
      const held = index.get(key);
      if (!held || (!held.importedEventId && row.importedEventId)) index.set(key, row);
    }
    return index;
  }

  private async triageByIdentity(source: { id: number; url: string }, parsed: ParsedSourceResult) {
    const scope = discoveryScope(source.url);
    // Read off the stamp rather than recomputed: by the time triage runs, the
    // candidate has been through enrichment, geocoding and image verification,
    // and its startsAt, venueName, sourceUrl and imageUrl may all have moved.
    // `stampCandidates` is called on the extraction, before any of that.
    const assessed = parsed.candidates.map((candidate) => {
      const stamped = candidate as typeof candidate & { _discoveryKey?: string; _discoveryHash?: string };
      if (stamped._discoveryHash === undefined) {
        throw new Error("Candidate reached triage without an identity stamp — stampCandidates must run on the extraction");
      }
      return {
        candidate,
        identityKey: stamped._discoveryKey ?? null,
        titleKey: discoveryTitleKey(candidate.title),
        contentHash: stamped._discoveryHash,
      };
    });

    const keys = assessed.map((item) => item.identityKey).filter((key): key is string => key !== null);
    // Keys are computed from the extraction; the 1 260 identities seeded from
    // the historical backlog were computed from candidates that had already
    // been through enrichment, so some of them carry a different key for the
    // same event. Where that happens the key lookup misses and the event
    // would be offered again — including the 43 an editor has published and
    // the 69 they rejected.
    //
    // So a decided identity is also findable by what it is rather than by its
    // key: same host, same title, same city, same day. Deliberately limited
    // to decided rows — an undecided one being offered once more costs a
    // click, while re-offering a rejected event wastes the decision.
    const decidedFallbacks = await this.decidedByDay(scope, assessed);
    const records = keys.length
      ? await this.prisma.discoveredEvent.findMany({ where: { identityKey: { in: keys } } })
      : [];
    const byKey = new Map(records.map((record) => [record.identityKey, record]));
    for (const item of assessed) {
      if (!item.identityKey || byKey.has(item.identityKey)) continue;
      const fallback = decidedFallbacks.get(termIdentity(scope, item.titleKey, item.candidate.city, item.candidate.startsAt));
      // Adopt the decision under the key this run computed, so the next check
      // finds it directly and the fallback is needed once, not forever.
      if (fallback) byKey.set(item.identityKey, { ...fallback, identityKey: item.identityKey, contentHash: item.contentHash });
    }

    // A record pointing at a review row that has since been deleted must not
    // keep its event out of the queue — nobody ever decided on it.
    const referenced = [...new Set(records.map((record) => record.lastEventSourceId).filter((id): id is number => id !== null))];
    const live = referenced.length
      ? await this.prisma.eventSource.findMany({ where: { id: { in: referenced } }, select: { id: true } })
      : [];
    const liveIds = new Set(live.map((row) => row.id));

    // A date that moves produces a new identity — deliberately, because four
    // nights of one play are four events. The cost is that a postponed event
    // arrives looking brand new next to the one already published under the
    // same name. Same host, same title, same city, already imported: enough
    // to put a hint on the card, never enough to block the import.
    const titleKeys = [...new Set(assessed.map((item) => item.titleKey).filter(Boolean))];
    const siblings = titleKeys.length
      ? await this.prisma.discoveredEvent.findMany({
          where: { sourceScope: scope, titleKey: { in: titleKeys }, importedEventId: { not: null } },
          select: { titleKey: true, cityName: true, importedEventId: true, startsAt: true },
          take: 200,
        })
      : [];

    const queued: ((typeof assessed)[number] & { reason: string })[] = [];
    const skipped: typeof assessed = [];
    const skipReasons: Record<string, number> = {};
    const queueReasons: Record<string, number> = {};

    for (const item of assessed) {
      const decision = decideDiscovery(item.identityKey, item.contentHash, byKey.get(item.identityKey ?? ""), liveIds);
      if (decision.action === "queue") {
        queueReasons[decision.reason] = (queueReasons[decision.reason] ?? 0) + 1;
        const { reason } = decision;
        // An event the source has changed after it was already published is an
        // update, not a find. Say so on the card, or the editor reads it as a
        // duplicate of the event they published last week and ignores it.
        if (decision.reason === "changed-after-import") {
          const eventId = byKey.get(item.identityKey!)!.importedEventId!;
          queued.push({
            ...item,
            reason,
            candidate: {
              ...item.candidate,
              _discoveryKey: item.identityKey ?? undefined,
              _existingEventId: item.candidate._existingEventId ?? eventId,
              warnings: [
                ...item.candidate.warnings,
                `Izvor je promijenio podatke za već objavljeni događaj #${eventId}. Provjerite i uredite postojeći događaj umjesto da kreirate novi.`,
              ],
            },
          });
          continue;
        }

        // A new identity whose title is already published at this host on a
        // different date. The wording has to be true of both readings — a
        // postponed event and a genuine extra term — because nothing here can
        // tell them apart, and only the editor can.
        const sibling = item.titleKey
          ? siblings.find(
              (row) =>
                row.titleKey === item.titleKey &&
                squashedEqual(row.cityName, item.candidate.city) &&
                row.startsAt?.toISOString() !== item.candidate.startsAt,
            )
          : undefined;
        if (sibling?.importedEventId) {
          queued.push({
            ...item,
            reason,
            candidate: {
              ...item.candidate,
              _discoveryKey: item.identityKey ?? undefined,
              _existingEventId: item.candidate._existingEventId ?? sibling.importedEventId,
              warnings: [
                ...item.candidate.warnings,
                `Događaj istog naslova već je objavljen kao #${sibling.importedEventId}, s drugim datumom. Provjerite je li ovo novi termin ili je izvor promijenio datum.`,
              ],
            },
          });
          continue;
        }

        queued.push({ ...item, reason, candidate: { ...item.candidate, _discoveryKey: item.identityKey ?? undefined } });
      } else {
        skipReasons[decision.reason] = (skipReasons[decision.reason] ?? 0) + 1;
        skipped.push(item);
      }
    }

    if (skipped.length) {
      this.logger.log(
        `Source ${source.id}: ${queued.length} of ${assessed.length} candidate(s) queued, ${skipped.length} already on record (${JSON.stringify(skipReasons)})`
      );
    }

    return {
      queued: { ...parsed, candidates: queued.map((item) => item.candidate) },
      queuedAssessments: queued,
      skipped,
      skipReasons,
      queueReasons,
    };
  }

  /**
   * Writes back what this check saw. Queued events get their new content hash
   * and the row that carries them; skipped ones only get `lastSeenAt` bumped,
   * so a later orphan check can still tell a decided event from a forgotten
   * one.
   */
  private async recordDiscoveredEvents(
    source: { id: number; url: string },
    triage: Awaited<ReturnType<MonitoredSourcesService["triageByIdentity"]>>,
    eventSourceId: number | undefined,
    seen: Awaited<ReturnType<MonitoredSourcesService["settleMatches"]>>["seen"] = [],
  ) {
    const scope = discoveryScope(source.url);
    const now = new Date();

    for (const item of triage.queuedAssessments) {
      if (!item.identityKey) continue;
      const startsAt = item.candidate.startsAt ? new Date(item.candidate.startsAt) : null;
      await this.prisma.discoveredEvent.upsert({
        where: { identityKey: item.identityKey },
        create: {
          identityKey: item.identityKey,
          sourceScope: scope,
          monitoredSourceId: source.id,
          contentHash: item.contentHash,
          title: item.candidate.title || "(bez naslova)",
          titleKey: item.titleKey,
          startsAt: startsAt && Number.isFinite(startsAt.getTime()) ? startsAt : null,
          cityName: item.candidate.city || null,
          detailUrl: item.candidate.sourceUrl || null,
          lastEventSourceId: eventSourceId,
        },
        update: {
          contentHash: item.contentHash,
          title: item.candidate.title || "(bez naslova)",
          titleKey: item.titleKey,
          startsAt: startsAt && Number.isFinite(startsAt.getTime()) ? startsAt : null,
          cityName: item.candidate.city || null,
          detailUrl: item.candidate.sourceUrl || null,
          lastSeenAt: now,
          lastEventSourceId: eventSourceId,
          timesSeen: { increment: 1 },
          timesQueued: { increment: 1 },
          // Re-queued because the source changed: the old decision no longer
          // covers the new content, so it goes back on the pending list.
          ignoredAt: null,
          monitoredSourceId: source.id,
        },
      });
    }

    // An event we have, or one waiting from another source: on record as that
    // one, and never queued, so the next check knows it at once.
    for (const { item, eventId, eventSourceId: heldBy } of seen) {
      if (!item.identityKey) continue;
      const startsAt = item.candidate.startsAt ? new Date(item.candidate.startsAt) : null;
      const seenNow = { contentHash: item.contentHash, monitoredSourceId: source.id, ...(eventId ? { importedEventId: eventId } : { lastEventSourceId: heldBy }) };
      await this.prisma.discoveredEvent.upsert({
        where: { identityKey: item.identityKey },
        create: {
          ...seenNow, identityKey: item.identityKey, sourceScope: scope, title: item.candidate.title || "(bez naslova)", titleKey: item.titleKey,
          startsAt: startsAt && Number.isFinite(startsAt.getTime()) ? startsAt : null, cityName: item.candidate.city || null, detailUrl: item.candidate.sourceUrl || null, timesQueued: 0,
        },
        update: { ...seenNow, lastSeenAt: now, timesSeen: { increment: 1 } },
      });
    }

    const seenKeys = triage.skipped.map((item) => item.identityKey).filter((key): key is string => key !== null);
    if (seenKeys.length) {
      await this.prisma.discoveredEvent.updateMany({
        where: { identityKey: { in: seenKeys } },
        data: { lastSeenAt: now, timesSeen: { increment: 1 }, monitoredSourceId: source.id },
      });
    }
  }

  private async processEventPage(source: MonitoredSource, html: string, budget: AiBudget) {
    const normalizedUrl = normalizeUrl(source.url, source.url) ?? source.url;
    const existing = await this.prisma.discoveredSourceItem.findUnique({
      where: { monitoredSourceId_normalizedUrl: { monitoredSourceId: source.id, normalizedUrl } },
      include: { linkedEventSource: true },
    });

    const extracted = this.parser.extractJsonLdEvents(html, source.url)
      ?? (budget.allows() ? await this.parser.parseBatchWithLlm({ rawHtml: html, sourceUrl: source.url, telemetry: { operation: "monitored_source.event_page", ids: { monitored_source_id: source.id }, contentOrigin: "automated", onUsage: budget.onUsage } })
        : { sourceUrl: source.url, sourceType: "single" as const, candidates: [] });
    // The same way as a listing's candidates from here on: identity from the
    // extraction, then the stages that ask the network.
    const { found, triage, seen, counts } = await this.settle(source, this.stamp(source, extracted), [], budget);
    // If this page was already linked to a published Event, carry the eventId
    // forward so the admin review screen can flag it as a possible update
    // instead of an unrelated new candidate (design doc §12).
    const linkedEventId = existing?.linkedEventSource?.eventId ?? undefined;
    // Same "don't queue empty reviews" rule as the listing-page path.
    const eventSource = triage.queued.candidates.length > 0
      ? await this.createDiscoverySource(source, html, triage.queued, linkedEventId)
      : null;
    await this.recordDiscoveredEvents(source, triage, eventSource?.id, seen);

    await this.prisma.discoveredSourceItem.upsert({
      where: { monitoredSourceId_normalizedUrl: { monitoredSourceId: source.id, normalizedUrl } },
      update: { lastSeenAt: new Date(), status: DiscoveredItemStatus.PROCESSED, linkedEventSourceId: eventSource?.id },
      create: { monitoredSourceId: source.id, normalizedUrl, sourceUrl: source.url, status: DiscoveredItemStatus.PROCESSED, linkedEventSourceId: eventSource?.id },
    });

    return {
      itemsFound: 1,
      itemsNew: existing ? 0 : 1,
      candidatesFound: found,
      candidatesCreated: triage.queued.candidates.length,
      candidatesSkipped: found - triage.queued.candidates.length,
      upcoming: found - counts.expired - counts.irrelevant,
      counts: { ...counts, failures: 0 },
      partial: false,
      skipReasons: triage.skipReasons,
      eventSourceId: eventSource?.id,
    };
  }

  /**
   * Reads an event's own page, reusing the previous result when nothing on it
   * that matters has changed. The page's structured data and plain statements
   * answer first; a model is asked only for a missing date, first about the
   * text and then, on the many pages that say everything in the picture,
   * about the poster.
   */
  private async parseDetailCached(sourceId: number, detailUrl: string, body: string, needsDate: boolean, budget: AiBudget, posters: { left: number }): Promise<ParsedEventCandidate | undefined> {
    const structured = this.parser.extractJsonLdEvents(body, detailUrl)?.candidates[0];
    if (structured?.startsAt) return structured;
    const facts = detailFacts(body, detailUrl, (html) => this.parser.textForFingerprint(html));
    const blank: ParsedEventCandidate = { title: "", description: "", startsAt: "", endsAt: "", venueName: "", address: "", city: "", county: "", region: "", category: "", isFree: null, priceText: "", ticketUrl: "", sourceUrl: detailUrl, organizerName: "", imageUrl: "", confidence: 0.5, missingFields: [], warnings: [] };
    const stated: ParsedEventCandidate = { ...blank, ...facts };
    if (!needsDate || stated.startsAt) return stated;

    const normalizedUrl = normalizeUrl(detailUrl, detailUrl) ?? detailUrl;
    const key = { monitoredSourceId_normalizedUrl: { monitoredSourceId: sourceId, normalizedUrl } };
    // What the page says, not its bytes: a nonce would pay for the same answer every day.
    const hash = sha256([this.parser.textForFingerprint(body), stated.imageUrl, ...structuredPayloads(body)].join("\u0000"));
    const existing = await this.prisma.discoveredSourceItem.findUnique({ where: key });
    if (existing?.contentHash === hash && existing.parsedDetail) return existing.parsedDetail as unknown as ParsedEventCandidate;
    if (!budget.allows()) return stated;

    const read = (await this.parser.parseBatchWithLlm({ rawHtml: body, sourceUrl: detailUrl, telemetry: { operation: "monitored_source.enrich", ids: { monitored_source_id: sourceId }, contentOrigin: "automated", onUsage: budget.onUsage } })).candidates[0];
    let detail: ParsedEventCandidate = read ? { ...read, imageUrl: read.imageUrl || stated.imageUrl, description: read.description || stated.description } : stated;
    if (!detail.startsAt && stated.imageUrl && !this.isGenericImage(stated.imageUrl) && posters.left > 0 && budget.allows()) {
      posters.left -= 1;
      const poster = await politeFetch(stated.imageUrl);
      if (poster.outcome === "ok" && poster.bytes && formatOf(poster) === "image") {
        const [seen] = (await this.readPoster(poster.bytes, sourceId, budget)).candidates;
        if (seen) detail = { ...seen, description: detail.description || seen.description, imageUrl: stated.imageUrl, sourceUrl: detailUrl };
      }
    }
    const data = { contentHash: hash, parsedDetail: detail as unknown as object, lastSeenAt: new Date() };
    await this.prisma.discoveredSourceItem.upsert({ where: key, update: data, create: { ...data, monitoredSourceId: sourceId, normalizedUrl, sourceUrl: detailUrl, status: DiscoveredItemStatus.PROCESSED } });
    return detail;
  }

  private async enrichThinCandidates(sourceId: number, parsed: ParsedSourceResult, links: string[], budget: AiBudget): Promise<ParsedSourceResult> {
    const posters = { left: MAX_POSTERS };
    const candidates = [...parsed.candidates];
    let fetched = 0;

    // Budget the fetches by what's actually missing. A candidate with no
    // image/date/description is unusable and worth a detail fetch; one that
    // only lacks a street address is already reviewable, and addresses are
    // the field detail pages most often don't carry anyway — enriching those
    // first would spend the whole budget for nothing.
    // A candidate with no date at all goes first within that budget. It is the
    // one kind the deduplication cannot key, so it is re-queued on every
    // single check until something gives it a date — and on a month-calendar
    // listing, where the day is a bare "8." heading and never part of the
    // entry, that is most of the page. The date is on the detail page, so
    // spending the first fetches there turns recurring inbox noise into real
    // events, at no extra cost: the cap and the fetch count are unchanged.
    const missingDate: number[] = [];
    const missingCore: number[] = [];
    const missingAddressOnly: number[] = [];
    candidates.forEach((candidate, i) => {
      const hasRealImage = candidate.imageUrl && !this.isGenericImage(candidate.imageUrl);
      if (!candidate.startsAt) missingDate.push(i);
      else if (!hasRealImage || !candidate.description) missingCore.push(i);
      else if (!candidate.address) missingAddressOnly.push(i);
    });

    for (const i of [...missingDate, ...missingCore, ...missingAddressOnly]) {
      if (fetched >= MAX_ENRICH_FETCHES) break;
      const candidate = candidates[i];
      const hasRealImage = candidate.imageUrl && !this.isGenericImage(candidate.imageUrl);

      // An aggregator that carries the event's own origin URL hands us the
      // detail page outright — no title-to-slug guessing, and it points at
      // the organiser's own listing, which is where the address actually
      // lives. Fall back to matching a same-page link only without one.
      const match = this.ownDetailUrl(candidate.sourceUrl, parsed.sourceUrl)
        ?? this.findMatchingLink(candidate.title, links);
      if (!match) continue;
      fetched++;

      // One retry — a transient timeout/network hiccup on the detail-page
      // fetch otherwise silently leaves an already-known-thin candidate
      // exactly as thin as before, with no second chance.
      let detailResult = await politeFetch(match);
      if (detailResult.outcome !== "ok") detailResult = await politeFetch(match);
      if (detailResult.outcome !== "ok") continue;
      // Enrichment is best-effort: a detail page the parser chokes on must
      // not take down the whole check and discard every other candidate the
      // listing already yielded.
      let detail: ParsedEventCandidate | undefined;
      try {
        detail = await this.parseDetailCached(sourceId, match, detailResult.body, !candidate.startsAt, budget, posters);
      } catch {
        continue;
      }
      if (!detail) continue;

      // A real image already carried by the listing's structured data beats
      // anything scraped off the detail page — sites increasingly serve a
      // per-event *generated* og:image (title text on a branded background),
      // which looks specific enough to pass any filename check but is not
      // the event's poster.
      const detailImage = detail.imageUrl && !this.isGenericImage(detail.imageUrl) ? detail.imageUrl : "";
      const matchedImage = (hasRealImage ? candidate.imageUrl : "") || detailImage || this.findMatchingImage(candidate.title, detailResult.body, match);

      // Which tracked fields the detail page's model call supplied: the
      // editor's later corrections of those belong to that call, not the listing's.
      const enrichedFields = (["startsAt", "endsAt", "venueName", "address"] as const).filter((k) => !candidate[k] && detail[k]);
      if (!candidate.occurrences?.length && detail.occurrences?.length) (enrichedFields as string[]).push("occurrences");
      const detailAi = (detail as { _ai?: ParsedSourceResult["candidates"][number]["_ai"] })._ai;
      const merged: ParsedEventCandidate = {
        ...candidate,
        ...(enrichedFields.length ? { _enrichedFields: enrichedFields as string[], ...(detailAi ? { _aiEnrich: detailAi } : {}) } : {}),
        description: detail.description || candidate.description,
        imageUrl: matchedImage,
        startsAt: candidate.startsAt || detail.startsAt,
        endsAt: candidate.endsAt || detail.endsAt,
        occurrences: candidate.occurrences?.length ? candidate.occurrences : detail.occurrences,
        venueName: candidate.venueName || detail.venueName,
        address: candidate.address || detail.address,
        ticketUrl: candidate.ticketUrl || detail.ticketUrl,
        priceText: candidate.priceText || (candidate.isFree === true ? "" : detail.priceText),
        isFree: candidate.isFree ?? (candidate.priceText ? null : detail.isFree),
        organizerName: candidate.organizerName || detail.organizerName,
        sourceUrl: match,
        confidence: Math.max(candidate.confidence, detail.confidence),
      };
      // What is missing is a fact about the merged candidate, not about the
      // detail page: a film page with no screening times reports `startsAt`
      // missing even though the listing supplied them, and the merge never
      // copies the city, so the detail page's list cannot stand in for it.
      // Keep the listing's own flags, minus those the merge has filled (a value
      // that was empty and no longer is; a fallback such as category "ostalo"
      // was never empty, so its flag stays), and flag any required field the
      // merge left empty.
      const value = (c: ParsedEventCandidate, field: string) => c[field as keyof ParsedEventCandidate];
      const filledByMerge = (field: string) => !value(candidate, field) && Boolean(value(merged, field));
      const stillEmpty = (["title", "startsAt", "city"] as const).filter((field) => !merged[field]);
      merged.missingFields = [...new Set([...candidate.missingFields.filter((field) => !filledByMerge(field)), ...stillEmpty])];
      candidates[i] = merged;
    }

    return { ...parsed, candidates };
  }

  /** Fuzzy-matches a candidate title to a discovered link by comparing
   *  significant words against the link's last path segment — the only
   *  signal available without a real per-site config (design doc §9: no
   *  bespoke scraper per site). Requires 2+ shared words and >=50% overlap
   *  to avoid matching on a single common word. */
  private findMatchingLink(title: string, links: string[]): string | null {
    const titleWords = new Set(this.significantWords(title));
    if (titleWords.size === 0) return null;

    let best: { link: string; score: number } | null = null;
    for (const link of links) {
      let slug: string;
      try {
        slug = new URL(link).pathname.split("/").filter(Boolean).pop() ?? "";
      } catch {
        continue;
      }
      const slugWords = new Set(this.significantWords(slug.replace(/-\d+$/, "").replace(/-/g, " ")));
      const overlap = [...titleWords].filter((w) => slugWords.has(w)).length;
      const score = overlap / titleWords.size;
      if (overlap >= 2 && score >= 0.5 && (!best || score > best.score)) best = { link, score };
    }
    return best?.link ?? null;
  }

  /** Sites often set a site-wide fallback og:image ("og-default.png", a logo,
   *  a "no image" placeholder) that satisfies "does this candidate have an
   *  imageUrl" without being a real per-event photo — treat those as no
   *  image at all so enrichment still tries to find the real one. */
  private isGenericImage(url: string): boolean {
    if (!url) return true;
    let path: string;
    let filename: string;
    try {
      path = new URL(url).pathname;
      filename = path.split("/").pop() ?? "";
    } catch {
      path = url;
      filename = url;
    }
    // Generated social cards (/api/og/<slug>, /opengraph-image) carry a
    // per-event name, so only the path shape gives them away — they render
    // the title over a template rather than showing the actual poster.
    if (/\/(api\/)?(og|opengraph)(-image)?(\/|$)/i.test(path)) return true;
    return /(og-?default|og-?image|placeholder|fallback|generic|no-?image|default-?image|logo)/i.test(filename);
  }

  /** An aggregator's per-event "original_url" is only useful for enrichment
   *  when it's a real off-listing page: same-page anchors and the listing URL
   *  itself would just re-fetch what we already parsed. */
  private ownDetailUrl(candidateUrl: string, listingUrl: string): string | null {
    if (!candidateUrl) return null;
    let candidate: URL;
    try {
      candidate = new URL(candidateUrl);
    } catch {
      return null;
    }
    if (candidate.protocol !== "http:" && candidate.protocol !== "https:") return null;
    try {
      const listing = new URL(listingUrl);
      if (candidate.origin === listing.origin && candidate.pathname === listing.pathname) return null;
    } catch {
      /* listing URL unparseable — the candidate URL still stands on its own */
    }
    return candidate.toString();
  }

  /** Same word-overlap technique as findMatchingLink, applied to <img> file
   *  names instead of page links — for sites that don't set an og:image meta
   *  tag but do name the uploaded photo after the event (e.g.
   *  "/foto/naslovna/dobro world cup 2026.jpg" for "DOBRO World Cup Osijek"). */
  private findMatchingImage(title: string, html: string, baseUrl: string): string {
    const titleWords = new Set(this.significantWords(title));
    if (titleWords.size === 0) return "";

    let best: { src: string; score: number } | null = null;
    const imgRe = /<img\b[^>]*\bsrc=["']([^"']+)["']/gi;
    let m: RegExpExecArray | null;
    while ((m = imgRe.exec(html)) !== null) {
      const src = m[1].trim();
      const filename = src.split("/").pop() ?? "";
      const nameWords = new Set(this.significantWords(filename.replace(/\.\w+$/, "").replace(/[_-]/g, " ")));
      if (nameWords.size === 0) continue;
      const overlap = [...titleWords].filter((w) => nameWords.has(w)).length;
      // Filenames are usually an abbreviated version of the title (a few
      // keywords, not the full sentence) — score against the filename's own
      // word count, not the title's, or a short-but-correct filename would
      // never clear the bar.
      const score = overlap / nameWords.size;
      if (overlap >= 2 && score >= 0.5 && (!best || score > best.score)) best = { src, score };
    }
    if (!best) return "";
    try {
      return new URL(best.src, baseUrl).toString();
    } catch {
      return "";
    }
  }

  /** Final safety net — collapses any site-wide fallback image that survived
   *  enrichment (no matching link found, detail fetch failed, or this is an
   *  event page where enrichment never runs at all) so the review screen
   *  shows "no image" instead of a fake per-event photo. */
  /**
   * Drops image URLs that no longer resolve, and recovers what it can.
   *
   * An aggregator can advertise an image its storage has since deleted while
   * its own pages still render it from an image-proxy cache. Passing that URL
   * through unchecked hands the admin a broken image with no explanation, so
   * verify it, retry through the source site's own proxy (which is what its
   * pages are really showing), and only then give up and clear the field —
   * "Nema slike" is honest, a broken box is not.
   */
  private async verifyImages(parsed: ParsedSourceResult, sourceUrl: string): Promise<ParsedSourceResult> {
    const checked = new Map<string, string>();
    const candidates = [...parsed.candidates];

    for (let i = 0; i < candidates.length; i++) {
      const original = candidates[i].imageUrl;
      if (!original) continue;

      let resolved = checked.get(original);
      if (resolved === undefined) {
        resolved = (await imageIsReachable(original))
          ? original
          : (await this.viaSourceImageProxy(original, sourceUrl)) ?? "";
        checked.set(original, resolved);
      }
      if (resolved !== original) candidates[i] = { ...candidates[i], imageUrl: resolved };
    }

    return { ...parsed, candidates };
  }

  /** Next.js sites expose /_next/image, which keeps serving an optimised copy
   *  after the original is gone. Worth one attempt before declaring the image
   *  lost, since it is the very copy the source site itself displays. */
  private async viaSourceImageProxy(imageUrl: string, sourceUrl: string): Promise<string | null> {
    let proxied: string;
    try {
      proxied = `${new URL(sourceUrl).origin}/_next/image?url=${encodeURIComponent(imageUrl)}&w=1200&q=75`;
    } catch {
      return null;
    }
    return (await imageIsReachable(proxied)) ? proxied : null;
  }

  private stripGenericImages(parsed: ParsedSourceResult): ParsedSourceResult {
    const candidates = parsed.candidates.map((c) =>
      c.imageUrl && this.isGenericImage(c.imageUrl) ? { ...c, imageUrl: "" } : c
    );
    return { ...parsed, candidates };
  }

  private significantWords(text: string): string[] {
    return text
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length > 2 && !STOPWORDS.has(w));
  }

  private createDiscoverySource(source: { id: number; url: string; organizerId?: number | null }, rawHtml: string, parsed: ParsedSourceResult, eventId?: number) {
    const avgConfidence = parsed.candidates.length
      ? parsed.candidates.reduce((sum, c) => sum + c.confidence, 0) / parsed.candidates.length
      : 0;
    const needsReview = parsed.candidates.some(candidateNeedsReview);
    return this.prisma.eventSource.create({
      data: {
        type: EventSourceType.SCRAPE_DISCOVERY,
        // Provenance, so a deleted source no longer leaves anonymous rows in
        // the queue. SET NULL on delete, never cascade: the candidates and the
        // decisions taken on them have to outlive the source.
        monitoredSourceId: source.id,
        sourceUrl: source.url,
        rawHtml,
        organizerId: source.organizerId ?? undefined,
        eventId,
        parsedJson: parsed as object,
        confidence: avgConfidence,
        status: needsReview ? "NEEDS_REVIEW" : "PARSED",
      },
    });
  }

  private async recordSuccess(
    id: number,
    opts: {
      status: MonitoredSourceCheckStatus;
      httpStatus?: number;
      etag?: string | null;
      lastModified?: string | null;
      contentHash?: string;
      fingerprint?: string;
      /** Set only when the page was actually parsed, which resets the staleness floor. */
      fullParse?: boolean;
      /** Events still to come that a full parse found; none, again and again, makes the visits rarer. */
      upcoming?: number;
      /** The AI budget had no room for all of it: come back sooner than usual. */
      postponed?: boolean;
    },
  ) {
    const now = new Date();
    const source = await this.prisma.monitoredSource.findUniqueOrThrow({ where: { id } });
    const emptyChecks = opts.upcoming === undefined ? source.emptyChecks : opts.upcoming > 0 ? 0 : source.emptyChecks + 1;
    await this.prisma.monitoredSource.update({
      where: { id },
      data: {
        emptyChecks,
        lastCheckedAt: now,
        lastSuccessAt: now,
        lastStatus: opts.status,
        lastHttpStatus: opts.httpStatus,
        etag: opts.etag ?? source.etag,
        lastModified: opts.lastModified ?? source.lastModified,
        contentFingerprint: opts.fingerprint ?? source.contentFingerprint,
        lastFullParseAt: opts.fullParse ? now : source.lastFullParseAt,
        contentHash: opts.contentHash ?? source.contentHash,
        consecutiveFailures: 0,
        lastError: null,
        nextCheckAt: nextCheckAfter(now, opts.postponed ? Math.min(source.checkIntervalMinutes, POSTPONED_MINUTES) : source.checkIntervalMinutes, emptyChecks),
      },
    });
  }

  private async recordFailure(id: number, error: string, httpStatus?: number) {
    const now = new Date();
    const source = await this.prisma.monitoredSource.findUniqueOrThrow({ where: { id } });
    const consecutiveFailures = source.consecutiveFailures + 1;
    const backoffMultiplier = Math.min(2 ** consecutiveFailures, MAX_BACKOFF_MULTIPLIER);
    const autoDisable = consecutiveFailures >= MAX_CONSECUTIVE_FAILURES_BEFORE_DISABLE;

    if (autoDisable) {
      this.logger.warn(`Monitored source ${id} disabled after ${consecutiveFailures} consecutive failures: ${error}`);
    }

    await this.prisma.monitoredSource.update({
      where: { id },
      data: {
        lastCheckedAt: now,
        lastStatus: MonitoredSourceCheckStatus.ERROR,
        lastHttpStatus: httpStatus,
        consecutiveFailures,
        lastError: error,
        isActive: autoDisable ? false : undefined,
        nextCheckAt: new Date(now.getTime() + source.checkIntervalMinutes * backoffMultiplier * 60_000),
      },
    });
  }
}
