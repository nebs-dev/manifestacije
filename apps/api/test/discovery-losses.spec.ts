import { AiEventParserService } from "../src/ai-parser/ai-event-parser.service";
import { sourceTimes } from "../src/ai-parser/date-evidence";
import { probableDuplicate, type DuplicateRecord } from "../src/duplicates/duplicate-matching";
import { factsIn } from "../src/enrichment/facts";
import { readDateField, readTimeField } from "../src/monitored-sources/date-field";
import { eventDay, readOwnPage } from "../src/monitored-sources/detail-page";
import { blankCandidate, candidateFromQuotes, readListing, upcomingBlocks } from "../src/monitored-sources/listing-reader";
import { MonitoredSourcesService } from "../src/monitored-sources/monitored-sources.service";
import { notAnEvent } from "../src/monitored-sources/not-an-event";
import { differencesFrom, isCancelled, isPostponed } from "../src/monitored-sources/source-differences";

/** An event that vanishes without a word is the worst a check can do: nobody misses what nobody was shown. */
const parser = new AiEventParserService();
const now = new Date("2026-12-26T09:00:00Z");
const textOf = (html: string) => parser.textForFingerprint(html);
const blocks = (lines: string[], known: Parameters<typeof upcomingBlocks>[2] = [], when = now) => upcomingBlocks(lines, when, known).blocks.join("\n");
const clock = (iso: string) => new Date(iso).toISOString();

describe("a programme beside what the page already lists", () => {
  const advent = { title: "Advent u Osijeku", day: "2026-11-28", until: "2027-01-06" };
  it("is not covered by the run it belongs to", () => {
    const text = blocks(["Advent u Osijeku – program", "27. prosinca u 19 h Klapa Cambi", "28. prosinca u 20 h Vatra", "29. prosinca u 18 h Mali zbor"], [advent]);
    for (const act of ["Klapa Cambi", "Vatra", "Mali zbor"]) expect(text).toContain(act);
  });
  it("covers the run itself, told again", () => {
    expect(blocks(["Advent u Osijeku traje od 28. studenoga 2026. do 6. siječnja 2027.", "Dobro došli."], [advent])).toBe("");
  });
  it("does not hide a second event of the same day", () => {
    const known = [{ title: "Koncert Klape Cambi", day: "2026-12-27" }];
    expect(blocks(["Koncert Klape Cambi, 27. prosinca u 19 h", "Izložba starih razglednica, 27. prosinca u 20 h"], known)).toContain("razglednica");
    expect(blocks(["Koncert Klape Cambi", "27. prosinca u 19 h", "Izložba starih razglednica", "27. prosinca u 20 h"], known)).toContain("razglednica");
    expect(blocks(["Koncert Klape Cambi", "27. prosinca u 19 h"], known)).toBe("");
  });
  it("is read in January though its heading names last year, or years long gone", () => {
    const january = new Date("2027-01-02T09:00:00Z");
    expect(blocks(["Advent u Osijeku 2026.", "5. siječnja u 19 h koncert Klape Cambi"], [], january)).toContain("Cambi");
    expect(blocks(["Retrospektiva 2010 – 2020", "Otvorenje izložbe 15. siječnja u 19 h"], [], january)).toContain("Retrospektiva");
    expect(blocks(["Noć muzeja 2023", "27. siječnja u 19 h koncert"], [], january)).toBe("");
  });
  it("is not taken for a cookie notice when it bakes", () => {
    expect(blocks(["Radionica izrade božićnih kolačića 28. prosinca u 17 h"])).toContain("Radionica");
    expect(blocks(["Koristimo kolačiće za analitiku, ažurirano 28. prosinca 2026."])).toBe("");
  });
  it("is not paid for again because the weather or the day beside it changed", () => {
    const page = (weather: string) => blocks(["ponedjeljak, 28. prosinca 2026.", weather, "Obilježavanje obljetnice akcije u Pakracu", "28. prosinca 2026. u 09:30"]);
    expect(page("Umjereno oblačno · 7 ° / −1 ° · oborine 30 %")).toBe(page("Sunčano · 9 ° / 2 ° · oborine 20 %"));
    expect(page("Sunčano · 9 ° / 2 ° · oborine 20 %")).toContain("Pakracu");
    expect(blocks(["Subota, 26. prosinca 2026., Sveti Stjepan Sutra Sub 26 Sveti Stjepan", "Neradni dan", "Petak, 1. siječnja 2027., Nova godina Pet 1 Nova godina", "Neradni dan"])).toBe("");
  });
  it("says so when a line is too long to be read", () => {
    expect(upcomingBlocks([`28. prosinca 2026. u 19 h ${"program ".repeat(700)}`], now).more).toBe(true);
  });
  it("keeps three events of one day in one hall apart", () => {
    const prose = "Pozivamo vas na druženje uz glazbu i dobru volju. ".repeat(6).trim();
    const entry = (title: string) => [title, `${title}. ${prose}`, "Gradska knjižnica", "28. prosinca 2026.", "Saznaj više", "Prijave nisu potrebne.", "Dobro došli."];
    expect(blocks(["Kampanel", "Lampioni", "Slikovnice"].flatMap(entry))).toContain("Slikovnice");
  });
});

describe("two performances on one day", () => {
  it("stay two in a list of entries with one address", () => {
    const show = (hour: string) => `<div class="item"><h3><a href="/vaiana">Vaiana</a></h3><span class="date">27.12.2026. ${hour}</span></div>`;
    const page = readListing(`<html><body><main>${show("17:00")}${show("20:00")}${show("20:00")}</main></body></html>`, "https://izvor.example/program", textOf, parser, now);
    expect(page.candidates.map((candidate) => clock(candidate.startsAt)).sort()).toEqual(["2026-12-27T16:00:00.000Z", "2026-12-27T19:00:00.000Z"]);
  });
  it("are both read from „u 17 i 20 h”", () => {
    expect(sourceTimes("Predstava je u 17 i 20 h.")).toEqual(["17:00", "20:00"]);
    expect(sourceTimes("Kapacitet: 12 i 18 sati rada")).not.toEqual([]);
    expect(eventDay("Predstava Vaiana 27. prosinca 2026. u 17 i 20 h.", { now })).toMatchObject({ isAllDay: true, hourMissing: true });
  });
  it("are not a start and an end", () => {
    expect(readDateField("27.12.2026. 17:00 i 20:00", now)).toBeNull();
    expect(readTimeField("17:00 / 20:00")).toBeNull();
    expect(readDateField("27.12.2026. 17:00 - 20:00", now)).toMatchObject({ time: "17:00", endTime: "20:00" });
  });
  it("are two terms when a reader quotes them", () => {
    const text = "Predstava Vaiana 27. prosinca 2026. u 17:00 i 20:00.";
    const event = { title: "Predstava Vaiana", date: "27. prosinca 2026.", time: "17:00 i 20:00", until: "", place: "", price: "", free: "" };
    const card = candidateFromQuotes(event, { text }, blankCandidate("https://izvor.example/"), parser, now)!;
    expect(card.occurrences?.map((term) => clock(term.startsAt))).toEqual(["2026-12-27T16:00:00.000Z", "2026-12-27T19:00:00.000Z"]);
  });
  it("on two days are more than the one the page lists", () => {
    const service = new MonitoredSourcesService({} as never, parser, {} as never) as never as { isRepeated(a: object, b: object): boolean };
    const base = { ...blankCandidate("https://izvor.example/"), title: "Vaiana", city: "Osijek" };
    const [first, second] = ["2026-12-27T18:00:00+01:00", "2026-12-28T18:00:00+01:00"];
    const listed = { ...base, startsAt: first }, told = { ...base, startsAt: first, occurrences: [first, second].map((startsAt) => ({ startsAt, endsAt: null, isAllDay: false })) };
    expect(service.isRepeated(told, listed)).toBe(false);
    expect(service.isRepeated({ ...base, startsAt: first }, listed)).toBe(true);
  });
});

describe("the hour and the day a text states", () => {
  it("opens with the first of „od 20 do 22 sata”", () => {
    expect(sourceTimes("Koncert od 20 do 22 sata")[0]).toBe("20:00");
    expect(eventDay("Koncert 27. prosinca 2026. od 20 do 22 sata.", { now })).toMatchObject({ startsAt: "2026-12-27T20:00:00+01:00" });
  });
  it("is not over when the line about applying names a day ahead", () => {
    const text = "Radionica za djecu 15. siječnja 2027. u 18 h uz obveznu prijavu.\nPrva radionica održana je 10. prosinca 2026.";
    expect(eventDay(text, { now })).toBeNull();
    expect(eventDay("Prva radionica održana je 10. prosinca 2026.", { now })).toBe("over");
  });
});

describe("two events that share a name", () => {
  const same = (a: object, b: object) => probableDuplicate({ cityName: "Osijek", venueName: "Dječje kazalište", ...a }, { id: 1, slug: "", status: "PUBLISHED", cityName: "Osijek", venueName: "Dječje kazalište", ...b } as DuplicateRecord);
  const day = { startsAt: "2026-12-28T00:00:00+01:00", isAllDay: true };
  it("a workshop about a play is not the play", () => {
    expect(same({ title: "Radionica: Snježna kraljica", ...day }, { title: "Snježna kraljica", startsAt: "2026-12-28T18:00:00+01:00" })?.certain).not.toBe(true);
    expect(same({ title: "Radionica: Blago tavana", ...day }, { title: "Blago tavana", startsAt: "2026-12-01T00:00:00+01:00", endsAt: "2026-12-31T23:59:00+01:00", isAllDay: true })?.certain).not.toBe(true);
  });
  it("an exhibition told twice for the same run is one", () => {
    const run = { startsAt: "2026-12-01T00:00:00+01:00", endsAt: "2026-12-31T23:59:00+01:00", isAllDay: true };
    expect(same({ title: "Izložba: Blago slavonskog tavana", ...run }, { title: "Blago slavonskog tavana", ...run })?.certain).toBe(true);
  });
  it("a marathon is not a half marathon", () => {
    const start = { startsAt: "2027-05-09T09:00:00+02:00", venueName: "Trg Ante Starčevića" };
    expect(same({ title: "Osječki polumaraton", ...start }, { title: "Osječki maraton", ...start })?.certain).not.toBe(true);
  });
  it("one branch of a library is not another", () => {
    const start = { title: "Pričaonica za najmlađe", startsAt: "2026-12-28T17:00:00+01:00" };
    const at = (branch: string) => ({ ...start, venueName: `Gradska knjižnica Osijek ogranak ${branch}` });
    expect(same(at("Retfala"), at("Jug"))?.certain).not.toBe(true);
    expect(same(at("Retfala"), at("Retfala"))?.certain).toBe(true);
  });
});

describe("a notice that an event is off", () => {
  const held = { title: "Koncert Klape Cambi", startsAt: "2026-12-28T19:00:00+01:00" };
  it.each(["Odgađa se koncert Klape Cambi", "ODGODA: Koncert Klape Cambi", "Koncert Klape Cambi – odgođeno"])("%s", (title) => {
    expect(isPostponed(title)).toBe(true);
    expect(differencesFrom(held, { ...held, title })).toEqual(["prema izvoru je odgođeno"]);
  });
  it.each(["Koncert Klape Cambi se otkazuje", "NE ODRŽAVA SE: Koncert Klape Cambi", "OTKAZANO Koncert Klape Cambi", "Otkazan koncert Klape Cambi", "Koncert Klape Cambi (otkazan)"])("%s", (title) => {
    expect(isCancelled(title)).toBe(true);
    expect(differencesFrom(held, { ...held, title })).toEqual(["prema izvoru je otkazano"]);
  });
  it("is not the name of a play", () => expect(isCancelled("Otkazano vjenčanje")).toBe(false));
  it("in the text of its own page is said to the editor", () => {
    const page = (said: string) => readOwnPage(`<html><body><article><h1>Koncert Klape Cambi</h1><p>Koncert Klape Cambi 28. prosinca 2026. u 19 h u crkvi sv. Mihaela u osječkoj Tvrđi, na Trgu Jurja Križanića.</p><p>${said}</p><p>Hvala na razumijevanju i strpljenju, vidimo se uskoro na drugim događanjima u našem gradu, a program pratite na našim stranicama.</p></article></body></html>`, "https://izvor.example/a", textOf, { now });
    expect(page("Koncert je otkazan zbog bolesti izvođača.").warnings.join()).toMatch(/otkaz/i);
    expect(page("Nakon što je prethodna izvedba otkazana, koncert ponovno stiže.").warnings.join()).not.toMatch(/otkaz/i);
  });
});

describe("what is free and what is an event", () => {
  it.each(["Ulaz slobodan za sve učenike i studente.", "Ulaz je besplatan za građane starije od 65 godina."])("%s is free for some", (text) => expect(factsIn(text).isFree).toBeUndefined());
  it.each(["Ulaz slobodan za sve posjetitelje!", "Ulaz je slobodan za sve.", "Ulaz besplatan za sve građane.", "ULAZ SLOBODAN", "Ulaz slobodan za sve uz prethodnu prijavu."])("%s is free", (text) => expect(factsIn(text).isFree?.value).toBe(true));
  it.each(["Čestitka majci – priredba učenika", "Obavijest: maskenbal u Belišću"])("%s is held", (title) => expect(notAnEvent(title)).toBeNull());
  it("a greeting is still a greeting", () => expect(notAnEvent("Čestitka gradonačelnika povodom Božića")).toBe("čestitka"));
});
