import { Injectable, Logger, OnApplicationBootstrap } from "@nestjs/common";
import { Cron, CronExpression } from "@nestjs/schedule";
import { randomBytes } from "node:crypto";
import { PrismaService } from "../prisma/prisma.service";
import {
  contentPurgeFresh,
  currentContentLedger,
  langfuseCapturesContent,
  langfuseClient,
  recordContentPurge,
  recordContentPurgeFailure,
  setContentLedger,
  type ContentLedger,
} from "./langfuse";
import { reportError } from "./report";

/**
 * Captured text lives only in "content traces": one per model call that was
 * allowed to carry text, apart from that call's own structural trace. Langfuse
 * Cloud's free plan has no retention setting (its 30-day window hides data,
 * it does not delete it), so the API deletes every content trace older than
 * LANGFUSE_CONTENT_RETENTION_DAYS through the public API. The structural
 * traces, with the editors' scores and the quality metrics, are never touched.
 *
 * What to delete comes from a ledger in our own database, written before any
 * text is sent, not from Langfuse's listing (which on Hobby may only reach
 * the last 30 days). The listing only confirms: a trace counts as deleted once
 * a check at least 30 minutes after its deletion was sent no longer lists it.
 *
 * Capture is off unless a run found nothing overdue in the last three hours
 * (`capturesContentFor`), and with capture on every run sends a deletion, so
 * text is only sent while the key is proven able to delete it again.
 */

/** The observation that carries captured text; its trace holds nothing else. */
export const CONTENT_OBSERVATION_NAME = "event-extraction-content";
/** No content trace can be older: capture did not exist before this. */
export const CONTENT_CAPTURE_EPOCH = "2026-12-01T00:00:00.000Z";

const DEFAULT_RETENTION_DAYS = 7;
const MAX_RETENTION_DAYS = 14;
/** The API takes up to 1000 trace IDs per deletion. */
const DELETE_BATCH = 1000;
/** Hobby allows 50 deletion requests a day: two an hour stays inside it. */
const MAX_DELETES_PER_RUN = 2;
const MAX_LIST_PAGES = 10;
const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * MINUTE_MS;
/** Langfuse deletes "usually within 15 minutes"; confirm no sooner than this. */
const CONFIRM_AFTER_MS = 30 * MINUTE_MS;
/**
 * Hourly runs send a trace's deletion within an hour of it falling due and
 * confirm it on the run after. One still unconfirmed this long after falling
 * due means deletion is not working, and holds capture back.
 */
const OVERDUE_AFTER_MS = 150 * MINUTE_MS;
/** Beyond this age the listing may no longer show a trace, so its absence proves nothing. */
const LISTING_REACH_MS = 29 * DAY_MS;
/** Fail and retry on the next hourly run rather than wait or retry here. */
const REQUEST_OPTIONS = { maxRetries: 0, timeoutInSeconds: 30 };

/** LANGFUSE_CONTENT_RETENTION_DAYS: a whole number from 1 to 14, otherwise 7. */
export function contentRetentionDays(): number {
  const raw = process.env.LANGFUSE_CONTENT_RETENTION_DAYS?.trim() ?? "";
  if (!/^\d+$/.test(raw)) return DEFAULT_RETENTION_DAYS;
  const days = Number(raw);
  return days >= 1 && days <= MAX_RETENTION_DAYS ? days : DEFAULT_RETENTION_DAYS;
}

export type PurgeResult = { ok: boolean; deleted: number; skipped?: true };

/**
 * One deletion run. Sends deletion for every content trace past the retention
 * period (from the ledger, plus any the listing shows that the ledger lacks),
 * forgets those confirmed gone, and records a fresh run only when nothing is
 * overdue. Never throws: a failed run is reported and leaves capture off.
 */
export async function purgeExpiredContent(now: Date = new Date()): Promise<PurgeResult> {
  const client = langfuseClient();
  const ledger = currentContentLedger();
  if (!client || !ledger) return { ok: true, deleted: 0, skipped: true };
  let deleted = 0;
  try {
    const cutoff = new Date(now.getTime() - contentRetentionDays() * DAY_MS);
    const overdueBefore = cutoff.getTime() - OVERDUE_AFTER_MS;
    const listingReach = now.getTime() - LISTING_REACH_MS;

    // What Langfuse still shows past the cutoff.
    const listed = new Map<string, number>();
    let cursor: string | undefined;
    let listComplete = false;
    for (let page = 0; page < MAX_LIST_PAGES; page++) {
      const reply = await client.api.observations.getMany(
        { name: CONTENT_OBSERVATION_NAME, fromStartTime: CONTENT_CAPTURE_EPOCH, toStartTime: cutoff.toISOString(), fields: "core", limit: 1000, ...(cursor ? { cursor } : {}) },
        REQUEST_OPTIONS,
      );
      if (!Array.isArray(reply?.data)) throw new Error("Langfuse returned an unreadable observation list");
      for (const observation of reply.data) {
        if (!observation.traceId) continue;
        const started = Date.parse(String(observation.startTime ?? ""));
        listed.set(observation.traceId, Number.isNaN(started) ? 0 : started);
      }
      cursor = reply.meta?.cursor ?? undefined;
      if (!cursor) { listComplete = true; break; }
    }

    const rows = await ledger.due(cutoff, 50_000);
    const inLedger = new Set(rows.map((row) => row.traceId));
    const confirmed: string[] = [];
    const toSend: string[] = [];
    let overdue = !listComplete;
    for (const row of rows) {
      const created = row.createdAt.getTime();
      const sentLongEnough = row.deleteSentAt !== null && now.getTime() - row.deleteSentAt.getTime() >= CONFIRM_AFTER_MS;
      if (listComplete && sentLongEnough && !listed.has(row.traceId) && created >= listingReach) {
        confirmed.push(row.traceId);
        continue;
      }
      toSend.push(row.traceId);
      // Not confirmable by listing any more, or due long enough to have been
      // confirmed by now: deletion is not shown to be working.
      if (created < listingReach || created < overdueBefore) overdue = true;
    }
    // A content trace the ledger does not know (it should not exist): delete it too.
    for (const [traceId, started] of listed) {
      if (inLedger.has(traceId)) continue;
      toSend.push(traceId);
      if (started < overdueBefore) overdue = true;
    }

    // Never sent first, then the least recently sent, so rows the listing
    // can no longer confirm are retried in turn without holding back newer
    // ones. A trace the ledger lacks counts as never sent.
    const sentAt = new Map(rows.map((row) => [row.traceId, row.deleteSentAt?.getTime() ?? -1]));
    toSend.sort((a, b) => (sentAt.get(a) ?? -1) - (sentAt.get(b) ?? -1));
    const batches = Math.ceil(toSend.length / DELETE_BATCH);
    for (let i = 0; i < Math.min(batches, MAX_DELETES_PER_RUN); i++) {
      const batch = toSend.slice(i * DELETE_BATCH, (i + 1) * DELETE_BATCH);
      await client.api.trace.deleteMultiple({ traceIds: batch }, REQUEST_OPTIONS);
      await ledger.markSent(batch.filter((id) => inLedger.has(id)), now);
      deleted += batch.length;
    }
    if (confirmed.length) await ledger.forget(confirmed);
    // Nothing to send, and capture on: delete an ID no trace has, so the run
    // still proves this key may delete (a key without traces:delete gets a
    // 403). Otherwise capture could start on a key that cannot delete the
    // text it sends. With capture off and nothing to send, nothing is sent.
    if (toSend.length === 0 && langfuseCapturesContent()) {
      await client.api.trace.deleteMultiple({ traceIds: [randomBytes(16).toString("hex")] }, REQUEST_OPTIONS);
    }
    if (overdue || batches > MAX_DELETES_PER_RUN) {
      recordContentPurgeFailure();
      reportError(new Error("Langfuse content deletion is behind: captured text is past its retention period"), { operation: "langfuse.content_purge" });
      return { ok: false, deleted };
    }
    recordContentPurge(now);
    return { ok: true, deleted };
  } catch (error) {
    recordContentPurgeFailure();
    reportError(error, { operation: "langfuse.content_purge" });
    return { ok: false, deleted };
  }
}

/** For /api/health: "off" without Langfuse, "stale" when capture would be held back. */
export function contentPurgeState(now: Date = new Date()): "ok" | "stale" | "off" {
  if (!langfuseClient()) return "off";
  return contentPurgeFresh(now) ? "ok" : "stale";
}

/** The ledger in PostgreSQL (`LangfuseContentTrace`): IDs and times only. */
export function prismaContentLedger(prisma: PrismaService): ContentLedger {
  return {
    record: async (traceId, at) => { await prisma.langfuseContentTrace.create({ data: { traceId, createdAt: at } }); },
    due: (before, limit) => prisma.langfuseContentTrace.findMany({ where: { createdAt: { lt: before } }, orderBy: { createdAt: "asc" }, take: limit }),
    markSent: async (traceIds, at) => { if (traceIds.length) await prisma.langfuseContentTrace.updateMany({ where: { traceId: { in: traceIds } }, data: { deleteSentAt: at } }); },
    forget: async (traceIds) => { if (traceIds.length) await prisma.langfuseContentTrace.deleteMany({ where: { traceId: { in: traceIds } } }); },
  };
}

/** Registers the ledger, and runs the deletion at start-up and every hour, whether or not capture is on. */
@Injectable()
export class LangfuseContentRetentionService implements OnApplicationBootstrap {
  private readonly logger = new Logger(LangfuseContentRetentionService.name);
  private running: Promise<unknown> | undefined;

  constructor(private readonly prisma: PrismaService) {}

  onApplicationBootstrap() {
    setContentLedger(prismaContentLedger(this.prisma));
    void this.run();
  }

  @Cron(CronExpression.EVERY_HOUR)
  async run(): Promise<void> {
    if (this.running) return;
    this.running = purgeExpiredContent()
      .then((result) => {
        if (!result.skipped && result.deleted) this.logger.log(`Sent deletion of ${result.deleted} Langfuse content trace(s) past the retention period`);
      })
      .finally(() => { this.running = undefined; });
    await this.running;
  }
}
