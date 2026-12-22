import { Logger } from "@nestjs/common";
import Anthropic from "@anthropic-ai/sdk";
import { AiEventParserService } from "../src/ai-parser/ai-event-parser.service";

jest.mock("@anthropic-ai/sdk", () => ({ __esModule: true, default: jest.fn() }));

/**
 * The legacy case behind event 85: a poster that says 28.03.2026 ended up
 * published as 2027. The parser must keep its date (advisory only) but tell
 * the editor, on the candidate, that the source writes another year.
 */
describe("date plausibility warning reaches the parsed candidate", () => {
  const originalEnv = process.env;
  let create: jest.Mock;
  const event = (overrides: Record<string, unknown> = {}) => ({
    title: "Proljetni sajam", description: "Sajam u Bijelom Brdu.", startsAt: "2027-03-28T10:00:00",
    dateText: "28.03.", timeText: "10:00", endsAt: null, endDateText: "", endTimeText: "", isAllDay: false,
    occurrences: [], venueName: "Dom kulture", address: "", city: "Bijelo Brdo", category: "ostalo", isFree: null,
    priceText: "", ticketUrl: "", organizerName: "", imageUrl: "", confidence: 0.9, missingFields: [], warnings: [],
    ...overrides,
  });
  const parse = async (rawText: string, candidate: Record<string, unknown>) => {
    create.mockResolvedValue({ content: [{ type: "text", text: JSON.stringify({ candidates: [candidate] }) }], stop_reason: "end_turn" });
    return new AiEventParserService().parseBatchWithLlm({ rawText });
  };

  beforeEach(() => {
    process.env = { ...originalEnv, ANTHROPIC_API_KEY: "synthetic-credential-never-log" };
    create = jest.fn();
    (Anthropic as unknown as jest.Mock).mockImplementation(() => ({ messages: { create } }));
    jest.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    jest.useFakeTimers({ now: new Date("2026-12-22T10:00:00+01:00"), doNotFake: ["nextTick", "setImmediate", "setTimeout", "setInterval", "clearTimeout", "clearInterval", "clearImmediate", "queueMicrotask", "performance", "hrtime"] });
  });
  afterEach(() => { jest.useRealTimers(); process.env = originalEnv; jest.restoreAllMocks(); jest.clearAllMocks(); });

  it("flags a year the source contradicts, and leaves the date as the parser chose it", async () => {
    const { candidates } = await parse("Proljetni sajam, nedjelja 28.03.2026. u 10:00, Bijelo Brdo.", event());
    expect(candidates[0].startsAt.slice(0, 10)).toBe("2027-03-28");
    const warning = candidates[0].warnings.find((w: string) => w.includes("nije potvrđena izvorom"));
    expect(warning).toContain("2027");
    expect(warning).toContain("2026");
  });

  it("also reads the text typed next to an attached poster: its full date is evidence for the year", async () => {
    // A poster plus a pasted announcement is a common manual source. The
    // pixels cannot be checked, but the typed text can.
    create.mockResolvedValue({ content: [{ type: "text", text: JSON.stringify({ candidates: [event()] }) }], stop_reason: "end_turn" });
    const { candidates } = await new AiEventParserService().parseBatchWithLlm({
      rawText: "Proljetni sajam, nedjelja 28.03.2026. u 10:00, Bijelo Brdo.",
      screenshots: [{ base64: Buffer.from("poster").toString("base64"), mediaType: "image/png" }],
    });
    expect(candidates[0].startsAt.slice(0, 10)).toBe("2027-03-28");
    expect(candidates[0].warnings.join(" ")).toMatch(/parser je odabrao 2027\., a izvor navodi 2026/);
  });

  it("is quiet when the quote states the year", async () => {
    const { candidates } = await parse("Proljetni sajam 28.03.2027. u 10:00.", event({ dateText: "28.03.2027." }));
    expect(candidates[0].warnings.join(" ")).not.toMatch(/nije potvrđena izvorom|6 mjeseci/);
  });

  it("judges each occurrence on its own evidence", async () => {
    const occurrence = (startsAt: string, dateText: string) => ({ startsAt, dateText, timeText: "10:00", endsAt: null, endDateText: "", endTimeText: "", isAllDay: false });
    const { candidates } = await parse(
      "Radionice 30.12.2026. u 10:00, a 28.03.2026. u 10:00.",
      event({ startsAt: "2026-12-30T10:00:00", dateText: "30.12.2026.", occurrences: [occurrence("2026-12-30T10:00:00", "30.12.2026."), occurrence("2027-03-28T10:00:00", "28.03.")] }),
    );
    const flagged = candidates[0].warnings.filter((w: string) => w.includes("nije potvrđena izvorom"));
    expect(flagged).toHaveLength(1);
    expect(flagged[0]).toContain("28.03.");
  });
});
