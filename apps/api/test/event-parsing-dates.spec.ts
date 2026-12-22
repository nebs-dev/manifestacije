import Anthropic from "@anthropic-ai/sdk";
import { AiEventParserService } from "../src/ai-parser/ai-event-parser.service";
import { isTimeRange, quoteDates, quoteStatedBySource, sourceDates, sourceTimes } from "../src/ai-parser/date-evidence";
import { parseZagrebWallTime, zagrebDateKey } from "../src/common/zagreb-time";
import { dropPastCandidates } from "../src/ai-parser/candidate-filters";

jest.mock("@anthropic-ai/sdk", () => ({ __esModule: true, default: jest.fn() }));

describe("Zagreb parser regressions", () => {
  const parser = new AiEventParserService();
  const originalZone = process.env.TZ;
  afterEach(() => { process.env.TZ = originalZone; jest.useRealTimers(); });

  it.each(["UTC", "America/Los_Angeles", "Asia/Tokyo", "Europe/Zagreb"])("is independent of server timezone %s", async (zone) => {
    process.env.TZ = zone;
    for (const [date, expected] of [["2027-01-12", "2027-01-12T20:00:00+01:00"], ["2027-07-12", "2027-07-12T20:00:00+02:00"]]) {
      const candidate = await parser.parse({ rawText: `Naslov: Koncert\nDatum: ${date}\nVrijeme: 20.00\nGrad: Osijek` });
      expect(candidate.startsAt).toBe(expected);
    }
  });

  it.each([
    ["2026-03-29", "01:30", "2026-03-29T01:30:00+01:00"],
    ["2026-03-29", "02:30", ""],
    ["2026-03-29", "03:30", "2026-03-29T03:30:00+02:00"],
    ["2026-10-25", "01:30", "2026-10-25T01:30:00+02:00"],
    ["2026-10-25", "02:30", ""],
    ["2026-10-25", "03:30", "2026-10-25T03:30:00+01:00"],
    ["2027-02-29", "20:00", ""],
    ["2028-02-29", "20:00", "2028-02-29T20:00:00+01:00"],
  ])("resolves %s %s without guessing through DST or invalid dates", (date, time, expected) => {
    expect(parseZagrebWallTime(date, time)).toBe(expected);
  });

  it.each(["12. rujna 2027.", "12 rujan 2027", "12. RUJNA 2027"])("maps September from %s", (text) => {
    expect(sourceDates(text)).toEqual(["2027-09-12"]);
  });
  it.each(["12. listopada 2027.", "12 listopad 2027", "12. LISTOPADA 2027"])("maps October from %s", (text) => {
    expect(sourceDates(text)).toEqual(["2027-10-12"]);
  });
  // Every day of a stated range is stated: a term on the 14th of a
  // "13.–15." run used to be thrown out as unconfirmed.
  it.each([
    ["13.–15. studenoga 2026.", ["2026-11-13", "2026-11-14", "2026-11-15"]],
    ["13. - 15. 11. 2026.", ["2026-11-13", "2026-11-14", "2026-11-15"]],
    ["3.-4.7.2026.", ["2026-07-03", "2026-07-04"]],
    ["12.10.-13.10.2027.", ["2027-10-12", "2027-10-13"]],
    ["30.11.-2.12.2026.", ["2026-11-30", "2026-12-01", "2026-12-02"]],
    // Croatian "od … do …" is the same range in words. Read before, it stated
    // only its last day, and every night of a run was moved onto it.
    ["od 27. do 30. prosinca 2026.", ["2026-12-27", "2026-12-28", "2026-12-29", "2026-12-30"]],
    ["od 3. do 5. 7. 2026.", ["2026-07-03", "2026-07-04", "2026-07-05"]],
  ])("reads every day of the range %s", (text, expected) => {
    expect(sourceDates(text as string)).toEqual(expected);
  });
  it("reads a long range without listing a year of days", () => {
    expect(sourceDates("13.–29. studenoga 2026.")).toHaveLength(17);
    // Not a range: a reversed or implausible span keeps its two ends only.
    expect(sourceDates("29.–13. studenoga 2026.")).toEqual(["2026-11-13", "2026-11-29"]);
  });
  it.each([
    ["13. stu. 2026.", "2026-11-13"],
    ["5. svi. 2026.", "2026-05-05"],
    ["13/11/2026", "2026-11-13"],
    ["13-11-2026", "2026-11-13"],
  ])("reads the shorthand date %s", (text, expected) => {
    expect(sourceDates(text as string)).toEqual([expected]);
  });
  // English posters are common in club listings: "THURSDAY | 12/NOV/2026,
  // start 5 pm" was read correctly by the model and then thrown away, because
  // the evidence gate only knew Croatian months and 24-hour clocks.
  it.each([
    ["THURSDAY | 12/NOV/2026", "2026-11-12"],
    ["12/NOV/2026", "2026-11-12"],
    ["NOV/12/2026", "2026-11-12"],
    ["12 November 2026", "2026-11-12"],
    ["November 12, 2026", "2026-11-12"],
    ["12-NOV-2026", "2026-11-12"],
    ["12 SEPT 2026", "2026-09-12"],
  ])("reads the English date %s", (text, expected) => {
    expect(sourceDates(text as string)).toEqual([expected]);
  });
  it.each(["THURSDAY", "FRIDAY 2026", "and so on 2026", "march of the penguins 2026"])("does not invent a date from English prose in %s", (text) => {
    expect(sourceDates(text)).toEqual([]);
  });
  it.each([
    ["start 5 pm", "17:00"],
    ["doors 5PM", "17:00"],
    ["5:30 pm", "17:30"],
    ["11.30pm", "23:30"],
    ["12 am", "00:00"],
    ["12 pm", "12:00"],
    ["8 a.m.", "08:00"],
  ])("reads the 12-hour time %s", (text, expected) => {
    expect(sourceTimes(text as string)).toEqual([expected]);
  });
  it("keeps a 12-hour time and its date apart on an English poster", () => {
    const text = "BOOK AND MUSIC 1 – Afterwork Party\nTHURSDAY | 12/NOV/2026\nstart 5 pm\nClub O2, Osijek";
    expect(sourceDates(text)).toEqual(["2026-11-12"]);
    expect(sourceTimes(text)).toEqual(["17:00"]);
  });

  it.each(["svi su dobrodošli 5. 2026.", "13. studenoga 2026."])("does not invent a month from ordinary words in %s", (text) => {
    expect(sourceDates(text)).not.toContain("2026-05-05");
  });
  it.each(["20:00", "20.00", "20 h", "20h", "20.00h", "20:00h", "20 sati", "u 20.00 sati"])("recognizes %s", (text) => {
    expect(sourceTimes(`12.10.2027. ${text}`)).toEqual(["20:00"]);
  });
  // A comma clock is common on Croatian posters; unread, the model's correct
  // start was blanked and the card sent back to the editor empty.
  it.each(["19,30 h", "u 19,30 h", "u 19,30", "s početkom u 19,30 sati", "od 19,30"])("recognizes the comma clock %s", (text) => {
    expect(sourceTimes(`23.12. ${text}`)).toEqual(["19:30"]);
  });
  // Opening hours: "od 10 do 18 sati" and "10-18 h" put the hour word on the
  // last number only. Read as just 18:00, a fair's start was moved to 18:00.
  it.each([
    ["od 10 do 18 sati", ["10:00", "18:00"]],
    ["10 - 18 h", ["10:00", "18:00"]],
    ["10-18 sati", ["10:00", "18:00"]],
    ["od 9 do 13 h", ["09:00", "13:00"]],
    ["od 10:00 do 18:00", ["10:00", "18:00"]],
    // A clock's minutes are not an hour: "00 do 18 sati" must not become midnight.
    ["od 10:00 do 18 sati", ["10:00", "18:00"]],
    ["od 9.30 do 18 h", ["09:30", "18:00"]],
  ])("reads both ends of the opening hours %s", (text, expected) => {
    expect(sourceTimes(text as string)).toEqual(expected);
    expect(isTimeRange(text as string)).toBe(true);
  });
  it("names a long stated range by its ends in the review warning, not day by day", async () => {
    jest.useFakeTimers({ now: new Date("2026-11-01T12:00:00+01:00"), doNotFake: ["nextTick", "setImmediate", "setTimeout", "clearTimeout", "setInterval", "clearInterval", "queueMicrotask"] });
    try {
      const reply = { candidates: [{ title: "Izložba", description: "", startsAt: "2026-11-13T10:00:00", dateText: "13.–29. studenoga 2026.", timeText: "10:00", endsAt: null, endDateText: "", endTimeText: "", isAllDay: false, occurrences: [], venueName: "Galerija", address: "", city: "Osijek", county: "", region: "", category: "izlozbe", isFree: true, priceText: "", ticketUrl: "", sourceUrl: "", organizerName: "", imageUrl: "", confidence: 0.9, missingFields: [], warnings: [] }] };
      (Anthropic as unknown as jest.Mock).mockImplementation(() => ({ messages: { create: jest.fn().mockResolvedValue({ content: [{ type: "text", text: JSON.stringify(reply) }] }) } }));
      process.env.ANTHROPIC_API_KEY = "x";
      const { candidates } = await new AiEventParserService().parseBatchWithLlm({ rawText: "Izložba 13.–29. studenoga 2026., od 10:00, Galerija, Osijek" });
      const warning = candidates[0].warnings.find((w) => w.startsWith("Izvor navodi više termina"));
      expect(warning).toContain("2026-11-13 – 2026-11-29 (17 dana)");
      expect(warning).not.toContain("2026-11-20");
      expect(candidates[0].startsAt).toBe("2026-11-13T10:00:00+01:00");
    } finally {
      jest.useRealTimers();
    }
  });
  it("does not read a range of days as opening hours", () => {
    expect(sourceTimes("od 10. do 18.12.")).toEqual([]);
  });
  it.each(["cijena 19,30 EUR", "ulaznica 12,50", "19,30 kn", "Ulaznice od 12,50 EUR", "od 10,00 do 15,00 EUR", "ulaz do 5,00 €", "od 12,50 kn", "Ulaznice od 12,50 eura", "od 12,50 kune", "od 10,00 do 15,00 kuna", "od 7,50 euro"])("does not read the amount %s as a time", (text) => {
    expect(sourceTimes(text)).toEqual([]);
  });
  it.each(["12.10.", "12.10.2027.", "2027-10-12", "12.10", "31.12.2027.", "20:99", "24:00"])("never uses date/invalid token %s as a time", (text) => {
    expect(sourceTimes(text)).toEqual([]);
  });

  it("uses Zagreb's current year at the UTC year boundary and flags the assumption", async () => {
    jest.useFakeTimers().setSystemTime(new Date("2026-12-31T23:15:00Z"));
    expect(zagrebDateKey()).toBe("2027-01-01");
    const candidate = await parser.parse({ rawText: "Naslov: Koncert\n1. siječnja u 20 h\nOsijek" });
    expect(candidate.startsAt).toBe("2027-01-01T20:00:00+01:00");
    expect(candidate.warnings.join(" ")).toMatch(/Godina/);
  });

  it.each(["12.10.2027.", "12.10.2027. u 12.10", "12.10.2027. u 20:00 ili 21:00", "29.3.2026. u 02:30"])("surfaces absent, ambiguous or nonexistent time: %s", async (text) => {
    const candidate = await parser.parse({ rawText: `Naslov: Koncert\n${text}\nOsijek` });
    if (text.includes("u 12.10")) expect(candidate.startsAt).toBe("2027-10-12T12:10:00+02:00");
    else {
      expect(candidate.startsAt).toBe("");
      expect(candidate.missingFields).toContain("startsAt");
      expect(candidate.warnings.length).toBeGreaterThan(0);
    }
  });

  it("only sets all-day when stated", async () => {
    const candidate = await parser.parse({ rawText: "Naslov: Sajam\n12.10.2027. cijeli dan\nOsijek" });
    expect(candidate.startsAt).toBe("2027-10-12T00:00:00+02:00");
    expect(candidate.isAllDay).toBe(true);
  });

  it("keeps a date-only listing through its final Zagreb day for review", async () => {
    jest.useFakeTimers().setSystemTime(new Date("2026-07-04T12:00:00+02:00"));
    const listing = await parser.parseBatch({ rawText: "SRPANJ 2026.\n3.-4.7., Sajam – Osijek" });
    expect(dropPastCandidates(listing).candidates).toHaveLength(1);
    jest.setSystemTime(new Date("2026-07-05T00:00:00+02:00"));
    expect(dropPastCandidates(listing).candidates).toHaveLength(0);
  });

  it("converts naive structured times and preserves valid explicit instants", () => {
    for (const raw of ["2027-01-12 20:00:00", "2027-01-12T20:00:00+01:00"]) {
      const result = parser.extractJsonLdEvents(`<script type="application/ld+json">${JSON.stringify({ "@type": "Event", name: "Koncert", startDate: raw })}</script>`, "https://example.hr");
      expect(result?.candidates[0].startsAt).toBe("2027-01-12T20:00:00+01:00");
    }
  });
});

describe("LLM screenshot/text date validation", () => {
  const parser = new AiEventParserService();
  const originalKey = process.env.ANTHROPIC_API_KEY;
  let create: jest.Mock;
  beforeEach(() => {
    process.env.ANTHROPIC_API_KEY = "test-only";
    create = jest.fn();
    (Anthropic as unknown as jest.Mock).mockImplementation(() => ({ messages: { create } }));
  });
  afterEach(() => { process.env.ANTHROPIC_API_KEY = originalKey; });
  const run = async (candidate: Record<string, unknown>, screenshot = true) => {
    create.mockResolvedValue({ content: [{ type: "text", text: JSON.stringify(candidate) }] });
    return (await parser.parseBatchWithLlm({ ...(screenshot ? { screenshotBase64: "test" } : { rawText: "12. listopada 2027. u 20.00" }) })).candidates[0];
  };

  it.each([["2027-01-12", "12. siječnja 2027.", "+01:00"], ["2027-07-12", "12. srpnja 2027.", "+02:00"]])("derives offset for %s instead of trusting LLM +02:00", async (date, dateText, offset) => {
    const result = await run({ startsAt: `${date}T20:00:00+02:00`, dateText, timeText: "20.00" });
    expect(result.startsAt).toBe(`${date}T20:00:00${offset}`);
  });
  // Month confusion (the reported rujan/listopad swap) is the model's
  // arithmetic going wrong next to a quote that is right. Dropping the term
  // left the editor with nothing; the quote carries the date instead.
  it.each([
    ["2027-11-12", "12. listopada 2027.", "2027-10-12"],
    ["2027-10-12", "12. rujna 2027.", "2027-09-12"],
  ])("corrects month confusion %s against the quote %s", async (date, dateText, expected) => {
    const result = await run({ startsAt: `${date}T20:00:00`, dateText, timeText: "20:00", confidence: 0.99 });
    expect(result.startsAt).toBe(`${expected}T20:00:00+02:00`);
    expect(result.confidence).toBeLessThanOrEqual(0.6);
    expect(result.warnings.join(" ")).toMatch(/parser je predložio 2027-1[01]-12T20:00:00/i);
  });
  it.each(["", "12.10.", "20:00 ili 21:00"])("rejects invented 18:00 when source time is %s", async (timeText) => {
    const result = await run({ startsAt: "2027-10-12T18:00:00", dateText: "12. listopada 2027.", timeText });
    expect(result.startsAt).toBe("");
  });
  it("rejects invented textual evidence absent from a text source", async () => {
    const result = await run({ startsAt: "2027-10-12T21:00:00", dateText: "12. listopada 2027.", timeText: "21:00" }, false);
    expect(result.startsAt).toBe("");
  });
  it("preserves an explicitly supplied overnight end, deriving the next date", async () => {
    const result = await run({ startsAt: "2027-10-12T22:00:00", dateText: "12. listopada 2027.", timeText: "22:00", endsAt: "2027-10-13T02:00:00", endTimeText: "02:00" });
    expect(result.startsAt).toBe("2027-10-12T22:00:00+02:00");
    expect(result.endsAt).toBe("2027-10-13T02:00:00+02:00");
  });
  // Reported case (10. 11. 2026.): the sign-up screenshot listing four
  // Saturday terms came back with every startsAt empty — the model read the
  // date into dateText but refused to commit a value, so the editor got the
  // red "no date" marker. The quoted evidence carries the value.
  it("fills the term from the quoted evidence when the model leaves startsAt empty", async () => {
    const result = await run({
      title: "Prijava: Hot yoga",
      startsAt: "",
      dateText: "Subota, 14. studenoga 2026.",
      timeText: "17:30 – 19:00",
      missingFields: ["startsAt"],
    });
    expect(result.startsAt).toBe("2026-11-14T17:30:00+01:00");
    expect(result.endsAt).toBe("2026-11-14T19:00:00+01:00");
    expect(result.missingFields).not.toContain("startsAt");
    expect(result.warnings.join(" ")).toMatch(/izveden/i);
  });

  it("assumes the current year for an evidence-derived term with no year on the poster", async () => {
    jest.useFakeTimers().setSystemTime(new Date("2026-11-10T09:00:00Z"));
    const result = await run({ startsAt: "", dateText: "Subota, 14. studenog", timeText: "17:30 – 19:00" });
    expect(result.startsAt).toBe("2026-11-14T17:30:00+01:00");
    expect(result.warnings.join(" ")).toMatch(/godin/i);
  });

  it.each([
    ["an ambiguous date", { dateText: "13. studenoga 2026. ili 14. studenoga 2026.", timeText: "17:30" }],
    ["no stated time", { dateText: "Subota, 14. studenoga 2026.", timeText: "" }],
  ])("still refuses to invent a term from %s", async (_label, evidence) => {
    const result = await run({ startsAt: "", ...evidence });
    expect(result.startsAt).toBe("");
    expect(result.missingFields).toContain("startsAt");
  });

  it.each([
    ["2026-12-20", "5. siječnja", "2027-01-05"],
    ["2026-12-20", "5. prosinca", "2026-12-05"],
    ["2026-11-10", "5. prosinca", "2026-12-05"],
    ["2026-11-10", "5. listopada", "2026-10-05"],
  ])("on %s reads the yearless %s as %s", (today, text, expected) => {
    expect(sourceDates(text, new Date(`${today}T09:00:00Z`))).toEqual([expected]);
  });

  // The year belongs to the source. A model that picks a different one for
  // a poster that prints none used to lose the term outright — that is how
  // the fourth sign-up term (5. prosinca) disappeared on one run.
  it.each(["2025-12-05T17:30:00", "2027-12-05T17:30:00"])("takes the year from the source when the model proposes %s", async (startsAt) => {
    jest.useFakeTimers().setSystemTime(new Date("2026-11-10T09:00:00Z"));
    const result = await run({ startsAt, dateText: "Subota, 5. prosinca", timeText: "17:30 – 19:00" });
    expect(result.startsAt).toBe("2026-12-05T17:30:00+01:00");
    expect(result.warnings.join(" ")).toMatch(/godin/i);
  });

  it("recovers the closing time from the stated range when the model's end is unconfirmed", async () => {
    const result = await run({
      startsAt: "2026-11-14T17:30:00", dateText: "Subota, 14. studenoga 2026.", timeText: "17:30 – 19:00",
      endsAt: "2026-11-14T20:00:00", endTimeText: "",
    });
    expect(result.startsAt).toBe("2026-11-14T17:30:00+01:00");
    expect(result.endsAt).toBe("2026-11-14T19:00:00+01:00");
    expect(result.warnings.join(" ")).toMatch(/Završetak je izveden iz raspona/);
  });

  // Exactly the production case: the model turned "Subota, 5. prosinca"
  // into 2027-01-05, wrong in both month and year.
  it("takes the quoted date when the model is wrong in month and year at once", async () => {
    jest.useFakeTimers().setSystemTime(new Date("2026-11-10T09:00:00Z"));
    const result = await run({ startsAt: "2027-01-05T17:30:00", dateText: "Subota, 5. prosinca", timeText: "17:30 – 19:00" });
    expect(result.startsAt).toBe("2026-12-05T17:30:00+01:00");
    expect(result.endsAt).toBe("2026-12-05T19:00:00+01:00");
  });

  it.each([
    ["two candidate dates", { dateText: "5. prosinca 2026. ili 12. prosinca 2026.", timeText: "17:30" }],
    ["two candidate times", { dateText: "5. prosinca 2026.", timeText: "20:00 ili 21:00" }],
    ["no time at all", { dateText: "5. prosinca 2026.", timeText: "" }],
  ])("still refuses to choose when the quote is ambiguous: %s", async (_label, evidence) => {
    // The proposed value is one the quote never states, so there is nothing
    // to confirm it and nothing unambiguous to put in its place.
    const result = await run({ startsAt: "2026-12-20T18:00:00", ...evidence });
    expect(result.startsAt).toBe("");
    expect(result.missingFields).toContain("startsAt");
  });

  // Reported case (10. 11. 2026., second pass): three of the four terms on
  // the sign-up screenshot checked out and the fourth did not, which blanked
  // the whole event. The confirmed terms stay, with the warning.
  it("keeps the confirmed terms when one term in a schedule fails", async () => {
    const term = (day: number, date: string) => ({
      startsAt: date, dateText: `Subota, ${day}. studenoga 2026.`, timeText: "17:30",
    });
    const result = await run({
      occurrences: [
        term(14, "2026-11-14T17:30:00"),
        term(21, "2026-11-21T17:30:00"),
        { startsAt: "2026-11-28T17:30:00", dateText: "Subota, 28. studenoga 2026.", timeText: "" },
      ],
    });
    expect(result.occurrences?.map((item) => item.startsAt)).toEqual([
      "2026-11-14T17:30:00+01:00", "2026-11-21T17:30:00+01:00",
    ]);
    expect(result.startsAt).toBe("2026-11-14T17:30:00+01:00");
    expect(result.warnings.join(" ")).toMatch(/Neki termini nisu potvr/);
  });

  // Reported case: a sign-up poster listing four Saturday terms as
  // "17:30 – 19:00" imported with no dates at all, because each term stated
  // two times.
  it("imports a schedule whose terms state a time range", async () => {
    const term = (day: number) => ({
      startsAt: `2026-11-${day}T17:30:00`,
      endsAt: `2026-11-${day}T19:00:00`,
      dateText: `Subota, ${day}. studenoga 2026.`,
      timeText: "17:30 – 19:00",
      endTimeText: "17:30 – 19:00",
    });
    const result = await run({ occurrences: [term(14), term(21), term(28)] });
    expect(result.occurrences?.map((item) => item.startsAt)).toEqual([
      "2026-11-14T17:30:00+01:00", "2026-11-21T17:30:00+01:00", "2026-11-28T17:30:00+01:00",
    ]);
    expect(result.occurrences?.[0].endsAt).toBe("2026-11-14T19:00:00+01:00");
    expect(result.startsAt).toBe("2026-11-14T17:30:00+01:00");
    expect(result.warnings.join(" ")).toContain("više termina");
  });

  // Until 10. 11. 2026. one unconfirmed term blanked the whole event. It
  // cost the reported four-term sign-up poster every one of its dates, so
  // the confirmed terms are now kept and the warning carries the rest.
  it("keeps the confirmed terms and warns instead of dropping a whole schedule", async () => {
    const result = await run({ occurrences: [
      { startsAt: "2027-10-12T20:00:00", dateText: "12. listopada 2027.", timeText: "20:00" },
      { startsAt: "2027-10-13T18:00:00", dateText: "13. listopada 2027.", timeText: "" },
    ] });
    expect(result.startsAt).toBe("2027-10-12T20:00:00+02:00");
    expect(result.occurrences?.map((item) => item.startsAt)).toEqual(["2027-10-12T20:00:00+02:00"]);
    expect(result.missingFields).not.toContain("startsAt");
    expect(result.warnings.join(" ")).toMatch(/Neki termini nisu potvr/);
  });
});

// AI-2 (live eval, 2026-12-22): "od 27. do 30. prosinca, svaku večer u 20 sati".
// The model listed all four nights, quoting each one in its own words
// ("27. prosinca"). Only "30. prosinca" is also a verbatim piece of the
// source, so the first three nights were thrown out as unconfirmed.
describe("date ranges: every stated day, however the model words its quote (AI-2)", () => {
  const parser = new AiEventParserService();
  const originalKey = process.env.ANTHROPIC_API_KEY;
  let create: jest.Mock;
  beforeEach(() => {
    process.env.ANTHROPIC_API_KEY = "test-only";
    create = jest.fn();
    (Anthropic as unknown as jest.Mock).mockImplementation(() => ({ messages: { create } }));
    jest.useFakeTimers({ now: new Date("2026-12-15T12:00:00+01:00"), doNotFake: ["nextTick", "setImmediate", "setTimeout", "clearTimeout", "setInterval", "clearInterval", "queueMicrotask"] });
  });
  afterEach(() => { process.env.ANTHROPIC_API_KEY = originalKey; jest.useRealTimers(); });
  const parse = async (rawText: string, candidate: Record<string, unknown>) => {
    create.mockResolvedValue({ content: [{ type: "text", text: JSON.stringify(candidate) }] });
    return (await parser.parseBatchWithLlm({ rawText })).candidates[0];
  };
  const nights = "Predstava „Zimska bajka” igra se od 27. do 30. prosinca, svaku večer u 20 sati, Dječje kazalište Branka Mihaljevića, Osijek.";
  const night = (day: number, dateText = `${day}. prosinca`, timeText = "20 sati") => ({ startsAt: `2026-12-${day}T20:00:00`, dateText, timeText, isAllDay: false });

  it("keeps every night of a run across the new year when it is read in January", async () => {
    jest.setSystemTime(new Date("2027-01-15T12:00:00+01:00"));
    const source = "Predstava „Zimska bajka” igra se od 30. prosinca do 2. siječnja, svaku večer u 20 sati, Osijek.";
    const at = (date: string, quote: string) => ({ startsAt: `${date}T20:00:00`, dateText: quote, timeText: "20 sati", isAllDay: false });
    const candidate = await parse(source, { candidates: [{ title: "Zimska bajka", startsAt: "2026-12-30T20:00:00", dateText: "30. prosinca", timeText: "20 sati", isAllDay: false, city: "Osijek",
      occurrences: [at("2026-12-30", "30. prosinca"), at("2026-12-31", "31. prosinca"), at("2027-01-01", "1. siječnja"), at("2027-01-02", "2. siječnja")] }] });
    expect(candidate.occurrences?.map((o) => o.startsAt)).toEqual(["2026-12-30T20:00:00+01:00", "2026-12-31T20:00:00+01:00", "2027-01-01T20:00:00+01:00", "2027-01-02T20:00:00+01:00"]);
  });
  it("keeps every night of a range when each night is quoted on its own (the live reply)", async () => {
    const result = await parse(nights, { title: "Zimska bajka", startsAt: "2026-12-27T20:00:00", dateText: "27. prosinca", timeText: "20 sati", occurrences: [night(27), night(28), night(29), night(30)] });
    expect(result.occurrences?.map((item) => item.startsAt)).toEqual([
      "2026-12-27T20:00:00+01:00", "2026-12-28T20:00:00+01:00", "2026-12-29T20:00:00+01:00", "2026-12-30T20:00:00+01:00",
    ]);
    expect(result.startsAt).toBe("2026-12-27T20:00:00+01:00");
    expect(result.warnings.join(" ")).not.toMatch(/nije potvrđeno|nisu potvrđeni/);
  });

  it("still refuses a night outside the stated range, and a year the source does not give", async () => {
    const result = await parse(nights, { title: "Zimska bajka", occurrences: [night(27), night(31), { ...night(28), dateText: "28. prosinca 2027.", startsAt: "2027-12-28T20:00:00" }] });
    expect(result.occurrences?.map((item) => item.startsAt)).toEqual(["2026-12-27T20:00:00+01:00"]);
    expect(result.warnings.join(" ")).toMatch(/Neki termini nisu potvr/);
  });

  it("still refuses a time the source does not state, however it is quoted", async () => {
    const result = await parse(nights, { title: "Zimska bajka", occurrences: [night(27, "27. prosinca", "u 21 sat")] });
    expect(result.startsAt).toBe("");
  });

  it("keeps different daily times, each quoted from the source", async () => {
    const text = "Festival od 27. do 29. prosinca: u petak u 20 sati, u subotu i nedjelju u 18 sati, Osijek.";
    const result = await parse(text, { title: "Festival", occurrences: [
      { startsAt: "2026-12-27T20:00:00", dateText: "27. prosinca", timeText: "u 20 sati" },
      { startsAt: "2026-12-28T18:00:00", dateText: "28. prosinca", timeText: "u 18 sati" },
      { startsAt: "2026-12-29T18:00:00", dateText: "29. prosinca", timeText: "u 18 sati" },
    ] });
    expect(result.occurrences?.map((item) => item.startsAt)).toEqual([
      "2026-12-27T20:00:00+01:00", "2026-12-28T18:00:00+01:00", "2026-12-29T18:00:00+01:00",
    ]);
  });

  it("keeps the nights of a run that crosses the new year", async () => {
    const text = "Novogodišnja predstava od 30. prosinca do 2. siječnja, svaku večer u 19 sati, HNK Osijek.";
    const term = (date: string, dateText: string) => ({ startsAt: `${date}T19:00:00`, dateText, timeText: "19 sati" });
    const result = await parse(text, { title: "Novogodišnja predstava", occurrences: [
      term("2026-12-30", "30. prosinca"), term("2026-12-31", "31. prosinca"), term("2027-01-01", "1. siječnja"), term("2027-01-02", "2. siječnja"),
    ] });
    expect(result.occurrences?.map((item) => item.startsAt)).toEqual([
      "2026-12-30T19:00:00+01:00", "2026-12-31T19:00:00+01:00", "2027-01-01T19:00:00+01:00", "2027-01-02T19:00:00+01:00",
    ]);
  });

  it("keeps one continuous event as one term with its stated end, not a night per day", async () => {
    const text = "Izložba „Svjetla” otvorena je od 28. studenoga do 3. prosinca, od 10 do 18 sati, Galerija likovnih umjetnosti, Osijek.";
    const result = await parse(text, { title: "Svjetla", startsAt: "2026-11-28T10:00:00", dateText: "28. studenoga", timeText: "10 sati", endsAt: "2026-12-03T18:00:00", endDateText: "3. prosinca", endTimeText: "18 sati" });
    expect(result.occurrences).toBeUndefined();
    expect(result.startsAt).toBe("2026-11-28T10:00:00+01:00");
    expect(result.endsAt).toBe("2026-12-03T18:00:00+01:00");
  });
});

describe("sourceDates reads ranges across months and years (AI-2)", () => {
  const now = new Date("2026-12-15T12:00:00+01:00");
  it.each([
    ["od 28. studenoga do 2. prosinca 2026.", ["2026-11-28", "2026-11-29", "2026-11-30", "2026-12-01", "2026-12-02"]],
    ["30. prosinca 2026. – 2. siječnja 2027.", ["2026-12-30", "2026-12-31", "2027-01-01", "2027-01-02"]],
    ["od 30. prosinca do 2. siječnja 2027.", ["2026-12-30", "2026-12-31", "2027-01-01", "2027-01-02"]],
    ["od 30. prosinca do 2. siječnja", ["2026-12-30", "2026-12-31", "2027-01-01", "2027-01-02"]],
    ["30.12.-2.1.", ["2026-12-30", "2026-12-31", "2027-01-01", "2027-01-02"]],
  ])("reads every day of %s", (text, expected) => {
    expect(sourceDates(text as string, now)).toEqual(expected);
  });
});

describe("range evidence stays as strict as the verbatim gate where a range is ambiguous (AI-2 review)", () => {
  const now = new Date("2026-12-15T12:00:00+01:00");
  it("does not take a day the source excludes from its range as stated", () => {
    expect(quoteStatedBySource("29. prosinca", "Od 27. do 30. prosinca, osim utorka, u 20 sati.", "date", now)).toBe(false);
    expect(quoteStatedBySource("28. prosinca", "Od 27. do 30. prosinca u 20 sati; 29. prosinca nema predstave.", "date", now)).toBe(false);
    expect(quoteStatedBySource("28. prosinca", "Od 27. do 30. prosinca u 20 sati, izuzev blagdana.", "date", now)).toBe(false);
    // without an exclusion the run's days are stated
    expect(quoteStatedBySource("28. prosinca", "Od 27. do 30. prosinca u 20 sati.", "date", now)).toBe(true);
  });
  it("does not read a deadline followed by another date as a span", () => {
    expect(sourceDates("Prijave do 5. prosinca do 1. siječnja", now)).not.toContain("2026-12-20");
    expect(sourceDates("Prijave do 5.12. do 1.1.", now)).not.toContain("2026-12-20");
  });
  it("dates a yearless per-night quote by the day the source states, not on its own (CodeRabbit #34)", () => {
    const january = new Date("2027-01-15T12:00:00+01:00");
    const source = "Od 30. prosinca do 2. siječnja u 20 sati.";
    expect(quoteDates("31. prosinca", source, january)).toEqual(["2026-12-31"]);
    expect(quoteStatedBySource("31. prosinca", source, "date", january)).toBe(true);
    // a quote with its own year keeps it, and a day the source does not state is still refused
    expect(quoteDates("31. prosinca 2027.", source, january)).toEqual(["2027-12-31"]);
    expect(quoteStatedBySource("3. siječnja", source, "date", january)).toBe(false);
  });
  it("dates a yearless run across the new year from its closing day when read in January", () => {
    const january = new Date("2027-01-15T12:00:00+01:00");
    expect(sourceDates("od 30. prosinca do 2. siječnja", january)).toEqual(["2026-12-30", "2026-12-31", "2027-01-01", "2027-01-02"]);
    expect(sourceDates("30.12.-2.1.", january)).toEqual(["2026-12-30", "2026-12-31", "2027-01-01", "2027-01-02"]);
  });
});
