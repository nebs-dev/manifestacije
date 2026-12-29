import { addressDay, earlierEdition, tooOldToAsk } from "../src/monitored-sources/old-announcements";
import { readOwnPage } from "../src/monitored-sources/detail-page";
import { sortOut, blankCandidate, type Discovered } from "../src/monitored-sources/listing-reader";
import { NO_YEAR } from "../src/monitored-sources/detail-page";
import { AiEventParserService } from "../src/ai-parser/ai-event-parser.service";

const now = new Date("2026-12-27T10:00:00+01:00");
const parser = new AiEventParserService();
const url = "https://muzej.example/objava";
const page = (title: string, text: string, posted?: string, at = url) => readOwnPage(`<html><head><title>${title}</title>${posted ? `<meta property="article:published_time" content="${posted}T10:00:00+01:00">` : ""}</head><body><main><h1>${title}</h1><p>${text}</p></main></body></html>`, at, (html) => parser.textForFingerprint(html), { title, now });
const filler = "Muzej poziva sve ljubitelje glazbe i povijesti na druženje u svojim prostorima, uz bogat program za sve uzraste.";

describe("an announcement put up long ago that names no day still to come", () => {
  it("is not asked about, nor shown", () => {
    expect(page("Koncert u muzeju", filler, "2025-05-12")).toMatchObject({ stale: true, fragment: null });
    expect(page("Koncert u muzeju", filler, undefined, "https://muzej.example/2025/05/12/koncert-u-muzeju")).toMatchObject({ stale: true, fragment: null });
  });
  it("is still an event when it names a day ahead, however old it is", () => {
    expect(page("Koncert u muzeju", `${filler} Koncert je 15. siječnja 2027. u 19 sati.`, "2025-05-12")).toMatchObject({ detail: { startsAt: "2027-01-15T19:00:00+01:00" } });
    expect(page("Koncert u muzeju", `${filler} Koncert je 15. siječnja 2027. u 19 sati, a repriza 22. siječnja 2027. u 20 sati.`, "2025-05-12").stale).toBeUndefined();
  });
  it("is kept while it is recent, or where nobody says how old it is", () => {
    expect(page("Koncert u muzeju", filler, "2026-12-15").stale).toBeUndefined();
    expect(page("Koncert u muzeju", filler).stale).toBeUndefined();
  });
  it("is given longer when it is an exhibition", () => {
    expect(page("Izložba: Priča o Zemlji", filler, "2026-09-20").stale).toBeUndefined();
    expect(page("Koncert u muzeju", filler, "2026-09-20").stale).toBe(true);
    expect(page("Izložba: Priča o Zemlji", filler, "2026-02-09").stale).toBe(true);
  });
  it("counts from the day, not from the hour", () => {
    expect([tooOldToAsk("2026-10-28", "Koncert", now), tooOldToAsk("2026-10-27", "Koncert", now), tooOldToAsk(undefined, "Koncert", now)]).toEqual([false, true, false]);
  });
  it.each([["https://a.example/2024/03/09/koncert", "2024-03-09"], ["https://a.example/2024/3/koncert", undefined], ["https://a.example/2024/13/45/koncert", undefined], ["https://a.example/koncert", undefined]])("reads the day of %s", (address, day) => expect(addressDay(address)).toBe(day));
});

describe("a title that names an earlier year", () => {
  const candidate = (title: string, over: Partial<Discovered> = {}): Discovered => ({ ...blankCandidate(url), title, ...over });
  const kept = (title: string, over: Partial<Discovered> = {}, at = now) => sortOut([candidate(title, over)], at);
  const assumed = { startsAt: "2026-12-31T00:00:00+01:00", isAllDay: true, warnings: [NO_YEAR] };

  it("puts last year's New Year's Eve on no other evening", () => {
    expect(kept("Doček Nove 2026. godine", assumed)).toMatchObject({ candidates: [], leftOut: [{ reason: "ranije izdanje: naslov navodi godinu koja je prošla" }] });
    expect(kept("Doček Nove 2026. godine").candidates).toEqual([]);
    expect(kept("Doček Nove 2027. godine", assumed).candidates).toHaveLength(1);
  });
  it("leaves the day the source states in full to the source", () => expect(kept("Doček Nove 2026. godine", { ...assumed, warnings: [] }).candidates).toHaveLength(1));
  it("leaves out an undated or half-dated edition of a year gone by", () => {
    expect(kept("Ljeto u muzeju 2025").candidates).toEqual([]);
    expect(kept("FIBVALE 2024.", assumed).candidates).toEqual([]);
    expect(kept("Ljeto u muzeju 2026").candidates).toHaveLength(1);
    expect(kept("Ljeto u muzeju 2027").candidates).toHaveLength(1);
  });
  it("does not judge by its name an entry whose own page is still to be read", () => {
    const listing = "https://muzej.example/dogadanja", read = (over: Partial<Discovered> = {}) => sortOut([candidate("World Press Photo 2025", over)], now, listing).candidates;
    expect(read()).toHaveLength(1);
    expect(read({ sourceUrl: listing })).toEqual([]);
    expect(read(assumed)).toEqual([]);
  });
  it("lets last year's name stand in the first two months, and for exhibitions", () => {
    const january = new Date("2027-01-10T10:00:00+01:00"), april = new Date("2027-04-10T10:00:00+02:00");
    expect(earlierEdition({ title: "Advent u Osijeku 2026." }, january)).toBe(false);
    expect(earlierEdition({ title: "Advent u Osijeku 2026." }, april)).toBe(true);
    expect(earlierEdition({ title: "Izložba: Fotografija godine 2026." }, april)).toBe(false);
  });
  it.each(["Retrospektiva 2010 – 2020", "Sezona 2025./2026.", "Sezona 2025/26: Hamlet", "2001: Odiseja u svemiru", "Blade Runner 2049", "Obljetnica 1991. godine", "Obljetnica potresa 2020. godine", "Sjećanje na 2020.", "10 godina od 2015."])("%s names no earlier edition", (title) => expect(earlierEdition({ title }, now)).toBe(false));
  it("reads New Year's Eve named by both years as the evening between them", () => {
    expect(earlierEdition({ title: "Doček Nove godine 2026./2027." }, now)).toBe(false);
    expect(earlierEdition({ title: "Doček Nove godine 2025./2026." }, now)).toBe(true);
  });
  it("says nothing about a film", () => expect(earlierEdition({ title: "Zagreb 2015", category: "film" }, now)).toBe(false));
});
