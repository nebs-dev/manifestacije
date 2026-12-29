import { readFileSync } from "node:fs";
import { PrismaClient } from "@prisma/client";
import type { DuplicateRecord } from "../duplicates/duplicate-matching";
import { applyPlan, expired, expiredSince, planBacklog, type Plan, type Reason } from "../monitored-sources/review-backlog";

/**
 * Sets aside the cards of the review queue that need no editor. What and why:
 * monitored-sources/review-backlog.ts.
 *
 *   node dist/scripts/discovery-backlog.js                    says what it would do; writes nothing
 *   node dist/scripts/discovery-backlog.js --json             the same as a plan, to be read and approved
 *   node dist/scripts/discovery-backlog.js --apply plan.json  does exactly what the plan says ("-" reads it from stdin)
 *   node dist/scripts/discovery-backlog.js --undo plan.json   puts those cards back
 *   node dist/scripts/discovery-backlog.js --expired          what the hourly pass would let go now, as a plan
 *   node dist/scripts/discovery-backlog.js --expired <since>  what it did let go since then, as a plan for --undo
 */
const DAY = 86_400_000;

const REASONS: Record<Reason, string> = { over: "over", published: "already published", repeated: "repeats another card", "cinema-day": "a cinema's day, not a film", "no-event": "announces no event", stale: "an old announcement without a date" };

async function main() {
  const [mode, file] = process.argv.slice(2).filter((argument) => argument !== "--");
  const prisma = new PrismaClient();
  try {
    if (mode === "--apply" || mode === "--undo") {
      if (!file) throw new Error(`${mode} needs the plan's file, or "-" for stdin`);
      const plan = JSON.parse(readFileSync(file === "-" ? 0 : file, "utf8")) as Plan;
      if (!Array.isArray(plan.items) || !plan.items.length) throw new Error("The plan names no cards");
      console.log(JSON.stringify(await applyPlan(prisma, plan, mode === "--undo")));
      return;
    }
    if (mode === "--expired") {
      const since = file ? new Date(file) : null;
      if (since && !Number.isFinite(since.getTime())) throw new Error("--expired takes a moment, like 2027-01-05T00:00:00Z");
      const rows = await prisma.eventSource.findMany({ where: { type: "SCRAPE_DISCOVERY" }, select: { id: true, sourceUrl: true, createdAt: true, parsedJson: true } });
      console.log(JSON.stringify({ madeAt: new Date().toISOString(), items: since ? expiredSince(rows, since) : expired(rows) }));
      return;
    }
    const [rows, events] = await Promise.all([
      prisma.eventSource.findMany({ where: { type: "SCRAPE_DISCOVERY" }, select: { id: true, sourceUrl: true, createdAt: true, parsedJson: true } }),
      prisma.event.findMany({ where: { status: { in: ["PUBLISHED", "PENDING_REVIEW"] }, OR: [{ startsAt: { gte: new Date(Date.now() - 2 * DAY) } }, { endsAt: { gte: new Date(Date.now() - 2 * DAY) } }, { occurrences: { some: { startsAt: { gte: new Date(Date.now() - 2 * DAY) } } } }] }, include: { venue: true, city: true, occurrences: true, categories: { include: { category: true } } } }),
    ]);
    const plan = planBacklog(rows, events.map((event) => ({ ...event, isFilm: event.categories.some(({ category }) => category.slug === "film") })) as unknown as DuplicateRecord[]);
    if (mode === "--json") { console.log(JSON.stringify(plan)); return; }
    console.log(`Waiting now: ${plan.before.cards} cards in ${plan.before.rows} packages.`);
    for (const [reason, count] of Object.entries(plan.byReason)) console.log(`  ${String(count).padStart(5)}  ${REASONS[reason as Reason]}`);
    console.log(`Left for an editor: ${plan.after.cards} cards in ${plan.after.rows} packages, ${plan.after.undated} of them without a date, ${plan.after.maybePublished} perhaps published already, ${plan.after.differ} differing from an event we have.\nNothing was written. --json prints the plan for --apply.`);
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) main().catch((error) => { console.error(error); process.exit(1); });
