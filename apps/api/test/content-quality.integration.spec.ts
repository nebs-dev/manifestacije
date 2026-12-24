import { PrismaClient } from "@prisma/client";
import { ContentQualityService } from "../src/content-quality/content-quality.service";
import { DuplicatesService } from "../src/duplicates/duplicates.service";

// Opt-in PostgreSQL tests. Never fall back to the application's DATABASE_URL.
const databaseUrl = process.env.REVISION_TEST_DATABASE_URL;
if (databaseUrl) {
  const url = new URL(databaseUrl);
  if (url.hostname !== "127.0.0.1" || url.port !== "5442" || url.pathname !== "/revision_qa") {
    throw new Error("Content-quality tests require the isolated localhost:5442/revision_qa database");
  }
}
const integration = databaseUrl ? describe : describe.skip;

/** A promise the test releases by hand, to hold one request mid-way while another runs. */
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => { open = resolve; });
  return { opened, open };
}

integration("duplicate decisions from the content-quality screen, in PostgreSQL", () => {
  const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl || "postgresql://unused" } } });
  let hold: ReturnType<typeof gate> | null = null;
  let entered: ReturnType<typeof gate>;
  // The editor's status change, held open on demand so a second request can arrive meanwhile.
  const admin = {
    setEventStatus: async (id: number, status: "ARCHIVED") => {
      entered.open();
      if (hold) await hold.opened;
      return prisma.event.update({ where: { id }, data: { status } });
    },
  };
  const service = new ContentQualityService(prisma as never, admin as never);
  // The duplicate queue (/admin/duplicates) decides the same pairs by row id.
  const queue = new DuplicatesService(prisma as never);
  let a: number, b: number, c: number;

  beforeAll(() => prisma.$connect());
  afterAll(() => prisma.$disconnect());

  beforeEach(async () => {
    hold = null;
    entered = gate();
    await prisma.eventDuplicateCandidate.deleteMany();
    await prisma.event.deleteMany({ where: { slug: { startsWith: "qa-cq-" } } });
    const categoryId = (await prisma.category.upsert({ where: { slug: "koncerti" }, update: {}, create: { name: "Koncerti", slug: "koncerti" } })).id;
    const make = (n: string) => prisma.event.create({ data: { title: `QA kvaliteta ${n}`, slug: `qa-cq-${n}`, description: "QA", categoryId, startsAt: new Date("2099-06-01T18:00:00Z"), status: "PUBLISHED" } });
    [a, b, c] = (await Promise.all([make("a"), make("b"), make("c")])).map((event) => event.id);
  });

  const statusOf = async (id: number) => (await prisma.event.findUniqueOrThrow({ where: { id } })).status;
  const pairStatus = async (x: number, y: number) =>
    (await prisma.eventDuplicateCandidate.findUnique({ where: { eventAId_eventBId: { eventAId: Math.min(x, y), eventBId: Math.max(x, y) } } }))?.status;

  it("a 'not duplicates' decision taken while an archive is under way is never overwritten by it", async () => {
    hold = gate();
    const archiving = service.archiveDuplicate({ keepId: a, archiveId: b }, 1);
    await entered.opened;
    const dismissing = service.dismissPair(a, b);
    // Give the dismissal every chance to finish first if nothing holds it back.
    await Promise.race([dismissing, new Promise((resolve) => setTimeout(resolve, 300))]);
    hold.open();
    const [, dismissed] = await Promise.all([archiving, dismissing]);
    // Whichever decision stands, the pair and the event agree with it.
    expect(dismissed.status).toBe(await pairStatus(a, b));
    expect(await statusOf(b)).toBe(dismissed.status === "MERGED" ? "ARCHIVED" : "PUBLISHED");
  });

  it("refuses to archive the event a stale screen would keep, when that event was archived as the surplus", async () => {
    await service.archiveDuplicate({ keepId: a, archiveId: b }, 1);
    await expect(service.archiveDuplicate({ keepId: b, archiveId: a }, 1)).rejects.toThrow("arhiviran");
    expect([await statusOf(a), await statusOf(b)]).toEqual(["PUBLISHED", "ARCHIVED"]);
  });

  it("two screens choosing opposite survivors at the same time leave one event public", async () => {
    hold = gate();
    const first = service.archiveDuplicate({ keepId: a, archiveId: b }, 1);
    await entered.opened;
    const second = service.archiveDuplicate({ keepId: b, archiveId: a }, 1);
    await Promise.race([second.catch(() => undefined), new Promise((resolve) => setTimeout(resolve, 300))]);
    hold.open();
    const outcomes = await Promise.allSettled([first, second]);
    expect(outcomes.map((o) => o.status)).toEqual(["fulfilled", "rejected"]);
    expect([await statusOf(a), await statusOf(b)]).toEqual(["PUBLISHED", "ARCHIVED"]);
  });

  it("refuses an archive through another pair whose kept event is already archived", async () => {
    await service.archiveDuplicate({ keepId: a, archiveId: b }, 1);
    await expect(service.archiveDuplicate({ keepId: b, archiveId: c }, 1)).rejects.toThrow("arhiviran");
    expect(await statusOf(c)).toBe("PUBLISHED");
  });

  it("still archives again after the surplus event was restored in the editor", async () => {
    await service.archiveDuplicate({ keepId: a, archiveId: b }, 1);
    await prisma.event.update({ where: { id: b }, data: { status: "PUBLISHED" } });
    await expect(service.archiveDuplicate({ keepId: a, archiveId: b }, 1)).resolves.toMatchObject({ status: "MERGED", archivedId: b });
    expect(await statusOf(b)).toBe("ARCHIVED");
  });

  it("the matcher still refreshes the reason of a pair nobody has decided", async () => {
    const pairKey = { eventAId: Math.min(a, b), eventBId: Math.max(a, b) };
    await prisma.event.updateMany({ where: { id: { in: [a, b] } }, data: { title: "QA kvaliteta isti naslov" } });
    await prisma.eventDuplicateCandidate.create({ data: { ...pairKey, score: 0.1, reason: "Staro" } });
    await queue.detectForEvent(a);
    expect(await prisma.eventDuplicateCandidate.findUniqueOrThrow({ where: { eventAId_eventBId: pairKey } })).toMatchObject({ status: "OPEN", reason: expect.stringContaining("Podudaranje naslova") });
    // Rescoring never reopens a pair judged different, and a new pair starts open.
    await prisma.eventDuplicateCandidate.update({ where: { eventAId_eventBId: pairKey }, data: { status: "DISMISSED", score: 0.1 } });
    await prisma.event.update({ where: { id: c }, data: { title: "QA kvaliteta isti naslov" } });
    await queue.detectForEvent(a);
    const dismissed = await prisma.eventDuplicateCandidate.findUniqueOrThrow({ where: { eventAId_eventBId: pairKey } });
    expect(dismissed.status).toBe("DISMISSED");
    expect(dismissed.score).toBeGreaterThan(0.5);
    expect(await pairStatus(a, c)).toBe("OPEN");
    expect(Math.abs(Date.now() - dismissed.updatedAt.getTime())).toBeLessThan(60_000);
  });

  it("records which event was archived and which kept, also for a pair the matcher already proposed and after the survivor changed", async () => {
    const pairKey = { eventAId: Math.min(a, b), eventBId: Math.max(a, b) };
    await prisma.event.updateMany({ where: { id: { in: [a, b] } }, data: { title: "QA kvaliteta isti naslov", publishedAt: new Date() } });
    await prisma.eventDuplicateCandidate.create({ data: { ...pairKey, score: 0.9, reason: "Sličan naslov" } });
    const reason = async () => (await prisma.eventDuplicateCandidate.findUniqueOrThrow({ where: { eventAId_eventBId: pairKey } })).reason;
    await service.archiveDuplicate({ keepId: a, archiveId: b }, 1);
    expect(await reason()).toContain(`arhiviran #${b}, zadržan #${a}`);
    // An edit of the kept event runs the matcher again; it does not rewrite a decided pair.
    await queue.detectForEvent(a);
    expect(await reason()).toContain(`arhiviran #${b}, zadržan #${a}`);
    // Restored in the editor, then the other one is chosen as the surplus.
    await prisma.event.update({ where: { id: b }, data: { status: "PUBLISHED" } });
    await service.archiveDuplicate({ keepId: b, archiveId: a }, 1);
    expect(await reason()).toContain(`arhiviran #${a}, zadržan #${b}`);
  });

  it("a queue merge archives nothing, so the refusal of a later dismissal does not claim it did", async () => {
    const row = await prisma.eventDuplicateCandidate.create({ data: { eventAId: Math.min(a, b), eventBId: Math.max(a, b), score: 0.9, reason: "QA" } });
    await queue.merge(row.id);
    const message = await queue.dismiss(row.id).then(() => "", (error: Error) => error.message);
    expect(message).toMatch(/već/);
    expect(message).not.toMatch(/arhiviran/);
    expect([await statusOf(a), await statusOf(b)]).toEqual(["PUBLISHED", "PUBLISHED"]);
  });

  it("a decision from the duplicate queue waits for an archive under way and never overwrites it", async () => {
    const row = await prisma.eventDuplicateCandidate.create({ data: { eventAId: Math.min(a, b), eventBId: Math.max(a, b), score: 0.9, reason: "QA" } });
    hold = gate();
    const archiving = service.archiveDuplicate({ keepId: a, archiveId: b }, 1);
    await entered.opened;
    let settled = false;
    const dismissing = queue.dismiss(row.id).then(() => "dismissed", (error: Error) => error.message).finally(() => { settled = true; });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(settled).toBe(false);
    hold.open();
    await archiving;
    expect(await dismissing).toMatch(/već/);
    expect(await pairStatus(a, b)).toBe("MERGED");
    expect(await statusOf(b)).toBe("ARCHIVED");
  });

  it("the duplicate queue does not overrule a pair already judged on the content-quality screen", async () => {
    await service.dismissPair(a, c);
    const row = await prisma.eventDuplicateCandidate.findUniqueOrThrow({ where: { eventAId_eventBId: { eventAId: Math.min(a, c), eventBId: Math.max(a, c) } } });
    await expect(queue.merge(row.id)).rejects.toThrow(/već/);
    expect(await pairStatus(a, c)).toBe("DISMISSED");
    // Repeating the same decision is harmless.
    await expect(queue.dismiss(row.id)).resolves.toMatchObject({ status: "DISMISSED" });
  });
});
