import { DuplicatesService } from "../src/duplicates/duplicates.service";
import { DuplicateInput, DuplicateRecord, duplicateSlots, matchDuplicate, normalizeDuplicateText } from "../src/duplicates/duplicate-matching";
import { retainCandidateDecisions } from "../src/ai-parser/candidate-filters";

const event = (over: Partial<DuplicateRecord> = {}): DuplicateRecord => ({
  id: 7, title: "Đurđevačka čarobna večer", slug: "vecer", status: "PUBLISHED", publishedAt: new Date(),
  startsAt: "2026-07-10T20:00:00+02:00", endsAt: "2026-07-10T23:00:00+02:00", cityId: 1, cityName: "Đurđevac",
  venue: { name: "Dvorana Šuma" }, organizerId: 2, ...over,
});
const input = (over: Partial<DuplicateInput> = {}): DuplicateInput => ({ title: "Durdevacka carobna vecer", startsAt: "2026-07-10T18:00:00Z", cityName: "Durdevac", venueName: "Dvorana Suma", ...over });
describe("shared deterministic duplicate matching", () => {
  // Production, December 2026: Đakovo's concert programme was entered twice,
  // once as "Koncert – <performer>" and once as "<performer>". With a two-word
  // title the word "Koncert" alone cut the similarity to 50 %, under the 70 %
  // threshold, so the pair was never flagged.
  it.each([
    ["Koncert – Kune", "Kune"],
    ["Koncert – Podrumski bećari", "Podrumski bećari"],
    ["Koncert: Marija Radonić & Libreto Band", "Marija Radonić i Libreto band"],
  ])("flags %j and %j at the same place and time, and says why", (a, b) => {
    const match = matchDuplicate(input({ title: a, startsAt: "2026-12-30T18:30:00Z" }), event({ title: b, startsAt: "2026-12-30T19:30:00+01:00", endsAt: null }));
    expect(match).not.toBeNull();
    expect(match?.reasons).toContain("Naslov se podudara bez općenitih riječi (npr. „koncert”)");
  });
  it.each([
    ["two different performers on one programme", "Koncert – Kune", "Koncert – Psihomodo pop"],
    ["a generic title against a named one", "Koncert", "Koncert – Kune"],
    ["two different holidays in one town", "Advent u Belišću", "Badnjak u Belišću"],
    ["two different kinds of event about one subject", "Festival vina", "Sajam vina"],
    ["a cinema and a workshop for the same audience", "Kino za djecu", "Radionica za djecu"],
  ])("does not flag %s", (_name, a, b) => {
    expect(matchDuplicate(input({ title: a, startsAt: "2026-12-30T18:30:00Z", cityName: "Belišće" }), event({ title: b, cityName: "Belišće", startsAt: "2026-12-30T19:30:00+01:00", endsAt: null }))).toBeNull();
  });
  it("handles Unicode/diacritics and near-identical distinctive titles", () => {
    expect(normalizeDuplicateText("ČĆ ĐŠŽ – café 東京")).toBe("cc dsz cafe 東京");
    expect(new DuplicatesService({} as never).titleSimilarity("Večer Đakovo", "Vecer Dakovo")).toBe(1);
    expect(matchDuplicate(input(), event())?.reasons).toContain("Podudaranje mjesta");
    expect(matchDuplicate(input({ title: "Koncert Đurđevačka čarobna večer" }), event())).not.toBeNull();
  });
  it.each([
    ["another date", { startsAt: "2026-07-11T18:00:00Z" }],
    ["next weekly occurrence", { startsAt: "2026-07-17T18:00:00Z" }],
    ["separate performance", { startsAt: "2026-07-10T20:00:00Z" }],
    ["different city", { cityName: "Osijek" }],
    ["different venue", { venueName: "Drugo kazalište" }],
    ["missing date", { startsAt: undefined }],
    ["ambiguous timezone", { startsAt: "2026-07-10T20:00:00" }],
    ["unrelated title", { title: "Tommy Emmanuel" }],
  ] as [string, Partial<DuplicateInput>][])("does not flag %s", (_name, over) => {
    expect(matchDuplicate(input(over), event())).toBeNull();
  });
  it("does not let a source URL override venue/date conflicts or generic city/day matches", () => {
    expect(matchDuplicate(input({ venueName: "Mala dvorana", address: "Trg 1" }), event({ venue: { name: "Velika dvorana", address: "Trg 1" } }))).toBeNull();
    expect(matchDuplicate(input({ sourceUrl: "https://example.test", venueName: "Drugo kazalište" }), event({ sourceUrl: "https://example.test" }))).toBeNull();
    expect(matchDuplicate(input({ sourceUrl: "https://example.test", startsAt: "2026-07-11T18:00:00Z" }), event({ sourceUrl: "https://example.test" }))).toBeNull();
    expect(matchDuplicate(input({ title: "Jazz večer", venueName: undefined }), event({ title: "Jazz večer", venue: null }))).toBeNull();
    expect(matchDuplicate(input({ title: "Jazz večer" }), event({ title: "Jazz večer" }))).not.toBeNull();
  });
  it.each(["DRAFT", "PENDING_REVIEW", "ARCHIVED"])("considers relevant %s records", status => {
    expect(matchDuplicate(input(), event({ status }))).not.toBeNull();
  });
  it.each([{ status: "REJECTED" }, { status: "ARCHIVED", publishedAt: null }])("excludes inactive %j", over => {
    expect(matchDuplicate(input(), event(over))).toBeNull();
  });
  it.each([
    ["2026-01-10T20:00:00+01:00", "2026-01-10T19:00:00Z"], ["2026-07-10T20:00:00+02:00", "2026-07-10T18:00:00Z"],
    ["2026-03-29T03:00:00+02:00", "2026-03-29T01:00:00Z"], ["2026-10-25T02:00:00+01:00", "2026-10-25T01:00:00Z"],
    ["2027-01-01T00:10:00+01:00", "2026-12-31T23:10:00Z"],
  ])("compares instants across CET/CEST/DST/year boundaries %s", (startsAt, utc) => {
    expect(matchDuplicate(input({ startsAt: utc }), event({ startsAt, endsAt: null }))).not.toBeNull();
  });
  it("does not equate two performances inside the repeated DST hour", () => {
    expect(matchDuplicate(input({ startsAt: "2026-10-25T02:00:00+01:00" }), event({ startsAt: "2026-10-25T02:00:00+02:00", endsAt: null }))).toBeNull();
  });
  it("matches overnight and genuine multi-day/all-day schedules", () => {
    const overnight = event({ startsAt: "2026-07-10T23:50:00+02:00", endsAt: "2026-07-11T02:00:00+02:00" });
    expect(matchDuplicate(input({ startsAt: "2026-07-11T00:05:00+02:00" }), overnight)).not.toBeNull();
    expect(matchDuplicate(input({ startsAt: "2026-07-11T10:00:00+02:00" }), overnight)).toBeNull();
    expect(matchDuplicate(input({ startsAt: "2026-07-12T18:00:00Z" }), event({ endsAt: "2026-07-13T18:00:00Z" }))).not.toBeNull();
    expect(matchDuplicate(input({ isAllDay: true, startsAt: "2026-07-10T00:00:00+02:00" }), event())).not.toBeNull();
  });
  it("compares actual occurrence slots, never an envelope, and checks later weekly creations", () => {
    const series = event({ endsAt: "2026-07-17T23:00:00+02:00", occurrences: [{ startsAt: "2026-07-10T18:00:00Z" }, { startsAt: "2026-07-17T18:00:00Z" }] });
    expect(matchDuplicate(input({ startsAt: "2026-07-12T18:00:00Z" }), series)).toBeNull();
    expect(matchDuplicate(input({ startsAt: "2026-07-17T18:00:00Z" }), series)?.startsAt.toISOString()).toBe("2026-07-17T18:00:00.000Z");
    expect(matchDuplicate(input({ repeatWeeklyUntil: "2026-07-24T18:00:00Z" }), event({ startsAt: "2026-07-17T18:00:00Z", endsAt: null }))).not.toBeNull();
    expect(duplicateSlots(input({ repeatWeeklyUntil: "2099-07-24" }))).toHaveLength(52);
  });
  it("checks the same weekly days the creation makes: the last day included, the Zagreb time kept", () => {
    // The admin form sends the chosen last day as UTC midnight.
    const lastDay = duplicateSlots(input({ startsAt: "2027-01-08T19:00:00+01:00", endsAt: undefined, repeatWeeklyUntil: "2027-01-29T00:00:00.000Z" }));
    expect(lastDay.map((s) => s.start.toISOString())).toEqual(["2027-01-08T18:00:00.000Z", "2027-01-15T18:00:00.000Z", "2027-01-22T18:00:00.000Z", "2027-01-29T18:00:00.000Z"]);
    const acrossSummerTime = duplicateSlots(input({ startsAt: "2027-03-26T19:00:00+01:00", endsAt: undefined, repeatWeeklyUntil: "2027-04-02" }));
    expect(acrossSummerTime.map((s) => s.start.toISOString())).toEqual(["2027-03-26T18:00:00.000Z", "2027-04-02T17:00:00.000Z"]);
  });
  it("checks the series' own wall-clock times after the spring DST gap, start and end alike", () => {
    const gap = duplicateSlots(input({ startsAt: "2027-03-21T02:30:00+01:00", endsAt: undefined, repeatWeeklyUntil: "2027-04-04" }));
    expect(gap.map((s) => s.start.toISOString())).toEqual(["2027-03-21T01:30:00.000Z", "2027-03-28T01:30:00.000Z", "2027-04-04T00:30:00.000Z"]);
    const spanning = duplicateSlots(input({ startsAt: "2027-03-28T01:30:00+01:00", endsAt: "2027-03-28T04:30:00+02:00", repeatWeeklyUntil: "2027-04-04" }));
    expect(spanning.map((s) => [s.start.toISOString(), s.end.toISOString()])).toEqual([
      ["2027-03-28T00:30:00.000Z", "2027-03-28T02:30:00.000Z"], ["2027-04-03T23:30:00.000Z", "2027-04-04T02:30:00.000Z"],
    ]);
  });
});

describe("disclosure and no mutations", () => {
  it("discloses public/owned records and only a generic boolean for foreign private matches", async () => {
    const prisma = { event: { findMany: jest.fn().mockResolvedValue([event(), event({ id: 8, status: "DRAFT", organizerId: 99 }), event({ id: 9, status: "PENDING_REVIEW", organizerId: 1 })]) } };
    const service = new DuplicatesService(prisma as never), own = await service.check(input(), 1);
    expect(own.matches.map(row => row.id)).toEqual([7, 9]); expect(own.hiddenMatch).toBe(true);
    expect(own.matches[0].href).toBe("/eventi/vecer"); expect(own.matches[1].href).toBe("/organizer/events/9");
    expect(JSON.stringify(own)).not.toContain('"id":8');
    expect((await service.check(input())).matches.map(row => row.id)).toEqual([7, 8, 9]);
    expect(Object.keys(prisma.event)).toEqual(["findMany"]);
  });
  it("has no private record details/counts and makes no query for an incomplete schedule", async () => {
    const prisma = { event: { findMany: jest.fn().mockResolvedValue([event({ status: "DRAFT", organizerId: 99 })]) } };
    const service = new DuplicatesService(prisma as never);
    expect(await service.check(input(), 1)).toEqual({ matches: [], hiddenMatch: true });
    prisma.event.findMany.mockClear();
    expect(await service.check({ title: "Koncert" })).toEqual({ matches: [], hiddenMatch: false });
    expect(prisma.event.findMany).not.toHaveBeenCalled();
  });
  it("records every matched pair in one statement, lower id first, and none when nothing matches", async () => {
    // What the statement does to decided pairs is checked on PostgreSQL (content-quality.integration.spec.ts).
    const $queryRaw = jest.fn().mockResolvedValue([]);
    const detect = (found: unknown[]) => new DuplicatesService({ event: { findUnique: async () => event(), findMany: async () => found }, $queryRaw } as never).detectForEvent(7);
    await detect([event({ id: 8 }), event({ id: 3 })]);
    expect($queryRaw).toHaveBeenCalledTimes(1);
    const values = $queryRaw.mock.calls[0][1].values;
    expect(values).toEqual([3, 7, expect.any(Number), expect.stringContaining("Podudaranje naslova"), 7, 8, expect.any(Number), expect.stringContaining("Podudaranje naslova")]);
    await expect(detect([])).resolves.toEqual([]);
    expect($queryRaw).toHaveBeenCalledTimes(1);
  });
  it("retains source metadata and reviewed content/status/indexes during reparse", () => {
    const created = { title: "Đurđevačka večer", startsAt: "2026-07-10T18:00:00Z", _status: "created", _eventId: 7, custom: "reviewed" };
    const ignored = { title: "Druga večer", startsAt: "2026-07-17T18:00:00Z", _status: "ignored" };
    const previous = { sourceImageUrl: "https://image.test", custom: "kept", candidates: [created, ignored] };
    const retained = retainCandidateDecisions(previous, { sourceUrl: "https://source.test", sourceType: "batch", candidates: [{ ...created, _status: "pending" }, { title: "Novi", startsAt: "2026-07-24T18:00:00Z" }] } as never);
    expect(retained).toMatchObject({ sourceImageUrl: previous.sourceImageUrl, custom: "kept" });
    expect(retained.candidates.slice(0, 2)).toEqual([created, ignored]); expect(retained.candidates).toHaveLength(3);
  });
  it("keeps distinct same-title/time candidates at different venues separate during reparse", () => {
    const candidate = { title: "Čarobna večer", startsAt: "2026-07-10T18:00:00Z", city: "Đurđevac", venueName: "Mala dvorana", _status: "created", _eventId: 7 };
    const retained = retainCandidateDecisions({ candidates: [candidate] }, { candidates: [{ ...candidate, venueName: "Velika dvorana", _status: "pending" }] } as never);
    expect(retained.candidates).toHaveLength(2);
    expect(retained.candidates[0]).toEqual(candidate);
  });
});
