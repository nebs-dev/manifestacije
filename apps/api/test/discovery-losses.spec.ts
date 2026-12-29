import { AiEventParserService } from "../src/ai-parser/ai-event-parser.service";
import { sourceTimes } from "../src/ai-parser/date-evidence";
import { FRAGMENT_CHARS } from "../src/ai-parser/discovery-reader";
import { probableDuplicate, type DuplicateRecord } from "../src/duplicates/duplicate-matching";
import { factsIn } from "../src/enrichment/facts";
import { readDateField, readTimeField } from "../src/monitored-sources/date-field";
import { eventDay, readOwnPage } from "../src/monitored-sources/detail-page";
import { blankCandidate, candidateFromQuotes, readListing, upcomingBlocks } from "../src/monitored-sources/listing-reader";
import { filmTitle } from "../src/monitored-sources/programme-schedule";
import { readEntries } from "../src/monitored-sources/page-entries";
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
  it.each(["Odgođena izvanredna sjednica Gradskog vijeća Grada Slatine", "Predsjednik Gradskog vijeća sazvao izvanrednu sjednicu"])("%s is no event", (title) => expect(notAnEvent(title)).toBe("službena obavijest"));
  it.each(["Kako će trgovine u Osijeku raditi na Staru godinu?", "Slatinski restorani i barovi tijekom blagdana mogu raditi do 4 sata ujutro", "Provjerite koje ljekarne rade za blagdane"])("%s tells opening hours", (title) => expect(notAnEvent(title)).toBe("radno vrijeme"));
  it.each(["Kako će raditi kafić: monodrama", "Restorani i barovi u priči: izložba fotografija", "Dućan snova", "Radionica: kako raditi keramiku u trgovini"])("%s may be held", (title) => expect(notAnEvent(title)).toBeNull());
  it("a play named after a session is held", () => expect(notAnEvent("Predstava „Sjednica općinskog vijeća”")).toBeNull());
  it("a greeting is still a greeting", () => expect(notAnEvent("Čestitka gradonačelnika povodom Božića")).toBe("čestitka"));
});

describe("a page read by rule", () => {
  const site = "https://izvor.example/dogadanja";
  const list = (body: string) => readListing(`<html><body><main>${body}</main></body></html>`, site, textOf, parser, now);
  const entries = (body: string) => readEntries(`<html><body><main>${body}</main></body></html>`, site, now).entries;

  it("sends all of a long line, in parts no longer than a reader is given", () => {
    const line = `Koncert Klape Cambi 27. prosinca u 19 h. ${"Program je bogat i raznolik. ".repeat(90)}Izložba starih razglednica 28. prosinca u 18 h.`;
    const { blocks: parts } = upcomingBlocks([line], now);
    expect(parts.join("\n")).toContain("Cambi");
    expect(parts.join("\n")).toContain("razglednica 28. prosinca");
    for (const part of parts) expect(part.length).toBeLessThanOrEqual(FRAGMENT_CHARS);
  });
  it("keeps an announcement beside a sentence about the past, and not a report of last winter", () => {
    expect(blocks(["Prethodni koncert održan je 20. prosinca 2026.", "Sljedeći koncert je 28. prosinca u 19 sati."])).toContain("Sljedeći");
    expect(blocks(["Objavljeno 5. siječnja 2026.", "Koncert je 15. siječnja u 19 sati."])).toBe("");
    // A Thursday in 2026, and no Thursday in 2027.
    expect(blocks(["2.12.2026. 20:00", "Pozivamo vas na koncert u četvrtak, 12. veljače u 19 sati."])).toBe("");
    expect(blocks(["Izložba je trajala od 5. siječnja do 20. prosinca 2026."])).toBe("");
  });
  it("finds the exhibition under a cinema's programme", () => {
    const page = list("<p>Nedjelja, 27. prosinca 2026.</p><p>19:00 Fjord (90 min)</p><p>21:00 Debi (105 min)</p><p>U predvorju kina izložba starih filmskih plakata otvorena je do 20. siječnja 2027.</p>");
    expect(page.candidates.map((some) => some.title)).toEqual(["Fjord", "Debi"]);
    expect(page.unresolved.join()).toContain("plakata");
    expect(page.unresolved.join()).not.toContain("Fjord");
  });
  it("asks nobody about the days a cinema is closed", () => {
    const page = list("<p>kino urania: program</p><p>24.12.2026.-6.1.2027.</p><p>nedjelja 27.12.2026.</p><p>19:00 Fjord (90 min)</p><p>21:00 Debi (105 min)</p><p>petak 1.1.2027.</p><p>Kino ne radi</p>");
    expect(page.candidates).toHaveLength(2);
    expect(page.unresolved).toEqual([]);
  });
  it("reads the one film of a day's programme", () => {
    const page = list('<article><h3><a href="/k">Kino Urania – Nedjelja, 27. prosinca 2026.</a></h3><time>27.12.2026.</time><p>19:00 Fjord (90 min)</p></article>');
    expect(page.candidates.map((some) => some.title)).toEqual(["Fjord"]);
  });
  it("keeps two events of a calendar that share one address", () => {
    const cell = (day: number) => `<td>${day} ${day === 4 ? '<a href="/program">Koncert Alfa</a>' : day === 5 ? '<a href="/program">Predstava Beta</a>' : ""}</td>`;
    const table = `<h2>Siječanj 2027.</h2><table><tr>${Array.from({ length: 31 }, (_, index) => cell(index + 1)).join("")}</tr></table>`;
    expect(entries(table).map((entry) => [entry.title, entry.when?.day])).toEqual([["Koncert Alfa", "2027-01-04"], ["Predstava Beta", "2027-01-05"]]);
  });
  it("does not take the day a post was written for the day of its concert", () => {
    const item = (title: string, stamp: string, posted = "") => `<div class="item"><h3><a href="/${title.length}">${title}</a></h3><span class="date${posted}">${stamp}</span></div>`;
    const found = entries(item("Koncert zbora Jeka najavljen", "24.12.2026.", " published") + item("Predstava Beta", "28.12.2026."));
    expect(found.map((entry) => entry.kind)).toEqual(["open", "dated"]);
  });
  it("does not drop a post because another event stands at the same address", () => {
    const found = entries('<div class="news"><h3><a href="/program">Koncert Alfa</a></h3><span class="published">25.12.2026.</span></div><section><p class="t"><a href="/program"><strong>Predstava Beta</strong></a></p><time datetime="2026-12-29T19:00">29.12.2026. 19:00</time></section>');
    expect(found.map((entry) => entry.title)).toContain("Koncert Alfa");
  });
  it("believes the page where its markup states an impossible hour", () => {
    const [entry] = entries('<article><h3><a href="/a">Koncert Alfa</a></h3><time datetime="2027-01-14T25:61">14.1.2027. 19:00</time></article>');
    expect(entry.when).toMatchObject({ day: "2027-01-14", time: "19:00" });
  });
  it("cuts a film's original name at the last hyphen", () => {
    expect(filmTitle("Jumanji- Otvoreni svijet- Jumanji: Open World")).toBe("Jumanji- Otvoreni svijet");
    expect(filmTitle("Dina: Treći Dio- Dune: Part 3")).toBe("Dina: Treći Dio");
  });
});

describe("an hour, twice", () => {
  it("each with the date before it is two performances", () => {
    expect(readDateField("27.12.2026. u 17:00 i 27.12.2026. u 20:00", now)).toBeNull();
    expect(readDateField("27.12.2026. u 17:00 - 27.12.2026. u 20:00", now)).toMatchObject({ time: "17:00", endTime: "20:00" });
  });
  it("after a date with hyphens is no range", () => {
    expect(eventDay("Predstava 2026-12-27 u 17:00 i 20:00", { now })).toMatchObject({ hourMissing: true });
    expect(eventDay("Predstava 2026-12-27 17:00 - 20:00", { now })).toMatchObject({ startsAt: "2026-12-27T17:00:00+01:00" });
  });
  it("in „od 2 do 4 sata” and in a quoted span also says when it ends", () => {
    expect(sourceTimes("od 2 do 4 sata")).toEqual(["02:00", "04:00"]);
    const text = "Koncert 27. prosinca 2026. 19:00 – 21:00.";
    const card = candidateFromQuotes({ title: "Koncert", date: "27. prosinca 2026.", time: "19:00 – 21:00", until: "", place: "", price: "", free: "" }, { text }, blankCandidate("https://izvor.example/"), parser, now)!;
    expect([card.startsAt, card.endsAt]).toEqual(["2026-12-27T19:00:00+01:00", "2026-12-27T21:00:00+01:00"]);
  });
  it("is read from a page's own short date and hour elements", () => {
    const page = `<html><body><h1>Koncert Alfa</h1><time>27.12.2026.</time><p>20:00</p><p>${"Glazbena večer u dvorani uz domaće izvođače i goste. ".repeat(3)}</p></body></html>`;
    expect(readOwnPage(page, "https://izvor.example/a", textOf, { now }).detail.startsAt).toBe("2026-12-27T20:00:00+01:00");
  });
});

describe("what must not be settled without a person", () => {
  const start = { title: "Snježna kraljica", startsAt: "2026-12-28T18:00:00+01:00", cityName: "Osijek" };
  const pair = (a: object, b: object) => probableDuplicate({ ...start, ...a }, { id: 1, slug: "", status: "PUBLISHED", ...start, ...b } as DuplicateRecord)?.certain === true;
  it("two halls at one address", () => {
    const address = "Trg slobode 1";
    expect(pair({ venueName: "Dvorana 1", address }, { venueName: "Dvorana 2", address })).toBe(false);
    expect(pair({ venueName: "Dvorana 1", address }, { venueName: "Dvorana 1", address })).toBe(true);
  });
  it("a hall named on one side only, on the one page of a town's programme", () => {
    const of = { title: "Doček Nove godine", sourceUrl: "https://izvor.example/program" };
    expect(pair({ ...of, venueName: "Trg slobode" }, of)).toBe(false);
    expect(pair(of, of)).toBe(true);
  });
  it("a cancellation in other words", () => {
    for (const title of ["Otkazan je koncert Klape Cambi", "Otkazane su predstave"]) expect(isCancelled(title)).toBe(true);
    const page = "<html><body><article><h1>Koncert Klape Cambi</h1><p>Koncert Klape Cambi trebao se održati 28. prosinca 2026. u 19 h u crkvi sv. Mihaela u osječkoj Tvrđi, na Trgu Jurja Križanića.</p><p>Koncert je otkazan, novi termin još nije poznat. Hvala na razumijevanju i strpljenju svim posjetiteljima.</p></article></body></html>";
    expect(readOwnPage(page, "https://izvor.example/a", textOf, { now }).warnings.join()).toMatch(/otkaz/i);
  });
  it("one changed price of two", () => {
    const priced = (priceText: string) => ({ ...start, priceText });
    expect(differencesFrom(priced("Odrasli 10 €, djeca 5 €"), priced("Odrasli 12 €, djeca 5 €"))).toHaveLength(1);
    expect(differencesFrom(priced("Odrasli 10 €, djeca 5 €"), priced("10 €"))).toEqual([]);
  });
  it("a second hall in the page's own text", () => {
    const service = new MonitoredSourcesService({} as never, parser, {} as never) as never as { isRepeated(a: object, b: object): boolean };
    const at = (venueName: string) => ({ ...blankCandidate("https://izvor.example/"), ...start, city: "Osijek", venueName });
    expect(service.isRepeated(at("Dom kulture"), at("Kino Urania"))).toBe(false);
  });
});

describe("a tender and an exhibition of its entries", () => {
  it.each(["Javni poziv za izbor predstavnika mladih", "Pravilnik o predstavljanju grada", "Natječaj za dodjelu stipendija"])("%s is no event", (title) => expect(notAnEvent(title)).not.toBeNull());
  it.each(["Izložba radova s natječaja za dodjelu nagrada", "Dječja predstava: Javni poziv"])("%s is held", (title) => expect(notAnEvent(title)).toBeNull());
});

describe("a quote that is not word for word", () => {
  const read = (text: string, over: object, title = "") => candidateFromQuotes({ title: "Buvljak bez novca", date: "", time: "", until: "", place: "", price: "", free: "", ...over }, { title, text }, { ...blankCandidate("https://izvor.example/"), title }, parser, now)!;
  it("counts when the text states that very day", () => {
    const text = "„Buvljak bez novca“ nastavlja se. Prvo izdanje održat će se 9.1.2027., a građani će razmjenjivati knjige.";
    expect(read(text, { date: "9. siječnja" }).startsAt).toBe("2027-01-09T00:00:00+01:00");
    expect(read(text, { date: "10. siječnja" }).startsAt).toBe("");
    expect(read("„Buvljak bez novca“ održan je 9.1.2026.", { date: "9. siječnja" }).startsAt).toBe("");
  });
  it("may leave out the word beside the hour", () => {
    const text = "27. prosinca u 19 sati Buvljak bez novca";
    expect(read(text, { date: "27. prosinca", time: "19" }).startsAt).toBe("2026-12-27T19:00:00+01:00");
    expect(read(text, { date: "27. prosinca", time: "u 19:00" }).startsAt).toBe("2026-12-27T19:00:00+01:00");
    expect(read(text, { date: "27. prosinca", time: "27" })).toMatchObject({ startsAt: "2026-12-27T00:00:00+01:00", isAllDay: true });
  });
  it("does not turn two performances into a span, nor a span into two", () => {
    const on = { date: "27. prosinca" };
    expect(read("27. prosinca u 17:00 i 20:00 Buvljak bez novca", { ...on, time: "17:00 – 20:00" })).toMatchObject({ isAllDay: true, endsAt: "" });
    expect(read("27. prosinca od 17 do 20 sati Buvljak bez novca", { ...on, time: "17:00 i 20:00" }).occurrences).toBeUndefined();
    expect(read("27. prosinca od 17 do 20 sati Buvljak bez novca", { ...on, time: "17:00 – 20:00" })).toMatchObject({ startsAt: "2026-12-27T17:00:00+01:00", endsAt: "2026-12-27T20:00:00+01:00" });
  });
  it("says what a post announces when its headline does not", () => {
    const text = "„Buvljak bez novca“ održat će se 9.1.2027.";
    expect(read(text, { date: "9.1.2027." }, "Valpovo – najčišći grad u Hrvatskoj").warnings.join()).toContain("„Buvljak bez novca”");
    expect(read(text, { title: "Valpovo: Buvljak bez novca", date: "9.1.2027." }, "Valpovo – najčišći grad u Hrvatskoj").warnings.join()).toContain("Buvljak");
    expect(read(text, { date: "9.1.2027." }, "Novi buvljak bez novca u Valpovu").warnings.join()).not.toContain("Buvljak");
  });
});
