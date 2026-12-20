import { PrismaClient } from "@prisma/client";
import { AdminService } from "../src/admin/admin.service";
import { EventsService } from "../src/events/events.service";
import * as feedbackModule from "../src/observability/extraction-feedback";

/**
 * Opt-in PostgreSQL test: the editor-feedback record is written in the same
 * transaction as the decision, on the real schema, and tied to the event it
 * produced. Langfuse is off (no keys); only the hand-off after commit is
 * observed. Never falls back to the application's DATABASE_URL.
 */
const databaseUrl = process.env.REVISION_TEST_DATABASE_URL;
if (databaseUrl) {
  const url = new URL(databaseUrl);
  if (url.hostname !== "127.0.0.1" || url.port !== "5442" || url.pathname !== "/revision_qa") {
    throw new Error("Feedback integration tests require the isolated localhost:5442/revision_qa database");
  }
}
const integration = databaseUrl ? describe : describe.skip;

integration("editor feedback on parsed candidates, in PostgreSQL", () => {
  const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl || "postgresql://unused" } } });
  const cache = { revalidate: jest.fn().mockResolvedValue(true) };
  const duplicates = { detectForEvent: jest.fn().mockResolvedValue(undefined) };
  const events = new EventsService(prisma as never, duplicates as never, cache as never);
  const parser = { parseBatchWithLlm: jest.fn(), extractJsonLdEvents: jest.fn(), textForFingerprint: (html: string) => html };
  const admin = new AdminService(prisma as never, events, parser as never, duplicates as never, cache as never, {} as never, {} as never);
  let adminId: number;
  let send: jest.SpyInstance;
  let reopened: jest.SpyInstance;

  const traced = (n: number) => ({ traceId: String(n).repeat(32).slice(0, 32), observationId: "f".repeat(16), model: "claude-haiku-4-5" });
  const candidate = (overrides: Record<string, unknown> = {}) => ({
    title: "Božićni koncert", description: "Opis", startsAt: "2099-12-20T18:00:00.000Z", endsAt: "", isAllDay: false,
    venueName: "Kino Urania", address: "", city: "QA grad", category: "qa-koncert", isFree: null, priceText: "",
    confidence: 0.9, missingFields: [], warnings: [], _status: "pending", ...overrides,
  });
  const source = (data: { type?: "EMAIL" | "SCRAPE_DISCOVERY"; rawText?: string; candidates: object[]; evidence?: object }) =>
    prisma.eventSource.create({
      data: {
        type: data.type ?? "EMAIL", status: "PARSED", rawText: data.rawText,
        parsedJson: { sourceUrl: "", sourceType: data.candidates.length > 1 ? "batch" : "single", candidates: data.candidates, ...data.evidence } as object,
      },
    });
  const stored = async (id: number) =>
    ((await prisma.eventSource.findUniqueOrThrow({ where: { id } })).parsedJson as { candidates: Record<string, unknown>[] }).candidates;

  beforeAll(async () => {
    await prisma.$connect();
    // Disposable database with synthetic fixtures only.
    await prisma.eventDuplicateCandidate.deleteMany();
    await prisma.eventSource.deleteMany();
    await prisma.event.deleteMany();
    await prisma.user.deleteMany();
    adminId = (await prisma.user.create({ data: { email: "feedback-admin@example.test", name: "QA urednica", passwordHash: "unused", role: "ADMIN" } })).id;
    const regionId = (await prisma.region.upsert({ where: { slug: "qa-regija" }, update: {}, create: { name: "QA regija", slug: "qa-regija" } })).id;
    const countyId = (await prisma.county.upsert({ where: { slug: "qa-zupanija" }, update: {}, create: { name: "QA županija", slug: "qa-zupanija", regionId } })).id;
    await prisma.city.upsert({ where: { slug: "qa-grad" }, update: {}, create: { name: "QA grad", slug: "qa-grad", countyId, lat: 45, lng: 16 } });
    await prisma.category.upsert({ where: { slug: "qa-koncert" }, update: {}, create: { name: "QA koncert", slug: "qa-koncert" } });
  });
  beforeEach(() => {
    send = jest.spyOn(feedbackModule, "sendExtractionFeedback").mockImplementation(() => undefined);
    reopened = jest.spyOn(feedbackModule, "sendDecisionReopened").mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());
  afterAll(async () => { await prisma.$disconnect(); });

  it("stores the comparison with the imported candidate and links it to the new event (pasted text)", async () => {
    const row = await source({
      rawText: "Božićni koncert 20. prosinca 2099. u 19:00, Kino Urania, QA grad. Rezervni termin 27. prosinca 2099. u 19:00.",
      candidates: [candidate({ _ai: traced(1) })],
    });
    // The editor moves the concert to the other date the source names.
    const { event } = await admin.createEventFromSource(row.id, 0, { startsAt: "2099-12-27T18:00:00.000Z" }, false, adminId);

    const [saved] = await stored(row.id);
    expect(saved).toMatchObject({ _status: "created", _eventId: event.id, _ai: traced(1) });
    const feedback = saved._feedback as feedbackModule.ExtractionFeedback;
    expect(feedback.decision).toBe("approved_with_edits");
    // Both dates are in the source: an editor's choice, not a confirmed AI error.
    expect(feedback.fields.date).toMatchObject({ verdict: "uncertain", ai: "2099-12-20", final: "2099-12-27" });
    expect(feedback.confirmedErrors).toEqual([]);
    expect((await prisma.eventSource.findUniqueOrThrow({ where: { id: row.id } })).status).toBe("LINKED");

    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toMatchObject({ ai: traced(1), ids: { eventSourceId: row.id, candidateIndex: 0, eventId: event.id } });
    // The source text is compared here, in the API, and never handed to
    // Langfuse: a dataset item would outlive the captured-text deletion.
    expect(send.mock.calls[0][0]).not.toHaveProperty("sourceText");
  });

  it("records a screenshot source the same way, without sending its text", async () => {
    const row = await source({
      rawText: "poster",
      candidates: [candidate({ _ai: traced(2) }), candidate({ title: "Drugi", _ai: traced(2) })],
      evidence: { sourceImageUrls: ["https://res.cloudinary.com/demo/image/upload/poster.png"] },
    });
    const { event } = await admin.createEventFromSource(row.id, 1, { city: "QA grad", startsAt: "2099-12-21T18:00:00.000Z" }, false, adminId);

    const candidates = await stored(row.id);
    expect(candidates[0]._status).toBe("pending");
    expect(candidates[1]).toMatchObject({ _status: "created", _eventId: event.id });
    const feedback = candidates[1]._feedback as feedbackModule.ExtractionFeedback;
    expect(feedback.fields.date?.verdict).toBe("uncertain");
    expect(feedback.confirmedErrors).toEqual([]);
    expect(send.mock.calls[0][0]).not.toHaveProperty("sourceText");
    expect(send.mock.calls[0][0].ids).toMatchObject({ eventSourceId: row.id, candidateIndex: 1, eventId: event.id });
  });

  // The parser reads the editor's supplements with the source, so a venue
  // taken from a supplement is in what the model read, not invented.
  it("compares against the supplement text the model also read", async () => {
    const row = await source({
      rawText: "Božićni koncert 20. prosinca 2099. u 19:00",
      candidates: [candidate({ _ai: traced(7) })],
      evidence: { supplements: [{ id: "s1", at: "2099-01-01T00:00:00.000Z", text: "Mjesto: Kino Urania, QA grad", imageUrls: [] }] },
    });
    await admin.createEventFromSource(row.id, 0, undefined, false, adminId);
    const [saved] = await stored(row.id);
    const feedback = saved._feedback as feedbackModule.ExtractionFeedback;
    expect(feedback.fields.venue?.verdict).not.toBe("fabricated");
    expect(feedback.confirmedErrors).toEqual([]);
    expect(send.mock.calls[0][0]).not.toHaveProperty("sourceText");
  });

  it("treats a source with a supplement image like a screenshot", async () => {
    const row = await source({
      rawText: "Božićni koncert 20. prosinca 2099. u 19:00",
      candidates: [candidate({ _ai: traced(8) })],
      evidence: { supplements: [{ id: "s2", at: "2099-01-01T00:00:00.000Z", imageUrls: ["https://res.cloudinary.com/demo/image/upload/plakat.png"] }] },
    });
    await admin.createEventFromSource(row.id, 0, undefined, false, adminId);
    const [saved] = await stored(row.id);
    const feedback = saved._feedback as feedbackModule.ExtractionFeedback;
    expect(feedback.fields.venue?.verdict).not.toBe("fabricated");
    expect(send.mock.calls[0][0]).not.toHaveProperty("sourceText");
  });

  it("stores a rejection, clears it on undo, and hands both off after commit", async () => {
    const row = await source({ candidates: [candidate({ _ai: traced(3) }), candidate({ title: "Nije događaj", _ai: traced(3) })] });

    await admin.ignoreCandidate(row.id, 1);
    let candidates = await stored(row.id);
    expect(candidates[1]).toMatchObject({ _status: "ignored", _feedback: { decision: "rejected", confirmedErrors: [] } });
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ ai: traced(3), ids: { eventSourceId: row.id, candidateIndex: 1 } }));

    await admin.ignoreCandidate(row.id, 1, true);
    candidates = await stored(row.id);
    expect(candidates[1]._status).toBe("pending");
    expect(candidates[1]._feedback).toBeUndefined();
    expect(reopened).toHaveBeenCalledWith(traced(3), 1);
  });

  it("stores bulk rejections in one transaction", async () => {
    const row = await source({ type: "SCRAPE_DISCOVERY", candidates: [candidate({ _ai: traced(4) }), candidate({ title: "B", _ai: traced(4) }), candidate({ title: "C" })] });
    await admin.ignoreCandidates(row.id, [0, 2]);

    const candidates = await stored(row.id);
    expect(candidates.map((c) => c._status)).toEqual(["ignored", "pending", "ignored"]);
    expect(candidates[0]._feedback).toMatchObject({ decision: "rejected" });
    expect(candidates[2]._feedback).toMatchObject({ decision: "rejected" });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("still imports when the comparison cannot be sent", async () => {
    send.mockImplementation(() => { throw new Error("Langfuse down"); });
    const row = await source({ rawText: "Koncert 20. prosinca 2099. u 19:00", candidates: [candidate({ _ai: traced(5) })] });
    // The decision is committed before telemetry runs, so the editor gets
    // the created event, not an error, whatever the sender does.
    const result = await admin.createEventFromSource(row.id, 0, undefined, false, adminId);
    const [saved] = await stored(row.id);
    expect(saved._eventId).toBe(result.event.id);
    expect(saved._status).toBe("created");
    expect(await prisma.event.count({ where: { id: saved._eventId as number } })).toBe(1);
  });

  it("still ignores when the comparison cannot be sent", async () => {
    send.mockImplementation(() => { throw new Error("Langfuse down"); });
    const row = await source({ rawText: "Koncert 20. prosinca 2099. u 19:00", candidates: [candidate({ _ai: traced(6) }), candidate({ _ai: traced(6) })] });
    await expect(admin.ignoreCandidate(row.id, 0)).resolves.toBeDefined();
    await expect(admin.ignoreCandidates(row.id, [1])).resolves.toBeDefined();
    const saved = await stored(row.id);
    expect(saved.map((c) => c._status)).toEqual(["ignored", "ignored"]);
  });
});
