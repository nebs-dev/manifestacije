import { differencesFrom, isCancelled, sameTerms, type Held } from "../src/monitored-sources/source-differences";

const held = (over: Partial<Held> = {}): Held => ({ title: "Koncert tamburaša", startsAt: "2027-01-08T18:00:00Z", endsAt: null, isAllDay: false, cityName: "Đakovo", venueName: "Dom kulture", address: "Trg 1", priceText: "5 €", isFree: false, ...over });

describe("whether a source speaks of the terms an event has", () => {
  const day = (startsAt: string, endsAt?: string) => ({ startsAt, endsAt, isAllDay: true });
  it.each([
    ["the same hour", {}, {}, true],
    ["half an hour later", { startsAt: "2027-01-08T18:30:00Z" }, {}, false],
    ["only the day", { startsAt: "2027-01-07T23:00:00Z" }, {}, true],
    ["an hour we do not have", {}, day("2027-01-07T23:00:00Z"), false],
    ["a day within a longer event", day("2027-01-07T23:00:00Z"), day("2027-01-04T23:00:00Z", "2027-01-12T22:59:00Z"), true],
    ["the day after it ended", day("2027-01-12T23:00:00Z"), day("2027-01-04T23:00:00Z", "2027-01-12T23:00:00Z"), false],
    ["one of our two nights", {}, { occurrences: [{ startsAt: "2027-01-08T18:00:00Z" }, { startsAt: "2027-01-09T18:00:00Z" }] }, true],
    ["a night more than ours", { occurrences: [{ startsAt: "2027-01-08T18:00:00Z" }, { startsAt: "2027-01-09T18:00:00Z" }] }, {}, false],
  ])("%s", (_name, stated, own, same) => { expect(sameTerms(held(stated), held(own))).toBe(same); });
});

describe("what a source now says differently", () => {
  it("is nothing for a gap or another wording", () => {
    expect(differencesFrom(held(), held({ priceText: "", isFree: null, venueName: "", address: null, title: "Koncert: tamburaša" }))).toEqual([]);
    expect(differencesFrom(held({ priceText: null }), held())).toEqual([]);
  });
  it("names each change", () => {
    expect(differencesFrom(held(), held({ startsAt: "2027-01-09T18:00:00Z", priceText: "8 €", venueName: "Gradska knjižnica" }))).toEqual(["termin", "mjesto „Gradska knjižnica”", "cijena „8 €”"]);
    expect(differencesFrom(held(), held({ title: "Koncert tamburaša – OTKAZANO" }))).toEqual(["prema izvoru je otkazano"]);
    expect(differencesFrom(held(), held({ title: "ODGOĐENO: Koncert tamburaša" }))).toEqual(["prema izvoru je odgođeno"]);
    expect(differencesFrom(held(), held({ title: "Predavanje o pčelama" }))).toEqual(["naslov „Predavanje o pčelama”"]);
  });
  it("sees an exhibition that was extended", () => {
    const show = { startsAt: "2027-01-07T23:00:00Z", isAllDay: true };
    expect(differencesFrom(held({ ...show, endsAt: "2027-01-20T22:59:00Z" }), held({ ...show, endsAt: "2027-02-10T22:59:00Z" }))).toEqual(["traje do 10.02.2027."]);
  });
  it("leaves the place to the match when two sources word it in two ways", () => {
    expect(differencesFrom(held(), held({ venueName: "Hrvatski dom" }), { place: false })).toEqual([]);
  });
  it("knows the word, not a part of another", () => { expect([isCancelled("OTKAZANO: Koncert"), isCancelled("Neotkazano")]).toEqual([true, false]); });
});
