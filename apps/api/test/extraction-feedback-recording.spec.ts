import { AdminService } from "../src/admin/admin.service";
import type { ParsedSourceResult } from "../src/ai-parser/ai-event-parser.service";
import type { ExtractionFeedback } from "../src/observability/extraction-feedback";

const scoreCreate = jest.fn();
jest.mock("../src/observability/langfuse", () => ({
  ...jest.requireActual("../src/observability/langfuse"),
  langfuseClient: () => ({ score: { create: scoreCreate }, dataset: { createItem: jest.fn().mockResolvedValue({}) }, api: { datasets: { create: jest.fn().mockResolvedValue({}) } } }),
}));

/**
 * Seam: AdminService approving and rejecting a parsed candidate, with a fake
 * database and a fake Langfuse client. The editor does nothing new; the
 * comparison is a by-product of the decision they already make.
 */
const TRACE = { traceId: "f".repeat(32), observationId: "e".repeat(16), model: "claude-haiku-4-5" };

function aiCandidate(overrides: Partial<ParsedSourceResult["candidates"][number]> = {}) {
  return {
    title: "Queen & ABBA Pod Svijećama", description: "Koncert uz svijeće.", startsAt: "2027-01-05T20:00:00+01:00", endsAt: "",
    venueName: "Kino Urania", address: "", city: "Osijek", county: "", region: "", category: "glazba",
    isFree: false, priceText: "", ticketUrl: "", sourceUrl: "https://source.example/event", organizerName: "",
    imageUrl: "", confidence: 0.9, missingFields: [], warnings: [], _status: "pending" as const, _ai: TRACE, ...overrides,
  } as ParsedSourceResult["candidates"][number];
}

function harness(candidates: ParsedSourceResult["candidates"]) {
  const parsedJson: ParsedSourceResult = { sourceUrl: "https://source.example", sourceType: "batch", candidates };
  const prisma = {
    $transaction: (work: (tx: unknown) => unknown) => work(prisma),
    $queryRaw: jest.fn().mockResolvedValue([]),
    eventSource: {
      findUnique: jest.fn().mockResolvedValue({ id: 5, parsedJson, rawText: "Queen & ABBA Pod Svijećama, Kino Urania, Osijek, 5. prosinca u 20:00", rawHtml: null, sourceUrl: "https://source.example", organizerId: null }),
      update: jest.fn().mockResolvedValue({ id: 5 }),
    },
    discoveredEvent: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
    city: { findFirst: jest.fn().mockResolvedValue({ id: 11, county: { region: { slug: "slavonija-i-baranja" } } }) },
    category: {
      findFirst: jest.fn().mockResolvedValue({ id: 22 }),
      findUnique: jest.fn(async ({ where }: { where: { id: number } }) => ({ 22: { id: 22, slug: "glazba" }, 30: { id: 30, slug: "manifestacije" } })[where.id] ?? null),
      findMany: jest.fn(async ({ where }: { where: { id: { in: number[] } } }) => [{ id: 22, slug: "glazba" }, { id: 30, slug: "manifestacije" }].filter((c) => where.id.in.includes(c.id))),
    },
    organizer: { findMany: jest.fn().mockResolvedValue([]) },
  };
  // Like the real events service: an all-day event's end is derived (end of the Zagreb day).
  const events = { createFromDto: jest.fn(async (dto: { startsAt: string; isAllDay?: boolean }) => ({ id: 44, startsAt: new Date(dto.startsAt), endsAt: dto.isAllDay ? new Date("2026-12-20T22:59:59.999Z") : null, isAllDay: Boolean(dto.isAllDay), organizerId: null })) };
  const service = new AdminService(prisma as never, events as never, { textForFingerprint: (h: string) => h } as never, {} as never,
    { revalidate: jest.fn().mockResolvedValue(true) } as never, { detectForEvent: jest.fn() } as never, { uploadEventImageFromUrl: async () => null } as never);
  const stored = () => (prisma.eventSource.update.mock.calls.at(-1)![0] as { data: { parsedJson: ParsedSourceResult } }).data.parsedJson.candidates;
  return { service, stored };
}

describe("recording what the editor did with the model's candidate", () => {
  beforeEach(() => scoreCreate.mockReset());

  it("stores the comparison with the candidate and scores the trace when an edited date is approved", async () => {
    const { service, stored } = harness([aiCandidate()]);

    const response = await service.createEventFromSource(5, 0, { startsAt: "2026-12-05T19:00:00.000Z" });

    expect(response).toEqual({ event: expect.objectContaining({ id: 44 }), candidateIndex: 0 });
    const feedback = stored()[0]._feedback as ExtractionFeedback;
    expect(feedback.decision).toBe("approved_with_edits");
    expect(feedback.fields.year).toEqual({ verdict: "extraction_error", ai: "2027", final: "2026" });
    expect(feedback.fields.title?.verdict).toBe("correct");
    expect(scoreCreate).toHaveBeenCalledWith(expect.objectContaining({ traceId: TRACE.traceId, name: "editor_decision", value: "approved_with_edits" }));
  });

  it("scores a kept model category as editorial when the editor ticks another one first", async () => {
    // Production, 2026-12-16: every approved candidate kept the model's
    // category and gained "manifestacije" as primary; all were scored "uncertain".
    const { service, stored } = harness([aiCandidate()]);

    await service.createEventFromSource(5, 0, { categoryIds: [30, 22] });

    const feedback = stored()[0]._feedback as ExtractionFeedback;
    expect(feedback.fields.category).toEqual({ verdict: "editorial", ai: "glazba", final: "manifestacije" });
    expect(scoreCreate).toHaveBeenCalledWith(expect.objectContaining({ name: "field_category", value: "editorial" }));
  });

  it("keys feedback by the candidate's place in the model's reply, not its place after past events were dropped", async () => {
    // Organizer, URL and re-parse paths drop past candidates after the trace
    // is written, so the stored list is shorter than the trace's. Keyed by the
    // stored index, a verdict landed on another candidate of the trace.
    const { service } = harness([aiCandidate({ _ai: { ...TRACE, candidateIndex: 3 } } as never)]);

    await service.createEventFromSource(5, 0, { startsAt: "2026-12-05T19:00:00.000Z" });

    const ids = scoreCreate.mock.calls.map(([score]) => (score as { id: string }).id);
    expect(ids).toContain(`${TRACE.traceId}-c3-decision`);
    expect(ids.some((id) => id.startsWith(`${TRACE.traceId}-c0-`))).toBe(false);
  });

  it("still imports the event when sending feedback fails", async () => {
    scoreCreate.mockImplementation(() => { throw new Error("Langfuse quota reached"); });
    const { service, stored } = harness([aiCandidate()]);

    await expect(service.createEventFromSource(5, 0)).resolves.toEqual(expect.objectContaining({ candidateIndex: 0 }));
    expect(stored()[0]._status).toBe("created");
  });

  it("records rejections, one by one and in bulk", async () => {
    const one = harness([aiCandidate(), aiCandidate({ title: "Drugi" })]);
    await one.service.ignoreCandidate(5, 1);
    expect((one.stored()[1]._feedback as ExtractionFeedback).decision).toBe("rejected");
    expect(scoreCreate).toHaveBeenCalledWith(expect.objectContaining({ name: "editor_decision", value: "rejected" }));

    const bulk = harness([aiCandidate(), aiCandidate({ title: "Drugi" }), aiCandidate({ title: "Treći" })]);
    await bulk.service.ignoreCandidates(5, [0, 2]);
    expect(bulk.stored().map((c) => (c._feedback as ExtractionFeedback | undefined)?.decision)).toEqual(["rejected", undefined, "rejected"]);
  });

  it("does nothing for a candidate that was never traced", async () => {
    const { service } = harness([aiCandidate({ _ai: undefined })]);
    await service.createEventFromSource(5, 0);
    expect(scoreCreate).not.toHaveBeenCalled();
  });

  it("records an all-day event approved as is without a false end-time error", async () => {
    const { service, stored } = harness([aiCandidate({ startsAt: "2026-12-20T00:00:00+01:00", isAllDay: true })]);
    await service.createEventFromSource(5, 0);
    const feedback = stored()[0]._feedback as ExtractionFeedback;
    expect(feedback.decision).toBe("approved");
    expect(feedback.fields.endTime).toBeUndefined();
  });

  it("scores a field the detail page supplied on that page's trace, not the listing's", async () => {
    const enrichTrace = { traceId: "d".repeat(32), observationId: "c".repeat(16), model: "claude-haiku-4-5" };
    const { service } = harness([aiCandidate({ _enrichedFields: ["startsAt"], _aiEnrich: enrichTrace })]);
    await service.createEventFromSource(5, 0, { startsAt: "2026-12-05T19:00:00.000Z" });

    const yearScores = scoreCreate.mock.calls.map(([s]) => s).filter((s) => s.name === "field_year");
    expect(yearScores).toEqual([expect.objectContaining({ traceId: enrichTrace.traceId, value: "uncertain" })]);
    expect(scoreCreate).toHaveBeenCalledWith(expect.objectContaining({ traceId: TRACE.traceId, name: "editor_decision" }));
  });

  it("keys scores by trace, and overwrites the decision when an ignore is undone", async () => {
    const { service } = harness([aiCandidate({ _status: "ignored" })]);
    await service.ignoreCandidate(5, 0, true);
    expect(scoreCreate).toHaveBeenCalledWith(expect.objectContaining({ id: `${TRACE.traceId}-c0-decision`, name: "editor_decision", value: "reopened" }));
  });
});
