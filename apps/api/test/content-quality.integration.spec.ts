import { PrismaClient } from "@prisma/client";
import { ContentQualityService } from "../src/content-quality/content-quality.service";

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
});
