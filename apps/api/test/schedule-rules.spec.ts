import { exhibitionRange, overnightEnd, repairCandidateSchedule, scheduleIssues, scheduleKind } from "../src/schedule/schedule-rules";
import { settleCandidates } from "../src/ai-parser/candidate-filters";
import type { ParsedSourceResult } from "../src/ai-parser/ai-event-parser.service";

const exhibition = {
  title: "Izložba „Tragovi” Ane Horvat", description: "Otvorenje izložbe je u četvrtak. Izložba ostaje otvorena do kraja veljače.",
  startsAt: "2027-01-07T17:00:00.000Z", endsAt: "2027-02-28T17:00:00.000Z", isAllDay: false, category: "izlozbe",
};
const codes = (input: object) => scheduleIssues({ createdAt: new Date("2026-12-20T10:00:00Z"), ...input } as never).map((issue) => issue.code);

describe("what kind of schedule an event has", () => {
  it.each([
    ["permanent", { title: "Stalni postav Muzeja Slavonije", description: "" }],
    ["exhibition", exhibition],
    ["recurring", { title: "Kreativne radionice", description: "Radionice se održavaju svake srijede.", startsAt: "2027-01-06T17:00:00Z", endsAt: "2027-03-31T18:00:00Z" }],
    ["performances", { title: "Orašar", description: "", occurrences: [{ startsAt: "2027-01-02T18:00:00Z" }, { startsAt: "2027-01-03T18:00:00Z" }] }],
    ["festival", { title: "Zimski festival", description: "", startsAt: "2027-01-08T09:00:00Z", endsAt: "2027-01-10T20:00:00Z" }],
    ["single", { title: "Koncert", description: "", startsAt: "2027-01-08T19:00:00Z" }],
  ])("%s", (kind, input) => { expect(scheduleKind(input as never)).toBe(kind); });
});

describe("an exhibition that opens at 18:00 and hangs for weeks", () => {
  it("becomes a range of whole days, with the opening hour kept in the text", () => {
    expect(exhibitionRange(exhibition)).toMatchObject({
      startsAt: "2027-01-06T23:00:00.000Z", endsAt: "2027-02-28T22:59:00.000Z", isAllDay: true,
      description: `${exhibition.description}\n\nOtvorenje: 07.01.2027. u 18:00.`,
    });
  });
  it("does not repeat an hour the text already gives", () => {
    expect(exhibitionRange({ ...exhibition, description: "Otvorenje je 7. siječnja u 18:00 sati." })?.description).toBeUndefined();
  });
  it.each([
    ["one evening's opening", { endsAt: "2027-01-07T19:00:00.000Z" }],
    ["one already entered in days", { isAllDay: true }],
    ["one with its own list of dates", { occurrences: [{ startsAt: "2027-01-07T17:00:00.000Z" }] }],
    ["a festival of several days", { title: "Zimski festival", description: "", category: "glazba" }],
    ["a permanent display", { title: "Stalna izložba grada" }],
    ["a weekend with a new line-up", { title: "Nova postava – rock vikend", description: "", category: "glazba", endsAt: "2027-01-10T01:00:00.000Z" }],
    ["workshops beside an exhibition", { title: "Radionice uz izložbu" }],
    ["two days, which a person decides", { endsAt: "2027-01-09T17:00:00.000Z" }],
  ])("leaves alone %s", (_name, over) => { expect(exhibitionRange({ ...exhibition, ...over })).toBeNull(); });
});

describe("candidates are set right before anybody reviews them", () => {
  const candidate = { ...exhibition, warnings: [], missingFields: [] };
  it("in every intake path, once", () => {
    const parsed = settleCandidates({ sourceUrl: "", sourceType: "single", candidates: [{ ...candidate, startsAt: "2099-01-07T17:00:00.000Z", endsAt: "2099-02-28T17:00:00.000Z" }] } as unknown as ParsedSourceResult);
    expect(parsed.candidates[0]).toMatchObject({ isAllDay: true });
    expect(parsed.candidates[0].warnings).toHaveLength(1);
    expect(settleCandidates(parsed).candidates[0].warnings).toHaveLength(1);
  });
  it("a party from 22:00 to 04:00 ends the next morning, across the change to summer time too", () => {
    expect(overnightEnd({ startsAt: "2027-01-08T21:00:00Z", endsAt: "2027-01-08T03:00:00Z" })?.toISOString()).toBe("2027-01-09T03:00:00.000Z");
    expect(overnightEnd({ startsAt: "2027-03-27T21:00:00Z", endsAt: "2027-03-27T03:00:00Z" })?.toISOString()).toBe("2027-03-28T02:00:00.000Z");
    expect(overnightEnd({ startsAt: "2027-01-08T19:00:00Z", endsAt: "2027-01-08T17:00:00Z" })).toBeNull();
  });
  it("every night of a run ends the next morning", () => {
    const [night] = repairCandidateSchedule({ ...candidate, title: "Party", category: "nocni-zivot", occurrences: [{ startsAt: "2099-01-08T21:00:00Z", endsAt: "2099-01-08T03:00:00Z" }] }).occurrences!;
    expect(night.endsAt).toBe("2099-01-09T03:00:00.000Z");
  });
  it("one already decided is not touched", () => {
    const decided = { ...candidate, _status: "created" };
    expect(repairCandidateSchedule(decided)).toBe(decided);
  });
});

describe("stored events whose schedule needs a person", () => {
  const event = { title: "Koncert", description: "", startsAt: "2027-01-08T19:00:00Z", endsAt: null, isAllDay: false };
  it("asks about an exhibition in one long slot and a class entered as one", () => {
    expect(codes(exhibition)).toEqual(["exhibition_timed"]);
    expect(codes({ title: "Joga za početnike", description: "Utorkom i četvrtkom.", startsAt: "2027-01-05T17:00:00Z", endsAt: "2027-03-30T18:00:00Z" })).toEqual(["recurring_range"]);
  });
  it("sees a date the text contradicts, in another month as well (#1743)", () => {
    expect(codes({ ...event, description: "Vidimo se 30. siječnja 2027. u centru." })).toEqual(["date_text_conflict"]);
    expect(codes({ ...event, description: "Koncert je 8. siječnja 2027." })).toEqual([]);
  });
  it.each([
    ["a founding year", "Društvo je osnovano 12.5.2014."],
    ["an entry deadline", "Prijave traju do 5.1.2027."],
    ["an advance sale", "Pretprodaja počinje 2.1.2027."],
  ])("does not mistake %s for the event's date", (_name, description) => { expect(codes({ ...event, description })).toEqual([]); });
  it("sees another hour in the text, not the hour the doors open", () => {
    expect(codes({ ...event, description: "Početak je u 19:00." })).toEqual(["time_text_conflict"]);
    expect(codes({ ...event, description: "Vrata se otvaraju u 19:00." })).toEqual([]);
    expect(codes({ ...event, description: "Početak je u 20:00." })).toEqual([]);
  });
});
