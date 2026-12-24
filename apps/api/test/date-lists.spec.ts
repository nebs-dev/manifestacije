import Anthropic from "@anthropic-ai/sdk";
import { AiEventParserService } from "../src/ai-parser/ai-event-parser.service";
import { sourceDates, sourceTimes } from "../src/ai-parser/date-evidence";

jest.mock("@anthropic-ai/sdk", () => ({ __esModule: true, default: jest.fn() }));

const now = new Date("2026-12-24T12:00:00Z");
const january = (...days: number[]) => days.map((day) => `2027-01-${String(day).padStart(2, "0")}`);

describe("several days that share one month", () => {
  it.each<[string, string[]]>([
    ["22., 23. i 24. siječnja 2027.", january(22, 23, 24)],
    ["22, 23 i 24. siječnja 2027.", january(22, 23, 24)],
    ["22. i 24. siječnja", january(22, 24)],
    ["22., 24. siječnja 2027.", january(22, 24)],
    ["22., 23. i 24.1.2027.", january(22, 23, 24)],
    ["22. te 24. 1. 2027.", january(22, 24)],
  ])("%s", (text, dates) => { expect(sourceDates(text, now)).toEqual(dates); });

  it.each<[string, string[]]>([
    ["12.1. i 13.1.2027.", january(12, 13)],
    ["12. 1. i 13. 1. 2027.", january(12, 13)],
    ["Dvorana 5, 20. siječnja 2027.", january(20)],
    ["Ulaz 10, 20. siječnja 2027.", january(20)],
    ["22.–24. siječnja 2027.", january(22, 23, 24)],
  ])("adds no day the text does not state: %s", (text, dates) => { expect(sourceDates(text, now)).toEqual(dates); });

  it("leaves no part of the list to be read as a time", () => {
    expect(sourceTimes("22., 23. i 24. siječnja 2027. u 18 h")).toEqual(["18:00"]);
  });
});

it("keeps every showing of a poster that lists its days (intake evaluation, 2026-12-24)", async () => {
  process.env.ANTHROPIC_API_KEY = "unit-test-key";
  const evidence = { dateText: "22., 23. i 24. siječnja 2027.", timeText: "svaki dan u 18 h", endsAt: null, endDateText: "", endTimeText: "", isAllDay: false };
  const occurrences = january(22, 23, 24).map((day) => ({ startsAt: `${day}T18:00:00`, ...evidence }));
  const reply = { candidates: [{ title: "Mala sirena", city: "Osijek", category: "predstava", startsAt: occurrences[0].startsAt, ...evidence, occurrences, warnings: [], missingFields: [] }] };
  (Anthropic as unknown as jest.Mock).mockImplementation(() => ({ messages: { create: async () => ({ stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify(reply) }], usage: { input_tokens: 1, output_tokens: 1 } }) } }));
  const { candidates: [candidate] } = await new AiEventParserService().parseBatchWithLlm({ screenshots: [{ base64: "aGk=", mediaType: "image/jpeg" }] });
  delete process.env.ANTHROPIC_API_KEY;
  expect(candidate.startsAt).toBe("2027-01-22T18:00:00+01:00");
  expect(candidate.occurrences?.map((term) => term.startsAt)).toEqual(january(22, 23, 24).map((day) => `${day}T18:00:00+01:00`));
});
