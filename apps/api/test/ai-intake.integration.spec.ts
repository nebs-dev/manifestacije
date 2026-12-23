import { PrismaClient } from "@prisma/client";
import { AdminService } from "../src/admin/admin.service";
import { EventsService } from "../src/events/events.service";
import { AiIntakeService } from "../src/ai-intake/ai-intake.service";
import { OrganizerService } from "../src/organizers/organizer.service";
import * as posthog from "../src/observability/posthog";
import { makePdf } from "./fixtures/make-pdf";

/**
 * Opt-in PostgreSQL test of AI-first creation on the real schema: persisting
 * before processing, one source per resend, the daily limit under
 * concurrency, organizer boundaries, idempotent batch submission with a
 * partial failure, and the admin queue staying quiet while an organizer
 * reviews. The model is a stub; nothing leaves the machine.
 */
const databaseUrl = process.env.REVISION_TEST_DATABASE_URL;
if (databaseUrl) {
  const url = new URL(databaseUrl);
  if (url.hostname !== "127.0.0.1" || url.port !== "5442" || url.pathname !== "/revision_qa") {
    throw new Error("AI intake integration tests require the isolated localhost:5442/revision_qa database");
  }
}
const integration = databaseUrl ? describe : describe.skip;

const future = (days: number, hour = 19) => {
  const date = new Date(Date.now() + days * 86400000);
  date.setUTCHours(hour - 1, 0, 0, 0);
  return date.toISOString();
};

integration("AI-first event creation, in PostgreSQL", () => {
  const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl || "postgresql://unused" } } });
  const cache = { revalidate: jest.fn().mockResolvedValue(true) };
  const duplicates = { detectForEvent: jest.fn().mockResolvedValue([]), check: jest.fn().mockResolvedValue({ matches: [], hiddenMatch: false }) };
  const events = new EventsService(prisma as never, duplicates as never, cache as never);
  const parser = {
    parseBatchWithLlm: jest.fn(),
    parseTextWindowsWithLlm: jest.fn(),
    extractJsonLdEvents: jest.fn().mockReturnValue(null),
    crawlListingSubPages: jest.fn().mockResolvedValue({ subTexts: [], totalFound: 0, fetched: 0 }),
    textForFingerprint: (html: string) => html,
  };
  const email = { webUrl: "https://example.test", sendEventSubmitted: jest.fn(), sendEventPublished: jest.fn(), sendAdminNewSubmission: jest.fn(), sendAdminAutoPublished: jest.fn() };
  const contacts = { syncEventSubmitter: jest.fn() };
  const admin = new AdminService(prisma as never, events, parser as never, duplicates as never, cache as never, {} as never, {} as never);
  const organizers = new OrganizerService(prisma as never, events, parser as never, duplicates as never, email as never, contacts as never, cache as never);
  const intake = new AiIntakeService(prisma as never, parser as never, duplicates as never, events, organizers, admin, cache as never);

  let organizerA: { id: number; userId: number };
  let organizerB: { id: number; userId: number };
  let adminId: number;
  let captured: jest.SpyInstance;
  const actorA = () => ({ channel: "organizer" as const, organizerId: organizerA.id, userId: organizerA.userId, email: "a@example.test" });
  const actorB = () => ({ channel: "organizer" as const, organizerId: organizerB.id, userId: organizerB.userId, email: "b@example.test" });

  const candidate = (title: string, overrides: Record<string, unknown> = {}) => ({
    title, description: `${title} opis`, startsAt: future(10), endsAt: "", isAllDay: false, venueName: "Dvorana", address: "Ulica 1",
    city: "QA grad", county: "", region: "", category: "qa-koncert", isFree: null, priceText: "", ticketUrl: "", sourceUrl: "",
    organizerName: "", imageUrl: "", confidence: 0.9, missingFields: [], warnings: [], ...overrides,
  });
  const parsed = (...candidates: object[]) => ({ sourceUrl: "", sourceType: candidates.length > 1 ? "batch" : "single", candidates });
  const eventBody = (title: string, overrides: Record<string, unknown> = {}) => ({ title, description: `${title} opis`, startsAt: future(10), cityName: "QA grad", venueName: "Dvorana", address: "Ulica 1", ...overrides });

  const makeOrganizer = async (name: string, status: "CLAIMED" | "TRUSTED" = "CLAIMED") => {
    const organizer = await prisma.organizer.create({ data: { name, slug: name.toLowerCase().replace(/\s+/g, "-"), status } });
    const user = await prisma.user.create({ data: { email: `${organizer.slug}@example.test`, name, passwordHash: "unused", role: "ORGANIZER", organizerId: organizer.id } });
    return { id: organizer.id, userId: user.id };
  };

  beforeAll(async () => {
    await prisma.$connect();
    // Disposable database with synthetic fixtures only.
    await prisma.aiIntakeRun.deleteMany();
    await prisma.sourceDocument.deleteMany();
    await prisma.eventDuplicateCandidate.deleteMany();
    await prisma.eventSource.deleteMany();
    await prisma.event.deleteMany();
    await prisma.user.deleteMany();
    await prisma.organizer.deleteMany({ where: { slug: { startsWith: "qa-intake" } } });
    const regionId = (await prisma.region.upsert({ where: { slug: "qa-regija" }, update: {}, create: { name: "QA regija", slug: "qa-regija" } })).id;
    const countyId = (await prisma.county.upsert({ where: { slug: "qa-zupanija" }, update: {}, create: { name: "QA županija", slug: "qa-zupanija", regionId } })).id;
    await prisma.city.upsert({ where: { slug: "qa-grad" }, update: {}, create: { name: "QA grad", slug: "qa-grad", countyId, lat: 45, lng: 16 } });
    await prisma.category.upsert({ where: { slug: "qa-koncert" }, update: {}, create: { name: "QA koncert", slug: "qa-koncert" } });
    organizerA = await makeOrganizer("QA intake A");
    organizerB = await makeOrganizer("QA intake B");
    adminId = (await prisma.user.create({ data: { email: "intake-admin@example.test", name: "QA admin", passwordHash: "unused", role: "ADMIN" } })).id;
  });
  beforeEach(async () => {
    jest.clearAllMocks();
    parser.extractJsonLdEvents.mockReturnValue(null);
    captured = jest.spyOn(posthog, "captureServerEvent").mockImplementation(() => undefined);
    await prisma.aiIntakeRun.deleteMany();
  });
  afterEach(() => { captured.mockRestore(); delete process.env.ORGANIZER_AI_DAILY_LIMIT; });
  afterAll(async () => { await prisma.$disconnect(); });

  it("stores the submission before the model runs, and keeps it with a reason when the model fails", async () => {
    let storedBeforeModel = false;
    parser.parseBatchWithLlm.mockImplementation(async () => {
      storedBeforeModel = (await prisma.eventSource.count({ where: { organizerId: organizerA.id, rawText: "Koncert u subotu" } })) === 1;
      throw Object.assign(new Error("provider down"), { getStatus: () => 503 });
    });
    const started = await intake.start(actorA(), { text: "Koncert u subotu" });
    // The answer does not wait for the model (a stub this fast may already have failed).
    expect(["processing", "failed"]).toContain(started.state);
    await intake.settled(started.id);
    expect(storedBeforeModel).toBe(true);
    const view = await intake.read(actorA(), started.id);
    expect(view.state).toBe("failed");
    expect(view.text).toBe("Koncert u subotu");
    expect(view.error).toMatch(/nije dostupna/);
    const run = await prisma.aiIntakeRun.findFirstOrThrow({ where: { eventSourceId: started.id } });
    expect(run).toMatchObject({ status: "failed", errorCode: "unavailable" });
    // The provider's own message is never stored.
    expect(JSON.stringify(await prisma.eventSource.findUniqueOrThrow({ where: { id: started.id } }))).not.toMatch(/provider down/);
  });

  it("lists a submission still being read, and keeps it apart from the requests the admin reviews", async () => {
    let finish!: (value: unknown) => void;
    parser.parseBatchWithLlm.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const started = await intake.start(actorA(), { text: "QA u obradi" });
    const listed = await intake.listOpen(actorA());
    expect(listed.find((row) => row.id === started.id)).toMatchObject({ processing: true, failed: false });
    expect((await organizers.listSources(organizerA.id)).map((s) => s.id)).not.toContain(started.id);
    expect((await intake.listOpen(actorB())).map((row) => row.id)).not.toContain(started.id);
    finish(parsed(candidate("QA iz obrade")));
    await intake.settled(started.id);
    expect((await intake.listOpen(actorA())).find((row) => row.id === started.id)).toMatchObject({ processing: false, open: 1, title: "QA iz obrade" });
  });

  it("resolves a resend of the same content to the same source, with one model call", async () => {
    parser.parseBatchWithLlm.mockResolvedValue(parsed(candidate("QA ponovljeni")));
    const first = await intake.start(actorA(), { text: "Isti tekst za ponovno slanje" });
    const second = await intake.start(actorA(), { text: "Isti tekst za ponovno slanje" });
    await intake.settled(first.id);
    expect(second.id).toBe(first.id);
    expect(second.alreadySubmitted).toBe(true);
    expect(parser.parseBatchWithLlm).toHaveBeenCalledTimes(1);
    expect(await prisma.aiIntakeRun.count({ where: { eventSourceId: first.id } })).toBe(1);
  });

  it("enforces the daily limit per organizer, also for concurrent submissions, and counts nothing for another organizer", async () => {
    process.env.ORGANIZER_AI_DAILY_LIMIT = "3";
    parser.parseBatchWithLlm.mockResolvedValue(parsed(candidate("QA limit")));
    const results = await Promise.allSettled([1, 2, 3, 4, 5].map((n) => intake.start(actorA(), { text: `Limit tekst ${n}` })));
    const accepted = results.filter((r) => r.status === "fulfilled") as PromiseFulfilledResult<{ id: number }>[];
    const refused = results.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
    expect(accepted).toHaveLength(3);
    expect(refused).toHaveLength(2);
    expect(refused[0].reason.getStatus()).toBe(429);
    expect(refused[0].reason.message).toMatch(/svih 3 AI obrada/);
    await Promise.all(accepted.map((r) => intake.settled(r.value.id)));
    expect(await prisma.aiIntakeRun.count({ where: { organizerId: organizerA.id } })).toBe(3);
    // A refused submission stores nothing and calls no model.
    expect(parser.parseBatchWithLlm).toHaveBeenCalledTimes(3);
    expect((await intake.quota(actorA()))).toEqual({ limit: 3, used: 3, remaining: 0 });
    // Organizer B has their own allowance.
    await expect(intake.start(actorB(), { text: "Drugi organizator" })).resolves.toMatchObject({ state: "processing" });
    expect(captured).toHaveBeenCalledWith("ai_intake_limit_reached", expect.objectContaining({ limit: 3 }), expect.anything());
  });

  it("never shows one organizer's submission to another", async () => {
    parser.parseBatchWithLlm.mockResolvedValue(parsed(candidate("QA tuđi")));
    const own = await intake.start(actorA(), { text: "Privatni program A" });
    await intake.settled(own.id);
    await expect(intake.read(actorB(), own.id)).rejects.toThrow("nije pronađen");
    await expect(intake.submitOrganizer(actorB(), own.id, [{ candidateIndex: 0, event: eventBody("Otmica") as never }])).rejects.toThrow("nije pronađen");
    await expect(intake.retry(actorB(), own.id)).rejects.toThrow("nije pronađen");
    await expect(intake.documentFile(actorB(), own.id)).rejects.toThrow("nije pronađen");
    expect(await prisma.event.count({ where: { title: "Otmica" } })).toBe(0);
  });

  it("submits a batch one event at a time: a refused one fails alone, a resend reports the rest as already created", async () => {
    parser.parseBatchWithLlm.mockResolvedValue(parsed(candidate("QA prvi"), candidate("QA drugi"), candidate("QA treći")));
    const started = await intake.start(actorA(), { text: "Program s tri događaja" });
    await intake.settled(started.id);
    const ready = await intake.read(actorA(), started.id);
    expect(ready.state).toBe("ready");
    expect(ready.candidates).toHaveLength(3);

    const items = [
      { candidateIndex: 0, event: eventBody("QA prvi") },
      { candidateIndex: 1, event: eventBody("", { title: "   " }) },
      { candidateIndex: 2, event: eventBody("QA treći ispravljen") },
    ];
    const first = await intake.submitOrganizer(actorA(), started.id, items as never);
    expect(first.summary).toEqual({ requested: 3, created: 2, already: 0, failed: 1 });
    expect(first.results[1]).toMatchObject({ status: "failed", error: "Unesite naziv događaja." });
    const created = await prisma.event.findMany({ where: { organizerId: organizerA.id, title: { startsWith: "QA " } }, orderBy: { id: "asc" } });
    expect(created.map((e) => [e.title, e.status, e.sourceType, e.createdByUserId])).toEqual([
      ["QA prvi", "PENDING_REVIEW", "ORGANIZER_FORM", organizerA.userId],
      ["QA treći ispravljen", "PENDING_REVIEW", "ORGANIZER_FORM", organizerA.userId],
    ]);

    // Fix the refused one and send everything again: nothing is created twice.
    items[1] = { candidateIndex: 1, event: eventBody("QA drugi") };
    const second = await intake.submitOrganizer(actorA(), started.id, items as never);
    expect(second.summary).toEqual({ requested: 3, created: 1, already: 2, failed: 0 });
    expect(await prisma.event.count({ where: { organizerId: organizerA.id, title: { startsWith: "QA " } } })).toBe(3);

    // Every candidate is linked to its event, and the corrected one says what changed.
    const stored = (await prisma.eventSource.findUniqueOrThrow({ where: { id: started.id } }));
    const candidates = (stored.parsedJson as { candidates: { _status: string; _eventId: number; _corrected?: string[] }[] }).candidates;
    expect(candidates.map((c) => c._status)).toEqual(["created", "created", "created"]);
    expect(candidates[2]._corrected).toContain("title");
    expect(stored.status).toBe("LINKED");
    // One summary e-mail per batch, not one per event.
    expect(email.sendAdminNewSubmission).toHaveBeenCalledTimes(2);
    expect(captured).toHaveBeenCalledWith("ai_intake_submitted", expect.objectContaining({ created: 2, failed: 1, corrected_fields: expect.any(Number) }), expect.anything());
    // Each created event counts once in the organizer funnel, as a hand-filled one does; a resend adds none.
    const funnel = captured.mock.calls.filter(([name]) => name === "event_submitted").map(([, props]) => (props as { result_id: number }).result_id);
    expect(funnel.sort()).toEqual(candidates.map((c) => c._eventId).sort());
  });

  it("publishes at once for a trusted organizer, as a hand-filled form does", async () => {
    const trusted = await makeOrganizer("QA intake pouzdani", "TRUSTED");
    const actor = { channel: "organizer" as const, organizerId: trusted.id, userId: trusted.userId };
    parser.parseBatchWithLlm.mockResolvedValue(parsed(candidate("QA pouzdani događaj")));
    const started = await intake.start(actor, { text: "Pouzdani program" });
    await intake.settled(started.id);
    const out = await intake.submitOrganizer(actor, started.id, [{ candidateIndex: 0, event: eventBody("QA pouzdani događaj") as never }]);
    expect(out.results[0]).toMatchObject({ status: "created", eventStatus: "PUBLISHED" });
    expect(cache.revalidate).toHaveBeenCalledWith("events");
  });

  it("keeps an organizer's submission out of the admin queue until its events are submitted", async () => {
    parser.parseBatchWithLlm.mockResolvedValue(parsed(candidate("QA tiho")));
    const started = await intake.start(actorA(), { text: "Tihi program" });
    await intake.settled(started.id);
    const notices = await prisma.$queryRaw<{ key: string }[]>`SELECT "key" FROM "ActiveAdminNotification" WHERE "kind" = 'source' AND "entityId" = ${started.id}`;
    expect(notices).toEqual([]);
    const page = await admin.eventSources({ actionable: true } as never, adminId);
    expect((page as { items: { id: number }[] }).items.map((row) => row.id)).not.toContain(started.id);
  });

  it("retries a failed run under the same limit, and refuses a retry of a finished one", async () => {
    parser.parseBatchWithLlm.mockRejectedValueOnce(Object.assign(new Error("x"), { getStatus: () => 502 }));
    const started = await intake.start(actorA(), { text: "Program za ponovni pokušaj" });
    await intake.settled(started.id);
    parser.parseBatchWithLlm.mockResolvedValue(parsed(candidate("QA drugi pokušaj")));
    const retried = await intake.retry(actorA(), started.id);
    expect(retried.state).toBe("processing");
    await intake.settled(started.id);
    expect((await intake.read(actorA(), started.id)).candidates[0].title).toBe("QA drugi pokušaj");
    await expect(intake.retry(actorA(), started.id)).rejects.toThrow("već obrađen");
    expect(await prisma.aiIntakeRun.count({ where: { eventSourceId: started.id } })).toBe(2);
  });

  it("stores a PDF with the source and reads its text in windows, never cut", async () => {
    parser.parseTextWindowsWithLlm.mockResolvedValue(parsed(candidate("QA iz PDF-a"), candidate("QA iz PDF-a 2")));
    const lines = Array.from({ length: 30 }, (_, i) => `Koncert broj ${i + 1}, subota 20. prosinca 2099. u 19:30, Dvorana QA grad, ulaz slobodan`);
    const pdf = makePdf([lines.slice(0, 15), lines.slice(15)]);
    const started = await intake.start(actorA(), { text: "" }, { buffer: pdf, mimetype: "application/pdf", size: pdf.length });
    await intake.settled(started.id);
    const view = await intake.read(actorA(), started.id);
    expect(view.document).toMatchObject({ pageCount: 2, readMode: "text" });
    expect(view.candidates).toHaveLength(2);
    const windows = parser.parseTextWindowsWithLlm.mock.calls[0][0].windows as string[];
    expect(windows.join("\n")).toContain("Koncert broj 30");
    const file = await intake.documentFile(actorA(), started.id);
    expect(file.bytes.equals(pdf)).toBe(true);
  });

  it("discards the result of a run declared stale and retried, so it never overwrites linked events", async () => {
    let finishFirst!: (value: unknown) => void;
    parser.parseBatchWithLlm.mockImplementationOnce(() => new Promise((resolve) => { finishFirst = resolve; }));
    const started = await intake.start(actorA(), { text: "QA spori program" });
    // The run looks dead (a restart, or a provider that hangs past the cut-off).
    await prisma.aiIntakeRun.updateMany({ where: { eventSourceId: started.id }, data: { createdAt: new Date(Date.now() - 31 * 60 * 1000) } });
    expect((await intake.read(actorA(), started.id)).state).toBe("failed");
    parser.parseBatchWithLlm.mockResolvedValueOnce(parsed(candidate("QA novi pokušaj")));
    await intake.retry(actorA(), started.id);
    await intake.settled(started.id);
    const ready = await intake.read(actorA(), started.id);
    expect(ready.candidates.map((c) => c.title)).toEqual(["QA novi pokušaj"]);
    await intake.submitOrganizer(actorA(), started.id, [{ candidateIndex: 0, event: eventBody("QA novi pokušaj") }] as never);

    // The first run answers at last: its candidates are dropped, the link stays.
    finishFirst(parsed(candidate("QA stari odgovor"), candidate("QA stari odgovor 2")));
    const discarded = () => captured.mock.calls.some(([name, props]) => name === "ai_intake_processed" && (props as { outcome?: string }).outcome === "discarded_late");
    for (let i = 0; i < 100 && !discarded(); i++) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(discarded()).toBe(true);
    const after = await intake.read(actorA(), started.id);
    expect(after.candidates.map((c) => [c.title, c.status])).toEqual([["QA novi pokušaj", "created"]]);
    const runs = await prisma.aiIntakeRun.findMany({ where: { eventSourceId: started.id }, orderBy: { id: "asc" } });
    expect(runs.map((r) => [r.status, r.errorCode])).toEqual([["failed", "interrupted"], ["succeeded", null]]);
  });

  it("refuses text beyond what is read beside a PDF or image, and reads a PDF sent with images as the document itself", async () => {
    const pdf = makePdf([Array.from({ length: 12 }, (_, i) => `Predstava ${i + 1}, subota 20. prosinca 2099. u 19:30, Dvorana QA grad, ulaz slobodan`)]);
    const file = { buffer: pdf, mimetype: "application/pdf", size: pdf.length };
    await expect(intake.start(actorA(), { text: "x".repeat(8001) }, file)).rejects.toThrow("najviše 8.000 znakova");
    const image = { base64: Buffer.from("qa-image").toString("base64"), mediaType: "image/png" };
    parser.parseBatchWithLlm.mockResolvedValue(parsed(candidate("QA PDF uz sliku")));
    const started = await intake.start(actorA(), { screenshots: [image] } as never, file);
    await intake.settled(started.id);
    expect(parser.parseTextWindowsWithLlm).not.toHaveBeenCalled();
    const call = parser.parseBatchWithLlm.mock.calls.at(-1)![0];
    expect(call.screenshots).toHaveLength(1);
    expect(call.documents).toHaveLength(1);
  });

  it("does not bulk-create a candidate whose date the source does not confirm", async () => {
    parser.parseBatchWithLlm.mockResolvedValue(parsed(candidate("QA urednik siguran"), candidate("QA urednik nesiguran", { warnings: ["Godina nije navedena u izvoru; pretpostavljena je sljedeća."] })));
    const started = await intake.start({ channel: "admin", userId: adminId }, { text: "Admin program s nesigurnim datumom" });
    await intake.settled(started.id);
    const out = await intake.submitAdmin(adminId, started.id, { items: [{ candidateIndex: 0 }, { candidateIndex: 1 }], publish: false });
    expect(out.results.map((r) => r.status)).toEqual(["created", "failed"]);
    expect(out.results[1].error).toMatch(/Datum nije potvrđen/);
  });

  it("lets an admin create a batch for an organizer, as drafts or published, with a resend reported as already created", async () => {
    parser.parseBatchWithLlm.mockResolvedValue(parsed(candidate("QA admin jedan"), candidate("QA admin dva")));
    const started = await intake.start({ channel: "admin", userId: adminId }, { text: "Admin program" });
    await intake.settled(started.id);
    const out = await intake.submitAdmin(adminId, started.id, { items: [{ candidateIndex: 0 }, { candidateIndex: 1 }], publish: false, organizerId: organizerB.id });
    expect(out.summary).toEqual({ requested: 2, created: 2, already: 0, failed: 0 });
    const made = await prisma.event.findMany({ where: { title: { startsWith: "QA admin" } } });
    expect(made.every((e) => e.organizerId === organizerB.id && e.status === "PENDING_REVIEW")).toBe(true);
    const again = await intake.submitAdmin(adminId, started.id, { items: [{ candidateIndex: 0 }], publish: true });
    expect(again.results[0]).toMatchObject({ status: "already", eventId: made.find((e) => e.title === "QA admin jedan")!.id });
  });
});
