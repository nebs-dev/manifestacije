import { AiEventParserService } from "../src/ai-parser/ai-event-parser.service";
import { asMeant, blankCandidate, candidateFromQuotes, gatherScreenings, readListing, screeningCandidate, sortOut, townIn, townInTitle, upcomingBlocks, type Discovered } from "../src/monitored-sources/listing-reader";
import { withHourFromText } from "../src/monitored-sources/detail-page";
import { notAnEvent } from "../src/monitored-sources/not-an-event";
import { readDateField } from "../src/monitored-sources/date-field";
import { sourceTimes } from "../src/ai-parser/date-evidence";
import { filmTitle, isCinemaProgramme, readSchedule } from "../src/monitored-sources/programme-schedule";

/** Markup of the pages that caused the paid reading of 25 December 2026, cut to a few entries each. */
const parser = new AiEventParserService();
const now = new Date("2026-12-25T18:00:00Z");
const textOf = (html: string) => parser.textForFingerprint(html);
const read = (html: string, url = "https://izvor.example/program") => readListing(html, url, textOf, parser, now);
const at = (candidate: { startsAt: string }) => new Date(candidate.startsAt).toISOString();

describe("a page read by its own form, with no model", () => {
  it("takes the one event ahead from an archive of hundreds (Kulturni centar Osijek)", () => {
    const item = (when: string, title: string, slug: string) => `<div class="datatable__item"><div class="cell"><img src="/${slug}.jpg"></div><div class="cell"><span class="pattern--date">${when}</span><span class="pattern--type">Aktualni događaji</span><h4><a class="link" href="/dogadjanja/${slug}">${title}</a></h4></div></div>`;
    const archive = Array.from({ length: 300 }, (_, n) => item(`${String((n % 28) + 1).padStart(2, "0")}/0${(n % 9) + 1}/2${n % 6} - 28/0${(n % 9) + 1}/2${n % 6} @ 20:00`, `Koncert iz arhive ${n}`, `arhiva-${n}`));
    const page = read(`<html><body><main>${item("01/01/27 - 01/01/27 @ 20:00", "1.1. 2027. Novogodišnji koncert PJENUŠAC I TAMBURE!", "pjenusac")}${archive.join("")}</main></body></html>`, "https://kulturni-centar.hr/dogadjanja/sva-dogadjanja");
    const ahead = page.candidates.filter((candidate) => Date.parse(candidate.startsAt) > now.getTime());
    expect(ahead).toMatchObject([{ title: expect.stringContaining("PJENUŠAC I TAMBURE"), sourceUrl: "https://kulturni-centar.hr/dogadjanja/pjenusac" }]);
    expect(at(ahead[0])).toBe("2027-01-01T19:00:00.000Z");
    expect(page.unresolved).toEqual([]);
  });

  it("reads a theatre's programme term by term, a visiting company included (HNK Osijek)", () => {
    const show = (time: string, date: string, author: string, title: string) => `<div class="schedule__item"><div class="schedule__date"><p class="schedule__date__day-and-time">${time}</p><h2 class="schedule__date__full-date">${date}</h2></div><div class="schedule__info"><p class="schedule__info__author">${author}</p><h2 class="schedule__info__title">${title}</h2><p class="schedule__info__genre">drama</p></div><div><a href="/ulaznice/?1" class="button">Kupi ulaznicu</a></div></div>`;
    const page = read(`<html><body>${show("Petak, 18:00h", "15. siječnja 2027.", "Agatha Christie", "MIŠOLOVKA")}${show("Subota, 19:00h", "16. siječnja 2027.", "Agatha Christie", "MIŠOLOVKA")}${show("Petak, 19:00h", "22. siječnja 2027.", "Pascal Rambert", "KAZALIŠTE - K-HNK gostovanje – HNK I. pl. Zajca Rijeka")}</body></html>`);
    expect(page.candidates.map((candidate) => [candidate.title, at(candidate), candidate.city])).toEqual([
      ["MIŠOLOVKA", "2027-01-15T17:00:00.000Z", ""], ["MIŠOLOVKA", "2027-01-16T18:00:00.000Z", ""], [expect.stringContaining("KAZALIŠTE"), "2027-01-22T18:00:00.000Z", ""],
    ]);
  });

  const post = (day: string, title: string, body: string) => `<article class="post events"><time class="entry-date published" datetime="${day}T11:24:18+01:00">${day.split("-").reverse().join(".")}.</time><h2 class="entry-title">${title}</h2><div class="post_content">${body}</div></article>`;
  it("keeps the free entry of one post out of the next, and the hour of each (Ledena bajka)", () => {
    const page = read(`<html><body>${post("2026-12-31", "Doček Nove 2027 godine", "<p>U Novu 2027. godinu ući ćemo uz odličnu glazbu i zajedničko slavlje.</p><p>Glazbeni program počinje u 23 sata.</p>")}
      ${post("2026-12-27", "Ambijentalna predstava – Emanuel", "<p>U sklopu manifestacije Advent u Vinkovcima – Ledena bajka očekuje vas predstava „Emanuel”.</p><p>Predstava će se održati 27. prosinca 2026. godine s početkom u 20 sati, u Parku Lenije.</p><p>ULAZ SLOBODAN ZA SVE POSJETITELJE!</p>")}</body></html>`);
    const [welcome, play] = page.candidates;
    expect(welcome).toMatchObject({ title: "Doček Nove 2027 godine", isFree: null, isAllDay: false });
    expect(at(welcome)).toBe("2026-12-31T22:00:00.000Z");
    expect(play).toMatchObject({ isFree: true, isAllDay: false });
    expect(at(play)).toBe("2026-12-27T19:00:00.000Z");
  });

  it("does not take the hour news was posted at for the hour of an event", () => {
    const news = (title: string, body: string) => `<div class="news"><span class="d">24.12.2026. 14:30</span><h3><a href="/v/${title.length}">${title}</a></h3><p>${body}</p></div>`;
    const page = read(`<html><body>${news("Koncert u crkvi", "Pozivamo vas na koncert 30. prosinca u 20 sati.")}${news("Novi raspored odvoza", "Od siječnja vrijedi novi raspored.")}</body></html>`);
    expect(page.candidates.find((candidate) => candidate.title === "Koncert u crkvi")).toMatchObject({ _open: true, _published: "2026-12-24", startsAt: "" });
  });
  it("keeps the events of a block in which one is already known", () => {
    const { blocks } = upcomingBlocks(["Koncert Klape Cambi 14. siječnja 2027.", "Predstava Mišolovka 15. siječnja 2027.", "Izložba Nemon 16. siječnja 2027."], now, [{ title: "Koncert Klape Cambi", day: "2027-01-14" }]);
    expect(blocks.join()).toContain("Mišolovka");
    expect(upcomingBlocks(["Koncert Klape Cambi 14. siječnja 2027."], now, [{ title: "Koncert Klape Cambi", day: "2027-01-14" }]).blocks).toEqual([]);
    expect(upcomingBlocks(["Snježna kraljica 27. prosinca 2026., a Opća opasnost 28. prosinca 2026."], now, [{ title: "Snježna kraljica", day: "2026-12-27" }]).blocks).toHaveLength(1);
    expect(upcomingBlocks(["Božićni koncert zbora Lira 28. prosinca 2026."], now, [{ title: "Božićni koncert", day: "2026-12-27" }]).blocks).toHaveLength(1);
  });
  it("puts an exhibition repeated under every day to a reader once", () => {
    const lines = Array.from({ length: 50 }, (_, n) => [`${n + 1}.`, "Trajna izložba", "Datum: 28. prosinca 2026.", "Vrijeme: 19:00", `Opis dana ${n + 1}.`, "Još teksta.", "I još."]).flat();
    expect(upcomingBlocks(lines, now).blocks).toHaveLength(1);
  });
  it("knows the exhibition again under a different description each day", () => {
    const prose = "Program počinje u dvorani i traje do večeri. ".repeat(6).trim();
    const lines = Array.from({ length: 50 }, (_, n) => ["Trajna izložba", "Datum: 28. prosinca 2026.", "Vrijeme: 19:00", `Opis dana ${n + 1}. ${prose}`, "Još teksta.", `Nastavak opisa ${n + 1}. ${prose}`]).flat();
    expect(upcomingBlocks(lines, now).blocks.length).toBeLessThanOrEqual(3);
  });
  it("keeps two events apart that only a long description precedes", () => {
    const prose = "Pozivamo vas na druženje uz glazbu i dobru volju. ".repeat(6).trim();
    const lines = ["Koncert klape Kampanel", `Klapa. ${prose}`, "Gradska knjižnica", "28. prosinca 2026.", "Saznaj više", "Prijave nisu potrebne.", "Dobro došli.", "Radionica izrade lampiona", `Lampioni. ${prose}`, "Gradska knjižnica", "28. prosinca 2026.", "Saznaj više"];
    expect(upcomingBlocks(lines, now).blocks.join()).toContain("Lampioni");
  });
  it("does not take two events at one place and time for one repeated", () => {
    const lines = ["Koncert klape Kampanel", "Osijek", "28. prosinca 2026.", "Saznaj više", "Opis prvog događaja koji traje.", "Još o prvom događaju.", "I još.", "Radionica izrade lampiona", "Osijek", "28. prosinca 2026.", "Saznaj više"];
    expect(upcomingBlocks(lines, now).blocks.join()).toContain("lampiona");
  });
  it("tells an hour from a year, and how long from when", () => {
    expect(readDateField("27.12. 20h", now)).toMatchObject({ day: "2026-12-27", time: "20:00", yearStated: false });
    expect(readDateField("Sub, 26.12. 19 sati", now)).toMatchObject({ day: "2026-12-26", time: "19:00" });
    expect(readDateField("27.12. 20 do 22 h", now)).toMatchObject({ day: "2026-12-27", time: "20:00", endTime: "22:00" });
    expect(readDateField("27.12. 20-22h", now)).toMatchObject({ day: "2026-12-27", time: "20:00" });
    expect(readDateField("27.12. 19 i 21 h", now)).toBeNull();
    expect(readDateField("27.12.26 - 20 h", now)).toMatchObject({ day: "2026-12-27", time: "20:00", yearStated: true });
    expect([sourceTimes("od 22 sata"), sourceTimes("oko 23 sata")]).toEqual([["22:00"], ["23:00"]]);
    expect(readDateField("27.12.26", now)).toMatchObject({ day: "2026-12-27", yearStated: true });
    expect([sourceTimes("Počinje u 23 sata"), sourceTimes("Koncert traje oko 2 sata"), sourceTimes("u 18 sati, u trajanju od 2 sata")]).toEqual([["23:00"], [], ["18:00"]]);
  });
  it("reads a page built to be slow in reasonable time", () => {
    const started = Date.now();
    read(`<body>${Array.from({ length: 20_000 }, (_, n) => `<a href="/d/${n}">Događaj ${n}</a>`).join("")}${"<div>".repeat(5_000)}</body>`);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("puts to a reader only the text that names a day ahead", () => {
    const page = read(`<html><body><main><p>Muzej je otvoren od utorka do petka.</p><p>${"Izložba je otvorena 29. siječnja 2026. godine u 13 sati. ".repeat(3)}</p><p>https://muzej.example/wp-content/uploads/2027/01/plakat.jpg</p><p>U muzeju se 14. siječnja 2027. u 18 sati priprema razgovor o bušama i predstavljanje knjige.</p></main></body></html>`);
    expect(page.candidates).toEqual([]);
    expect(page.unresolved).toHaveLength(1);
    expect(page.unresolved[0]).toContain("14. siječnja 2027.");
    expect(page.unresolved[0]).not.toContain("wp-content");
  });
});

describe("what is no event", () => {
  it.each([
    "JAVNI NATJEČAJ ZA IZBOR I IMENOVANJE RAVNATELJA KULTURNOG CENTRA OSIJEK",
    "NATJEČAJ ZA DODJELU STIPENDIJA STUDENTIMA ZA 2026./2027. AKADEMSKU GODINU",
    "KULTURNA ISKAZNICA STIŽE U KULTURNI CENTAR OSIJEK",
    "Advent u Brodsko-posavskoj županiji 2026.: gdje i kada slaviti blagdane",
    "Odluka o dodjeli financijskih potpora", "Izvještaj o radu knjižnice", "Zaključak gradonačelnika", "Sretan Božić i nova godina", "Rezultati izbora za mjesne odbore", "Upis pretplate za sezonu 2027.", "Odluka načelnika", "Izvješće Gradskog vijeća",
  ])("%s", (title) => expect(notAnEvent(title)).not.toBeNull());
  it.each(["Izložba radova s natječaja mladih", "Svečana dodjela nagrada", "Natjecanje u pečenju kobasica", "Otvorenje Adventa", "Odluka o odlasku", "Izvještaj za Akademiju", "Zaključana soba", "Sretno dijete", "Sretna obitelj", "Pobjednik", "Pobjednici – dokumentarni film", "Hamlet – pretplata A", "Aida (izvan pretplate)"])("but %s may be one", (title) => expect(notAnEvent(title)).toBeNull());
});

describe("a cinema's programme", () => {
  const day = (title: string, over: Partial<Discovered> = {}): Discovered => ({ ...blankCandidate("https://osijek.example/kino"), title, city: "Osijek", venueName: "Kino Urania", ...over });
  it("becomes its screenings, one card per film", () => {
    const { candidates, leftOut } = sortOut([
      day("Kino Urania – Subota, 26. prosinca 2026.", { startsAt: "2026-12-26T11:00:00+01:00", description: "11:00 Asterix: Kraljevstvo Nubije (90 min)\n16:45 Angry Birds Film 3 SINK (97 min)" }),
      day("Kino Urania – Nedjelja, 27. prosinca 2026.", { startsAt: "2026-12-27T11:00:00+01:00", description: "16:45 Angry Birds Film 3 SINK (97 min)" }),
    ], now);
    expect(leftOut).toEqual([]);
    const films = gatherScreenings(candidates);
    expect(films.map((film) => [film.title, film.category, film.occurrences?.length ?? 1])).toEqual([["Asterix: Kraljevstvo Nubije", "film", 1], ["Angry Birds Film 3", "film", 2]]);
  });
  it("is told from a film and from an event in a cinema", () => {
    expect(["Kino Urania – Utorak, 5. siječnja 2027.", "CineStar Osijek [24.-30.12.2026.] [program]"].map(isCinemaProgramme)).toEqual([true, true]);
    expect(["Kino Urania dječji film Snježna kraljica", "Kino klub: Fjord", "Kino na otvorenom"].map(isCinemaProgramme)).toEqual([false, false, false]);
    expect(readSchedule("Subota, 26. prosinca 2026.\n09:00 Misa\n11:00 Dodjela darova\n12:00 Ručak", { now })).toEqual([]);
  });
  it("cuts off a film's original name, and nothing of its own", () => {
    expect(["Dina: Treći Dio- Dune: Part 3", "Harry Potter - Kamen mudraca", "Ledeno doba – Spider-Man", "Povratak - The Return", "Wicked - Part Two"].map(filmTitle)).toEqual(["Dina: Treći Dio", "Harry Potter - Kamen mudraca", "Ledeno doba – Spider-Man", "Povratak", "Wicked - Part Two"]);
  });
  it("keeps one film in two cinemas apart", () => {
    const show = (hall: string) => screeningCandidate({ title: "Fjord", startsAt: "2027-01-02T20:30:00+01:00", hall }, { sourceUrl: "https://kino.example", city: "Osijek" });
    expect(gatherScreenings([show("Kino klub"), show("Kino Urania")])).toHaveLength(2);
  });
});

describe("what markup says, as people mean it", () => {
  const marked = (over: Partial<Discovered>): Discovered => ({ ...blankCandidate("https://x.example/"), title: "Koncert", ...over });
  it("takes midnight for a day without an hour", () => {
    expect(asMeant(marked({ startsAt: "2026-12-30T23:00:00.000Z" }))).toMatchObject({ isAllDay: true, _hourMissing: true, warnings: [expect.stringContaining("sat početka")] });
    expect(asMeant(marked({ startsAt: "2026-11-28T00:00:00+01:00", endsAt: "2027-01-06T23:59:00+01:00" }))).toMatchObject({ isAllDay: true, warnings: [] });
    expect(asMeant(marked({ startsAt: "2026-12-31T00:00:00+01:00", endsAt: "2026-12-31T04:00:00+01:00" })).isAllDay).toBeFalsy();
  });
  it("takes what a cinema shows for a film", () => {
    expect(asMeant(marked({ venueName: "Kino Urania - Osijek", category: "izlozbe" })).category).toBe("film");
    expect(asMeant(marked({ venueName: "Kino Valpovo", category: "glazba" })).category).toBe("glazba");
  });
  it("believes the text where the markup writes 20:00 as 08:00 (Kazalište Vinkovci)", () => {
    const card = marked({ startsAt: "2026-12-30T08:00:00+02:00", endsAt: "2026-12-30T09:30:00+02:00" });
    const page = (body: string) => `<meta property="article:published_time" content="2026-12-10T10:00:00+01:00"><article><h1>Pjenušac i tambure</h1><p>${body}</p><p>${"Tamburaški orkestar svira omiljene skladbe. ".repeat(6)}</p></article>`;
    const fixed = withHourFromText(card, page("Srijeda, 30. prosinca 2026. u 20:00 sati"), textOf, now);
    expect(at(fixed)).toBe("2026-12-30T19:00:00.000Z");
    expect(fixed.warnings.join(" ")).toContain("dva različita sata");
    expect(withHourFromText(card, page("Srijeda, 6. siječnja 2027. u 20:00 sati"), textOf, now)).toBe(card);
  });
});

describe("the town a text names", () => {
  const { towns } = parser;
  it.each([["Doček u Slavonskom Brodu", "Slavonski Brod"], ["Božić u Našicama", "Našice"], ["Advent u Donjem Miholjcu", "Donji Miholjac"], ["Velika nagradna igra", ""], ["Od Osijeka do Đakova", ""]])("%s", (text, town) => expect(townIn(text, towns)).toBe(town));
  it("is not where a guest comes from", () => {
    expect(townInTitle("Kazalište – gostovanje, Gradsko kazalište Požega", towns)).toBe("");
    expect(townInTitle("„Ivica i Marica” – gostovanje u Osijeku", towns)).toBe("Osijek");
  });
});

describe("a model's answer as a card", () => {
  const event = { title: "Koncert zbora", date: "14. siječnja 2027.", time: "19 sati", until: "", place: "Dom kulture", price: "", free: "" };
  const fragment = { text: "Koncert zbora je 14. siječnja 2027. u 19 sati, Dom kulture. Ulaznice su u prodaji." };
  const card = (over: Partial<typeof event>, text = fragment.text) => candidateFromQuotes({ ...event, ...over }, { text }, blankCandidate("https://x.example/"), parser, now);
  it("holds only what the text itself says", () => {
    expect(card({})).toMatchObject({ title: "Koncert zbora", startsAt: "2027-01-14T19:00:00+01:00", venueName: "Dom kulture", isFree: null, priceText: "" });
    expect(card({ title: "Izmišljeni festival" })).toBeNull();
    expect(card({ date: "15. siječnja 2027." })?.startsAt ?? "").toBe("");
    expect(card({ price: "15 €", free: "ulaz slobodan" })).toMatchObject({ priceText: "", isFree: null });
  });
  it("infers neither paid nor free from words about tickets", () => {
    expect(card({ price: "Ulaznice su u prodaji" })).toMatchObject({ priceText: "", isFree: null });
    for (const words of ["Ulaznice na blagajni od 18 h", "Ulaznice na broj 031 555", "ulaznice u pretprodaji od 10. prosinca"]) expect(card({ price: words }, `${fragment.text} ${words}`)).toMatchObject({ priceText: "", isFree: null });
    expect(card({ price: "Ulaznice 15 €" }, `${fragment.text} Ulaznice 15 €`)).toMatchObject({ isFree: false });
  });
  it("makes two terms of two days, and says when the year is ours", () => {
    const text = "Koncert zbora 27. i 28. prosinca u 19 sati.";
    const found = card({ date: "27. i 28. prosinca" }, text);
    expect(found?.occurrences?.map((term) => term.startsAt.slice(0, 16))).toEqual(["2026-12-27T19:00", "2026-12-28T19:00"]);
    expect(card({ date: "27. prosinca" }, "Koncert zbora 27. prosinca u 19 sati.")?.warnings.join()).toContain("ne navodi godinu");
  });
});
