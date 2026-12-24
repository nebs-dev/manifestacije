import { Injectable, Logger } from "@nestjs/common";
import { Cron } from "@nestjs/schedule";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { UploadsService } from "../admin/uploads.service";
import { captureServerEvent } from "../observability/posthog";
import {
  candidateImages, classify, CLEANUP_LIMITS, cleanupMode, contentCounts, hostedEvidence, scrubbedJson,
  type CleanupCandidate, type CleanupMode, type CleanupRule, type SkipReason,
} from "./source-cleanup.rules";

export type CleanupRemoved = { pdfs: number; inlineImages: number; texts: number; candidates: number; hostedImagesDeleted: number; hostedImagesKept: number; hostedReferencesDropped: number };
export type CleanupReport = {
  mode: "dry_run" | "apply";
  scanned: number;
  eligible: number;
  cleaned: number;
  errors: number;
  byRule: Record<CleanupRule, number>;
  skipped: Partial<Record<SkipReason, number>>;
  removed: CleanupRemoved;
  sourceIds: number[];
  /** True when the pass stopped at its batch limit with sources left. */
  truncated: boolean;
};

const emptyRemoved = (): CleanupRemoved => ({ pdfs: 0, inlineImages: 0, texts: 0, candidates: 0, hostedImagesDeleted: 0, hostedImagesKept: 0, hostedReferencesDropped: 0 });
const likePattern = (value: string) => `%${value.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/**
 * Removes what was sent to AI-first creation once it is no longer needed:
 * 30 days after an unfinished submission's last activity, 12 months after a
 * finished one was sent. Rules: `source-cleanup.rules.ts`.
 *
 * Off by default (`SOURCE_CLEANUP_MODE`): "dry_run" records what it would do;
 * only "apply" changes anything. Each source is decided again under its row
 * lock, so a source that came back to life since the scan is left alone, and
 * a second pass over a cleaned source finds its marker and does nothing.
 */
@Injectable()
export class SourceCleanupService {
  private readonly logger = new Logger(SourceCleanupService.name);
  private running: Promise<CleanupReport> | undefined;
  private previewing: Promise<CleanupReport> | undefined;

  constructor(private readonly prisma: PrismaService, private readonly uploads: UploadsService) {}

  /** Daily at 03:40 Europe/Zagreb, in the configured mode. */
  @Cron("40 3 * * *", { timeZone: "Europe/Zagreb" })
  async scheduled(): Promise<void> {
    const mode = cleanupMode();
    if (mode === "off") return;
    await this.run(mode, true).catch((error: unknown) => this.logger.warn(`source cleanup failed: ${error instanceof Error ? error.name : "error"}`));
  }

  /** The configured mode, for the admin screen. */
  mode(): CleanupMode {
    return cleanupMode();
  }

  /** What a pass would do now: read-only, nothing recorded. Requests arriving meanwhile share the one scan. */
  preview(now = new Date()): Promise<CleanupReport> {
    this.previewing ??= this.pass("dry_run", now).finally(() => { this.previewing = undefined; });
    return this.previewing;
  }

  /** One pass, recorded. "apply" is refused unless the environment enables it. */
  async run(mode: "dry_run" | "apply", record = true, now = new Date()): Promise<CleanupReport> {
    if (mode === "apply" && cleanupMode() !== "apply") throw new Error("Source cleanup is not enabled (SOURCE_CLEANUP_MODE=apply).");
    // Without credentials no image of ours can be deleted: apply would drop references to images it leaves behind.
    if (mode === "apply" && !this.uploads.canDestroyImages()) throw new Error("Source cleanup cannot delete images: Cloudinary is not configured.");
    if (this.running) return this.running;
    this.running = (async () => {
      const startedAt = new Date();
      const report = await this.pass(mode, now);
      if (record) {
        await this.prisma.sourceCleanupRun.create({
          data: {
            mode, startedAt, finishedAt: new Date(), scanned: report.scanned, eligible: report.eligible, cleaned: report.cleaned, errors: report.errors,
            skipped: report.skipped as Prisma.InputJsonValue, removed: report.removed as Prisma.InputJsonValue, sourceIds: report.sourceIds,
          },
        });
      }
      captureServerEvent("source_cleanup_run", { mode, scanned: report.scanned, eligible: report.eligible, cleaned: report.cleaned, errors: report.errors, truncated: report.truncated }, undefined);
      this.logger.log(`source cleanup (${mode}): scanned ${report.scanned}, eligible ${report.eligible}, cleaned ${report.cleaned}, errors ${report.errors}`);
      return report;
    })().finally(() => { this.running = undefined; });
    return this.running;
  }

  /** Recent passes, newest first. */
  runs(limit = 20) {
    return this.prisma.sourceCleanupRun.findMany({ orderBy: { id: "desc" }, take: limit });
  }

  private async pass(mode: "dry_run" | "apply", now: Date): Promise<CleanupReport> {
    const report: CleanupReport = { mode, scanned: 0, eligible: 0, cleaned: 0, errors: 0, byRule: { abandoned: 0, completed: 0 }, skipped: {}, removed: emptyRemoved(), sourceIds: [], truncated: false };
    const abandonedBefore = new Date(now.getTime() - CLEANUP_LIMITS.abandonedDays * 24 * 60 * 60 * 1000);
    let cursor = 0;
    for (let batch = 0; batch < CLEANUP_LIMITS.maxBatches; batch++) {
      // Intake sources not yet cleaned and old enough for one of the rules.
      const rows = await this.prisma.$queryRaw<{ id: number }[]>`
        SELECT "id" FROM "EventSource"
        WHERE "id" > ${cursor} AND "parsedJson" ? 'intake' AND NOT ("parsedJson" ? 'cleanup') AND "updatedAt" < ${abandonedBefore}
        ORDER BY "id" ASC LIMIT ${CLEANUP_LIMITS.batchSize}`;
      if (!rows.length) return report;
      for (const { id } of rows) {
        cursor = id;
        report.scanned += 1;
        try {
          await this.one(id, mode, now, report);
        } catch (error) {
          report.errors += 1;
          this.logger.warn(`source cleanup: source ${id} failed (${error instanceof Error ? error.name : "error"})`);
        }
      }
      if (rows.length < CLEANUP_LIMITS.batchSize) return report;
    }
    report.truncated = true;
    return report;
  }

  private skip(report: CleanupReport, reason: SkipReason) {
    report.skipped[reason] = (report.skipped[reason] ?? 0) + 1;
  }

  private async load(db: Prisma.TransactionClient, id: number) {
    const source = await db.eventSource.findUnique({ where: { id }, select: { id: true, parsedJson: true, eventId: true, status: true, createdAt: true, updatedAt: true, rawText: true, rawHtml: true, document: { select: { id: true } } } });
    if (!source) return null;
    const run = await db.aiIntakeRun.findFirst({ where: { eventSourceId: id }, orderBy: { id: "desc" }, select: { status: true, createdAt: true, finishedAt: true } });
    const eventIds = [
      ...(source.eventId ? [source.eventId] : []),
      ...((source.parsedJson as { candidates?: { _eventId?: unknown }[] } | null)?.candidates ?? []).map((c) => c?._eventId).filter((v): v is number => typeof v === "number"),
    ];
    const linked = eventIds.length ? await db.event.findMany({ where: { id: { in: eventIds } }, select: { status: true } }) : [];
    const candidate: CleanupCandidate = {
      parsedJson: source.parsedJson, eventId: source.eventId, createdAt: source.createdAt, updatedAt: source.updatedAt,
      latestRunStatus: run?.status ?? null, latestRunAt: run ? run.finishedAt ?? run.createdAt : null, linkedEventStatuses: linked.map((e) => e.status), sourceStatus: source.status,
    };
    return { source, candidate };
  }

  /** Is this address used anywhere but this source's own evidence? */
  private async referenced(db: Prisma.TransactionClient, url: string, sourceId: number, ownCandidates: Set<string>): Promise<boolean> {
    if (ownCandidates.has(url)) return true;
    const like = likePattern(url);
    const [row] = await db.$queryRaw<{ used: boolean }[]>`
      SELECT (
        EXISTS (SELECT 1 FROM "Event" WHERE "imageUrl" = ${url})
        OR EXISTS (SELECT 1 FROM "Partner" WHERE "logoUrl" = ${url})
        OR EXISTS (SELECT 1 FROM "EventRevision" WHERE "original"::text LIKE ${like} OR "proposed"::text LIKE ${like})
        OR EXISTS (SELECT 1 FROM "EventSource" WHERE "id" <> ${sourceId} AND "parsedJson"::text LIKE ${like})
        OR EXISTS (SELECT 1 FROM "DiscoveredSourceItem" WHERE "parsedDetail"::text LIKE ${like})
        OR EXISTS (SELECT 1 FROM "IngestionJob" WHERE "payload"::text LIKE ${like} OR "result"::text LIKE ${like})
      ) AS "used"`;
    return Boolean(row?.used);
  }

  private async one(id: number, mode: "dry_run" | "apply", now: Date, report: CleanupReport) {
    if (mode === "dry_run") {
      const loaded = await this.load(this.prisma, id);
      if (!loaded) return;
      const decision = classify(loaded.candidate, now);
      if (!decision.eligible) return this.skip(report, decision.reason);
      report.eligible += 1;
      report.byRule[decision.rule] += 1;
      report.sourceIds.push(id);
      this.count(report, loaded.source, decision.rule);
      const own = decision.rule === "completed" ? candidateImages(loaded.source.parsedJson) : new Set<string>();
      for (const url of hostedEvidence(loaded.source.parsedJson)) {
        // As apply would: kept if used elsewhere, deleted if ours, otherwise only the reference goes.
        if (await this.referenced(this.prisma, url, id, own)) report.removed.hostedImagesKept += 1;
        else if (this.uploads.ownedPublicId(url)) report.removed.hostedImagesDeleted += 1;
        else report.removed.hostedReferencesDropped += 1;
      }
      return;
    }

    await this.prisma.$transaction(async (tx) => {
      // Under the row lock, decided again: a source touched since the scan
      // (a retry, a kept image, a submission) is left alone.
      await tx.$queryRaw`SELECT "id" FROM "EventSource" WHERE "id" = ${id} FOR UPDATE`;
      const loaded = await this.load(tx, id);
      if (!loaded) return;
      const decision = classify(loaded.candidate, now);
      if (!decision.eligible) return this.skip(report, decision.reason);
      report.eligible += 1;
      report.byRule[decision.rule] += 1;

      const own = decision.rule === "completed" ? candidateImages(loaded.source.parsedJson) : new Set<string>();
      const keptHosted: string[] = [];
      let deleted = 0;
      let dropped = 0;
      let failed = 0;
      for (const url of hostedEvidence(loaded.source.parsedJson)) {
        if (await this.referenced(tx, url, id, own)) { keptHosted.push(url); continue; }
        const outcome = await this.uploads.destroyOwnedImage(url);
        // Not ours: only the reference goes. Failed: the reference stays and the source
        // is left unmarked, so a later pass (30 days on, as this one touches it) tries again.
        if (outcome === "failed") { keptHosted.push(url); failed += 1; continue; }
        if (outcome === "deleted") deleted += 1; else dropped += 1;
      }

      this.count(report, loaded.source, decision.rule);
      report.removed.hostedImagesDeleted += deleted;
      report.removed.hostedImagesKept += keptHosted.length;
      report.errors += failed;
      report.removed.hostedReferencesDropped += dropped;
      if (loaded.source.document) await tx.sourceDocument.delete({ where: { eventSourceId: id } });
      const { cleanup, ...scrubbed } = scrubbedJson(loaded.source.parsedJson, decision.rule, now, keptHosted);
      await tx.eventSource.update({
        where: { id },
        data: { rawText: null, rawHtml: null, parsedJson: (failed ? scrubbed : { ...scrubbed, cleanup }) as Prisma.InputJsonValue },
      });
      if (!failed) report.cleaned += 1;
      report.sourceIds.push(id);
    }, { timeout: 60_000 });
  }

  private count(report: CleanupReport, source: { parsedJson: unknown; rawText: string | null; rawHtml: string | null; document: { id: number } | null }, rule: CleanupRule) {
    const counts = contentCounts({ parsedJson: source.parsedJson, rawText: source.rawText, rawHtml: source.rawHtml, hasDocument: Boolean(source.document) }, rule);
    report.removed.pdfs += counts.pdfs;
    report.removed.inlineImages += counts.inlineImages;
    report.removed.texts += counts.texts;
    report.removed.candidates += counts.candidates;
  }
}
