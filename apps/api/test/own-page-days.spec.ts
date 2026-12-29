import { AiEventParserService } from "../src/ai-parser/ai-event-parser.service";
import { sourceTimes } from "../src/ai-parser/date-evidence";
import { eventDay, newYearsEve, readOwnPage, standsForEvents } from "../src/monitored-sources/detail-page";
import { readListing } from "../src/monitored-sources/listing-reader";

const parser = new AiEventParserService();
const textOf = (html: string) => parser.textForFingerprint(html);
const now = new Date("2026-12-28T09:00:00+01:00");
const read = (title: string, paragraphs: string[], { posted, published, url = "https://portal.example/najave/a" }: { posted?: string; published?: string; url?: string } = {}) =>
  readOwnPage(`<html><head><title>${title}</title>${posted ? `<meta property="article:published_time" content="${posted}T08:00:00+01:00">` : ""}</head><body><main><h1>${title}</h1>${paragraphs.map((text) => `<p>${text}</p>`).join("")}</main></body></html>`, url, textOf, { title, now, published });

describe("different things on one programme page", () => {
  const programme = (entries: string[]) => entries.flatMap((entry, i) => [`${10 + i}.1.2027.`, `19:00 ${entry}`]);
  it.each([
    ["with the names beside the hour", programme(["Fjord, norveški film", "Hamlet, gostovanje HNK Osijek", "Kviz znanja za sve ekipe", "Koncert klape Cambi"])],
    ["with short names under the hour", ["Fjord", "Hamlet", "Kviz znanja", "Klapa Cambi"].flatMap((entry, i) => [`${10 + i}.1.2027.`, "19:00", entry])],
  ])("are not one event on four evenings, %s", (_name, lines) => {
    const own = read("Program Doma kulture", ["Dom kulture poziva sve na bogat program tijekom siječnja uz slobodan ulaz.", ...lines]);
    expect(own.detail.startsAt).toBeUndefined();
    expect(own.fragment?.text).toContain("Klapa Cambi".slice(-5));
  });
  it("are one event where the title names one thing, whatever each day of it is about", () => {
    const own = read("Zimske radionice u ZOO vrtu", ["Vrt poziva djecu na zimske radionice kroz druženje i igru.", ...programme(["Zimski san", "Ibisi", "Sivi vuk"])]);
    expect(own.detail.occurrences).toHaveLength(3);
  });
  it("are still one event where every evening says the same, or only names the hall", () => {
    const same = eventDay(["Hamlet", ...programme(["Hamlet", "Hamlet", "Hamlet"])].join("\n"), { now });
    expect(same).toMatchObject({ occurrences: [{ startsAt: "2027-01-10T19:00:00+01:00" }, { startsAt: "2027-01-11T19:00:00+01:00" }, { startsAt: "2027-01-12T19:00:00+01:00" }] });
    const halls = eventDay(["Jumanji", "10.1.2027. 18:00", "Dvorana 1", "Kupi ulaznicu", "11.1.2027. 20:30", "Dvorana 2, 3D", "Kupi ulaznicu"].join("\n"), { now });
    expect(halls).toMatchObject({ occurrences: [{ startsAt: "2027-01-10T18:00:00+01:00" }, { startsAt: "2027-01-11T20:30:00+01:00" }] });
  });
});

describe("a story that speaks of last night", () => {
  it("is over when it is a report", () => {
    expect(read("Koncert klape", ["Sinoć je u Domu kulture održan koncert klape Cambi pred punom dvoranom.", "Publika je klapu ispratila dugim pljeskom."], { posted: "2026-12-28" }).over).toBe(true);
  });
  it.each([
    ["tonight, with its day", ["Nakon sinoćnjeg koncerta za djecu, večeras, 28. prosinca u 20 sati u Domu kulture nastupa Gradska glazba."]],
    ["tonight", ["Sinoć je otvoren festival. Večeras u 20 sati u Domu kulture nastupa Klapa Dunav."]],
    ["an exhibition that stays open", ["Sinoć je u Gradskom muzeju otvorena izložba slikara Ivana Horvata.", "Izložba ostaje otvorena do kraja siječnja, a može se razgledati radnim danom."]],
    ["a concert whose tickets went on sale", ["Jučer je počela prodaja ulaznica za koncert klape Cambi u subotu u Domu kulture u 20 sati."]],
  ])("is not over when it announces: %s", (_name, paragraphs) => {
    const own = read("Koncert Gradske glazbe", paragraphs, { posted: "2026-12-28" });
    expect(own.over).toBe(false);
    if (!/izložba/.test(paragraphs[0])) expect(Boolean(own.detail.startsAt ?? own.fragment)).toBe(true);
  });
});

describe("a report that goes on to say what is still to come", () => {
  const report = ["28. 12. 2026.", "Program Adventa bliži se završetku, a posjetitelji su i sinoć pohodili središte grada i ispunili crkvu na koncertu zborova.", "U utorak nas od 17:00 sati očekuje uprizorenje živih jaslica, a u četvrtak doček nove 2027. godine uz Bonus Band."];
  it("is put to a reader, and its day of publication is joined to no hour of the text", () => {
    const own = read("Vrhunski doživljaj na koncertu zborova", report, { url: "https://grad.example/2026/12/28/dozivljaj" });
    expect(own).toMatchObject({ over: false, detail: {} });
    expect(own.detail.startsAt).toBeUndefined();
    expect(own.fragment).toMatchObject({ published: "2026-12-28", text: expect.stringContaining("živih jaslica") });
  });
  it("is put to a reader too where the day it gives is of something else than its title, and not where it is of the same", () => {
    const opening = "Brojni su posjetitelji i sinoć ispunili dvoranu do posljednjeg mjesta, a publika je bila oduševljena.";
    expect(read("Vrhunska večer tamburaša", [opening, "Očekuje nas i veliki Kviz znanja 2.1.2027. u organizaciji Udruge mladih."])).toMatchObject({ report: true, fragment: { another: true } });
    expect(read("Vrhunska večer tamburaša", [opening, "Očekuje nas i Kviz znanja 2.1.2027. uz Udrugu mladih, a Zimski bal 6.1.2027."])).toMatchObject({ report: true, fragment: { another: true } });
    expect(read("Vrhunska večer tamburaša", [opening, "Nova večer tamburaša održat će se 2.1.2027. u istoj dvorani u središtu grada."])).toMatchObject({ detail: { startsAt: "2027-01-02T00:00:00+01:00" }, fragment: null });
  });
  it("takes no measure for an hour", () => {
    for (const text of ["Staza će biti u širini od 1,50 metara i duljini od 2,20 km.", "Od 4,30 posto do 5,10 posto.", "Teži od 3,15 kg"]) expect(sourceTimes(text)).toEqual([]);
    expect(sourceTimes("Početak u 19,30 u Domu kulture")).toEqual(["19:30"]);
  });
});

describe("what an announcement says in words a page also prints around it", () => {
  it.each(["Autor Ivan Horvat predstavlja knjigu 5. siječnja 2027. u 19 sati u Gradskoj knjižnici.", "Foto izložba Marka Markovića otvara se 5. siječnja 2027. u 19 sati."])("keeps the line: %s", (line) => {
    expect(read("Susret u knjižnici", [line, "Ulaz je slobodan, a pozvani su svi koji vole dobru knjigu i fotografiju."]).detail.startsAt).toBe("2027-01-05T19:00:00+01:00");
  });
  it("still leaves out who wrote and took it", () => {
    const own = read("Koncert klape", ["Autor: Ivan Horvat", "Foto: Marko Marković", "Koncert klape održat će se 5. siječnja 2027. u 19 sati u Domu kulture."]);
    expect(own.detail.description).not.toMatch(/Horvat|Marković/);
  });
});

describe("New Year's Eve named by both years", () => {
  it.each(["2026./2027.", "2026/2027", "2026./27.", "2026.-2027."])("is the evening between them: %s", (years) => {
    expect(newYearsEve(`Doček Nove godine ${years}`, now)).toBe("2026-12-31");
  });
  it("takes no hour for a year", () => expect(newYearsEve("Doček Nove godine 2027 - 22 sata", now)).toBe("2026-12-31"));
});

describe("a story that speaks of yesterday and announces in words", () => {
  it.each(["Festival će se održati idućeg vikenda u Domu kulture.", "Drugi koncert je iduće subote.", "Drugi je koncert na Tri kralja u 19 sati.", "Nova izvedba je na Valentinovo."])("is not over: %s", (line) => {
    expect(read("Zimski festival klapa", ["Jučer je na konferenciji za medije najavljen program.", line]).over).toBe(false);
  });
});

describe("a title that stands for what a house has on", () => {
  it.each(["Program kina za siječanj", "Repertoar kazališta", "Kino večer u domu", "Filmske večeri u Domu kulture", "Događanja u Gradskom vrtu", "Raspored projekcija"])("is taken apart: %s", (title) => expect(standsForEvents(title)).toBe(true));
  it.each(["Program Dana grada Našica", "Program Đakovačkih vezova", "Program Karnevala", "Program obilježavanja Dana grada", "Program u povodu Dana grada Našica", "Program za djecu", "Novogodišnji program za djecu na Trgu", "Kino Urania: Dina", "Natjecanje u programiranju", "Advent u Belišću 2026. [program]", "Festival kratkog filma", "Radionice u knjižnici"])("is one event: %s", (title) => expect(standsForEvents(title)).toBe(false));
});

describe("a report that promises nothing", () => {
  it.each(["Sinoć je na Badnjak u župnoj crkvi održan koncert zborova.", "Jučer je na Štefanje održan turnir, a publika je uživala do kraja večeri.", "Sinoć je održan koncert, a prihod od prodaje kolača ide za djecu."])("is over: %s", (line) => {
    expect(read("Koncert zborova", [line, "Publika je bila oduševljena, a dvorana puna do posljednjeg mjesta."])).toMatchObject({ over: true, fragment: null });
  });
});

describe("a report that names what is still open or to come", () => {
  it.each(["Sinoć je u galeriji otvorena izložba koja ostaje otvorena do kraja siječnja.", "Jučer je na konferenciji za medije najavljen koncert Gibonnija na Valentinovo."])("is not over: %s", (line) => expect(read("Novosti iz grada", [line]).over).toBe(false));
});

describe("a month in a page about something else than an event", () => {
  it.each([["Nastavak uređenja Ulice bana Jelačića", "Tijekom siječnja nastavljaju se radovi na uređenju ulice."], ["Gradska knjižnica dobila nove police", "Tijekom prosinca postavljene su nove police."], ["Cijepljenje protiv gripe", "Cijepljenje se provodi tijekom siječnja u svim ambulantama."]])("dates nothing: %s", (title, line) => {
    expect(read(title, [line]).detail.startsAt).toBeUndefined();
  });
  it.each(["Slike Ivana Horvata izložene su tijekom siječnja 2027.", "Klizalište je otvoreno tijekom siječnja 2027.", "Tijekom siječnja 2027. djeca se mogu besplatno sanjkati.", "Fotografije Ane Kovač mogu se vidjeti tijekom siječnja 2027."])("still dates what people may come to: %s", (line) => {
    expect(read("Zima u gradu", [line]).detail.startsAt).toBe("2027-01-01T00:00:00+01:00");
  });
  it("still dates what is held", () => expect(read("Izložba slika", ["Izložba se može pogledati tijekom siječnja u knjižnici."]).detail.startsAt).toBe("2027-01-01T00:00:00+01:00"));
});

describe("an hour that is of something else than the start", () => {
  it.each(["Festival tamburice održava se 8., 9. i 10. siječnja 2027., a svečano otvorenje je u 18 sati.", "Vašar je 8., 9. i 10. siječnja 2027., a ručak se dijeli u 12 sati.", "Festival je 8., 9. i 10. siječnja 2027., svečano otvorenje je u 18 sati."])("is not given to every day: %s", (line) => {
    const { detail } = read("Susret na trgu", [line]);
    expect(detail.occurrences ?? []).toEqual([]);
    expect(detail.startsAt ?? "").not.toMatch(/T1[28]:/);
  });
  it("is given to every day where the line says so", () => expect(read("Susret na trgu", ["Koncerti su 8., 9. i 10. siječnja 2027. u Domu kulture u 20 sati."]).detail.occurrences).toHaveLength(3));
  it.each(["Radionica u trajanju od 5 sati održat će se 9. siječnja 2027.", "Koncert klape 9. siječnja 2027., trajanje 2 h", "Predstava 9. siječnja 2027. traje oko 2 sata"])("is not how long it lasts: %s", (line) => {
    expect(sourceTimes(line)).toEqual([]);
    expect(read("Susret na trgu", [line]).detail.startsAt).toBe("2027-01-09T00:00:00+01:00");
  });
  it("is still when it is on", () => { expect(sourceTimes("Traje od 10 do 18 sati")).toEqual(["10:00", "18:00"]); expect(sourceTimes("Sajam traje od 9 sati")).toEqual(["09:00"]); for (const line of ["Radionica u trajanju od 10 sati do 12 sati", "Trajanje: 10 h – 12 h", "Traje 10 sati do 12 sati"]) expect(sourceTimes(line)).toEqual(["10:00", "12:00"]); });
  it("leaves what follows the hour alone", () => expect(read("Susret na trgu", ["Koncerti su 8., 9. i 10. siječnja 2027. u 18 sati, a ulaz je slobodan."]).detail.occurrences).toHaveLength(3));
});

describe("a page made to keep the process busy", () => {
  const spent = (work: () => unknown) => { const from = performance.now(); work(); return performance.now() - from; };
  /** Read in time, or, on a machine that is slow at everything, in time that grows with the page: four times as long a page may not take sixteen times as long. */
  const quick = (work: (share: number) => unknown, limit = 2_500) => {
    if (spent(() => work(1)) < limit) return;
    const quarter = Math.min(spent(() => work(0.25)), spent(() => work(0.25))), whole = Math.min(spent(() => work(1)), spent(() => work(1)));
    expect(whole / quarter).toBeLessThan(8);
    expect(whole).toBeLessThan(10_000);
  };
  it("is told by how the time grows where the machine is slow", () => {
    const wait = (ms: number) => { const until = performance.now() + ms; while (performance.now() < until); };
    quick((share) => wait(100 * share), 50);
    expect(() => quick((share) => wait(100 * share ** 2), 50)).toThrow();
  });
  it.each(["ulaznica", "podjela", "prodaja", "dočekaj", "sinoćnj", "tijekom", "program", "filmsk", "idućeg", "trajanje", "festival", "9.1.2027.", "2026./", "19:00", "a,"])("is read in time when it repeats %s", (word) => {
    for (const between of ["", " ", ","]) quick((share) => read("Koncert klape", [`${word}${between}`.repeat((share * 40_000) / word.length)]));
  });
  it.each(["<div/>", "<div><!--</div>-->", "<div></b>", "<section/>", "<b x=1><p>", "<table>a", "<table><div>", "<template>", "<svg>", "<nav>", "<script>", "<style>", "<div a", "<"])("is read in time when it nests %s", (tag) => {
    quick((share) => { readListing(`<html><body>${tag.repeat((share * 480_000) / tag.length)}</body></html>`, "https://portal.example/", textOf, parser, now); });
    quick((share) => read("Koncert klape", [tag.repeat((share * 480_000) / tag.length)]));
  });
  it("is called unreadable where it goes deeper or on for longer than any page", () => {
    for (const body of [`${"<div>".repeat(1_200)}Koncert je 9.1.2027. u 20:00`, `${"<b></b>".repeat(300_100)}<p>Koncert je 9.1.2027. u 20:00</p>`]) expect(read("Koncert klape", [body])).toMatchObject({ incomplete: true, over: false, fragment: null });
  });
  it.each(["<div a", "<", "<br "])("has its text taken in time when it repeats %s", (tag) => quick((share) => textOf(tag.repeat((share * 480_000) / tag.length))));
  it("is read in time when one paragraph holds two thousand dates", () => quick((share) => readListing(`<html><body><main><h1>Koncert</h1><p>${"1.1.2027. 19:00<br>".repeat(share * 2_000)}</p></main></body></html>`, "https://portal.example/", textOf, parser, now)));
});

describe("the moment a page was put up, printed over its text", () => {
  it.each(["27.12.2026. 14:35", "28.12.2026. 08:35"])("is not the event's: %s", (stamp) => {
    const own = read("Koncert klape Cambi", [stamp, "Koncert klape Cambi je 9. siječnja 2027. u 20:00 sati u Domu kulture."]);
    expect(own.over).toBe(false);
    expect(own.detail.startsAt).toBeUndefined();
    expect(own.fragment?.text).toContain("9. siječnja 2027.");
  });
  it("is known for what it is where the listing gave the same day", () => {
    const own = read("Koncert klape Cambi", ["27.12.2026. 14:35", "Koncert klape Cambi je 9. siječnja 2027. u 20:00 sati u Domu kulture."], { published: "2026-12-27" });
    expect(own.detail.startsAt).toBe("2027-01-09T20:00:00+01:00");
  });
  it("is the event's own where the text says the same hour, or nothing else", () => {
    expect(read("Koncert klape Cambi", ["28.12.2026. 20:00", "Koncert počinje u 20 sati, a sljedeći je 5. siječnja 2027. u Našicama."]).detail.startsAt).toBe("2026-12-28T20:00:00+01:00");
    expect(read("Koncert klape Cambi", ["28.12.2026. 20:00", "Klapa pjeva stare i nove pjesme u Domu kulture."]).detail.startsAt).toBe("2026-12-28T20:00:00+01:00");
  });
});

describe("a day in the address of a page", () => {
  const card = (day: string) => `<html><body><main>${[["koncert-klape", "Koncert klape"], ["izlozba", "Izložba slika"], ["radionica", "Radionica za djecu"]].map(([slug, title]) => `<article><h3><a href="/dogadanja/${day}/${slug}/">${title}</a></h3><p>${day.split("/").reverse().map(Number).join(". ")}.</p></article>`).join("")}</main></body></html>`;
  const starts = (day: string) => readListing(card(day), "https://dom.example/dogadanja", textOf, parser, now).candidates.map(({ startsAt }) => startsAt.slice(0, 10));
  it("is the event's when it is still to come", () => expect(starts("2027/01/15")).toEqual(["2027-01-15", "2027-01-15", "2027-01-15"]));
  it("may be the day of publication when it is not", () => expect(starts("2026/12/27")).not.toContain("2026-12-27"));
  it("is read off the event's own page too", () => {
    expect(read("Koncert klape", ["15. 1. 2027.", "Klapa pjeva stare i nove pjesme u Domu kulture."], { url: "https://dom.example/2027/01/15/koncert" })).toMatchObject({ detail: { startsAt: "2027-01-15T00:00:00+01:00" }, fragment: null });
  });
});

describe("New Year's Eve, and a month, in passing", () => {
  it.each(["Radovi na trgu bit će gotovi prije dočeka Nove godine.", "Trgovine rade kraće uoči dočeka Nove godine.", "Nakon dočeka Nove godine slijedi čišćenje trga."])("makes no event of a story about something else: %s", (text) => {
    expect(read("Obnova trga pri kraju", [text, "Vrijednost radova je velika, a izvođač poštuje rokove."], { posted: "2026-12-20" }).detail.startsAt).toBeUndefined();
  });
  it("is the evening where the page is about it", () => {
    expect(read("Doček Nove godine na Trgu", ["Zabava uz glazbu i vatromet, a ulaz je slobodan za sve posjetitelje."], { posted: "2026-12-20" }).detail.startsAt).toBe("2026-12-31T00:00:00+01:00");
    expect(read("Slavonia Band na Trgu", ["Doček Nove godine uz Slavonia Band počinje u 22 sata."], { posted: "2026-12-20" }).detail.startsAt).toBe("2026-12-31T22:00:00+01:00");
  });
  it("reads January, written about in December, as the next one", () => {
    expect(eventDay("Tijekom siječnja održavaju se radionice", { published: "2026-12-20", now })).toMatchObject({ startsAt: "2027-01-01T00:00:00+01:00" });
    expect(eventDay("Tijekom prosinca održavaju se radionice", { published: "2026-12-20", now })).toMatchObject({ startsAt: "2026-12-01T00:00:00+01:00" });
  });
});

describe("one day printed twice over the text", () => {
  const story = "Klapa pjeva stare i nove pjesme u dvorani doma kulture uz goste iz cijele Hrvatske.";
  it("with two hours is two performances", () => {
    const { detail, warnings } = read("Hamlet", ["9.1.2027. 17:00", "9.1.2027. 20:00", story]);
    expect(detail.occurrences?.map(({ startsAt }) => startsAt)).toEqual(["2027-01-09T17:00:00+01:00", "2027-01-09T20:00:00+01:00"]);
    expect(warnings.join()).toContain("više termina");
  });
  it("as its start and its end, or as the hour the doors open, is one", () => {
    for (const lines of [["Početak:", "9.1.2027. 19:00", "Završetak:", "9.1.2027. 22:00"], ["Od: 9.1.2027. 19:00", "Do: 9.1.2027. 22:00"], ["9.1.2027. 19:00", "Otvaranje vrata", "9.1.2027. 18:30"]]) {
      const { detail } = read("Koncert klape", [...lines, story]);
      expect([detail.startsAt, detail.occurrences]).toEqual(["2027-01-09T19:00:00+01:00", undefined]);
    }
  });
  it("once with its end keeps the end", () => {
    expect(read("Koncert klape", ["9.1.2027. 19:30 - 21:00", "9.1.2027. 19:30", story]).detail).toMatchObject({ startsAt: "2027-01-09T19:30:00+01:00", endsAt: "2027-01-09T21:00:00+01:00" });
  });
  it("with one hour is one", () => {
    for (const lines of [["9.1.2027. 17:00", "9.1.2027. 17:00", story], ["9.1.2027.", "9.1.2027. 17:00", story]]) { const { detail } = read("Hamlet", lines); expect([detail.startsAt, detail.occurrences]).toEqual(["2027-01-09T17:00:00+01:00", undefined]); }
  });
});

describe("an hour that the clock skips", () => {
  it.each([["alone", ["28.3.2027. 02:30"]], ["among others", ["27.3.2027. 02:30", "28.3.2027. 02:30"]], ["as the end of a run", ["27.3.2027. 20:00 - 28.3.2027. 02:30"]], ["as the start of a run", ["28.3.2027. 02:30 - 29.3.2027. 20:00"]]])("stops nothing, %s", (_name, lines) => {
    const { detail } = read("Noćni koncert klape", [...lines, "Klapa pjeva stare i nove pjesme u dvorani doma kulture uz goste iz cijele Hrvatske."]);
    for (const start of [detail.startsAt, ...(detail.occurrences ?? []).map(({ startsAt }) => startsAt)]) expect(start === undefined || Number.isFinite(Date.parse(start))).toBe(true);
  });
});
