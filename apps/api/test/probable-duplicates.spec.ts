import { coreTitleSimilarity, matchDuplicate, probableDuplicate, sameName, type DuplicateInput, type DuplicateRecord } from "../src/duplicates/duplicate-matching";
import { findDuplicatePairs } from "../src/content-quality/content-quality";

const existing = (over: Partial<DuplicateRecord> = {}): DuplicateRecord => ({
  id: 1790, title: "Koncert – Podrumski bećari", slug: "koncert-podrumski-becari", status: "PUBLISHED", publishedAt: new Date(),
  startsAt: "2026-12-24T09:30:00Z", endsAt: null, cityId: 3, cityName: "Đakovo", address: "Ulica pape Ivana Pavla II.", venue: null, ...over,
});
const input = (over: Partial<DuplicateInput> = {}): DuplicateInput => ({
  title: "Podrumski bećari", startsAt: "2026-12-24T09:30:00Z", cityId: 3, cityName: "Đakovo", address: "Korzo", ...over,
});

describe("the same act entered twice with two spellings of the place (#1333/#1790)", () => {
  it("was missed by the entry-time check, and is now shown with the conflict spelled out", () => {
    expect(matchDuplicate(input(), existing())).toBeNull();
    const match = probableDuplicate(input(), existing());
    expect(match?.kind).toBe("place_conflict");
    expect(match?.reasons).toContain("Adresa se razlikuje: provjerite je li isto mjesto");
  });
  it.each([
    ["another act", { title: "Vlatka, Tonka & Jure" }],
    ["another evening", { startsAt: "2026-12-25T09:30:00Z" }],
    ["a later show the same day", { startsAt: "2026-12-24T18:30:00Z" }],
    ["another town", { cityId: 9, cityName: "Osijek" }],
  ])("stays silent for %s", (_name, over) => {
    expect(probableDuplicate(input(over), existing())).toBeNull();
  });
  it("two halls may each hold a \"Koncert\" at the same hour", () => {
    expect(probableDuplicate(input({ title: "Koncert" }), existing({ title: "Koncert" }))).toBeNull();
  });
  it("reads \"&\", \"i\" and a declined town the same way", () => {
    expect(probableDuplicate(input({ title: "Vlatka, Tonka i Jure u Đakovu", startsAt: "2026-12-24T18:30:00Z" }),
      existing({ title: "Koncert – Vlatka, Tonka & Jure", startsAt: "2026-12-24T18:30:00Z" }))).not.toBeNull();
  });
});

describe("a performance the longer event already lists", () => {
  const advent = existing({
    id: 1700, title: "Advent u Đakovu", address: "Korzo", startsAt: "2026-11-28T16:00:00Z", endsAt: "2026-12-31T23:00:00Z",
    description: "Na programu su Podrumski bećari, 24. prosinca u 10:30, a 30. prosinca nastupaju Kune.",
  });
  it("points at the programme", () => {
    const match = probableDuplicate(input({ title: "Koncert: Kune", startsAt: "2026-12-30T18:30:00Z" }), advent);
    expect(match).toMatchObject({ kind: "programme", reasons: ["Već je naveden u programu tog događaja"] });
  });
  it("finds the performance among separate occurrences too", () => {
    const series = { ...advent, endsAt: null, occurrences: [{ startsAt: "2026-12-24T09:30:00Z" }, { startsAt: "2026-12-30T18:30:00Z" }] };
    expect(probableDuplicate(input({ title: "Kune", startsAt: "2026-12-30T18:30:00Z" }), series)?.kind).toBe("programme");
    expect(probableDuplicate(input({ title: "Kune", startsAt: "2026-12-28T18:30:00Z" }), series)).toBeNull();
  });
  it.each([
    ["an act it does not name", { title: "Psihomodo pop", startsAt: "2026-12-30T18:30:00Z" }],
    ["a day outside its run", { title: "Kune", startsAt: "2027-02-01T18:30:00Z" }],
    ["a generic label", { title: "Koncert", startsAt: "2026-12-30T18:30:00Z" }],
    ["part of a name", { title: "Bećari", startsAt: "2026-12-24T09:30:00Z", cityName: "Osijek", cityId: 9 }],
  ])("not for %s", (_name, over) => {
    expect(probableDuplicate(input(over), advent)).toBeNull();
  });
});

describe("source addresses and years", () => {
  it("knows one page behind two addresses", () => {
    const match = matchDuplicate(input({ address: undefined, sourceUrl: "https://www.tz.hr/koncert/?utm_source=fb" }), existing({ address: null, sourceUrl: "http://tz.hr/koncert" }));
    expect(match?.reasons).toContain("Ista poveznica izvora");
  });
  it("does not let the edition's year hide a match", () => {
    expect(coreTitleSimilarity("Advent u Našicama 2026", "Advent u Našicama", "Našice")).toBe(1);
  });
});

it("the quality screen finds the same pairs as the entry form", () => {
  const row = (over: object) => ({ ...existing(), description: "", isFree: null, priceText: null, ticketUrl: null, sourceUrl: null, imageUrl: null, lat: null, lng: null, sourceType: "MANUAL",
    organizerId: null, createdAt: new Date(), city: { name: "Đakovo", slug: "dakovo" }, organizer: null, category: null, categories: [], occurrences: [], isAllDay: false,
    startsAt: new Date("2026-12-24T09:30:00Z"), endsAt: null, ...over }) as never;
  const pairs = findDuplicatePairs([row({ id: 1790 }), row({ id: 1333, title: "Podrumski bećari", address: "Korzo" })]);
  expect(pairs).toHaveLength(1);
});

describe("one hall written with its initials", () => {
  const show = (venueName: string, held: string, city = "Osijek") => matchDuplicate(input({ title: "Grofica Marica", cityName: city, cityId: 4, address: "", venueName }), existing({ title: "Opereta – Grofica Marica", cityName: city, cityId: 4, address: null, venue: { name: held } }));
  it("is the same hall", () => {
    expect(show("HNK Osijek", "Hrvatsko narodno kazalište u Osijeku")?.score).toBeGreaterThanOrEqual(0.8);
    expect(show("Hrvatsko narodno kazalište u Osijeku", "HNK")).not.toBeNull();
  });
  it.each([["GKO Osijek", "Hrvatsko narodno kazalište u Osijeku"], ["HNK mala scena", "Hrvatsko narodno kazalište u Osijeku"], ["Klub", "Kulturni laboratorij umjetničkih boema"]])("%s is not %s", (a, b) => { expect(show(a, b)).toBeNull(); });
});

describe("two names of one event", () => {
  it.each([
    ["Koncert – Podrumski bećari", "Podrumski bećari", true],
    ["Advent u Đakovu 2026", "Advent u Đakovu", true],
    ["Čudesna šuma", "Čudesna šuma, dječja predstava", true],
    ["Koncert", "Koncert", true],
    ["Kino Urania dječji film Snježna kraljica", "Kino Urania dječji film Snježna družina", false],
    ["Shrek", "Shrek 2", false],
    ["Radionica keramike, 1. grupa", "Radionica keramike, 2. grupa", false],
  ])("%s / %s: %s", (a, b, same) => {
    expect(sameName(a, b, "Đakovo")).toBe(same);
    expect(sameName(b, a, "Đakovo")).toBe(same);
  });
});

describe("a title that repeats the place", () => {
  const show = (over: Partial<DuplicateRecord>) => existing({ id: 1550, title: "Prljavo kazalište - Osijek", cityId: 1, cityName: "Osijek", address: null, startsAt: "2027-02-13T19:00:00Z", ...over });
  const said = (over: Partial<DuplicateInput>): DuplicateInput => ({ cityName: "Osijek", startsAt: "2027-02-13T19:00:00Z", ...over });
  it("is compared without the hall it stands in", () => {
    expect(probableDuplicate(said({ title: "Dvorana Gradski vrt: Koncert Prljavo kazalište", venueName: "Dvorana Gradski vrt, Osijek" }), show({}))).toMatchObject({ kind: "same", certain: true });
    expect(probableDuplicate(said({ title: "Prljavo kazalište u Gradskom vrtu", venueName: "Dvorana Gradski vrt" }), show({ venue: { name: "Dvorana Gradski vrt" } }))).toMatchObject({ kind: "same", certain: true });
    expect(probableDuplicate(said({ title: "Novogodišnji koncert 2026. u Hrvatskom narodnom kazalištu Osijek", venueName: "Hrvatsko narodno kazalište" }),
      show({ title: "Novogodišnji koncert", venue: { name: "Hrvatsko narodno kazalište u Osijeku" } }))).toMatchObject({ kind: "same", certain: true });
  });
  it("still tells two acts in one hall apart", () => {
    const match = probableDuplicate(said({ title: "Dvorana Gradski vrt: Koncert Nina Badrić", venueName: "Dvorana Gradski vrt" }), show({ title: "Dvorana Gradski vrt: Koncert Prljavo kazalište", venue: { name: "Dvorana Gradski vrt" } }));
    expect(match?.certain ?? false).toBe(false);
    // One word of the hall in a title is no mention of the hall.
    expect(coreTitleSimilarity("Jurski park", "Jurski svijet", "Osijek", ["Gradski park"])).toBe(0.5);
  });
  it("keeps a title that is nothing but the place", () => {
    expect(coreTitleSimilarity("Muzej Slavonije", "Muzej Slavonije", "Osijek", ["Muzej Slavonije"])).toBe(1);
  });
  it("does not take a town for a hall", () => {
    const race = show({ title: "Novogodišnja utrka", venue: { name: "Promenada" } });
    expect(probableDuplicate(said({ title: "Osijek: Novogodišnja utrka", venueName: "Osijek" }), race)).toMatchObject({ kind: "same", certain: false });
    // The same edition at the same hour needs no hall.
    expect(probableDuplicate(said({ title: "Osijek: 44. Novogodišnja utrka", venueName: "Osijek" }), show({ title: "44. Novogodišnja utrka", venue: { name: "Promenada" } }))).toMatchObject({ kind: "same", certain: true });
  });
  it("lets the halls tell two events apart when they are two halls", () => {
    expect(probableDuplicate(said({ title: "Dom kulture Retfala: Dječja igraonica", venueName: "Dom kulture Retfala" }), show({ title: "Gradska galerija Osijek: Dječja igraonica", venue: { name: "Gradska galerija Osijek" } }))).toBeNull();
  });
  it.each<[string, Partial<DuplicateInput>, Partial<DuplicateRecord>]>([
    ["a hall only one of them names", { title: "Doček Nove godine", venueName: "Osijek" }, { title: "Doček Nove godine – Dvorana Gradski vrt", venue: { name: "Dvorana Gradski vrt" } }],
    ["no hall in either", { title: "Božićni koncert" }, { title: "Božićni koncert" }],
    ["two addresses", { title: "Gradska knjižnica: Radionica origamija", venueName: "Gradska knjižnica", address: "Europska avenija 24" }, { title: "Radionica origamija", address: "Trg slobode 1" }],
    ["a number that is the hall's and the film's", { title: "Dvorana 2: Shrek 2", venueName: "Dvorana 2" }, { title: "Shrek", venue: { name: "Dvorana 2" } }],
    ["two halls of one house", { title: "Sajam cvijeća", venueName: "Dvorana A" }, { title: "Sajam cvijeća", venue: { name: "Dvorana" } }],
    ["a whole-day event with no hall", { title: "Advent u Osijeku", isAllDay: true }, { title: "Advent u Tvrđi", isAllDay: true, venue: { name: "Tvrđa" } }],
  ])("is never certain with %s", (_name, a, b) => {
    expect(probableDuplicate(said(a), show(b))?.certain ?? false).toBe(false);
  });
});
