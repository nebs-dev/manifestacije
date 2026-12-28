import { readFileSync } from "node:fs";
import { PrismaClient } from "@prisma/client";
import { emptyByEarlierReader, EXTRACTION_VERSION } from "../monitored-sources/primary-content";

/**
 * Has the sources read again that hold pages on which an earlier version of
 * the page reader found nothing.
 *
 *   node dist/scripts/discovery-recovery.js                    says which sources and pages; writes nothing
 *   node dist/scripts/discovery-recovery.js --json             the same as a plan, to be read and approved
 *   node dist/scripts/discovery-recovery.js --apply plan.json  forgets that those listings were read ("-" reads it from stdin)
 *   node dist/scripts/discovery-recovery.js --undo plan.json   puts it back, for a source not read since
 *
 * A check already reads such a page again when it meets it. What stops it is a
 * listing that has not changed, which is not opened at all. So only the mark
 * "this listing was read" is taken from the sources the plan names; their
 * history, their cards, their schedule and every other source stay as they are.
 */
type Before = { contentFingerprint: string | null; etag: string | null; lastModified: string | null; lastFullParseAt: string | null };
export type RecoveryPlan = { madeAt: string; version: number; sources: { id: number; name: string; url: string; nextCheckAt: string; entries: string[]; before: Before }[] };

/** Readings are remembered for a week; an older one is made again anyway. */
const REMEMBERED_MS = 7 * 86_400_000;

export async function recoveryPlan(prisma: PrismaClient, now = new Date()): Promise<RecoveryPlan> {
  const sources = await prisma.monitoredSource.findMany({
    where: { isActive: true }, orderBy: { id: "asc" },
    include: { discoveredItems: { where: { updatedAt: { gte: new Date(now.getTime() - REMEMBERED_MS) } }, select: { sourceUrl: true, parsedDetail: true }, orderBy: { id: "asc" } } },
  });
  return {
    madeAt: now.toISOString(), version: EXTRACTION_VERSION,
    sources: sources.flatMap(({ id, name, url, nextCheckAt, contentFingerprint, etag, lastModified, lastFullParseAt, discoveredItems }) => {
      const entries = [...new Set(discoveredItems.filter((item) => emptyByEarlierReader(item.parsedDetail)).map((item) => item.sourceUrl))];
      return entries.length ? [{ id, name, url, nextCheckAt: nextCheckAt.toISOString(), entries, before: { contentFingerprint, etag, lastModified, lastFullParseAt: lastFullParseAt?.toISOString() ?? null } }] : [];
    }),
  };
}

export async function applyRecovery(prisma: PrismaClient, plan: Pick<RecoveryPlan, "sources">, undo = false): Promise<{ sources: number; leftAlone: number }> {
  const done = { sources: 0, leftAlone: 0 };
  const unread = { contentFingerprint: null, etag: null, lastModified: null };
  for (const { id, before } of plan.sources) {
    const { lastFullParseAt, ...marks } = before;
    // Only as the plan saw it: a source read since, paused or being read right now is left alone. One without a mark is read in full by itself.
    const { count } = marks.contentFingerprint === null && marks.etag === null && marks.lastModified === null ? { count: 0 } : await prisma.monitoredSource.updateMany({
      where: { id, checkingSince: null, lastFullParseAt: lastFullParseAt ? new Date(lastFullParseAt) : null, ...(undo ? unread : { isActive: true, ...marks }) },
      data: undo ? marks : unread,
    });
    if (count) done.sources += 1; else done.leftAlone += 1;
  }
  return done;
}

async function main() {
  const [mode, file] = process.argv.slice(2).filter((argument) => argument !== "--");
  const prisma = new PrismaClient();
  try {
    if (mode === "--apply" || mode === "--undo") {
      if (!file) throw new Error(`${mode} needs the plan's file, or "-" for stdin`);
      const plan = JSON.parse(readFileSync(file === "-" ? 0 : file, "utf8")) as RecoveryPlan;
      if (!Array.isArray(plan.sources) || !plan.sources.length) throw new Error("The plan names no sources");
      if (plan.version !== EXTRACTION_VERSION) throw new Error(`The plan was made for reader ${plan.version}, this is reader ${EXTRACTION_VERSION}`);
      console.log(JSON.stringify(await applyRecovery(prisma, plan, mode === "--undo")));
      return;
    }
    const plan = await recoveryPlan(prisma);
    if (mode === "--json") { console.log(JSON.stringify(plan)); return; }
    for (const source of plan.sources) console.log(`#${source.id} ${source.name}: ${source.entries.length} pages, next check ${source.nextCheckAt}`);
    console.log(`${plan.sources.length} sources, ${plan.sources.reduce((sum, source) => sum + source.entries.length, 0)} pages.\nNothing was written. --json prints the plan for --apply.`);
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) main().catch((error) => { console.error(error); process.exit(1); });
