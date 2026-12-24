import { PrismaClient } from "@prisma/client";
import { SourceCleanupService } from "../src/source-cleanup/source-cleanup.service";
import * as posthog from "../src/observability/posthog";

/**
 * Opt-in PostgreSQL test of the source cleanup on the real schema: what a dry
 * run reports without changing anything, what "apply" removes and keeps,
 * reference-aware image deletion, and a second pass doing nothing. Cloudinary
 * is a stub; nothing leaves the machine.
 */
const databaseUrl = process.env.REVISION_TEST_DATABASE_URL;
if (databaseUrl) {
  const url = new URL(databaseUrl);
  if (url.hostname !== "127.0.0.1" || url.port !== "5442" || url.pathname !== "/revision_qa") {
    throw new Error("Source cleanup integration tests require the isolated localhost:5442/revision_qa database");
  }
}
const integration = databaseUrl ? describe : describe.skip;

const OURS = (name: string) => `https://res.cloudinary.com/qa-cloud/image/upload/v1/manifestacije/events/${name}.jpg`;

integration("source cleanup, in PostgreSQL", () => {
  const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl || "postgresql://unused" } } });
  const uploads = {
    canDestroyImages: jest.fn(() => true),
    ownedPublicId: jest.fn((url: string) => (url.startsWith("https://res.cloudinary.com/qa-cloud/") ? url : null)),
    destroyOwnedImage: jest.fn(async (url: string): Promise<"deleted" | "not_ours" | "failed"> => (url.startsWith("https://res.cloudinary.com/qa-cloud/") ? "deleted" : "not_ours")),
  };
  const cleanup = new SourceCleanupService(prisma as never, uploads as never);
  const now = new Date();
  const daysAgo = (n: number) => new Date(now.getTime() - n * 86400000);
  let categoryId: number;
  let previousMode: string | undefined;

  async function intakeSource(opts: { channel?: "organizer" | "admin"; days: number; candidates?: object[]; images?: string[]; kept?: Record<string, string>; pdf?: boolean; runStatus?: string; eventId?: number }) {
    const source = await prisma.eventSource.create({
      data: {
        type: "MANUAL", rawText: "Poslani tekst programa", rawHtml: "<p>stranica</p>",
        parsedJson: {
          intake: { channel: opts.channel ?? "organizer", userId: 1 }, submissionKey: "qa",
          candidates: opts.candidates ?? [{ title: "Neposlani događaj" }],
          sourceImageUrls: opts.images ?? [], keptImages: opts.kept ?? {},
          pendingScreenshots: [{ base64: "QUFB", mediaType: "image/png" }],
        },
        eventId: opts.eventId,
      },
    });
    if (opts.pdf) await prisma.sourceDocument.create({ data: { eventSourceId: source.id, mediaType: "application/pdf", sizeBytes: 3, pageCount: 1, sha256: "x", readMode: "text", bytes: new Uint8Array([1, 2, 3]) } });
    await prisma.aiIntakeRun.create({ data: { eventSourceId: source.id, channel: opts.channel ?? "organizer", inputKind: "text", status: opts.runStatus ?? "succeeded", createdAt: daysAgo(opts.days), finishedAt: daysAgo(opts.days) } });
    await prisma.$executeRaw`UPDATE "EventSource" SET "createdAt" = ${daysAgo(opts.days)}, "updatedAt" = ${daysAgo(opts.days)} WHERE "id" = ${source.id}`;
    return source.id;
  }
  const event = (title: string, status: "PUBLISHED" | "PENDING_REVIEW", imageUrl?: string) =>
    prisma.event.create({ data: { title, slug: `qa-cleanup-${title.toLowerCase().replace(/\s+/g, "-")}-${Date.now()}`, description: "", categoryId, startsAt: new Date(), status, imageUrl } });

  beforeAll(async () => {
    await prisma.$connect();
    previousMode = process.env.SOURCE_CLEANUP_MODE;
    categoryId = (await prisma.category.upsert({ where: { slug: "qa-koncert" }, update: {}, create: { name: "QA koncert", slug: "qa-koncert" } })).id;
    jest.spyOn(posthog, "captureServerEvent").mockImplementation(() => undefined);
  });
  beforeEach(async () => {
    // Disposable database with synthetic fixtures only.
    await prisma.sourceCleanupRun.deleteMany();
    await prisma.aiIntakeRun.deleteMany();
    await prisma.sourceDocument.deleteMany();
    await prisma.eventDuplicateCandidate.deleteMany();
    await prisma.eventSource.deleteMany();
    await prisma.event.deleteMany({ where: { slug: { startsWith: "qa-cleanup-" } } });
    uploads.destroyOwnedImage.mockClear();
    uploads.canDestroyImages.mockReturnValue(true);
  });
  afterAll(async () => {
    if (previousMode === undefined) delete process.env.SOURCE_CLEANUP_MODE; else process.env.SOURCE_CLEANUP_MODE = previousMode;
    await prisma.$disconnect();
  });

  it("refuses to change anything unless the environment enables it, and a dry run only reports", async () => {
    delete process.env.SOURCE_CLEANUP_MODE;
    const id = await intakeSource({ days: 45, pdf: true, images: [OURS("a")] });
    await expect(cleanup.run("apply")).rejects.toThrow(/not enabled/);

    const report = await cleanup.run("dry_run");
    expect(report).toMatchObject({ scanned: 1, eligible: 1, cleaned: 0, byRule: { abandoned: 1, completed: 0 }, sourceIds: [id] });
    expect(report.removed).toMatchObject({ pdfs: 1, inlineImages: 1, texts: 2, candidates: 1, hostedImagesDeleted: 1 });
    expect(uploads.destroyOwnedImage).not.toHaveBeenCalled();
    const after = await prisma.eventSource.findUniqueOrThrow({ where: { id }, include: { document: true } });
    expect(after.rawText).toBe("Poslani tekst programa");
    expect(after.document).not.toBeNull();
    // Recorded: counts and ids, no content.
    const [run] = await prisma.sourceCleanupRun.findMany();
    expect(run).toMatchObject({ mode: "dry_run", eligible: 1, cleaned: 0, sourceIds: [id] });
    expect(JSON.stringify(run)).not.toContain("Poslani tekst");
  });

  it("removes an abandoned submission's content but keeps the row, its run and its metadata; an image used elsewhere stays", async () => {
    process.env.SOURCE_CLEANUP_MODE = "apply";
    const shared = OURS("shared");
    await event("Objavljeni s istim plakatom", "PUBLISHED", shared);
    const id = await intakeSource({ days: 45, pdf: true, images: [OURS("own"), shared, "https://elsewhere.example/p.jpg"], kept: { k: OURS("kept") } });

    const report = await cleanup.run("apply");
    expect(report).toMatchObject({ cleaned: 1, errors: 0 });
    expect(uploads.destroyOwnedImage.mock.calls.map(([url]) => url).sort()).toEqual([OURS("kept"), OURS("own"), "https://elsewhere.example/p.jpg"].sort());
    const after = await prisma.eventSource.findUniqueOrThrow({ where: { id }, include: { document: true, intakeRuns: true } });
    expect(after).toMatchObject({ rawText: null, rawHtml: null, document: null });
    expect(after.intakeRuns).toHaveLength(1);
    const json = after.parsedJson as Record<string, unknown>;
    expect(json).toMatchObject({ intake: { channel: "organizer" }, candidates: [], sourceImageUrls: [shared], cleanup: { rule: "abandoned", candidates: 1 } });
    expect(json).not.toHaveProperty("pendingScreenshots");
    expect(json).not.toHaveProperty("keptImages");

    // Idempotent: a second pass finds nothing to do.
    uploads.destroyOwnedImage.mockClear();
    expect(await cleanup.run("apply")).toMatchObject({ scanned: 0, cleaned: 0 });
    expect(uploads.destroyOwnedImage).not.toHaveBeenCalled();
  });

  it("leaves recent, processing and editor-queue sources, and a finished one whose event waits for review or is under 12 months", async () => {
    process.env.SOURCE_CLEANUP_MODE = "apply";
    await intakeSource({ days: 10 });
    await intakeSource({ days: 45, runStatus: "running" });
    await intakeSource({ days: 45, channel: "admin" });
    const pending = await event("Čeka pregled", "PENDING_REVIEW");
    await intakeSource({ days: 400, candidates: [{ title: "Čeka", _status: "created", _eventId: pending.id }] });
    const young = await event("Mlađi od godine", "PUBLISHED");
    await intakeSource({ days: 200, candidates: [{ title: "Mlađi", _status: "created", _eventId: young.id }] });

    const report = await cleanup.run("apply");
    expect(report.cleaned).toBe(0);
    // The 10-day one is not even scanned: the query starts at 30 days.
    expect(report.skipped).toEqual({ processing: 1, admin_review_pending: 1, linked_event_in_review: 1, not_old_enough: 1 });
  });

  it("after 12 months removes a finished submission's originals, keeping its candidates and the image its event uses", async () => {
    process.env.SOURCE_CLEANUP_MODE = "apply";
    const poster = OURS("poster");
    const published = await event("Objavljen iz izvora", "PUBLISHED", poster);
    const id = await intakeSource({ days: 400, pdf: true, images: [poster, OURS("second")], candidates: [{ title: "Objavljen iz izvora", _status: "created", _eventId: published.id, imageUrl: poster }] });

    expect(await cleanup.run("apply")).toMatchObject({ cleaned: 1, byRule: { completed: 1 } });
    expect(uploads.destroyOwnedImage.mock.calls.map(([url]) => url)).toEqual([OURS("second")]);
    const after = await prisma.eventSource.findUniqueOrThrow({ where: { id }, include: { document: true } });
    expect(after.document).toBeNull();
    expect((after.parsedJson as { candidates: unknown[]; sourceImageUrls: string[] })).toMatchObject({ candidates: [{ _eventId: published.id }], sourceImageUrls: [poster] });
    expect(await prisma.event.findUniqueOrThrow({ where: { id: published.id } })).toMatchObject({ imageUrl: poster, status: "PUBLISHED" });
  });

  it("keeps the reference when the image cannot be deleted, so the next pass tries again", async () => {
    process.env.SOURCE_CLEANUP_MODE = "apply";
    uploads.destroyOwnedImage.mockResolvedValueOnce("failed");
    const id = await intakeSource({ days: 45, images: [OURS("stuck")] });
    expect(await cleanup.run("apply")).toMatchObject({ cleaned: 0, errors: 1 });
    const stuck = await prisma.eventSource.findUniqueOrThrow({ where: { id } });
    expect(stuck).toMatchObject({ rawText: null, parsedJson: { sourceImageUrls: [OURS("stuck")] } });
    // Not finished, so not marked: a marked source is never scanned again and the image would stay for good.
    expect(stuck.parsedJson).not.toHaveProperty("cleanup");

    // The first pass touched the row; once it is old enough again the image goes too.
    await prisma.$executeRaw`UPDATE "EventSource" SET "updatedAt" = ${daysAgo(45)} WHERE "id" = ${id}`;
    uploads.destroyOwnedImage.mockClear();
    expect(await cleanup.run("apply")).toMatchObject({ cleaned: 1, errors: 0 });
    expect(uploads.destroyOwnedImage.mock.calls.map(([url]) => url)).toEqual([OURS("stuck")]);
    expect((await prisma.eventSource.findUniqueOrThrow({ where: { id } })).parsedJson).toMatchObject({ sourceImageUrls: [], cleanup: { rule: "abandoned" } });
  });

  it("a dry run reports an address that is not ours exactly as apply then treats it", async () => {
    const foreign = "https://example.org/plakat.jpg";
    await intakeSource({ days: 45, images: [OURS("mine"), foreign] });
    const preview = await cleanup.preview();
    process.env.SOURCE_CLEANUP_MODE = "apply";
    const applied = await cleanup.run("apply");
    expect(preview.removed).toMatchObject({ hostedImagesDeleted: 1, hostedImagesKept: 0, hostedReferencesDropped: 1 });
    expect(applied.removed).toEqual(preview.removed);
  });

  it("apply is refused while image deletion is not configured, so no reference is dropped without its image", async () => {
    process.env.SOURCE_CLEANUP_MODE = "apply";
    uploads.canDestroyImages.mockReturnValue(false);
    const id = await intakeSource({ days: 45, images: [OURS("unconfigured")] });
    await expect(cleanup.run("apply")).rejects.toThrow(/Cloudinary/);
    expect((await prisma.eventSource.findUniqueOrThrow({ where: { id } })).parsedJson).toMatchObject({ sourceImageUrls: [OURS("unconfigured")] });
  });

  it("concurrent previews share one scan", async () => {
    await intakeSource({ days: 45 });
    const scans = jest.spyOn(prisma, "$queryRaw");
    const [a, b] = await Promise.all([cleanup.preview(), cleanup.preview()]);
    expect(a).toBe(b);
    // A tagged template: the first argument holds the query's text.
    const scanQueries = scans.mock.calls.filter(([sql]) => (sql as unknown as string[]).join("?").includes("'cleanup'")).length;
    scans.mockRestore();
    expect(scanQueries).toBe(1);
  });
});
