import { AiEventParserService } from "../src/ai-parser/ai-event-parser.service";
import { asCard, asMeant, blankCandidate, candidateFromQuotes, gatherScreenings, markEvenings, readListing, screeningCandidate, sortOut, townIn, townInTitle, townOfVenue, upcomingBlocks, type Discovered } from "../src/monitored-sources/listing-reader";
import { withHourFromText } from "../src/monitored-sources/detail-page";
import { notAnEvent } from "../src/monitored-sources/not-an-event";
import { readDateField } from "../src/monitored-sources/date-field";
import { sourceTimes } from "../src/ai-parser/date-evidence";
import { filmTitle, isCinemaProgramme, readSchedule, tellsOfFilm } from "../src/monitored-sources/programme-schedule";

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
  it("does not ask again about a day's own list of entries already read (TZ Požeštine)", () => {
    const day = ["Događanja na dan: 28.12.2026.", "5.12.2026.", "Doček svetog Nikole (Požega)", "28.12.2026.", "Advent u Požegi 2026. (27.11.2026. - 02.01.2027.) (Požega)", "Ninina čarobna Shhhuma (06.12.2026. - 06.01.2027.) (Velika)", "29.12.2026.", "Advent u Požegi 2026. (27.11.2026. - 02.01.2027.) (Požega)", "Koncert klape Cambi"];
    const known = [{ title: "Advent u Požegi 2026.", day: "2026-11-27", until: "2027-01-02" }, { title: "Ninina čarobna Shhhuma", day: "2026-12-06", until: "2027-01-06" }];
    expect(upcomingBlocks(day.slice(0, 8), now, known).blocks).toEqual([]);
    expect(upcomingBlocks(day, now, known).blocks.join()).toContain("Cambi");
    expect(upcomingBlocks(day, now, [...known, { title: "Koncert klape Cambi", day: "2026-12-30" }]).blocks.join()).toContain("Cambi");
    expect(upcomingBlocks(day, now, [...known, { title: "Koncert klape Cambi", day: "2026-12-29" }]).blocks).toEqual([]);
  });
  it("takes the day in a post's own details for the day it was published, today's too (Radio Slatina)", () => {
    const post = (title: string, day: string) => `<li class="post-item"><div class="post-details"><div class="post-meta clearfix"><span class="date meta-item">${day}</span></div><h2 class="post-title"><a href="/v/${title.length}">${title}</a></h2><p>Grad Slatina poziva na predavanje u knjižnici.</p></div></li>`;
    const page = readListing(`<html><body><ul>${post("Kako spriječiti stvaranje otpada – predavanje", "27. prosinca 2026.")}${post("Putopisno predstavljanje knjige", "26. prosinca 2026.")}</ul></body></html>`, "https://izvor.example/najave", textOf, parser, new Date("2026-12-27T10:00:00+01:00"));
    expect(page.candidates[0]).toMatchObject({ _open: true, _published: "2026-12-27", startsAt: "" });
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
  // Titles seen on the watched pages in December 2026.
  it.each([
    ["Vezani članci", "natpis stranice"], ["Kopiraj link", "natpis stranice"], ["Podijelite događaj", "natpis stranice"], ["Obnova lozinke", "natpis stranice"], ["Detalji događanja", "natpis stranice"],
    ["Odgovori", "natpis stranice"], ["Autor: Ž.G. / PlusPortal", "natpis stranice"], ["CIJENA ULAZNICE: 5, 00 EUR", "natpis stranice"], ["CIJENA ULAZNICE 13,00 EUR", "natpis stranice"], ["Organizator", "natpis stranice"], ["Lokacija", "natpis stranice"], ["Vrijeme", "natpis stranice"], ["https://adventvinkovci.com/", "natpis stranice"],
    ["Provjerite koje trgovine rade ove nedjelje, 27. prosinca", "radno vrijeme"],
    ["[FOTO] Donji grad zasjao u adventskom ruhu, glazba, smijeh i blagdansko druženje", "izvještaj o održanom"], ["FOTO: Održan koncert u Našicama", "izvještaj o održanom"], ["VIDEO: Dolazak Djeda Mraza razveselio mališane", "izvještaj o održanom"], ["U KC-u održan TJEDAN PLESA!", "izvještaj o održanom"], ["DODIJELJENE NAGRADE NAJBOLJIM SPORTAŠIMA", "izvještaj o održanom"],
    ["Muzeju Brodskog Posavlja dodijeljena bespovratna sredstva za projekt „Muzej je IN/KUL“", "službena obavijest"], ["PLAN OBILASKA NASELJA NA PODRUČJU GRADA DONJEG MIHOLJCA", "službena obavijest"], ["Godišnji plan raspisivanja javnih poziva", "natječaj ili javni poziv"], ["Poziv 15. sj. G.V.", "službena obavijest"],
    ["Božićna čestitka gradonačelnika", "čestitka"], ["Tražite pouzdanog poslovnog partnera na četiri kotača? Fiat Professional ima rješenje!", "oglas"], ["KREĆU UPISI U DRAMSKI STUDIO KC-a!", "članstvo ili pretplata"],
  ])("%s: %s", (title, reason) => expect(notAnEvent(title)).toBe(reason));
  it.each([
    // Its text announces the next "Buvljak bez novca".
    "„Valpovo – najčišći grad u Hrvatskoj“: Uvodni dio uspješno priveden kraju, nova godina donosi velike terenske akcije",
    "Zimske praznike provedite na ledu: besplatno klizanje za djecu", "Blagdansko izdanje Buvljaka bez novca", "Najavili otvorenje izložbe u Kući Brlić", "Dan otvorenih vrata", "KAZALIŠTE - K-HNK gostovanje – HNK I. pl. Zajca Rijeka", "KAZALIŠTE",
    "Foto maraton Osijek", "Video igre – turnir", "[VIDEO] Gibonni stiže u Osijek 14. veljače", "VIDEO: Prljavo kazalište dolazi u Vinkovce", "(FOTO) Koncert Opće opasnosti u Županji 9. siječnja", "VIDEO: Najavljujemo novu sezonu", "FOTO: izložba Marka Perića", "Foto: Dani otvorenih ateljea", "Video: večer kratkog filma", "Kreću upisi u školu klizanja", "Info dan: bespovratna sredstva za poduzetnike", "Zatvoreno zbog ljubavi – komedija", "[VIDEO] Najava: koncert u Tvrđi", "Vrijeme čuda", "Koncert će biti održan u Tvrđi", "Autorska runda Petre Zlonoge", "Lokacija nepoznata", "Upis u povijest", "Ulaznica za sreću", "POZIV NA AUDICIJU: Nova predstava", "Trgovina na malo", "Čestitke mladih – izložba", "Radionica za djecu “Od stabla do čestitke”",
  ])("and %s may be one", (title) => expect(notAnEvent(title)).toBeNull());
  it.each(["Izložba radova s natječaja mladih", "Svečana dodjela nagrada", "Natjecanje u pečenju kobasica", "Otvorenje Adventa", "Odluka o odlasku", "Izvještaj za Akademiju", "Zaključana soba", "Sretno dijete", "Sretna obitelj", "Pobjednik", "Pobjednici – dokumentarni film", "Hamlet – pretplata A", "Aida (izvan pretplate)"])("but %s may be one", (title) => expect(notAnEvent(title)).toBeNull());
});

describe("a cinema's programme", () => {
  it("is not an event for being open nine days", () => {
    const open = { ...blankCandidate("https://tz.example/kino"), title: "Kino Vinkovci", startsAt: "2026-12-21T00:00:00+01:00", isAllDay: true };
    expect(sortOut([{ ...open, endsAt: "2026-12-29T23:59:00+01:00" }]).leftOut).toMatchObject([{ reason: "program kina bez popisa projekcija" }]);
    expect(sortOut([{ ...open, startsAt: "2026-12-28T20:00:00+01:00", isAllDay: false }]).candidates).toHaveLength(1);
  });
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
    const fixed = withHourFromText(card, page("Srijeda, 30. prosinca 2026. u 20:00 sati"), "https://x.example/pjenusac", now);
    expect(at(fixed)).toBe("2026-12-30T19:00:00.000Z");
    expect(fixed.warnings.join(" ")).toContain("dva različita sata");
    expect(withHourFromText(card, page("Srijeda, 6. siječnja 2027. u 20:00 sati"), "https://x.example/pjenusac", now)).toBe(card);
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

describe("one event listed under each of its days", () => {
  const own = "https://list.example/alfa-91", listing = "https://list.example/dogadanja";
  const entry = (startsAt: string, over: Partial<Discovered> = {}): Discovered & { _discoveryKey: string } => ({ ...blankCandidate(own), title: "Dvodnevno obilježavanje akcije „ALFA 91.“", description: "Obilježavanje će se održati u ponedjeljak, 28. prosinca i utorak, 29. prosinca 2026. godine u Pakracu.", startsAt, isAllDay: false, _discoveryKey: `k|${startsAt}`, ...over });
  const cards = (...entries: Discovered[]) => gatherScreenings(markEvenings(entries, listing) as (Discovered & { _discoveryKey: string })[]);
  it("is one card with both days, each keeping its identity", () => {
    const [card, ...others] = cards(entry("2026-12-28T09:30:00+01:00"), entry("2026-12-29T08:00:00+01:00"));
    expect(others).toEqual([]);
    expect(card).toMatchObject({ startsAt: "2026-12-28T09:30:00+01:00", category: "ostalo", occurrences: [{ startsAt: "2026-12-28T09:30:00+01:00" }, { startsAt: "2026-12-29T08:00:00+01:00" }], _alsoKeys: ["k|2026-12-29T08:00:00+01:00"] });
  });
  it("is known by its name where the listing tells nothing else", () => {
    expect(cards(entry("2026-12-28T09:30:00+01:00", { description: "" }), entry("2026-12-29T08:00:00+01:00", { description: "" }))).toHaveLength(1);
    expect(cards(entry("2026-12-28T09:30:00+01:00", { title: "Predstava", description: "" }), entry("2026-12-29T08:00:00+01:00", { title: "Predstava", description: "" }))).toHaveLength(2);
  });
  it("is not made of two events that share only a name, a hall or the listing", () => {
    // Two nights of one play, each told by itself.
    expect(cards(entry("2026-12-28T09:30:00+01:00", { title: "Predstava", description: "Predstava 28. prosinca u 9:30." }), entry("2026-12-29T08:00:00+01:00", { title: "Predstava", description: "Predstava 29. prosinca u 8 sati." }))).toHaveLength(2);
    expect(cards(entry("2026-12-28T09:30:00+01:00"), entry("2026-12-29T08:00:00+01:00", { sourceUrl: `${own}-2` }))).toHaveLength(2);
    expect(cards(entry("2026-12-28T09:30:00+01:00"), entry("2026-12-29T08:00:00+01:00", { venueName: "Druga dvorana" }))).toHaveLength(2);
    expect(cards(entry("2026-12-28T09:30:00+01:00", { sourceUrl: listing }), entry("2026-12-29T08:00:00+01:00", { sourceUrl: listing }))).toHaveLength(2);
    expect(cards(entry("2026-12-28T09:30:00+01:00"), entry("2026-12-29T08:00:00+01:00", { title: "Drugi dan" }))).toHaveLength(2);
  });
  it("is not asked about again where the page repeats both days in a sentence", () => {
    const now = new Date("2026-12-27T20:00:00+01:00"), title = "Dvodnevno obilježavanje 35. godišnjice akcije „ALFA 91.“";
    const said = ["Pozivamo na obilježavanje 35. godišnjice akcije „ALFA 91.“, koje će se održati u ponedjeljak, 28. prosinca i utorak, 29. prosinca 2026. godine u Pakracu."];
    expect(upcomingBlocks(said, now, [{ title, day: "2026-12-28" }, { title, day: "2026-12-29" }]).blocks).toEqual([]);
    expect(upcomingBlocks(said, now, [{ title, day: "2026-12-28" }]).blocks).toHaveLength(1);
  });
});

it("reads a run whose end alone carries the year as that year's", () => {
  // Seen on mlu.hr in December 2026: an exhibition of last winter came back as next January's.
  const text = "Izložba iz fundusa otvoriti će se 15. siječnja i trajati će do 12. veljače 2026. godine.";
  const quoted = { title: "Izložba iz fundusa", date: "15. siječnja", time: "", until: "12. veljače 2026", place: "", price: "", free: "" };
  const reading = (some: string, until: string) => candidateFromQuotes({ ...quoted, until }, { text: some }, blankCandidate("https://muzej.example/x"), parser, new Date("2026-12-27T20:00:00+01:00"));
  expect(reading(text, quoted.until)).toMatchObject({ startsAt: "2026-01-15T00:00:00+01:00", endsAt: "2026-02-12T23:59:00+01:00" });
  expect(reading(text.replace("2026", "2027"), "12. veljače 2027")).toMatchObject({ startsAt: "2027-01-15T00:00:00+01:00", endsAt: "2027-02-12T23:59:00+01:00" });
  expect(candidateFromQuotes({ ...quoted, date: "20. prosinca", until: "6. siječnja 2027" }, { text: "Izložba iz fundusa od 20. prosinca do 6. siječnja 2027." }, blankCandidate("https://muzej.example/x"), parser, new Date("2026-12-27T20:00:00+01:00"))).toMatchObject({ startsAt: "2026-12-20T00:00:00+01:00", endsAt: "2027-01-06T23:59:00+01:00" });
});

it.each([
  ["Provjerite raspored odvoza otpada tijekom blagdana u Osijeku", "službena obavijest"],
  ["Advent, Božić i Nova godina (velika događanja)", "pregled drugih događanja"],
  ["Tradicijski božićni i novogodišnji koncerti", "pregled drugih događanja"],
])("%s is no event", (title, reason) => { expect(notAnEvent(title)).toBe(reason); });
it.each(["Tradicionalni božićni koncert", "Božićni i novogodišnji koncert KUD-a Šokadija", "Akcija prikupljanja otpada: Zelena čistka", "Filmovi u prosincu: Betlehem"])("%s may be one", (title) => { expect(notAnEvent(title)).toBeNull(); });
it("knows a month's films without a single screening for a programme", () => {
  const film = { ...blankCandidate("https://kazaliste.example/filmovi"), title: "FILMOVI U PROSINCU", startsAt: "2026-12-17T00:00:00+01:00", endsAt: "2026-12-29T00:00:00+01:00", isAllDay: true };
  expect(sortOut([film], new Date("2026-12-27T20:00:00+01:00"))).toMatchObject({ candidates: [], leftOut: [{ reason: "program kina bez popisa projekcija" }] });
});

it("asks nobody about a form that has not been filled in", () => {
  const now = new Date("2026-12-27T20:00:00+01:00");
  expect(upcomingBlocks(["XXXX", "pogledaj najavu", "2. i 3. siječnja u 20 sati", "XXX", "ŽANR", "SADRŽAJ FILMA:"], now).blocks).toEqual([]);
  expect(upcomingBlocks(["pogledaj najavu", "2. i 3. siječnja u 20 sati", "BETLEHEM: GODINA NULTA", "SADRŽAJ FILMA:"], now).blocks).toHaveLength(1);
});

it("takes the day in a news article's own address for the day it was put up", () => {
  const at = new Date("2026-12-28T09:00:00+01:00"), post = (day: string, slug: string, title: string, printed: string) => `<article><h3><a href="https://grad.example/2026/12/${day}/${slug}/">${title}</a></h3><span>${printed}</span></article>`;
  const html = `<main>${post("28", "zborovi", "Vrhunski doživljaj na koncertu zborova", "28. 12. 2026.")}${post("27", "aura", "Nastavak bogatog programa uz Aura band", "27. 12. 2026.")}${post("20", "klapa", "Koncert klape", "30. 12. 2026.")}</main>`;
  const { candidates } = readListing(html, "https://grad.example/novosti/", textOf, parser, at);
  expect(candidates.map(({ title, startsAt, _open }) => [title, startsAt.slice(0, 10), Boolean(_open)])).toEqual([["Vrhunski doživljaj na koncertu zborova", "", true], ["Nastavak bogatog programa uz Aura band", "", true], ["Koncert klape", "2026-12-30", false]]);
  expect(candidates[0]).toMatchObject({ _published: "2026-12-28" });
  expect(candidates[0]).not.toHaveProperty("_fallback");
});

it("leaves the day a site prints before a name out of the card's title", () => {
  const title = (some: string) => asCard({ ...blankCandidate("https://dom.example/x"), title: some, startsAt: "2027-01-01T20:00:00+01:00" }).title;
  expect(title("1.1. 2027. Novogodišnji koncert PJENUŠAC I TAMBURE!")).toBe("Novogodišnji koncert PJENUŠAC I TAMBURE!");
  expect(title("01.01.2027. - Novogodišnji koncert")).toBe("Novogodišnji koncert");
  // Another day than the card's is part of what is said, and so is a number that is no date.
  for (const kept of ["2.1.2027. Novogodišnji koncert", "1.1.2027.", "35. godišnjica akcije", "10. prosinca: Dan ljudskih prava"]) expect(title(kept)).toBe(kept);
});

it("takes the town a hall's name ends with, and none a street or a guest is named after", () => {
  const towns = ["Brod", "Osijek", "Slavonski Brod", "Virovitica", "Vukovar"];
  expect(["Gradska knjižnica i čitaonica Virovitica", "Muzej Brodskog Posavlja, Slavonski Brod", "Dom kulture (Vukovar)"].map((venue) => townOfVenue(venue, towns))).toEqual(["Virovitica", "Slavonski Brod", "Vukovar"]);
  expect(["Vukovarska ulica 1", "Osijek 2 dvorana", "Dom kulture", "", undefined].map((venue) => townOfVenue(venue, towns))).toEqual(["", "", "", "", ""]);
});

it("an overview is one only while it gives no hour of its own", () => {
  const card = (title: string, over: Partial<Discovered> = {}): Discovered => ({ ...blankCandidate("https://dom.example/a"), title, ...over });
  const kept = (title: string, over?: Partial<Discovered>) => sortOut([card(title, over)], new Date("2026-12-10T10:00:00+01:00")).candidates.length;
  for (const title of ["Božićni koncerti", "Novogodišnji koncerti"]) {
    expect(kept(title, { startsAt: "2026-12-20T19:00:00+01:00" })).toBe(1);
    expect(kept(title)).toBe(0);
    expect(kept(title, { startsAt: "2026-12-20T00:00:00+01:00", isAllDay: true })).toBe(0);
  }
  expect(kept("Događanja u gradu", { startsAt: "2026-12-20T19:00:00+01:00" })).toBe(0);
});

it("reads a line of a cinema's front page that names a concert, its day and its hour (Kino Našice)", () => {
  const box = "<div class='ekit-heading__description'> <p>19. prosinca u 17 sati</p> <p>Koncert \"Gdje je naša mirna luka\" Našičke mežoretkinje Dora</p> <p>27. prosinca u 19 sati</p> <p>Božićni koncert HKD-a \"Lisinski\" Našice</p> </div>";
  const { candidates, unresolved } = readListing(`<html><body><section><div class="elementor-widget-container"><h2 class="ekit-heading--title">IZDVAJAMO!</h2>${box}</div></section></body></html>`, "https://kino-nasice.example/", textOf, parser, now);
  expect(candidates).toEqual([]);
  expect(unresolved.join("\n")).toContain("27. prosinca u 19 sati\nBožićni koncert HKD-a \"Lisinski\" Našice");
  // The model gave the day alone, and the card said that the source names no hour.
  const answer = (date: string, text: string) => candidateFromQuotes({ title: "Božićni koncert HKD-a \"Lisinski\" Našice", date, time: "", until: "", place: "", price: "", free: "" }, { text }, blankCandidate("https://kino-nasice.example/"), parser, now)!;
  expect(answer("27. prosinca", unresolved.join("\n")).startsAt).toBe("2026-12-27T19:00:00+01:00");
  // Not where the day is told twice, or the hour is of something else.
  for (const text of ["27. prosinca u 19 sati Kviz\n27. prosinca Božićni koncert HKD-a \"Lisinski\" Našice", "Božićni koncert HKD-a \"Lisinski\" Našice\nPrijave do 27. prosinca u 12 sati", "27. prosinca u 17 i 20 sati\nBožićni koncert HKD-a \"Lisinski\" Našice", "27. prosinca Božićni koncert HKD-a \"Lisinski\" Našice, a navečer kviz u 20 sati", "Sajam uz Božićni koncert HKD-a \"Lisinski\" Našice 27. prosinca, zatvaranje u 13 sati", "Božićni koncert HKD-a \"Lisinski\" Našice 27. prosinca, a muzej radi od 9 sati"]) expect(answer("27. prosinca", text).startsAt).toBe("2026-12-27T00:00:00+01:00");
});

it("does not take what is told of a play for what is told of a film", () => {
  const said = "Režija: Ana Horvat. Žanr: komedija. Trajanje: 90 min.";
  expect(tellsOfFilm(`Mišolovka, gostovanje HNK Zadar. ${said}`)).toBe(false);
  for (const film of [`Kino Urania prikazuje Fjord. ${said}`, `Projekcija u 20 sati. ${said}`, "REŽIJA: Ana Horvat. ŽANR: akcija, triler. TRAJANJE: 119 min. ULOGE: Ivan Ivić", "REŽIJA: Ana Horvat, TRAJANJE FILMA: 98 min"]) expect(tellsOfFilm(film)).toBe(true);
});
