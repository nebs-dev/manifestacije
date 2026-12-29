import { candidateNeedsReview } from "../ai-parser/date-evidence";
import { createHash } from "node:crypto";
import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException, Optional } from "@nestjs/common";
import { Cron, CronExpression } from "@nestjs/schedule";
import { DiscoveredEvent, DiscoveredItemStatus, EventSourceType, EventStatus, MonitoredSource, MonitoredSourceCheckStatus, MonitoredSourceType, Prisma } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { AiEventParserService, ParsedEventCandidate, ParsedSourceResult } from "../ai-parser/ai-event-parser.service";
import { DiscoveryReader, type AiCall, type Fragment, type FragmentEvent } from "../ai-parser/discovery-reader";
import { DuplicatesService } from "../duplicates/duplicates.service";
import { settleCandidates, flagAlreadyImported } from "../ai-parser/candidate-filters";
import { imageIsReachable, mayRecover, politeFetch } from "./source-fetch";
import { AiBudget, type AiUse } from "./ai-budget";
import { filmTitle } from "./programme-schedule";
import { MAYBE_OFF, NO_HOUR, NO_HOURS, NO_YEAR, readOwnPage, standsForEvents, type OwnPage, withHourFromText } from "./detail-page";
import { emptyByEarlierReader, EXTRACTION_VERSION, type ContentDiagnostics } from "./primary-content";
import { EARLIER, OVER, STALE, asCard, blankCandidate, candidateFromQuotes, eveningKey, gatherScreenings, markEvenings, readListing, screeningCandidate, sortOut, townIn, townOfVenue, upcomingBlocks, withScreening, asMeant, type Discovered, type LeftOut } from "./listing-reader";
import { PaidReading, type Reading } from "./paid-reading";
import { applyPlan, expired } from "./review-backlog";
import { besideSchedule, readSchedule } from "./programme-schedule";
import { calendarAsHtml, eventsApiAsHtml, feedAsHtml, formatOf, nextPageUrl, programmePdfs, type SourceFormat } from "./source-formats";
import { nextCheckAfter } from "./source-pacing";
import { readPdf } from "../ai-intake/pdf-document";
import { normalizeDuplicateText, probableDuplicate, type DuplicateRecord } from "../duplicates/duplicate-matching";
import { EnrichmentService, offeredBy } from "../enrichment/enrichment.service";
import { scheduleKind } from "../schedule/schedule-rules";
import { LocationsService } from "../locations/locations.service";
import { zagrebDateKey } from "../common/zagreb-time";
import { earlierEdition } from "./old-announcements";
import { normalizeUrl } from "./url-normalize";
import { decideDiscovery, discoveryScope, discoveryKeysOf, discoveryTitleKey, isUndatedKey, readAnotherWay, stampCandidates, stampDated, READING } from "./discovery-identity";
import { datedFrom, namesAnotherPlace, NO_DATE, sameSourceEntry } from "./same-source-entry";
import { differencesFrom, isCancelled, isPostponed, sameTerms, type Held } from "./source-differences";
import { contentFingerprint } from "./content-fingerprint";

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
const MAX_PROGRAMME_PDFS = 3;
const MAX_POSTERS = 3;
/** Entries a check names among those it took for no event. */
const MAX_LEFT_OUT = 40;
/** A check the AI budget had no room for tries again after this long. */
const POSTPONED_MINUTES = 6 * 60;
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

const READ_AGAIN_MS = FULL_PARSE_AFTER_DAYS * 86_400_000;
/** An undated event that was turned down says nothing about one announced this much later. */
const UNDATED_MEMORY_MS = 30 * 86_400_000;
/** Event pages one check reads when the listing itself says nothing. */
const MAX_SUBPAGES = 10;
/** Texts of one listing that are new to the model, per check; the rest waits for the next one. */
const MAX_NEW_BLOCKS = 12;
const UNCLEAR = "sadržaj stranice nije pouzdano pročitan";
/** A page whose own text could not be found is looked at again the next day: it may be rebuilt, or served whole. */
const UNCLEAR_AGAIN_MS = 20 * 3_600_000;
/** Pages a check names among those it read, with what was chosen on each. */
const MAX_PAGES_NAMED = 20;
const FROM_FILE = "Pročitano s plakata ili skeniranog programa. Usporedite s izvorom.";

type Candidate = ParsedSourceResult["candidates"][number] & Partial<Discovered>;
/** How one page was read. */
type PageRead = { url: string } & ContentDiagnostics;
/** What an event's own page said, as it is remembered for a week. */
type Detail = ParsedEventCandidate & Pick<Candidate, "_ai"> & { _readAt?: string; _over?: boolean; _stale?: boolean; _notEvent?: boolean; /** The other events of a page that lists what a house has on. */ _others?: Detail[]; _hourMissing?: boolean; /** The name its text gives the one event it dates, where its title is of something else. */ _named?: string; /** The page's own text could not be told from the rest of it. */ _incomplete?: boolean; _extraction?: number };
const withoutCancelled = (title: string) => (isCancelled(title) || isPostponed(title) ? title : "").replace(/^\s*(?:(?:otkazan|odgo[đd]en)[aeio]?|odgoda|otkazuje se|odga[đd]a se|ne odr[zž]ava se)(?!\p{L})\s*[:!–-]*\s*|\s*[(–-]*\s*(?:(?:je\s+|se\s+)?(?:otkazan|odgo[đd]en)[aeio]?|se\s+(?:otkazuje|odga[đd]a)|ne odr[zž]ava se)\s*[)!.]*\s*$/giu, "") || title;
/** The card, still undecided, that stands for one identity. */
const cardIndex = (parsed: ParsedSourceResult | null | undefined, key: string) => parsed?.candidates?.findIndex((held) => discoveryKeysOf(held).includes(key) && (held._status ?? "pending") === "pending") ?? -1;
/** Both name the hall, and it is the same one. */
const samePlaceStated = (a: ParsedEventCandidate, b: ParsedEventCandidate) => Boolean(a.venueName?.trim()) && normalizeDuplicateText(a.venueName) === normalizeDuplicateText(b.venueName);
const heldAs = (candidate: Candidate): Held => ({ ...candidate, cityName: candidate.city });
/** What one candidate lacks and another, about the same event, has. */
function filledFrom(waiting: Candidate & { _alsoAt?: string[] }, candidate: Candidate) {
  const held = datedFrom(waiting, candidate);
  const fields = ["description", "imageUrl", "venueName", "address", "ticketUrl", "priceText", "organizerName", "endsAt"] as const;
  const added = Object.fromEntries(fields.filter((field) => !held[field]?.trim() && candidate[field]?.trim()).map((field) => [field, candidate[field]]));
  // A price says nothing about an event held as free, and the other way round.
  if (held.isFree === true) delete added.priceText;
  const isFree = held.isFree ?? (held.priceText?.trim() && candidate.isFree ? null : candidate.isFree);
  // What the other entry says differently is not filled in, and not kept quiet either.
  const differences = differencesFrom(heldAs(held), heldAs(candidate), { place: false });
  const warnings = differences.length ? [...held.warnings, `Druga najava istog događaja navodi drukčije: ${differences.join("; ")}.`] : held.warnings;
  const _alsoKeys = [...new Set([...(held._alsoKeys ?? []), ...discoveryKeysOf(candidate)])].filter((key) => key !== held._discoveryKey);
  return { ...held, ...added, isFree, warnings, _alsoKeys, _alsoAt: [...new Set([...(held._alsoAt ?? []), candidate.sourceUrl].filter((url) => url && url !== held.sourceUrl))].slice(0, 10) };
}

/** The terms of two entries of one event, each once; a day told with its hours is not told as a whole day too. */
function termsOfBoth<T extends { startsAt: string; isAllDay?: boolean }>(one: T[], other: T[]): T[] {
  const terms = [...new Map([...one, ...other].map((term) => [Date.parse(term.startsAt), term])).values()].sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt));
  const timed = new Set(terms.filter((term) => !term.isAllDay).map((term) => zagrebDateKey(new Date(term.startsAt))));
  return terms.filter((term) => !term.isAllDay || !timed.has(zagrebDateKey(new Date(term.startsAt))));
}

/** What a house's programme names beside the entries of the list, without those already there: the same identity, and no other hall. What either knows of its terms is told. */
export function withMore(shown: Candidate[], more: Candidate[]): Candidate[] {
  const all = [...shown];
  for (const candidate of more) {
    const at = all.findIndex((held) => candidate._discoveryKey && held._discoveryKey === candidate._discoveryKey && !(held.venueName?.trim() && candidate.venueName?.trim() && !samePlaceStated(held, candidate)));
    if (at < 0) all.push(candidate);
    else if (candidate.occurrences?.length) all[at] = { ...all[at], occurrences: termsOfBoth(candidate.occurrences, all[at].occurrences ?? []) };
  }
  return all;
}
const addUp = (a: Record<string, number>, b: Record<string, number>) => Object.fromEntries([...new Set([...Object.keys(a), ...Object.keys(b)])].map((key) => [key, (a[key] ?? 0) + (b[key] ?? 0)]));
/** A candidate in the shape the duplicate matcher compares against. */
const asRecord = (candidate: ParsedEventCandidate): DuplicateRecord => ({ ...candidate, id: 0, slug: "", status: "PUBLISHED", city: undefined, cityName: candidate.city });
const isCertain = (match?: { certain?: boolean } | null) => match?.certain === true;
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
    @Optional() private readonly reader?: DiscoveryReader,
  ) {}

  /** Every source with what it brought over the last 30 days and what it cost. */
  async list() {
    const [sources, checks, decisions] = await Promise.all([
      this.prisma.monitoredSource.findMany({ include: { organizer: true }, orderBy: { nextCheckAt: "asc" } }),
      this.prisma.$queryRaw<{ id: number; checks: number; failed: number; found: number; matched: number; duplicates: number; costUsd: number; postponed: number; last: { outcome?: string; partial?: boolean; toRetry?: number; ai?: Partial<AiUse> } | null }[]>`
        SELECT (payload->>'monitoredSourceId')::int AS id, count(*)::int AS checks, (count(*) FILTER (WHERE status = 'FAILED'))::int AS failed,
          coalesce(sum((result->'counts'->>'new')::int), 0)::int AS found,
          coalesce(sum(coalesce((result->'counts'->>'existing')::int, 0) + coalesce((result->'counts'->>'updated')::int, 0)), 0)::int AS matched,
          coalesce(sum((result->'counts'->>'duplicates')::int), 0)::int AS duplicates,
          coalesce(sum(coalesce((result->'ai'->>'costUsd')::float, 0) + coalesce((result->'ai'->>'reservedUsd')::float, 0)), 0)::float AS "costUsd",
          coalesce(sum((result->'ai'->>'postponed')::int), 0)::int AS postponed,
          (array_agg(jsonb_build_object('outcome', result->'outcome', 'partial', result->'partial', 'toRetry', result->'toRetry', 'ai', result->'ai') ORDER BY id DESC))[1] AS last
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
        checks: 0, failed: 0, found: 0, matched: 0, duplicates: 0, costUsd: 0, postponed: 0, last: null, ...byCheck.get(source.id),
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

  /** Cards of events that are over leave the review queue by themselves; how, and how they come back: review-backlog.ts. */
  @Cron("10 * * * *")
  async letGoOfExpired() {
    try {
      const rows = await this.prisma.eventSource.findMany({ where: { type: "SCRAPE_DISCOVERY", status: { not: "LINKED" } }, select: { id: true, sourceUrl: true, createdAt: true, parsedJson: true } });
      const items = expired(rows);
      if (!items.length) return;
      const { cards, packages } = await applyPlan(this.prisma, { items }, false, "expiry");
      this.logger.log(`${cards} expired card(s) in ${packages} package(s) left the review queue`);
    } catch (err) {
      this.logger.error("Letting go of expired cards failed", err instanceof Error ? err.stack : String(err));
      reportError(err, { operation: "monitored_source.expiry" });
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
    const budget = new AiBudget(this.prisma, job.id, source.id);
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
      const page = document ? { html: "", pages: 1, more: false, failed: false, composed: false } : await this.collectHtml(source.url, format, result.body);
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
      const report = { extraction: { version: EXTRACTION_VERSION }, ...outcome, format, pages: page.pages, partial, ai: budget.use };

      // What was put off is read soon, and what a site could not answer at the
      // next ordinary visit. Either way the page is not marked as read.
      const read = budget.use.postponed === 0 && outcome.unread === 0;
      // While the model rests, the page stays unread for it, and is taken up when the rest is over.
      // An own page whose text could not be told from what surrounds it is tried again too, though the list stays as it is.
      const complete = read && !page.failed && outcome.toRetry === 0 && outcome.unclear === 0 && budget.use.resting === 0;
      // "Not modified" speaks for the first page alone, so it is asked only where that page is everything.
      const alone = page.pages === 1 && !page.composed && outcome.attachments === 0;
      await this.recordSuccess(source.id, {
        status: "OK", httpStatus: result.httpStatus, postponed: !read, upcoming: read ? outcome.upcoming : undefined,
        ...(complete ? { etag: alone ? result.etag : null, lastModified: alone ? result.lastModified : null, contentHash, fingerprint, fullParse: true } : {}),
      });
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
      await this.prisma.ingestionJob.update({ where: { id: job.id }, data: { status: "FAILED", error: message, result: { ai: budget.use, extraction: { version: EXTRACTION_VERSION } } } }).catch(() => undefined);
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

  /** The whole listing as one document, whatever form and however many pages it comes in: `more` when it goes on past what was read, `failed` when a further page did not answer, `composed` when it was put together from other requests. */
  private async collectHtml(sourceUrl: string, format: SourceFormat, firstBody: string): Promise<{ html: string; pages: number; more: boolean; failed: boolean; composed: boolean }> {
    const whole = { pages: 1, more: false, failed: false, composed: false };
    if (format === "feed") return { ...whole, html: feedAsHtml(firstBody) };
    if (format === "calendar") return { ...whole, html: calendarAsHtml(firstBody) };
    const asHtml = (body: string) => (format === "events-api" ? eventsApiAsHtml(body) : body);
    if (format === "html") {
      const unwrapped = await this.unwrapAjaxListing(sourceUrl, firstBody);
      if (unwrapped) return { ...whole, ...unwrapped, composed: true };
    }
    const bodies = [firstBody];
    const visited = new Set([sourceUrl]);
    let next = nextPageUrl(format, firstBody, sourceUrl);
    let failed = false;
    while (next && !visited.has(next) && bodies.length < MAX_LISTING_PAGES) {
      visited.add(next);
      const result = await politeFetch(next);
      if (result.outcome !== "ok" || formatOf(result) !== format) { failed = mayRecover(result); break; }
      bodies.push(result.body);
      next = nextPageUrl(format, result.body, next);
    }
    return { html: bodies.map(asHtml).join("\n\n---\n\n"), pages: bodies.length, more: failed || Boolean(next && !visited.has(next)), failed, composed: false };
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
  private async unwrapAjaxListing(sourceUrl: string, firstBody: string): Promise<{ html: string; more: boolean; failed: boolean } | null> {
    const trimmed = firstBody.trim();
    if (!trimmed.startsWith("{")) return this.expandAjaxListing(sourceUrl, firstBody);

    let data: { html?: unknown; max_num_pages?: unknown };
    try {
      data = JSON.parse(trimmed);
    } catch {
      return null;
    }
    if (typeof data.html !== "string") return null;

    const pages = [data.html];
    let url: URL;
    try {
      url = new URL(sourceUrl);
    } catch {
      return { html: pages[0], more: false, failed: false };
    }
    const stated = Number(data.max_num_pages) || 1;
    if (!url.searchParams.has("page")) return { html: pages[0], more: stated > 1, failed: false };

    const maxPages = Math.min(stated, MAX_AJAX_PAGES);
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
    return { html: pages.join("\n\n---\n\n"), more: pages.length < stated, failed: pages.length < maxPages };
  }

  /** The same "the listing is a JS-filled shell" problem as above, but from
   *  the admin's side of it: they point a MonitoredSource at the human-facing
   *  listing URL (the one they can actually see in a browser) rather than at
   *  an AJAX endpoint they'd have to dig out of devtools. WP Event Manager —
   *  common on Croatian tourist-board sites — leaves the query it's about to
   *  run in the container's data-* attributes, so the endpoint can be
   *  reconstructed from the shell itself rather than configured per site. */
  private async expandAjaxListing(sourceUrl: string, html: string): Promise<{ html: string; more: boolean; failed: boolean } | null> {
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

    return pages.length > 0 ? { html: pages.join("\n\n---\n\n"), more: pages.length < maxPages, failed: pages.length < Math.min(maxPages, MAX_AJAX_PAGES) } : null;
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

    // What a page states in a form made for reading goes first: event data
    // embedded in it, schema.org markup, and then its own lists, tables and
    // timetables. Only blocks that name a day still to come, and that no such
    // form explains, are put to the model.
    const paid = new PaidReading(this.prisma, this.reader, budget, source.id, source.url);
    const textOf = (some: string) => this.parser.textForFingerprint(some);
    const structured = document ? null : this.parser.extractEmbeddedEvents(html, source.url) ?? this.parser.extractJsonLdEvents(html, source.url);
    const leftOut: LeftOut[] = [];
    const pagesRead: PageRead[] = [];
    let candidates: Candidate[] = [];
    let entries = 0, unresolved = 0;
    // `failures` could not be read, `toRetry` of them only for now; `unread` waits its turn.
    let failures = 0, toRetry = 0, unread = 0, unclear = 0, partial = false;
    if (structured) {
      const sorted = sortOut(structured.candidates.map(asMeant), undefined, source.url);
      candidates = sorted.candidates; leftOut.push(...sorted.leftOut);
    }
    // Some pages mark up only the event they feature and list the rest as text.
    if (!document && (!structured || (structured.candidates.length <= FEATURED_ONLY && textOf(html).length > LISTING_TEXT))) {
      const reading = readListing(html, source.url, textOf, this.parser);
      const known = [...candidates];
      candidates.push(...reading.candidates.filter((candidate) => !known.some((held) => this.isRepeated(candidate, held))));
      leftOut.push(...reading.leftOut);
      ({ entries } = reading); partial ||= reading.more; unresolved = reading.unresolved.length;
      const read = await this.readBlocks(reading.unresolved, source.url, paid, { telemetry: { operation: "monitored_source.listing", ids: { monitored_source_id: source.id }, contentOrigin: "automated" } });
      const listed = markEvenings(candidates, source.url);
      candidates.push(...read.candidates.filter((candidate) => !listed.some((held) => this.isRepeated(candidate, held)) && !this.tellsEvenings(candidate, listed)).map((candidate) => this.maybeRepeated(candidate, listed)));
      leftOut.push(...read.leftOut); unread += read.unread; partial ||= read.more;
    }
    if (document) {
      const read = await this.readDocument(source.url, document.bytes, document.format, paid);
      candidates = read.candidates; leftOut.push(...read.leftOut); unread += read.unread; partial ||= read.more;
    }
    if (!document && !candidates.length && !leftOut.length && links.length >= 3) {
      const pages = await this.readSubPages(source, links, paid);
      candidates = pages.candidates; leftOut.push(...pages.leftOut);
      pagesRead.push(...pages.read); failures += pages.failures; toRetry += pages.toRetry; unread += pages.unread; unclear += pages.unclear; partial ||= pages.partial;
    }
    const programmes = document ? [] : programmePdfs(html, source.url, Number(zagrebDateKey().slice(0, 4)));
    const reading = await this.leastRecentlyRead(source.id, programmes);
    unread += reading.slice(MAX_PROGRAMME_PDFS).filter((file) => !file.read).length;
    for (const { url } of reading.slice(0, MAX_PROGRAMME_PDFS)) {
      const file = await politeFetch(url);
      if (file.outcome !== "ok" || formatOf(file) !== "pdf") { failures += 1; if (mayRecover(file)) toRetry += 1; continue; }
      try {
        const programme = await this.readDocument(url, file.bytes!, "pdf", paid);
        candidates.push(...programme.candidates); leftOut.push(...programme.leftOut); unread += programme.unread; partial ||= programme.more;
        // The mark `leastRecentlyRead` goes by.
        if (!programme.unread) await this.keep(source.id, normalizeUrl(url, url) ?? url, url, {}, sha256Bytes(file.bytes!));
      } catch (error) {
        if (!isExpectedError(error)) throw error;
        failures += 1;
      }
    }
    let parsed: ParsedSourceResult = { sourceUrl: source.url, sourceType: "batch", candidates: markEvenings(candidates, source.url) };

    // Identity and change-detection are stamped HERE, on the extraction, and
    // never recomputed. Everything below this line fetches over the network,
    // is capped, and merges what it gets back into the candidate — so letting
    // any of it influence identity is what made two checks of one unchanged
    // page queue all 34 events twice.
    parsed = this.stamp(source, parsed);
    const { found, triage, seen, counts, details } = await this.settle(source, parsed, allPageLinks, paid);
    failures += details.failures + paid.failures; toRetry += details.failures; unread += details.unread; unclear += details.unclear; partial ||= details.partial;
    leftOut.push(...details.leftOut); pagesRead.push(...details.read);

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
      unread,
      toRetry,
      unclear,
      attachments: programmes.length,
      skipReasons: triage.skipReasons,
      eventSourceId: eventSource?.id,
      // How the page was read: entries its own form gave, blocks that needed a
      // reader, and what was taken for no event, so that it can be checked.
      listing: { structured: structured?.candidates.length ?? 0, entries, unresolved },
      leftOut: leftOut.slice(0, MAX_LEFT_OUT), leftOutCount: leftOut.length,
      // What was taken for each page's own text and why: names and counts, never the text.
      extraction: { version: EXTRACTION_VERSION, pages: pagesRead.length, incomplete: pagesRead.filter((page) => page.problem).length, read: [...pagesRead].sort((a, b) => Number(Boolean(b.problem)) - Number(Boolean(a.problem))).slice(0, MAX_PAGES_NAMED) },
    };
  }

  /** The identity, from the page alone and before anything is filled in: giving a source a town later must not make strangers of all the events it brought before. */
  private stamp(source: MonitoredSource, parsed: ParsedSourceResult): ParsedSourceResult {
    return { ...parsed, candidates: stampCandidates(parsed.candidates, parsed.sourceUrl || source.url) };
  }

  /** Where it is, when the page does not say: a theatre's programme names neither its town nor its hall. */
  private placedBySource(source: MonitoredSource, parsed: ParsedSourceResult): ParsedSourceResult {
    const candidates = parsed.candidates.map((candidate) => {
      const city = !candidate.city?.trim() && source.cityName ? source.cityName : undefined;
      const venueName = !candidate.venueName?.trim() && !candidate.address?.trim() && source.venueName && (city || normalizeDuplicateText(candidate.city) === normalizeDuplicateText(source.cityName ?? "")) ? source.venueName : undefined;
      if (!city && !venueName) return candidate;
      return { ...candidate, ...(city ? { city, missingFields: candidate.missingFields.filter((field) => field !== "city") } : {}), ...(venueName ? { venueName } : {}), _fromSource: [...(city ? ["city"] : []), ...(venueName ? ["venueName"] : [])] };
    });
    return { ...parsed, candidates };
  }

  /**
   * From what a page stated to what an editor has to see. Everything already
   * known or over is set aside first, so requests and model calls are spent
   * only on events that may reach the queue.
   */
  private async settle(source: MonitoredSource, stamped: ParsedSourceResult, links: string[], paid: PaidReading) {
    const found = stamped.candidates.length;
    const known = await this.setAsideKnown(source, stamped);
    let parsed = known.parsed;
    const open = parsed.candidates.length;
    parsed = settleCandidates(parsed);
    // A calendar often gives only a title and a day; the picture, the text and
    // the hour are on the event's own page.
    const enriched = await this.enrichThinCandidates(source.id, parsed, links, paid);
    // Those the listing left undated have a date, and so an identity, only now.
    const dated = await this.setAsideKnown(source, enriched.parsed);
    known.skipped.push(...dated.skipped);
    known.skipReasons = addUp(known.skipReasons, dated.skipReasons);
    parsed = this.placedBySource(source, await this.townsAsTowns(settleCandidates(dated.parsed)));
    const away = enriched.waiting + enriched.leftOut.length;
    const expired = open + enriched.added - away - dated.skipped.length - parsed.candidates.length + enriched.over;
    parsed = await this.leaveOutIrrelevant(parsed);
    const irrelevant = open + enriched.added - enriched.waiting - dated.skipped.length - expired - parsed.candidates.length;
    parsed = this.stripGenericImages(parsed);
    parsed = await this.verifyImages(parsed, source.url);
    // "OTKAZANO: Koncert" is compared as "Koncert", and shown as the source has it.
    const titles = parsed.candidates.map((candidate) => candidate.title);
    parsed = await flagAlreadyImported(this.prisma, this.duplicates, { ...parsed, candidates: parsed.candidates.map((candidate) => ({ ...candidate, title: withoutCancelled(candidate.title) })) });
    parsed = { ...parsed, candidates: parsed.candidates.map((candidate, index) => ({ ...candidate, title: titles[index] })) };

    const triage = await this.triageByIdentity(source, parsed);
    // Everything the page gives now, under its present keys: a waiting card with another key is told differently, or gone.
    const present = new Set([...stamped.candidates, ...enriched.parsed.candidates].flatMap(discoveryKeysOf));
    const { seen, cancelled, ...matches } = await this.settleMatches(source, triage, present);
    // Only what an editor will see is placed, and only from what is on record:
    // the provider is asked when an event is made of it, not before.
    const cards = gatherScreenings(triage.queued.candidates as Candidate[]).map(asCard).sort((a, b) => Number(!a.startsAt) - Number(!b.startsAt));
    triage.queued = (await this.locations?.placeCandidates({ ...triage.queued, candidates: cards }, { fillAddress: true, knownOnly: true })) ?? { ...triage.queued, candidates: cards };
    const missing = cards.filter((candidate) => candidate.missingFields.length > 0).length;
    return { found, triage: { ...triage, skipped: [...known.skipped, ...triage.skipped], skipReasons: addUp(known.skipReasons, triage.skipReasons) }, seen,
      details: { unread: enriched.unread, unclear: enriched.unclear, partial: enriched.partial, failures: enriched.failures, leftOut: enriched.leftOut, read: enriched.read },
      counts: { new: triage.queued.candidates.length, incomplete: missing, known: known.skipped.length + triage.skipped.length, expired, irrelevant: irrelevant + cancelled, ...matches } };
  }

  /** Takes out what is on record and unchanged. An undated candidate stays in: what it is shows only on its own page. */
  private async setAsideKnown(source: MonitoredSource, parsed: ParsedSourceResult) {
    const { skipped, skipReasons } = await this.triageByIdentity(source, { ...parsed, candidates: parsed.candidates.filter((candidate) => !isUndatedKey(candidate._discoveryKey)) });
    const known = new Set<unknown>(skipped.map((item) => item.candidate));
    return { parsed: { ...parsed, candidates: parsed.candidates.filter((candidate) => !known.has(candidate)) }, skipped, skipReasons };
  }

  /** One event read twice, not two showings: the match is certain, and so is the term. */
  private sameEvent(a: ParsedEventCandidate, b: ParsedEventCandidate): boolean {
    const match = probableDuplicate({ ...a, cityName: a.city }, asRecord(b));
    return isCertain(match) && sameTerms(a, b) && sameTerms(b, a);
  }

  /** What running text repeats of its own page: the same event, or the same entry in a place that is not another one. */
  private isRepeated(a: ParsedEventCandidate, b: ParsedEventCandidate): boolean {
    // "27. i 28. prosinca" says more than the one day listed.
    const more = (a.occurrences?.length ?? 1) > (b.occurrences?.length ?? 1) && !sameTerms(a, b);
    return this.sameEvent(a, b) || (!more && this.sameEntry(a, b) && !namesAnotherPlace(a.venueName, b.venueName) && !namesAnotherPlace(a.city, b.city));
  }

  /** A sentence about an event the page lists day by day: "28. i 29. prosinca", with both days listed. */
  private tellsEvenings(candidate: Candidate, listed: Candidate[]): boolean {
    if (!candidate.startsAt) return false;
    const day = (value: string) => zagrebDateKey(new Date(value));
    const like = listed.filter((held) => held._screening && held.category !== "film" && !namesAnotherPlace(candidate.venueName, held.venueName) && probableDuplicate({ ...candidate, cityName: candidate.city, venueName: "" }, asRecord({ ...held, startsAt: candidate.startsAt, endsAt: candidate.endsAt, isAllDay: candidate.isAllDay })));
    const days = new Set(like.map((held) => day(held.startsAt)));
    const told = candidate.occurrences?.length ? candidate.occurrences.map((term) => day(term.startsAt)) : [day(candidate.startsAt), ...(candidate.endsAt ? [day(candidate.endsAt)] : [])];
    return days.size > 1 && told.every((some) => days.has(some));
  }

  /** What a page lists and perhaps tells again in other words, at the same terms: shown, and said. */
  private maybeRepeated(candidate: Candidate, listed: Candidate[]): Candidate {
    const like = listed.find((held) => probableDuplicate({ ...candidate, cityName: candidate.city }, asRecord(held)) && sameTerms(candidate, held) && sameTerms(held, candidate));
    return like ? { ...candidate, warnings: [...candidate.warnings, `Možda isti događaj kao „${like.title}” s iste stranice.`] } : candidate;
  }

  /** One entry in two forms on one page: the same name, and nothing about the day that says otherwise. */
  private sameEntry(a: ParsedEventCandidate, b: ParsedEventCandidate): boolean {
    if (discoveryTitleKey(a.title) !== discoveryTitleKey(b.title)) return false;
    return !a.startsAt || !b.startsAt || zagrebDateKey(new Date(a.startsAt)) === zagrebDateKey(new Date(b.startsAt)) && (Boolean(a.isAllDay) || Boolean(b.isAllDay) || a.startsAt === b.startsAt);
  }

  /** Many calendars give the town where the hall belongs ("Osijek"): it says where, and names no hall. Settled after the identity, which stays what the page said. */
  private async townsAsTowns(parsed: ParsedSourceResult): Promise<ParsedSourceResult> {
    const names = [...new Set(parsed.candidates.map((candidate) => candidate.venueName?.trim()).filter((name): name is string => Boolean(name)))];
    const towns = names.length ? await this.prisma.city.findMany({ where: { name: { in: names, mode: "insensitive" } }, select: { name: true } }) : [];
    const townOf = (name?: string) => towns.find((town) => normalizeDuplicateText(town.name) === normalizeDuplicateText(name));
    return { ...parsed, candidates: parsed.candidates.map((candidate) => {
      const town = townOf(candidate.venueName), inName = !town && !candidate.city?.trim() ? townOfVenue(candidate.venueName, this.parser.towns) : "";
      if (inName) return { ...candidate, city: inName, missingFields: candidate.missingFields.filter((field) => field !== "city") };
      if (!town || (candidate.city?.trim() && normalizeDuplicateText(candidate.city) !== normalizeDuplicateText(town.name))) return candidate;
      return { ...candidate, venueName: "", city: candidate.city?.trim() || town.name, missingFields: candidate.missingFields.filter((field) => field !== "city") };
    }) };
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
  private async settleMatches(source: MonitoredSource, triage: Awaited<ReturnType<MonitoredSourcesService["triageByIdentity"]>>, present: ReadonlySet<string>) {
    const seen: { item: (typeof triage.queuedAssessments)[number]; eventId?: number; eventSourceId?: number | null }[] = [];
    const counts = { existing: 0, updated: 0, duplicates: 0, cancelled: 0 };
    const starts = triage.queuedAssessments.map((item) => new Date(item.candidate.startsAt).getTime()).filter(Number.isFinite);
    if (!triage.queuedAssessments.length) return { seen, ...counts };
    const ownHost = discoveryScope(source.url), now = new Date();
    const undated = triage.queuedAssessments.filter((item) => !item.candidate.startsAt && item.titleKey).map((item) => item.titleKey);
    // A film's card may hold screenings from the whole of last week's programme.
    const margin = triage.queuedAssessments.some((item) => (item.candidate as Candidate)._screening) ? 8 * 86_400_000 : 86_400_000;
    const [from, to] = starts.length ? [new Date(Math.min(...starts) - margin), new Date(Math.max(...starts) + margin)] : [now, now];
    const [pending, twins, ours] = await Promise.all([
      this.prisma.event.findMany({ where: { status: { in: [EventStatus.PENDING_REVIEW, EventStatus.DRAFT] }, startsAt: { lte: to }, OR: [{ startsAt: { gte: from } }, { endsAt: { gte: from } }] }, include: { venue: true, city: true, occurrences: true }, orderBy: { id: "asc" } }),
      this.prisma.discoveredEvent.findMany({ where: { identityKey: { notIn: triage.queuedAssessments.flatMap((item) => item.identityKey ?? []) }, importedEventId: null, lastEventSourceId: { not: null }, OR: [
        { startsAt: { gte: from, lte: to } },
        // One entry of this site that waited without its day, and one that is ahead under a name an undated entry bears.
        { startsAt: null, sourceScope: ownHost, titleKey: { in: triage.queuedAssessments.map((item) => item.titleKey).filter(Boolean) } },
        { startsAt: { gte: now }, titleKey: { in: undated } },
      ] } , orderBy: { id: "asc" } }),
      undated.length ? this.prisma.event.findMany({ where: { status: { in: [EventStatus.PUBLISHED, EventStatus.PENDING_REVIEW] }, OR: [{ startsAt: { gte: now } }, { endsAt: { gte: now } }] }, select: { id: true, title: true, cityName: true, city: { select: { name: true } } }, orderBy: { id: "asc" } }) : [],
    ]);
    const heldIn = twins.length ? await this.prisma.eventSource.findMany({ where: { id: { in: [...new Set(twins.map((row) => row.lastEventSourceId!))] } }, select: { parsedJson: true } }) : [];
    const waiting = new Map(heldIn.flatMap((row) => ((row.parsedJson as ParsedSourceResult | null)?.candidates ?? []).flatMap((held) => discoveryKeysOf(held).map((key) => [key, held] as const))));
    const queued: typeof triage.queuedAssessments = [];
    const completed = new Set<string>();
    for (const item of triage.queuedAssessments) {
      const candidate: Candidate = item.candidate;
      const input = { ...candidate, title: candidate.category === "film" ? filmTitle(withoutCancelled(candidate.title).split("/")[0]) : withoutCancelled(candidate.title), cityName: candidate.city, isFilm: candidate.category === "film" };
      const changed = item.reason === "changed-after-import" && candidate._existingEventId;
      const listed = isCertain(candidate._existingMatch) ? candidate._existingEventId : undefined;
      const entered = pending.map((event) => ({ event, match: probableDuplicate(input, event) })).filter((row) => row.match).sort((a, b) => Number(isCertain(b.match)) - Number(isCertain(a.match)) || b.match!.score - a.match!.score)[0];
      // A draft is somebody's unfinished work, and may never become an event: the candidate is shown, with a hint.
      const eventId = changed || (listed ?? (entered?.event.status === EventStatus.PENDING_REVIEW && isCertain(entered.match) ? entered.event.id : undefined));
      if (eventId) {
        await this.offer(eventId, candidate, source.url);
        const differences = await this.differences(eventId, candidate, Boolean(changed) && !item.readAnew);
        if (!differences.length) { seen.push({ item, eventId }); counts[changed ? "updated" : "existing"] += 1; continue; }
        queued.push({ ...item, candidate: { ...candidate, _existingEventId: eventId, warnings: [...candidate.warnings, `Razlika prema događaju #${eventId}: ${differences.join("; ")}.`] } });
        continue;
      }
      const earlier = queued.findIndex((other) => other.candidate._existingEventId === candidate._existingEventId && this.sameEvent(candidate, other.candidate) && samePlaceStated(candidate, other.candidate));
      if (earlier >= 0) {
        queued[earlier] = { ...queued[earlier], candidate: filledFrom(queued[earlier].candidate, candidate) };
        seen.push({ item });
        counts.duplicates += 1;
        continue;
      }
      // One more screening of a film whose card is still open belongs on that card.
      const film = candidate._screening ? twins.find((row) => { const held = waiting.get(row.identityKey); return held && !row.ignoredAt && eveningKey(held) === eveningKey(candidate); }) : undefined;
      if (film && await this.completeWaiting(film, candidate, withScreening)) { seen.push({ item, eventSourceId: film.lastEventSourceId }); counts.duplicates += 1; continue; }
      // This site's own card, under a key the page no longer gives: the same entry, read or written another way.
      const before = candidate._screening ? undefined : twins.find((row) => { const card = waiting.get(row.identityKey); return card && row.sourceScope === ownHost && !row.ignoredAt && !completed.has(row.identityKey) && (card._status ?? "pending") === "pending" && !discoveryKeysOf(card).some((key) => present.has(key)) && sameSourceEntry(card, candidate, source.url); });
      if (before && await this.completeWaiting(before, candidate)) {
        // Every name the card is known by: it has its day now, and another day is another card.
        for (const key of discoveryKeysOf(waiting.get(before.identityKey)!)) completed.add(key);
        seen.push({ item, eventSourceId: before.lastEventSourceId });
        counts.duplicates += 1;
        continue;
      }
      if (!candidate.startsAt) {
        const inTown = (city?: string | null) => !city || !candidate.city || squashedEqual(city, candidate.city);
        const event = ours.find((row) => discoveryTitleKey(row.title) === item.titleKey && inTown(row.city?.name ?? row.cityName));
        const row = twins.find((other) => other.startsAt && other.titleKey === item.titleKey && !other.ignoredAt && (waiting.get(other.identityKey)?._status ?? "pending") === "pending" && inTown(other.cityName));
        const hint = event ? `Možda najavljuje događaj #${event.id}: „${event.title}”. Izvor ovdje ne navodi datum.` : row ? `Događaj istog naslova s datumom već čeka pregled: „${row.title}”.` : "";
        queued.push(hint ? { ...item, candidate: { ...candidate, warnings: [...candidate.warnings, hint] } } : item);
        continue;
      }
      // The surest of them, and of two alike the older: never the one the database happens to give first.
      const matches = twins.map((row) => ({ row, match: probableDuplicate(input, { id: 0, slug: "", status: "PUBLISHED", title: row.title, startsAt: row.startsAt, cityName: row.cityName, venueName: waiting.get(row.identityKey)?.venueName, address: waiting.get(row.identityKey)?.address, endsAt: waiting.get(row.identityKey)?.endsAt, isAllDay: waiting.get(row.identityKey)?.isAllDay, isFilm: waiting.get(row.identityKey)?.category === "film" }) }));
      const twin = matches.filter(({ match, row }) => match && (row.sourceScope !== ownHost || isCertain(match))).sort((a, b) => Number(isCertain(b.match)) - Number(isCertain(a.match)) || b.match!.score - a.match!.score)[0];
      const held = twin && waiting.get(twin.row.identityKey);
      // Two showings on one site differ in the hour or the hall, and are two events.
      // A film waits with all its screenings on one card, and this is one of them.
      const screening = held?.category === "film" && Boolean(held.occurrences?.length);
      const oneEvent = held && sameTerms(candidate, held) && (screening || sameTerms(held, candidate)) && (twin.row.sourceScope !== ownHost || samePlaceStated(candidate, held));
      if (twin && isCertain(twin.match) && oneEvent && !twin.row.ignoredAt && await this.completeWaiting(twin.row, candidate)) {
        seen.push({ item, eventSourceId: twin.row.lastEventSourceId });
        counts.duplicates += 1;
        continue;
      }
      // This site's own card at the same term, perhaps the same entry in other
      // words. It may as well be a second group, so both are shown.
      const again = matches.find(({ row, match }) => {
        const card = waiting.get(row.identityKey);
        return card && (card._status ?? "pending") === "pending" && row.sourceScope === ownHost && (match?.kind === "same" || match?.kind === "likely") && sameTerms(candidate, card) && sameTerms(card, candidate);
      });
      // Not certain, or already turned down elsewhere: the editor decides, and is told.
      const hint = entered ? `Možda isti kao događaj #${entered.event.id} koji čeka objavu: „${entered.event.title}”.`
        : twin && (oneEvent || twin.row.sourceScope !== ownHost) ? (twin.row.ignoredAt ? `Sličan događaj iz drugog izvora već je odbačen: „${twin.row.title}”.` : `Možda isti događaj već čeka pregled iz drugog izvora: „${twin.row.title}”.`)
        : again ? `Možda isti događaj već čeka pregled s istog izvora: „${again.row.title}”.` : "";
      // Off, and nothing of ours is, or may be, about it.
      if (isCancelled(candidate.title) && !hint && !candidate._existingEventId) { counts.cancelled += 1; continue; }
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

  /** Where the source now says something else than the event does. `place` only where one source corrects itself: two sources word one hall in two ways. */
  private async differences(eventId: number, candidate: Candidate, place: boolean): Promise<string[]> {
    const event = await this.prisma.event.findUnique({ where: { id: eventId }, select: { title: true, startsAt: true, endsAt: true, isAllDay: true, priceText: true, isFree: true, address: true, cityName: true, city: { select: { name: true } }, venue: { select: { name: true, address: true } }, occurrences: { select: { startsAt: true, endsAt: true, isAllDay: true } } } });
    if (!event) return [];
    const off = candidate.warnings.includes(MAYBE_OFF) ? ["tekst izvora spominje otkazivanje ili odgodu"] : [];
    return [...off, ...differencesFrom({ ...event, cityName: event.city?.name ?? event.cityName, venueName: event.venue?.name, address: event.address || event.venue?.address }, heldAs(candidate), { place })];
  }

  /** The same event waits in the queue from another source: that card gets what it lacks, and no second one appears. */
  private completeWaiting(twin: DiscoveredEvent, candidate: Candidate, merge: (held: Candidate, candidate: Candidate) => Candidate = filledFrom): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "EventSource" WHERE "id" = ${twin.lastEventSourceId} FOR UPDATE`;
      const row = await tx.eventSource.findUnique({ where: { id: twin.lastEventSourceId! }, select: { parsedJson: true } });
      const parsed = row?.parsedJson as ParsedSourceResult | null | undefined;
      const index = cardIndex(parsed, twin.identityKey);
      if (!parsed || index < 0) return false;
      const candidates = parsed.candidates.map((item, at) => (at === index ? asCard(merge(item, candidate)) : item));
      await tx.eventSource.update({ where: { id: twin.lastEventSourceId! }, data: { parsedJson: { ...parsed, candidates } as object } });
      return true;
    });
  }

  private itemKey = (monitoredSourceId: number, normalizedUrl: string) => ({ monitoredSourceId_normalizedUrl: { monitoredSourceId, normalizedUrl } });

  private async keep(sourceId: number, normalizedUrl: string, sourceUrl: string, parsedDetail: object, contentHash?: string) {
    const data = { contentHash, parsedDetail, status: DiscoveredItemStatus.PROCESSED, lastSeenAt: new Date() };
    await this.prisma.discoveredSourceItem.upsert({ where: this.itemKey(sourceId, normalizedUrl), update: data, create: { ...data, monitoredSourceId: sourceId, normalizedUrl, sourceUrl } });
  }

  /** The blocks of a text that only a reader can settle, as candidates. */
  private async readBlocks(blocks: string[], url: string, paid: PaidReading, asked: Parameters<PaidReading["texts"]>[1]): Promise<{ candidates: Candidate[]; leftOut: LeftOut[]; unread: number; more: boolean }> {
    const readings = await paid.texts(blocks.map((text) => ({ text })), asked, MAX_NEW_BLOCKS);
    const found = readings.flatMap((reading, index) => this.quoted(reading, { text: blocks[index] }, blankCandidate(url)));
    const { candidates: all, leftOut } = sortOut(found.filter((candidate) => candidate.startsAt));
    // A page of running text repeats its exhibition under every day.
    const candidates: Candidate[] = [];
    for (const candidate of all) if (!candidates.some((held) => this.isRepeated(candidate, held))) candidates.push(candidate);
    return { candidates, leftOut, unread: readings.filter(({ events, resting }) => events === null && !resting).length, more: readings.some(({ partial, unreadable }) => partial || unreadable) };
  }

  /** The programmes never read first, so that a page with many of them gets through them all. */
  private async leastRecentlyRead(sourceId: number, urls: string[]): Promise<{ url: string; read: boolean }[]> {
    if (!urls.length) return [];
    const keyOf = (url: string) => normalizeUrl(url, url) ?? url;
    const items = await this.prisma.discoveredSourceItem.findMany({ where: { monitoredSourceId: sourceId, normalizedUrl: { in: urls.map(keyOf) }, contentHash: { not: null } }, select: { normalizedUrl: true, updatedAt: true } });
    const readAt = new Map(items.map((item) => [item.normalizedUrl, item.updatedAt.getTime()]));
    return urls.map((url) => ({ url, read: readAt.has(keyOf(url)) })).sort((a, b) => (readAt.get(keyOf(a.url)) ?? 0) - (readAt.get(keyOf(b.url)) ?? 0));
  }

  /**
   * The events' own pages, for a listing that is only a list of links. Some at
   * every check until all have been read, each again after a week; what they
   * said is kept, so a page is neither fetched nor paid for twice in between.
   */
  private async readSubPages(source: MonitoredSource, links: string[], paid: PaidReading) {
    const pages = [...new Set(links)].map((url) => ({ url, key: `${normalizeUrl(url, source.url) ?? url}#own` }));
    const items = await this.prisma.discoveredSourceItem.findMany({ where: { monitoredSourceId: source.id, normalizedUrl: { in: pages.map((page) => page.key) } }, select: { normalizedUrl: true, parsedDetail: true } });
    type Kept = { events: Candidate[]; readAt: string; extraction?: number; incomplete?: boolean };
    const kept = new Map(items.map((item) => [item.normalizedUrl, item.parsedDetail as Kept | null]));
    const fresh = (page: (typeof pages)[number]) => {
      const held = kept.get(page.key);
      return Boolean(held) && !emptyByEarlierReader(held) && Date.now() - Date.parse(held!.readAt) < (held!.incomplete ? UNCLEAR_AGAIN_MS : READ_AGAIN_MS);
    };
    const due = pages.filter((page) => !fresh(page));
    const candidates: Candidate[] = pages.filter(fresh).flatMap((page) => kept.get(page.key)!.events);
    const outcome = { candidates, leftOut: [] as LeftOut[], failures: 0, toRetry: 0, unread: Math.max(0, due.length - MAX_SUBPAGES), unclear: pages.filter((page) => fresh(page) && kept.get(page.key)!.incomplete).length, partial: false, read: [] as PageRead[] };
    const asks: { page: (typeof pages)[number]; fragment: Fragment; base: Candidate }[] = [];
    const store = async (page: (typeof pages)[number], found: Candidate[], incomplete = false) => {
      const { candidates: events, leftOut } = sortOut(found);
      outcome.candidates.push(...events); outcome.leftOut.push(...leftOut);
      await this.keep(source.id, page.key, page.url, { events, readAt: new Date().toISOString(), extraction: EXTRACTION_VERSION, ...(incomplete ? { incomplete } : {}) });
    };
    for (const page of due.slice(0, MAX_SUBPAGES)) {
      const answer = await politeFetch(page.url);
      if (answer.outcome !== "ok") { outcome.failures += 1; if (mayRecover(answer)) outcome.toRetry += 1; else await store(page, []); continue; }
      const structured = this.parser.extractJsonLdEvents(answer.body, page.url)?.candidates;
      if (structured) { await store(page, structured); continue; }
      const own = this.ownPage(answer.body, page.url);
      outcome.read.push({ url: page.url, ...own.content });
      if (own.incomplete) { outcome.unclear += 1; outcome.leftOut.push({ title: own.title, url: page.url, reason: UNCLEAR }); await store(page, [], true); continue; }
      if (own.candidate.startsAt) await store(page, [own.candidate]);
      else if (own.fragment) asks.push({ page, fragment: own.fragment, base: own.candidate });
      else await store(page, []);
    }
    const readings = await paid.texts(asks.map(({ fragment }) => fragment), { telemetry: { operation: "monitored_source.subpages", ids: { monitored_source_id: source.id }, contentOrigin: "automated" } });
    for (const [index, { page, fragment, base }] of asks.entries()) {
      const { events, resting, partial, unreadable } = readings[index];
      if (!events) { if (!resting) outcome.unread += 1; continue; }
      outcome.partial ||= Boolean(partial || unreadable);
      await store(page, this.quoted(readings[index], fragment, base).filter((candidate) => candidate.startsAt));
    }
    return outcome;
  }

  /** An event's own page as a candidate, as far as it can be read without a model, and what is left to ask. */
  private ownPage(html: string, url: string) {
    const textOf = (some: string) => this.parser.textForFingerprint(some);
    const own = readOwnPage(html, url, textOf);
    const { title } = own;
    const city = townIn(title, this.parser.towns) || townIn(own.detail.description ?? "", this.parser.towns);
    const candidate: Candidate = { ...blankCandidate(url), ...own.detail, title, city, category: this.parser.guessCategory(title) || "ostalo", warnings: own.warnings };
    return { ...own, candidate: { ...candidate, missingFields: (["title", "startsAt", "city"] as const).filter((field) => !candidate[field]) } };
  }

  /** A PDF programme or a poster. The same text or file is never paid for twice. */
  private async readDocument(url: string, bytes: Buffer, format: SourceFormat, paid: PaidReading): Promise<{ candidates: Candidate[]; leftOut: LeftOut[]; unread: number; more: boolean }> {
    const pdf = format === "pdf" ? await readPdf(bytes) : null;
    if (pdf?.readMode === "text") {
      const text = pdf.windows.join("\n");
      const screenings = readSchedule(text);
      const films = screenings.length >= 2 ? screenings.map((screening) => screeningCandidate(screening, { sourceUrl: url })) : [];
      const lines = text.split("\n").map((line) => line.trim()).filter(Boolean);
      const { blocks, more } = upcomingBlocks(films.length ? besideSchedule(lines) : lines);
      const read = await this.readBlocks(blocks, url, paid, { telemetry: { operation: "monitored_source.pdf", ids: { monitored_source_id: paid.sourceId }, contentOrigin: "automated" } });
      return { ...read, candidates: [...films, ...read.candidates], more: more || read.more };
    }
    const programme = { text: "Program događanja" };
    const { events, unreadable, partial, resting, ai } = pdf
      ? await paid.file(bytes, "application/pdf", programme, { telemetry: { operation: "monitored_source.pdf", ids: { monitored_source_id: paid.sourceId }, contentOrigin: "automated" } }, pdf.pageCount)
      : await paid.file(bytes, imageType(bytes), programme, { telemetry: { operation: "monitored_source.poster", ids: { monitored_source_id: paid.sourceId }, contentOrigin: "automated" } });
    const { candidates, leftOut } = sortOut(this.fromFile(events, blankCandidate(url), ai));
    return { candidates, leftOut, unread: events || resting ? 0 : 1, more: Boolean(unreadable || partial) };
  }

  /** The model's answers about one text as candidates, each checked against that text. */
  private quoted({ events, ai: only, calls }: Pick<Reading, "events" | "ai" | "calls">, fragment: Fragment, base: Candidate): Candidate[] {
    return (events ?? []).flatMap((event, index) => { const candidate = candidateFromQuotes(event, fragment, base, this.parser); const { ai, candidateIndex } = calls?.[index] ?? { ai: only, candidateIndex: index }; return candidate ? [{ ...candidate, ...(ai ? { _ai: { ...ai, candidateIndex } } : {}) }] : []; });
  }

  /** What was read off a picture has no text to be checked against, so the card says where it is from. */
  private fromFile(events: FragmentEvent[] | null, base: Candidate, ai?: AiCall, several = false): Candidate[] {
    return (events ?? []).flatMap((event) => this.quoted({ events: [event], ai }, { text: Object.values(event).join("\n"), several }, base)).map((candidate) => ({ ...candidate, warnings: [...candidate.warnings, FROM_FILE] }));
  }

  /**
   * Splits a fresh parse into "an editor needs to see this" and "already on
   * record", using the per-event identity in discovery-identity.ts.
   *
   * This is the deduplication. Without it one changed byte on a listing page
   * re-queues every event on that page: production accumulated 3 179 candidate
   * cards for 748 distinct events, 40 cards for one comedy. The identity is
   * deliberately conservative — an untitled candidate gets no key and is
   * queued every time, because over-queueing costs a click and a wrong merge
   * loses an event.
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
    for (const row of await this.stillStanding(rows)) {
      const key = termIdentity(scope, row.titleKey, row.cityName, row.startsAt?.toISOString());
      // An imported decision outranks an ignored one for the same term: the
      // event exists on the site, so "already published" is the truer answer.
      const held = index.get(key);
      if (!held || (!held.importedEventId && row.importedEventId)) index.set(key, row);
    }
    return index;
  }

  /**
   * Leaves out the decisions that no longer say anything about what the source
   * announces: one tied to an entry of ours that never became an event and
   * that no editor saw as a card, and one about an undated title whose event
   * is over, or which was turned down long ago.
   */
  private async stillStanding(records: DiscoveredEvent[]): Promise<DiscoveredEvent[]> {
    const ids = [...new Set(records.map((record) => record.importedEventId).filter((id): id is number => id !== null))];
    const events = new Map((ids.length ? await this.prisma.event.findMany({ where: { id: { in: ids } }, select: { id: true, status: true, publishedAt: true, startsAt: true, endsAt: true, occurrences: { select: { startsAt: true } } } }) : []).map((event) => [event.id, event]));
    return records.filter((record) => {
      const event = record.importedEventId ? events.get(record.importedEventId) : undefined;
      if (event && record.timesQueued === 0 && (event.status === EventStatus.REJECTED || (event.status === EventStatus.ARCHIVED && !event.publishedAt))) return false;
      if (!isUndatedKey(record.identityKey)) return true;
      const last = event && Math.max(event.startsAt.getTime(), event.endsAt?.getTime() ?? 0, ...(event.occurrences ?? []).map((row) => row.startsAt.getTime()));
      return !(last !== undefined && last < Date.now()) && !(record.ignoredAt && Date.now() - record.ignoredAt.getTime() > UNDATED_MEMORY_MS);
    });
  }

  /**
   * A card still waiting whose source has since changed the event: the card
   * says so, or an editor would publish what no longer holds.
   */
  private async tellWaitingCard(record: { identityKey: string; lastEventSourceId: number | null }, contentHash: string, candidate: Candidate): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "EventSource" WHERE "id" = ${record.lastEventSourceId} FOR UPDATE`;
      const row = await tx.eventSource.findUnique({ where: { id: record.lastEventSourceId! }, select: { parsedJson: true } });
      const parsed = row?.parsedJson as ParsedSourceResult | null | undefined;
      const index = cardIndex(parsed, record.identityKey);
      const differences = parsed && index >= 0 ? differencesFrom(heldAs(parsed.candidates[index]), heldAs(candidate)) : [];
      if (differences.length) {
        const note = `Izvor je u međuvremenu promijenio podatke: ${differences.join("; ")}.`;
        const candidates = parsed!.candidates.map((held, at) => (at === index ? { ...held, warnings: [...(held.warnings ?? []).filter((warning) => !warning.startsWith("Izvor je u međuvremenu")), note] } : held));
        await tx.eventSource.update({ where: { id: record.lastEventSourceId! }, data: { parsedJson: { ...parsed!, candidates } as object } });
      }
      await tx.discoveredEvent.update({ where: { identityKey: record.identityKey }, data: { contentHash } });
    });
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
    const byKey = new Map((await this.stillStanding(records)).map((record) => [record.identityKey, record]));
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
      ? await this.prisma.eventSource.findMany({ where: { id: { in: referenced } }, select: { id: true, parsedJson: true } })
      : [];
    const liveIds = new Set(live.map((row) => row.id));
    // Nor may a card that was set aside unread, as over or repeated: what the
    // source says now ("produženo do 1. veljače") has nobody looking at it.
    const setAside = new Set(live.flatMap((row) => {
      const cards = (row.parsedJson as { candidates?: (Candidate & { _setAside?: unknown })[] } | null)?.candidates ?? [];
      const waiting = new Set(cards.filter((card) => (card._status ?? "pending") === "pending").flatMap(discoveryKeysOf));
      return cards.filter((card) => card._setAside && card._status === "ignored").flatMap(discoveryKeysOf).filter((key) => !waiting.has(key)).map((key) => `${row.id} ${key}`);
    }));
    const recordOf = (key: string | null) => {
      const record = byKey.get(key ?? "");
      return record && setAside.has(`${record.lastEventSourceId} ${key}`) ? { ...record, lastEventSourceId: null } : record;
    };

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

    const queued: ((typeof assessed)[number] & { reason: string; readAnew?: boolean })[] = [];
    const skipped: typeof assessed = [];
    const skipReasons: Record<string, number> = {};
    const queueReasons: Record<string, number> = {};

    for (const item of assessed) {
      const decision = decideDiscovery(item.identityKey, item.contentHash, recordOf(item.identityKey), liveIds);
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
            // Compared for the first time under this way of reading: two wordings of one hall are no change.
            readAnew: readAnotherWay(byKey.get(item.identityKey!)!.contentHash),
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
        const record = byKey.get(item.identityKey ?? "");
        if (decision.reason === "unchanged" && record && record.contentHash !== item.contentHash) await this.tellWaitingCard(record, item.contentHash, item.candidate);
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
          // The same key, but not the event that decision was about.
          ...(item.reason === "new" ? { importedEventId: null } : {}),
          monitoredSourceId: source.id,
        },
      });
    }

    // An event we have, or one waiting from another source: on record as that
    // one, and never queued, so the next check knows it at once.
    for (const { item, eventId, eventSourceId: heldBy } of seen) {
      if (!item.identityKey) continue;
      const startsAt = item.candidate.startsAt ? new Date(item.candidate.startsAt) : null;
      const seenNow = { contentHash: item.contentHash, monitoredSourceId: source.id, ...(eventId ? { importedEventId: eventId } : { lastEventSourceId: heldBy ?? eventSourceId }) };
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
      // What was turned down under an earlier way of reading is compared by the present one from now on.
      const before = await this.prisma.discoveredEvent.findMany({ where: { identityKey: { in: seenKeys }, ignoredAt: { not: null }, NOT: { contentHash: { startsWith: READING } } }, select: { identityKey: true } });
      for (const { identityKey } of before) await this.prisma.discoveredEvent.update({ where: { identityKey }, data: { contentHash: triage.skipped.find((item) => item.identityKey === identityKey)!.contentHash } });
    }
  }

  private async processEventPage(source: MonitoredSource, html: string, budget: AiBudget) {
    const normalizedUrl = normalizeUrl(source.url, source.url) ?? source.url;
    const existing = await this.prisma.discoveredSourceItem.findUnique({
      where: { monitoredSourceId_normalizedUrl: { monitoredSourceId: source.id, normalizedUrl } },
      include: { linkedEventSource: true },
    });

    const paid = new PaidReading(this.prisma, this.reader, budget, source.id, source.url);
    const structured = this.parser.extractJsonLdEvents(html, source.url);
    const own = structured ? null : this.ownPage(html, source.url);
    let unread = 0, partial = false;
    let candidates: Candidate[] = structured?.candidates ?? (own?.candidate.startsAt ? [own.candidate] : []);
    if (own?.fragment) {
      const [reading] = await paid.texts([own.fragment], { telemetry: { operation: "monitored_source.event_page", ids: { monitored_source_id: source.id }, contentOrigin: "automated" } });
      if (!reading.events && !reading.resting) unread = 1;
      partial = Boolean(reading.partial || reading.unreadable);
      candidates = this.quoted(reading, own.fragment, own.candidate);
    }
    // The same way as a listing's candidates from here on: identity from the
    // extraction, then the stages that ask the network.
    const { found, triage, seen, counts, details } = await this.settle(source, this.stamp(source, { sourceUrl: source.url, sourceType: "single", candidates }), [], paid);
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
      counts: { ...counts, failures: details.failures + paid.failures },
      partial: partial || details.partial,
      unread: unread + details.unread,
      toRetry: details.failures,
      unclear: (own?.incomplete ? 1 : 0) + details.unclear,
      ...(own?.incomplete ? { leftOut: [{ title: own.title, url: source.url, reason: UNCLEAR }], leftOutCount: 1 } : {}),
      attachments: 0,
      skipReasons: triage.skipReasons,
      eventSourceId: eventSource?.id,
    };
  }

  /**
   * Completes what the listing left out from the events' own pages. Their
   * structured data and plain statements answer first. A model is asked only
   * for a missing date: all such texts of a check together, and then, for
   * the pages that say everything in the picture, about the poster.
   */
  private async enrichThinCandidates(sourceId: number, parsed: ParsedSourceResult, links: string[], paid: PaidReading): Promise<{ parsed: ParsedSourceResult; added: number; waiting: number; over: number; leftOut: LeftOut[]; unread: number; unclear: number; partial: boolean; failures: number; read: PageRead[] }> {
    const candidates = [...parsed.candidates] as Candidate[];
    const read: PageRead[] = [];
    // Undated ones whose own page could not be read this time. Shown without a
    // date they would be remembered that way, so they wait for the next check.
    const held = new Set<number>();
    const gone = new Map<number, string>();
    const pages = new Map<number, { url: string; body: string; detail: Detail }>();
    /** What a page names beside the event its own entry became. */
    const more: Candidate[] = [];
    /** Entries that are a programme: their card is the first thing it names. */
    const programmes = new Set<number>();
    const asks: { i: number; fragment: Fragment | null; report?: boolean; stated?: OwnPage["stated"] }[] = [];
    let unread = 0, failures = 0, fetched = 0, partial = false;

    // The fetches go first to a candidate with no date: that is the one kind
    // that cannot be told apart from last month's. Then to one without an
    // hour, then to one without a picture or a text. One that only lacks a
    // street address can already be reviewed, and own pages seldom carry it.
    const lacks = (candidate: Candidate) => (!candidate.startsAt ? 0 : candidate._hourMissing || candidate.warnings.includes(NO_HOURS) ? 1 : this.isGenericImage(candidate.imageUrl) || !candidate.description ? 2 : !candidate.address ? 3 : 4);
    const order = candidates.map((candidate, i) => ({ i, rank: lacks(candidate) })).filter(({ rank }) => rank < 4).sort((a, b) => a.rank - b.rank || a.i - b.i);

    // Screenings of one film share its page.
    const bodies = new Map<string, Awaited<ReturnType<typeof politeFetch>>>();
    const remember = (page: { url: string; detail: Detail }) => this.keep(sourceId, normalizeUrl(page.url, page.url) ?? page.url, page.url, { ...page.detail, _readAt: new Date().toISOString(), _extraction: EXTRACTION_VERSION });
    for (const { i } of order) {
      const candidate = candidates[i];
      // An aggregator that carries the event's own origin URL hands us the
      // detail page outright — no title-to-slug guessing, and it points at
      // the organiser's own listing, which is where the address actually
      // lives. Fall back to matching a same-page link only without one.
      const url = this.ownDetailUrl(candidate.sourceUrl, parsed.sourceUrl) ?? this.findMatchingLink(candidate.title, links);
      if (!url || /\.pdf(?:[?#]|$)/i.test(url)) continue;
      const remembered = candidate.startsAt ? undefined : await this.rememberedDetail(sourceId, url);
      if (remembered) { pages.set(i, { url, body: "", detail: remembered }); continue; }
      if (!bodies.has(url)) {
        if (fetched >= MAX_ENRICH_FETCHES) { if (!candidate.startsAt) { held.add(i); unread += 1; } continue; }
        fetched++;
        // One retry: a passing network hiccup would otherwise leave the candidate as thin as it was.
        const first = await politeFetch(url);
        bodies.set(url, first.outcome === "error" && mayRecover(first) ? await politeFetch(url) : first);
      }
      const answer = bodies.get(url)!;
      if (answer.outcome !== "ok") {
        if (!candidate.startsAt && mayRecover(answer)) { held.add(i); failures += 1; }
        continue;
      }
      // Completing is best-effort: one page that cannot be read must not
      // discard every other candidate the listing already yielded.
      try {
        const blank: Detail = { ...blankCandidate(url), category: "", confidence: 0.5 };
        const marked = this.parser.extractJsonLdEvents(answer.body, url)?.candidates[0];
        const structured = marked && asMeant(withHourFromText(marked, answer.body, url));
        if (structured?.startsAt) { pages.set(i, { url, body: answer.body, detail: structured }); if (!candidate.startsAt) await remember(pages.get(i)!); continue; }
        const own = readOwnPage(answer.body, url, (html) => this.parser.textForFingerprint(html), { title: candidate.title, published: candidate._published });
        read.push({ url, ...own.content });
        const page = { url, body: answer.body, detail: { ...blank, ...own.detail, warnings: own.warnings, ...(own.incomplete ? { _incomplete: true } : {}), ...(own.over ? { _over: true } : {}), ...(own.stale ? { _stale: true } : {}), ...(own.hourMissing ? { _hourMissing: true } : {}) } as Detail };
        pages.set(i, page);
        if (candidate.startsAt) continue;
        if (own.over || own.stale || page.detail.startsAt) await remember(page);
        else asks.push({ i, fragment: own.fragment, report: own.report, stated: own.stated });
      } catch (error) {
        this.logger.warn(`Reading ${url} failed: ${error instanceof Error ? error.name : "error"}`);
      }
    }

    const texts = asks.filter((ask): ask is { i: number; fragment: Fragment } => ask.fragment !== null);
    const readings = await paid.texts(texts.map(({ fragment }) => fragment), { telemetry: { operation: "monitored_source.enrich", ids: { monitored_source_id: sourceId }, contentOrigin: "automated" } });
    let posters = MAX_POSTERS;
    for (const { i, fragment, report, stated } of asks) {
      const page = pages.get(i)!, candidate = candidates[i], several = standsForEvents(candidate.title);
      const base: Candidate = { ...page.detail, title: candidate.title, city: candidate.city, warnings: [] };
      const asked = texts.findIndex((ask) => ask.i === i);
      let reading = asked >= 0 ? readings[asked] : undefined;
      let answers = this.quoted(reading ?? { events: [] }, { ...(fragment ?? { text: "" }), several }, base);
      // "Program za siječanj, 9. siječnja u 11 sati": the page gave the day itself, and is not lost because nobody says more.
      // A question that found no answer yet is asked again instead.
      if (stated && (!reading || reading.events || reading.resting) && !answers.some((answer) => answer.startsAt)) { partial ||= Boolean(reading?.partial); page.detail = { ...page.detail, ...stated, ...(stated.isAllDay ? { warnings: [...new Set([...page.detail.warnings, NO_HOUR])] } : {}) }; if (reading?.events) await remember(page); continue; }
      const wait = () => { if (reading?.resting) gone.set(i, "AI čitanje ovog izvora miruje jer dosad nije donijelo događaje"); else { held.add(i); unread += 1; } };
      if (reading && !reading.events) { wait(); continue; }
      partial ||= Boolean(reading?.partial);
      const noEvent = reading?.events?.length === 0 && !reading.unreadable;
      const eventLike = !candidate._open || candidate.category !== "ostalo" || Boolean(reading?.events?.length);
      if (!noEvent && !report && eventLike && !answers.some((answer) => answer.startsAt) && !this.isGenericImage(page.detail.imageUrl)) {
        if (posters === 0) { held.add(i); unread += 1; continue; }
        posters -= 1;
        const poster = await politeFetch(page.detail.imageUrl);
        if (mayRecover(poster)) { held.add(i); failures += 1; continue; }
        if (poster.outcome === "ok" && poster.bytes && formatOf(poster) === "image") {
          reading = await paid.file(poster.bytes, imageType(poster.bytes), { title: candidate.title, text: "" }, { telemetry: { operation: "monitored_source.poster", ids: { monitored_source_id: sourceId }, contentOrigin: "automated" } });
          if (!reading.events) { wait(); continue; }
          answers = this.fromFile(reading.events, base, reading.ai, several);
        }
      }
      page.detail = noEvent ? { ...page.detail, _notEvent: true } : this.fromAnswers(page.detail, answers, { another: fragment?.another, several });
      if (report && fragment && !page.detail.startsAt) page.detail._over = true;
      await remember(page);
    }

    for (const [i, page] of pages) {
      if (held.has(i) || gone.has(i)) continue;
      const candidate = candidates[i];
      if (!candidate.startsAt && page.detail._over) { gone.set(i, OVER); continue; }
      if (!candidate.startsAt && page.detail._stale && !candidate._fallback) { gone.set(i, STALE); continue; }
      if (candidate._open && page.detail._incomplete && !candidate.startsAt && !page.detail.startsAt && !candidate._fallback) { gone.set(i, UNCLEAR); continue; }
      if (candidate._open && page.detail._notEvent) { gone.set(i, "objava ne najavljuje događaj"); continue; }
      const others = candidate.startsAt ? undefined : page.detail._others;
      if (!others) { candidates[i] = this.completed(candidate, page, parsed.sourceUrl); continue; }
      const [first, ...rest] = [page.detail, ...others].map((detail) => this.completed({ ...candidate, title: detail._named ?? candidate.title, category: this.parser.guessCategory(detail._named ?? "") || candidate.category }, { ...page, detail }, parsed.sourceUrl));
      candidates[i] = first;
      programmes.add(i);
      more.push(...rest);
    }
    candidates.forEach((candidate, i) => {
      if (held.has(i) || gone.has(i) || candidate.startsAt || !candidate._open) return;
      if (candidate._fallback) candidates[i] = stampDated(candidate, { ...candidate, ...candidate._fallback, warnings: [...candidate.warnings, ...candidate._fallback.warnings], missingFields: candidate.missingFields.filter((field) => field !== "startsAt") }, parsed.sourceUrl);
      else if (candidate.category === "ostalo") gone.set(i, "ne navodi datum");
      else candidates[i] = { ...candidate, warnings: [...candidate.warnings, NO_DATE] };
    });
    // The page of its own gave it no day of this year either.
    candidates.forEach((candidate, i) => { if (!held.has(i) && !gone.has(i) && earlierEdition(candidate)) gone.set(i, EARLIER); });
    const unclear = [...pages].filter(([i, page]) => page.detail._incomplete && !candidates[i].startsAt).length;
    const leftOut = [...gone].map(([i, reason]) => ({ title: candidates[i].title, url: candidates[i].sourceUrl, reason }));
    const stands = candidates.map((_candidate, i) => i).filter((i) => !held.has(i) && !gone.has(i));
    const cardsOf = (entries: number[]) => entries.map((i) => candidates[i]);
    const all = withMore(cardsOf(stands.filter((i) => !programmes.has(i))), [...cardsOf(stands.filter((i) => programmes.has(i))), ...more]);
    return { parsed: { ...parsed, candidates: all }, added: all.length - stands.length, waiting: held.size, over: leftOut.filter(({ reason }) => reason === OVER).length, leftOut, unread, unclear, partial, failures, read };
  }

  /** The model's answers about one event as what its page says: one term, or several. */
  private fromAnswers(detail: Detail, answers: Candidate[], { another = false, several = false }: { another?: boolean; several?: boolean } = {}): Detail {
    const names = [...new Set(answers.filter((answer) => answer.startsAt).map(({ title }) => discoveryTitleKey(title)))];
    if (several && names.length) {
      const [first, ...others] = names.map((name) => { const own = answers.filter((answer) => answer.startsAt && discoveryTitleKey(answer.title) === name); return { ...this.fromAnswers(detail, own), _named: own[0].title }; });
      return { ...first, _others: others };
    }
    const inOrder = answers.filter((answer) => answer.startsAt).sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt));
    // A story about something else that names several events: one card is the next of them, under its own name, and says which others there are.
    const today = zagrebDateKey(new Date()), next = another ? inOrder.find((answer) => zagrebDateKey(new Date(answer.endsAt || answer.startsAt)) >= today) : undefined;
    const dated = next ? inOrder.filter(({ title }) => title === next.title) : inOrder;
    const others = next ? [...new Set(inOrder.filter((answer) => answer.title !== next.title && zagrebDateKey(new Date(answer.startsAt)) >= today).map(({ title }) => title))] : [];
    const [first] = dated.length ? dated : answers;
    if (!first) return detail;
    const terms = [...new Map(dated.map((answer) => [answer.startsAt, { startsAt: answer.startsAt, endsAt: answer.endsAt || null, isAllDay: Boolean(answer.isAllDay) }])).values()];
    const _named = another && (next || new Set(answers.map(({ title }) => title)).size === 1) ? first.title : undefined;
    return { ...detail, ...first, warnings: [...first.warnings, ...(others.length ? [`Objava najavljuje i: ${others.map((name) => `„${name.slice(0, 80)}”`).slice(0, 5).join(", ")}. Provjerite treba li dodati i to.`] : [])], title: "", ...(_named ? { _named } : {}), description: detail.description, imageUrl: detail.imageUrl, ...(terms.length > 1 ? { occurrences: terms, endsAt: "" } : {}) };
  }

  /** The candidate with what its own page adds. What the listing itself said stands. */
  private completed(candidate: Candidate, { url, body, detail }: { url: string; body: string; detail: Detail }, listingUrl: string): Candidate {
    // A real image already carried by the listing's structured data beats
    // anything scraped off the detail page — sites increasingly serve a
    // per-event *generated* og:image (title text on a branded background),
    // which looks specific enough to pass any filename check but is not
    // the event's poster.
    const imageUrl = [candidate.imageUrl, detail.imageUrl].find((image) => image && !this.isGenericImage(image)) ?? this.findMatchingImage(candidate.title, body, url);
    // The hour the listing left out, where the page puts it on the same day.
    const sameDay = candidate.startsAt && detail.startsAt && zagrebDateKey(new Date(candidate.startsAt)) === zagrebDateKey(new Date(detail.startsAt));
    const withHour = Boolean(candidate._hourMissing && sameDay && !detail.isAllDay);
    // "11. siječnja" in the list, "11. siječnja 2027." on the page.
    const withYear = Boolean(sameDay && !detail.warnings.includes(NO_YEAR));
    const dated = !candidate.startsAt && Boolean(detail.startsAt);
    // "27. – 30. prosinca" in the list, "27., 28., 29. i 30. prosinca u 20 sati" on the page: the evenings of that run, and nothing outside it.
    const dayOf = (at?: string | null) => zagrebDateKey(new Date(at!));
    const withTerms = candidate.warnings.includes(NO_HOURS) && Boolean(candidate.endsAt) && (detail.occurrences?.length ?? 0) > 1 && detail.occurrences!.every(({ startsAt, isAllDay }) => !isAllDay && dayOf(startsAt) >= dayOf(candidate.startsAt) && dayOf(startsAt) <= dayOf(candidate.endsAt));
    const when = dated || withHour || withTerms ? { startsAt: detail.startsAt, endsAt: detail.endsAt, isAllDay: detail.isAllDay, occurrences: detail.occurrences } : {};
    // Which tracked fields the own page supplied: an editor's later
    // corrections of those belong to its reading, not to the listing's.
    const _enrichedFields = [...(["startsAt", "endsAt", "venueName", "address"] as const).filter((field) => !candidate[field] && detail[field]), ...((dated || withTerms) && detail.occurrences?.length ? ["occurrences"] : [])];
    const merged: Candidate = {
      ...candidate, ...when, ...(detail._named ? { title: detail._named } : {}),
      ...(_enrichedFields.length ? { _enrichedFields, ...(detail._ai ? { _aiEnrich: detail._ai } : {}) } : {}),
      description: detail.description || candidate.description, imageUrl,
      venueName: candidate.venueName || detail.venueName, address: candidate.address || detail.address, ticketUrl: candidate.ticketUrl || detail.ticketUrl,
      priceText: candidate.priceText || (candidate.isFree === true ? "" : detail.priceText), isFree: candidate.isFree ?? (candidate.priceText ? null : detail.isFree),
      organizerName: candidate.organizerName || detail.organizerName, sourceUrl: url, confidence: Math.max(candidate.confidence, detail.confidence),
      warnings: [...new Set([...candidate.warnings.filter((warning) => !(withHour && warning === NO_HOUR) && !(withYear && warning === NO_YEAR) && !(withTerms && warning === NO_HOURS)), ...(dated || withTerms ? detail.warnings : [])])],
    };
    // What is missing is a fact about the merged candidate, not about the
    // page: a film's page has no screening times, and the listing had them.
    // The listing's own flags stay, but for what is now filled in (a fallback
    // such as category "ostalo" was never empty, so its flag stays).
    const value = (some: ParsedEventCandidate, field: string) => some[field as keyof ParsedEventCandidate];
    const filled = (field: string) => !value(candidate, field) && Boolean(value(merged, field));
    merged.missingFields = [...new Set([...candidate.missingFields.filter((field) => !filled(field)), ...(["title", "startsAt", "city"] as const).filter((field) => !merged[field])])];
    return dated ? stampDated(candidate, merged, listingUrl) : merged;
  }

  /** What an undated event's own page said within the last week, unless the date it gave has passed: then the next edition may be up. */
  private async rememberedDetail(sourceId: number, detailUrl: string): Promise<Detail | undefined> {
    const item = await this.prisma.discoveredSourceItem.findUnique({ where: this.itemKey(sourceId, normalizeUrl(detailUrl, detailUrl) ?? detailUrl), select: { parsedDetail: true } });
    const detail = item?.parsedDetail as Detail | null | undefined;
    if (!detail?._readAt || Date.now() - Date.parse(detail._readAt) > (detail._incomplete ? UNCLEAR_AGAIN_MS : READ_AGAIN_MS)) return undefined;
    if (emptyByEarlierReader(detail)) return undefined;
    return detail.startsAt && !settleCandidates({ sourceUrl: detailUrl, sourceType: "single", candidates: [detail] }).candidates.length ? undefined : detail;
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
        etag: opts.etag === undefined ? source.etag : opts.etag,
        lastModified: opts.lastModified === undefined ? source.lastModified : opts.lastModified,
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
