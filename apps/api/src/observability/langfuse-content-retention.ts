import { Injectable, Logger, OnApplicationBootstrap } from "@nestjs/common";
import { Cron, CronExpression } from "@nestjs/schedule";
import { randomBytes } from "node:crypto";
import { contentPurgeFresh, langfuseCapturesContent, langfuseClient, recordContentPurge } from "./langfuse";
import { reportError } from "./report";

/**
 * Captured text lives only in "content traces": one per model call that was
 * allowed to carry text, apart from that call's own structural trace. Langfuse
 * Cloud's free plan has no retention setting (its 30-day window hides data,
 * it does not delete it), so this deletes every content trace older than
 * LANGFUSE_CONTENT_RETENTION_DAYS through the public API. The structural
 * traces, with the editors' scores and the quality metrics, are never touched.
 *
 * Capture is off unless a run like this succeeded in the last three hours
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
const DAY_MS = 24 * 60 * 60 * 1000;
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
 * Deletes the content traces that started before the retention period. A run
 * that cleared all of them is recorded, which keeps capture on. Never throws:
 * a failed run is reported and leaves capture off until a later run succeeds.
 */
export async function purgeExpiredContent(now: Date = new Date()): Promise<PurgeResult> {
  const client = langfuseClient();
  if (!client) return { ok: true, deleted: 0, skipped: true };
  let deleted = 0;
  try {
    const cutoff = new Date(now.getTime() - contentRetentionDays() * DAY_MS).toISOString();
    const traceIds = new Set<string>();
    let cursor: string | undefined;
    let complete = false;
    for (let page = 0; page < MAX_LIST_PAGES; page++) {
      const reply = await client.api.observations.getMany(
        { name: CONTENT_OBSERVATION_NAME, fromStartTime: CONTENT_CAPTURE_EPOCH, toStartTime: cutoff, fields: "core", limit: 1000, ...(cursor ? { cursor } : {}) },
        REQUEST_OPTIONS,
      );
      if (!Array.isArray(reply?.data)) throw new Error("Langfuse returned an unreadable observation list");
      for (const observation of reply.data) if (observation.traceId) traceIds.add(observation.traceId);
      cursor = reply.meta?.cursor ?? undefined;
      if (!cursor) { complete = true; break; }
    }
    const ids = [...traceIds];
    const batches = Math.ceil(ids.length / DELETE_BATCH);
    for (let i = 0; i < Math.min(batches, MAX_DELETES_PER_RUN); i++) {
      const batch = ids.slice(i * DELETE_BATCH, (i + 1) * DELETE_BATCH);
      await client.api.trace.deleteMultiple({ traceIds: batch }, REQUEST_OPTIONS);
      deleted += batch.length;
    }
    // Nothing due, and capture on: delete an ID no trace has, so the run
    // still proves this key may delete (a key without traces:delete gets a
    // 403). Otherwise capture could start on a key that cannot delete the
    // text it sends. With capture off and nothing due, nothing is sent.
    if (ids.length === 0 && langfuseCapturesContent()) {
      await client.api.trace.deleteMultiple({ traceIds: [randomBytes(16).toString("hex")] }, REQUEST_OPTIONS);
    }
    // Text still due for deletion is left: not a success, so capture stops
    // until a later run has cleared it.
    if (!complete || batches > MAX_DELETES_PER_RUN) {
      reportError(new Error("Langfuse content deletion has a backlog larger than one run"), { operation: "langfuse.content_purge" });
      return { ok: false, deleted };
    }
    recordContentPurge(now);
    return { ok: true, deleted };
  } catch (error) {
    reportError(error, { operation: "langfuse.content_purge" });
    return { ok: false, deleted };
  }
}

/** For /api/health: "off" without Langfuse, "stale" when capture would be held back. */
export function contentPurgeState(now: Date = new Date()): "ok" | "stale" | "off" {
  if (!langfuseClient()) return "off";
  return contentPurgeFresh(now) ? "ok" : "stale";
}

/** Runs the deletion at start-up and every hour, whether or not capture is on. */
@Injectable()
export class LangfuseContentRetentionService implements OnApplicationBootstrap {
  private readonly logger = new Logger(LangfuseContentRetentionService.name);
  private running: Promise<unknown> | undefined;

  onApplicationBootstrap() {
    void this.run();
  }

  @Cron(CronExpression.EVERY_HOUR)
  async run(): Promise<void> {
    if (this.running) return;
    this.running = purgeExpiredContent()
      .then((result) => {
        if (!result.skipped && result.deleted) this.logger.log(`Deleted ${result.deleted} Langfuse content trace(s) past the retention period`);
      })
      .finally(() => { this.running = undefined; });
    await this.running;
  }
}
