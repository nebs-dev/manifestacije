import type { Prisma } from "@prisma/client";
import { zagrebLocalToUtc } from "../common/weekend";
import { zagrebDateKey } from "../common/zagreb-time";
import { estimateCostUsd, type UsageInfo } from "../observability/ai-trace";
import type { PrismaService } from "../prisma/prisma.service";
import { EXTRACTION_VERSION } from "./primary-content";

/**
 * What automated reading may spend on the model.
 *
 * The amount a request can cost at most is set aside in the database before
 * the request is sent, under one lock for all checks and all processes, and
 * replaced by what it did cost afterwards. A check that dies in between
 * leaves its reservation standing, so the day's total can only be
 * overstated. What does not fit is put off to a later check, never dropped.
 *
 * The amounts are estimates at list price; the invoice is the authority.
 */
const amount = (name: string, fallback: number) => { const value = Number(process.env[name]); return process.env[name] !== undefined && Number.isFinite(value) && value >= 0 ? value : fallback; };
export const dailyBudgetUsd = () => amount("DISCOVERY_AI_DAILY_USD", 0.5);
/** For one check, and for one source within a day: a source put off at noon does not get a second helping at six. */
export const checkBudgetUsd = () => amount("DISCOVERY_AI_CHECK_USD", 0.25);

export type AiUse = {
  /** Requests sent, and those of them that brought no answer. */
  calls: number; failed: number; inputTokens: number; outputTokens: number; costUsd: number;
  /** Set aside for requests whose outcome is not known. */
  reservedUsd: number;
  /** Texts whose earlier answer was used instead of a request. */
  cached: number;
  /** Requests the budget had no room for. */
  postponed: number;
  /** Requests not made because this source's paid reading keeps bringing nothing. */
  resting: number;
};

/** Paid checks in a row that brought nothing, after which a source is read by the model once a week. */
const PATIENCE = 3;
const REST_MS = 7 * 86_400_000;
/** A check that began this long before midnight may still be spending after it, so it counts for both days. */
const OVERLAP_MS = 3_600_000;
const LOCK = 7_402_511;
const round = (usd: number) => Math.round(usd * 1e6) / 1e6;

export class AiBudget {
  readonly use: AiUse = { calls: 0, failed: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, reservedUsd: 0, cached: 0, postponed: 0, resting: 0 };
  private rests: boolean | undefined;

  constructor(private readonly prisma: PrismaService, private readonly jobId: number, private readonly sourceId: number) {}

  /**
   * Makes one paid request, if it fits. `ceilingUsd` is the most it can cost.
   * Null when there is no room. A request that failed without saying what it
   * used is counted at its ceiling: no answer is not the same as no bill.
   */
  async spend<T>(ceilingUsd: number, request: (onUsage: (info: UsageInfo) => void) => Promise<T>, isFree: (error: unknown) => boolean = () => false): Promise<T | null> {
    // Whole millionths, like every amount written down, so that what is reserved is also what is released.
    ceilingUsd = Math.ceil(ceilingUsd * 1e6) / 1e6;
    if (await this.isResting()) { this.use.resting += 1; return null; }
    if (!(await this.reserve(ceilingUsd))) { this.use.postponed += 1; return null; }
    let reported = 0;
    const onUsage = ({ usage, model }: UsageInfo) => {
      const cost = estimateCostUsd(model, usage)?.total;
      if (cost === undefined) return;
      this.use.inputTokens += (usage?.input_tokens ?? 0) + (usage?.cache_read_input_tokens ?? 0) + (usage?.cache_creation_input_tokens ?? 0);
      this.use.outputTokens += usage?.output_tokens ?? 0;
      reported += cost;
    };
    let free = false;
    try {
      return await request(onUsage);
    } catch (error) {
      free = isFree(error);
      this.use.failed += 1;
      throw error;
    } finally {
      this.use.calls += 1;
      this.use.costUsd = round(this.use.costUsd + (reported || (free ? 0 : ceilingUsd)));
      this.use.reservedUsd = round(Math.max(0, this.use.reservedUsd - ceilingUsd));
      // Failing to write it down leaves the reservation, which is the safe side.
      await this.write(this.prisma).catch(() => undefined);
    }
  }

  private async reserve(usd: number): Promise<boolean> {
    const [year, month, day] = zagrebDateKey().split("-").map(Number);
    const since = zagrebLocalToUtc(year, month, day);
    try {
      return await this.prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT pg_advisory_xact_lock(${LOCK}::bigint)::text AS locked`;
        const [row] = await tx.$queryRaw<{ spent: number; own: number }[]>`
          SELECT coalesce(sum(usd), 0)::float AS spent, coalesce(sum(usd) FILTER (WHERE source = ${this.sourceId}::int), 0)::float AS own FROM (
            SELECT coalesce((result->'ai'->>'costUsd')::float, 0) + coalesce((result->'ai'->>'reservedUsd')::float, 0) AS usd, (payload->>'monitoredSourceId')::int AS source
            FROM "IngestionJob" WHERE type = 'SOURCE_CHECK' AND ("createdAt" >= ${new Date(since.getTime() - OVERLAP_MS)} OR id = ${this.jobId}::int)) AS checks`;
        const fits = (spent: number, limit: number) => spent + usd <= limit + 1e-9;
        if (!row || !fits(row.spent, dailyBudgetUsd()) || !fits(row.own ?? 0, checkBudgetUsd())) return false;
        this.use.reservedUsd = round(this.use.reservedUsd + usd);
        try { await this.write(tx); } catch (error) { this.use.reservedUsd = round(this.use.reservedUsd - usd); throw error; }
        return true;
      });
    } catch {
      // The total could not be read or written down: nothing is spent.
      return false;
    }
  }

  private write(db: Pick<Prisma.TransactionClient, "ingestionJob">) {
    return db.ingestionJob.update({ where: { id: this.jobId }, data: { result: { ai: this.use } as Prisma.InputJsonObject } });
  }

  /** Reading by the model that brings nothing, check after check, may not use up what other sources need. Checks by an earlier page reader do not count: it may have handed over the wrong text. */
  private async isResting(): Promise<boolean> {
    this.rests ??= await this.prisma.$queryRaw<{ brought: number; at: Date }[]>`
      SELECT coalesce((result->'counts'->>'new')::int, 0) + coalesce((result->'counts'->>'updated')::int, 0) + coalesce((result->'counts'->>'existing')::int, 0) AS brought, "createdAt" AS at
      FROM "IngestionJob" WHERE type = 'SOURCE_CHECK' AND id <> ${this.jobId}::int AND (payload->>'monitoredSourceId')::int = ${this.sourceId}::int AND (result->'ai'->>'calls')::int > coalesce((result->'ai'->>'failed')::int, 0)
      AND (result->'extraction'->>'version')::int = ${EXTRACTION_VERSION}::int
      ORDER BY id DESC LIMIT ${PATIENCE}::int`
      .then((rows) => rows.length === PATIENCE && rows.every((row) => row.brought === 0) && Date.now() - new Date(rows[0].at).getTime() < REST_MS)
      .catch(() => false);
    return this.rests;
  }
}
