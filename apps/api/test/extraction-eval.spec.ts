import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Logger } from "@nestjs/common";
import Anthropic from "@anthropic-ai/sdk";
import { AiEventParserService } from "../src/ai-parser/ai-event-parser.service";
import { compareRuns, scoreCase, summarize, type EvalCandidate, type EvalCase } from "../src/evals/extraction-eval";

jest.mock("@anthropic-ai/sdk", () => ({ __esModule: true, default: jest.fn() }));

/**
 * Seam: the extractor end to end with recorded model replies, scored by the
 * deterministic eval. Runs in CI on every change, costs nothing, and catches
 * regressions in parsing and normalisation; whether a prompt change helps is
 * the live eval's job (`pnpm --filter api eval:extraction`).
 */
const fixtures = JSON.parse(readFileSync(join(__dirname, "fixtures/extraction-eval/cases.json"), "utf8")) as { referenceDate: string; cases: EvalCase[] };

describe("extraction eval on recorded replies", () => {
  const originalEnv = process.env;
  let create: jest.Mock;

  beforeEach(() => {
    // Relative dates in the cases are read against this day.
    jest.useFakeTimers({ now: new Date(`${fixtures.referenceDate}T12:00:00+01:00`), doNotFake: ["nextTick", "setImmediate", "setTimeout", "clearTimeout", "setInterval", "clearInterval", "queueMicrotask"] });
    process.env = { ...originalEnv, ANTHROPIC_API_KEY: "x" };
    create = jest.fn();
    (Anthropic as unknown as jest.Mock).mockImplementation(() => ({ messages: { create } }));
    jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => { jest.useRealTimers(); process.env = originalEnv; jest.restoreAllMocks(); });

  it.each(fixtures.cases.map((c) => [c.id, c] as const))("%s", async (_id, testCase) => {
    create.mockResolvedValue({ content: [{ type: "text", text: testCase.recordedReply }] });
    const { candidates } = await new AiEventParserService().parseBatchWithLlm({ rawText: testCase.input.rawText });

    const result = scoreCase(testCase, candidates as unknown as EvalCandidate[]);
    expect(result).toEqual({ id: testCase.id, missedEvents: [], extraEvents: [], errors: [], passed: true });
  });
});

describe("scoring", () => {
  const testCase: EvalCase = {
    id: "x",
    input: { rawText: "Koncert, Kino Urania, Osijek, 5. prosinca 2026. u 20:00" },
    expected: [{ title: "Koncert", startsAt: "2026-12-05T20:00:00+01:00", venueName: "Kino Urania", city: "Osijek" }],
  };

  it("fails a wrong year, a missed event and an invented one", () => {
    const wrongYear = scoreCase(testCase, [{ title: "Koncert", startsAt: "2027-12-05T20:00:00+01:00", venueName: "Kino Urania", city: "Osijek" }]);
    expect(wrongYear.errors).toEqual([{ title: "Koncert", fields: ["date", "year"] }]);

    expect(scoreCase(testCase, []).missedEvents).toEqual(["Koncert"]);
    const noDate = { ...testCase, expected: [{ title: "Koncert", venueName: "Kino Urania", city: "Osijek" }] };
    expect(scoreCase(noDate, [{ title: "Koncert", startsAt: "2026-12-05T10:00:00+01:00", venueName: "Kino Urania", city: "Osijek" }]).errors)
      .toEqual([{ title: "Koncert", fields: ["date"] }]);
    expect(scoreCase(testCase, [
      { title: "Koncert", startsAt: "2026-12-05T20:00:00+01:00", venueName: "Kino Urania", city: "Osijek" },
      { title: "After party", startsAt: "2026-12-05T23:00:00+01:00", city: "Osijek" },
    ]).extraEvents).toEqual(["After party"]);
  });

  it("compares two runs case by case", () => {
    const before = summarize([scoreCase(testCase, [])], { promptVersion: "extract-aaaaaaaaaa" });
    const after = summarize([scoreCase(testCase, [{ title: "Koncert", startsAt: "2026-12-05T20:00:00+01:00", venueName: "Kino Urania", city: "Osijek" }])], { promptVersion: "extract-bbbbbbbbbb" });
    expect(compareRuns(before, after)).toMatchObject({
      promptVersions: { before: "extract-aaaaaaaaaa", after: "extract-bbbbbbbbbb" },
      passedCases: { before: 0, after: 1, of: 1 },
      newlyPassing: ["x"],
      newlyFailing: [],
    });
  });
});
