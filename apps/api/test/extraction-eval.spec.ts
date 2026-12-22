import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Logger } from "@nestjs/common";
import Anthropic from "@anthropic-ai/sdk";
import { AiEventParserService } from "../src/ai-parser/ai-event-parser.service";
import { compareRuns, scoreCase, summarize, type EvalCandidate, type EvalCase } from "../src/evals/extraction-eval";
import type { TrackedField } from "../src/observability/extraction-feedback";
import { withRunChecks, worstCaseCallUsd } from "../src/scripts/extraction-eval";
import { pinClockTo } from "../src/evals/reference-clock";
import { sourceDates } from "../src/ai-parser/date-evidence";
import { zagrebDateKey } from "../src/common/zagreb-time";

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
      regressed: false,
    });
  });

  it("calls a run regressed when a passing case fails, or any field or event count gets worse", () => {
    const right = { title: "Koncert", startsAt: "2026-12-05T20:00:00+01:00", venueName: "Kino Urania", city: "Osijek" };
    const good = summarize([scoreCase(testCase, [right])]);
    const wrongYear = summarize([scoreCase(testCase, [{ ...right, startsAt: "2027-12-05T20:00:00+01:00" }])]);
    const other = { ...testCase, id: "y" };
    // Case y already failed on its date; it now also gets the year wrong.
    const before = summarize([scoreCase(testCase, [right]), scoreCase(other, [{ ...right, startsAt: "2026-12-06T20:00:00+01:00" }])]);
    const after = summarize([scoreCase(testCase, [right]), scoreCase(other, [{ ...right, startsAt: "2027-12-06T20:00:00+01:00" }])]);
    const extra = summarize([scoreCase(testCase, [right, { title: "After party", city: "Osijek" }])]);

    expect(compareRuns(good, wrongYear)).toMatchObject({ newlyFailing: ["x"], regressed: true });
    expect(compareRuns(before, after)).toMatchObject({ newlyFailing: [], regressed: true });
    expect(compareRuns(good, extra).regressed).toBe(true);
    expect(compareRuns(wrongYear, good).regressed).toBe(false);
    expect(compareRuns(good, good).regressed).toBe(false);
  });

  it("calls a run regressed when it covered fewer cases, such as one stopped early by its budget", () => {
    const right = { title: "Koncert", startsAt: "2026-12-05T20:00:00+01:00", venueName: "Kino Urania", city: "Osijek" };
    const other = { ...testCase, id: "y" };
    const full = summarize([scoreCase(testCase, [right]), scoreCase(other, [right])]);
    const stoppedEarly = summarize([scoreCase(testCase, [right])]);
    expect(compareRuns(full, stoppedEarly)).toMatchObject({ missingCases: ["y"], regressed: true });
  });

  it("calls a run regressed when one failing case got worse, even if another failing case got better", () => {
    // Totals hide it: A loses its year error, B gains one, and the sums stay the same.
    const result = (id: string, fields: TrackedField[]) => ({ id, missedEvents: [], extraEvents: [], errors: [{ title: "Koncert", fields }], passed: false });
    const run = (a: TrackedField[], b: TrackedField[]) => summarize([result("a", a), result("b", b)]);
    const comparison = compareRuns(run(["date", "year"], ["date"]), run(["date"], ["date", "year"]));
    expect(comparison).toMatchObject({ worseCases: ["b"], regressed: true });
  });

  it("shows latency, tokens and cost side by side without gating on them", () => {
    const right = { title: "Koncert", startsAt: "2026-12-05T20:00:00+01:00", venueName: "Kino Urania", city: "Osijek" };
    const before = { ...summarize([scoreCase(testCase, [right])]), latencyMs: { p50: 900, max: 1200 }, tokens: { input: 5000, output: 400 }, spentUsdEstimate: 0.01 };
    const after = { ...summarize([scoreCase(testCase, [right])]), latencyMs: { p50: 1800, max: 2500 }, tokens: { input: 9000, output: 800 }, spentUsdEstimate: 0.02 };
    expect(compareRuns(before, after)).toMatchObject({
      latencyP50Ms: { before: 900, after: 1800 }, tokens: { before: { input: 5000, output: 400 }, after: { input: 9000, output: 800 } },
      spentUsdEstimate: { before: 0.01, after: 0.02 }, regressed: false,
    });
  });
});

/**
 * Seam: what the live eval relies on to stay inside its budget and to prove
 * structured outputs were used. All recorded replies; nothing is called.
 */
describe("live eval guard", () => {
  const originalEnv = process.env;
  let create: jest.Mock;
  const reply = { content: [{ type: "text", text: JSON.stringify({ candidates: [] }) }], stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 5 } };

  beforeEach(() => {
    process.env = { ...originalEnv, ANTHROPIC_API_KEY: "x", LANGFUSE_PUBLIC_KEY: "", LANGFUSE_SECRET_KEY: "" };
    create = jest.fn().mockResolvedValue(reply);
    (Anthropic as unknown as jest.Mock).mockImplementation(() => ({ messages: { create } }));
    jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
  });
  afterEach(() => { process.env = originalEnv; jest.restoreAllMocks(); });

  it("keeps the production output budget unless an eval asks for less", async () => {
    const parser = new AiEventParserService();
    await parser.parseBatchWithLlm({ rawText: "Koncert" });
    await parser.parseBatchWithLlm({ rawText: "Koncert", outputTokenBudget: 2048 });
    await parser.parseBatchWithLlm({ rawText: "Koncert", outputTokenBudget: 999_999 });
    expect(create.mock.calls.map((c) => c[0].max_tokens)).toEqual([16384, 2048, 16384]);
  });

  it("reports whether the reply was constrained by the schema, and why it stopped", async () => {
    const seen: unknown[] = [];
    const telemetry = { contentOrigin: "automated" as const, onUsage: (info: { structuredOutput?: boolean; stopReason?: string | null }) => seen.push({ structuredOutput: info.structuredOutput, stopReason: info.stopReason }) };
    const { APIError } = jest.requireActual("@anthropic-ai/sdk");
    await new AiEventParserService().parseBatchWithLlm({ rawText: "Koncert", telemetry });
    create.mockRejectedValueOnce(APIError.generate(400, { type: "error", error: { type: "invalid_request_error", message: "Schema is too complex for compilation" } }, undefined, new Headers()));
    await new AiEventParserService().parseBatchWithLlm({ rawText: "Koncert", telemetry });
    expect(seen).toEqual([{ structuredOutput: true, stopReason: "end_turn" }, { structuredOutput: false, stopReason: "end_turn" }]);
  });

  it("does not count a case that ran without the schema, or was cut off, as a pass", () => {
    const passed = { id: "a", missedEvents: [], extraEvents: [], errors: [], passed: true };
    expect(withRunChecks(passed, { structuredOutput: true, stopReason: "end_turn" })).toEqual(passed);
    expect(withRunChecks(passed, { structuredOutput: false, stopReason: "end_turn" })).toMatchObject({ passed: false, runIssue: "ran_without_structured_outputs" });
    expect(withRunChecks(passed, { structuredOutput: true, stopReason: "max_tokens" })).toMatchObject({ passed: false, runIssue: "output_budget_too_small" });
  });

  it("fits all eleven synthetic cases inside $0.20 at the worst case", () => {
    const bounds = fixtures.cases.map((c) => worstCaseCallUsd(c.input.rawText.length));
    expect(bounds).toHaveLength(11);
    expect(bounds.reduce((a, b) => a + b, 0)).toBeLessThan(0.20);
    // Never below what the output budget alone can cost: 2048 tokens at $5 per million.
    for (const bound of bounds) expect(bound).toBeGreaterThan(2048 * 5 / 1e6);
  });
});

describe("live eval reference clock (AI-3)", () => {
  it("keeps Date callable without new, and noon of the reference day in Zagreb in summer too", () => {
    const restore = pinClockTo("2027-07-10");
    try {
      expect(typeof (Date as unknown as () => string)()).toBe("string");
      expect(new Date() instanceof Date).toBe(true);
      expect(zagrebDateKey(new Date())).toBe("2027-07-10");
      const hour = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Zagreb", hour: "2-digit", hourCycle: "h23" }).format(new Date());
      expect(hour).toBe("12");
    } finally { restore(); }
  });
  it("makes today the fixtures' reference day for the prompt and the date rules, and restores the real clock", () => {
    const restore = pinClockTo(fixtures.referenceDate);
    try {
      expect(zagrebDateKey()).toBe(fixtures.referenceDate);
      expect(zagrebDateKey(new Date(Date.now()))).toBe(fixtures.referenceDate);
      // A yearless January date in December is next January, as in the replay.
      expect(sourceDates("1. siječnja")).toEqual([`${+fixtures.referenceDate.slice(0, 4) + 1}-01-01`]);
      // Explicit dates are untouched.
      expect(new Date("2027-01-01T00:00:00Z").toISOString()).toBe("2027-01-01T00:00:00.000Z");
    } finally {
      restore();
    }
    expect(Math.abs(Date.now() - new Date().getTime())).toBeLessThan(1000);
    expect(zagrebDateKey()).not.toBe(fixtures.referenceDate);
  });

  it("refuses a malformed reference date", () => {
    expect(() => pinClockTo("15.12.2026")).toThrow(/YYYY-MM-DD/);
  });
});
