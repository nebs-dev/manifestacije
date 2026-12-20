import { PrismaClient } from "@prisma/client";
import { prismaContentLedger } from "../src/observability/langfuse-content-retention";
import type { PrismaService } from "../src/prisma/prisma.service";

/**
 * The ledger of Langfuse content traces against real PostgreSQL: the purge
 * decides what to delete from these rows, so their times and the due query
 * have to hold in the database, not only in the in-memory stand-in.
 * Opt-in like the other PostgreSQL suites. Never falls back to DATABASE_URL.
 */
const databaseUrl = process.env.REVISION_TEST_DATABASE_URL;
if (databaseUrl) {
  const url = new URL(databaseUrl);
  if (url.hostname !== "127.0.0.1" || url.port !== "5442" || url.pathname !== "/revision_qa") {
    throw new Error("Ledger integration tests require the isolated localhost:5442/revision_qa database");
  }
}
const integration = databaseUrl ? describe : describe.skip;

integration("Langfuse content trace ledger, in PostgreSQL", () => {
  const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl || "postgresql://unused" } } });
  const ledger = prismaContentLedger(prisma as unknown as PrismaService);
  const ids = ["ledger-qa-old", "ledger-qa-older", "ledger-qa-new"];
  const clean = () => prisma.langfuseContentTrace.deleteMany({ where: { traceId: { in: ids } } });

  beforeEach(clean);
  afterAll(async () => { await clean(); await prisma.$disconnect(); });

  it("records traces, lists those due oldest first, marks deletion sent and forgets confirmed ones", async () => {
    await ledger.record("ledger-qa-old", new Date("2026-12-10T10:00:00.000Z"));
    await ledger.record("ledger-qa-older", new Date("2026-12-09T10:00:00.000Z"));
    await ledger.record("ledger-qa-new", new Date("2026-12-19T10:00:00.000Z"));

    const due = (await ledger.due(new Date("2026-12-13T12:00:00.000Z"), 100)).filter((row) => ids.includes(row.traceId));
    expect(due.map((row) => row.traceId)).toEqual(["ledger-qa-older", "ledger-qa-old"]);
    expect(due.every((row) => row.deleteSentAt === null)).toBe(true);

    const sentAt = new Date("2026-12-20T12:00:00.000Z");
    await ledger.markSent(["ledger-qa-older"], sentAt);
    await ledger.forget(["ledger-qa-old"]);
    const rows = await prisma.langfuseContentTrace.findMany({ where: { traceId: { in: ids } }, orderBy: { traceId: "asc" } });
    expect(rows.map((row) => [row.traceId, row.deleteSentAt?.toISOString() ?? null])).toEqual([
      ["ledger-qa-new", null],
      ["ledger-qa-older", sentAt.toISOString()],
    ]);
  });

  it("refuses the same trace twice, so a recording failure is visible rather than silent", async () => {
    await ledger.record("ledger-qa-new", new Date());
    await expect(ledger.record("ledger-qa-new", new Date())).rejects.toThrow();
  });
});
