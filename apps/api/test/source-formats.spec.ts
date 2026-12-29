import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gatherScreenings, readListing } from "../src/monitored-sources/listing-reader";
import { calendarAsHtml, eventsApiAsHtml, feedAsHtml, formatOf, nextPageUrl, nextRepeat, programmePdfs } from "../src/monitored-sources/source-formats";
import { eventDay, readOwnPage } from "../src/monitored-sources/detail-page";
import { AiEventParserService } from "../src/ai-parser/ai-event-parser.service";

const parser = new AiEventParserService();
const read = (html: string) => parser.extractJsonLdEvents(html, "https://tz.example/kalendar")!.candidates;
const page = (body: string, contentType = "text/html", bytes?: Buffer) => ({ body, contentType, bytes });

describe("what a source answers with", () => {
  it.each([
    ["html", page("<!doctype html><html></html>")],
    ["feed", page('<?xml version="1.0"?>\n<rss version="2.0"></rss>', "text/xml")],
    ["feed", page('<feed xmlns="http://www.w3.org/2005/Atom"></feed>')],
    ["calendar", page("BEGIN:VCALENDAR\r\nVERSION:2.0", "text/plain")],
    ["events-api", page('{"events":[{"title":"Koncert","start_date":"2027-01-08 19:00:00"}]}', "application/json")],
    ["html", page('{"html":"<div></div>","max_num_pages":2}', "application/json")],
    ["pdf", page("", "application/octet-stream", Buffer.from("%PDF-1.7"))],
    ["image", page("", "image/jpeg", Buffer.from([0xff, 0xd8]))],
  ])("%s", (format, answer) => { expect(formatOf(answer)).toBe(format); });
});

describe("a calendar feed", () => {
  const ics = (body: string) => `BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\n${body}\r\nEND:VEVENT\r\nEND:VCALENDAR`;
  it("keeps Zagreb time, unfolds lines and reads the place", () => {
    const [event] = read(calendarAsHtml(ics("SUMMARY:Koncert\\, drugi dio\r\nDTSTART;TZID=Europe/Zagreb:20270108T190000\r\nDTEND;TZID=Europe/Zagreb:20270108T210000\r\nLOCATION:Dom kulture\\, Trg slobode 3\r\nDESCRIPTION:Ulaz je\r\n  slobodan.</script>\r\nBEGIN:VALARM\r\nDESCRIPTION:Podsjetnik\r\nEND:VALARM")));
    expect(event).toMatchObject({ title: "Koncert, drugi dio", venueName: "Dom kulture", address: "Trg slobode 3", isAllDay: false, description: expect.stringContaining("Ulaz je slobodan.") });
    expect(new Date(event.startsAt).toISOString()).toBe("2027-01-08T18:00:00.000Z");
  });
  it("reads UTC as UTC, and an all-day end as the day before", () => {
    expect(new Date(read(calendarAsHtml(ics("SUMMARY:A\r\nDTSTART:20270108T190000Z")))[0].startsAt).toISOString()).toBe("2027-01-08T19:00:00.000Z");
    const [days] = read(calendarAsHtml(ics("SUMMARY:Sajam\r\nDTSTART;VALUE=DATE:20270108\r\nDTEND;VALUE=DATE:20270111")));
    expect(days.isAllDay).toBe(true);
    expect(calendarAsHtml(ics("SUMMARY:Sajam\r\nDTSTART;VALUE=DATE:20270108\r\nDTEND;VALUE=DATE:20270111"))).toContain('"endDate":"2027-01-10"');
  });
  it("says that an entry was cancelled, so an event we have can be corrected", () => {
    expect(read(calendarAsHtml(ics("SUMMARY:A\r\nSTATUS:CANCELLED\r\nDTSTART:20270108T190000Z")))[0].title).toBe("OTKAZANO: A");
  });
  it("offers the next term of a series that began long ago, and keeps its length", () => {
    const [event] = read(calendarAsHtml(ics("SUMMARY:Pub kviz\r\nDTSTART;TZID=Europe/Zagreb:20240104T200000\r\nDTEND;TZID=Europe/Zagreb:20240104T220000\r\nRRULE:FREQ=WEEKLY")));
    expect(Date.parse(event.startsAt)).toBeGreaterThan(Date.now() - 86_400_000);
    expect(Date.parse(event.startsAt)).toBeLessThan(Date.now() + 8 * 86_400_000);
    expect(Date.parse(event.endsAt) - Date.parse(event.startsAt)).toBe(2 * 3_600_000);
  });
  it.each([
    ["every other Friday", "2026-12-04", "FREQ=WEEKLY;INTERVAL=2", [], "2026-12-20", "2027-01-01"],
    ["Tuesdays and Thursdays", "2026-12-01", "FREQ=WEEKLY;BYDAY=TU,TH", [], "2026-12-23", "2026-12-24"],
    ["with a day left out", "2026-12-04", "FREQ=WEEKLY", ["2026-12-25"], "2026-12-20", "2027-01-01"],
    ["the last Friday of a month", "2026-01-30", "FREQ=MONTHLY;BYDAY=-1FR", [], "2026-12-26", "2027-01-29"],
    ["the second Saturday", "2026-01-10", "FREQ=MONTHLY;BYDAY=2SA", [], "2026-12-20", "2027-01-09"],
    ["once a year", "2020-02-06", "FREQ=YEARLY", [], "2026-12-20", "2027-02-06"],
    ["until a day now past", "2026-01-02", "FREQ=WEEKLY;UNTIL=20260601T000000Z", [], "2026-12-20", null],
    ["a number of times, all over", "2026-12-01", "FREQ=DAILY;COUNT=3", [], "2026-12-20", null],
    ["by a rule not read here", "2026-12-01", "FREQ=MONTHLY;BYSETPOS=1;BYDAY=MO", [], "2026-12-20", "2026-12-01"],
  ])("a series %s", (_name, first, rule, skipped, today, next) => { expect(nextRepeat(first, rule, skipped, today)).toBe(next); });
});

describe("a page made to keep the server busy", () => {
  const within = (work: () => unknown) => { const from = Date.now(); work(); expect(Date.now() - from).toBeLessThan(500); };
  it("opens with a hundred comments", () => within(() => expect(formatOf(page(`${"<!---->".repeat(130)}<html>`))).toBe("html")));
  it("is a calendar line of parameters without an end", () => within(() => calendarAsHtml(ics2(`X${";a".repeat(20_000)}`))));
  it("is a feed of items never closed", () => within(() => feedAsHtml(`<rss>${"<item><title>a".repeat(100_000)}</rss>`)));
  it("is a million links never closed", () => within(() => { nextPageUrl("html", "<a href='x' ".repeat(100_000), "https://tz.example/"); programmePdfs("<a href='program.pdf'>".repeat(20_000), "https://tz.example/", 2027); }));
});
const ics2 = (line: string) => `BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\n${line}\r\nEND:VEVENT\r\nEND:VCALENDAR`;

it("reads the public events API of a WordPress calendar", () => {
  const body = JSON.stringify({ events: [{ title: "Maškare", description: "<p>Povorka</p>", url: "https://tz.example/maskare", start_date: "2027-02-06 14:00:00", end_date: "2027-02-06 18:00:00", all_day: false, venue: { venue: "Korzo", address: "Korzo 1", city: "Đakovo" }, image: { url: "https://tz.example/m.jpg" }, cost: "" }], next_rest_url: "https://tz.example/wp-json/tribe/events/v1/events?page=2" });
  expect(read(eventsApiAsHtml(body))[0]).toMatchObject({ title: "Maškare", city: "Đakovo", venueName: "Korzo", address: "Korzo 1", sourceUrl: "https://tz.example/maskare", imageUrl: "https://tz.example/m.jpg", isFree: null });
  expect(nextPageUrl("events-api", body, "https://tz.example/wp-json/tribe/events/v1/events")).toBe("https://tz.example/wp-json/tribe/events/v1/events?page=2");
});

it("turns a news feed into a listing with links", () => {
  const html = feedAsHtml('<rss><channel><title>Vijesti</title><item><title><![CDATA[Koncert & ples]]></title><link>https://tz.example/koncert</link><description><![CDATA[<p>8. siječnja 2027.</p>]]></description></item><item><title>Izlo&#382;ba</title></item></channel></rss>');
  expect(html.match(/<article\b/g)).toHaveLength(2);
  expect(html).toContain('<a href="https://tz.example/koncert">Koncert &amp; ples</a>');
  expect(html).toContain("8. siječnja 2027.");
});

describe("a feed of events, as novagradiska.hr sent it on 27 December 2026", () => {
  const xml = readFileSync(join(__dirname, "fixtures/events-feed.xml"), "utf8"), now = new Date("2026-12-27T20:00:00+01:00");
  const reading = (some = xml) => readListing(feedAsHtml(some), "https://novagradiska.hr/events/feed/", (html) => parser.textForFingerprint(html), parser, now);
  it("gives each item once, under its own title, at its own address and hour", () => {
    const { candidates, unresolved } = reading();
    expect(candidates.map(({ title, startsAt, sourceUrl }) => [title, startsAt.slice(0, 16), sourceUrl.split("/").at(-2)])).toEqual([
      ["FANTOM OPERE", "2026-12-28T19:00", "fantom-opere"],
      ["ANGRY BIRDS FILM 3", "2026-12-29T17:00", "angry-birds-film-3-sink-2"],
      ["ANGRY BIRDS FILM 3", "2026-12-28T17:00", "angry-birds-film-3-sink"],
      ["KAZALIŠNA PREDSTAVA – INFIŠACIJE – HNK ZADAR", "2027-01-18T20:00", "kazalisna-predstava-infisacije-hnk-zadar"],
    ]);
    // What an item says besides its title is no entry, and nobody is paid to read it again.
    expect(unresolved).toEqual([]);
  });
  it("knows a film by what is told of it, and shows its evenings as one card", () => {
    const cards = gatherScreenings(reading().candidates.map((candidate, n) => ({ ...candidate, _discoveryKey: `k${n}` })));
    expect(cards.map(({ title, category, occurrences }) => [title, category, occurrences?.length ?? 1])).toEqual([["FANTOM OPERE", "film", 1], ["ANGRY BIRDS FILM 3", "film", 2], ["KAZALIŠNA PREDSTAVA – INFIŠACIJE – HNK ZADAR", expect.not.stringMatching(/^film$/), 1]]);
    expect(cards[1]).toMatchObject({ _alsoKeys: ["k2"], _alsoAt: ["https://novagradiska.hr/events/angry-birds-film-3-sink-2/"], sourceUrl: "https://novagradiska.hr/events/angry-birds-film-3-sink/" });
  });
  it("says which items are over, and leaves one that names no day to its own page", () => {
    expect(reading().leftOut.filter(({ reason }) => reason === "svi navedeni datumi su prošli").map(({ title }) => title)).toContain("DINA: TREĆI DIO");
    const item = (title: string, posted: string, text: string) => `<item><title>${title}</title><link>https://novagradiska.hr/events/${title.length}/</link><pubDate>${posted}</pubDate><description><![CDATA[${text}]]></description></item>`;
    const { candidates, leftOut } = reading(`<rss><channel>${item("Koncert puhačkog orkestra", "Mon, 21 Dec 2026 07:27:19 +0000", "Pozivamo vas na koncert. [&#8230;]")}${item("Koncert tamburaša", "Mon, 21 Dec 2026 07:27:19 +0000", "Nakon koncerta 20. 12. u 19:00 sviramo ponovno [&#8230;]")}${item("Stara vijest", "Mon, 05 Jan 2026 07:27:19 +0000", "Pozivamo vas na koncert.")}</channel></rss>`);
    // A summary cut off before its end may name the day ahead further on.
    expect(candidates).toMatchObject([{ title: "Koncert puhačkog orkestra", startsAt: "", _open: true, _published: "2026-12-21" }, { title: "Koncert tamburaša", _open: true }]);
    expect(leftOut).toHaveLength(1);
  });
});

describe("where a listing goes on", () => {
  const at = "https://tz.example/dogadanja/";
  it.each([
    ['<a class="next page-numbers" href="/dogadanja/page/2/">»</a>', "https://tz.example/dogadanja/page/2/"],
    ['<link rel="next" href="https://tz.example/dogadanja/?page=2&amp;x=1">', "https://tz.example/dogadanja/?page=2&x=1"],
    ['<a class="swiper-button-next" href="/x">›</a>', null],
    ['<a rel="next" href="https://drugi.example/2">›</a>', null],
    ['<a rel="next" href="https://tz.example/dogadanja/">›</a>', null],
    ["<a href='/kontakt'>Kontakt</a>", null],
  ])("%s", (html, next) => { expect(nextPageUrl("html", html, at)).toBe(next); });
});

it("finds this year's programmes among a page's PDFs", () => {
  const html = '<a href="/doc/program-sijecanj-2027.pdf">Preuzmi</a><a href="/doc/program-2024.pdf">Stari</a><a href="/doc/statut.pdf">Statut</a><a href="/doc/x.pdf"><b>Program Zimske čarolije</b></a>';
  expect(programmePdfs(html, "https://tz.example/", 2026)).toEqual(["https://tz.example/doc/program-sijecanj-2027.pdf", "https://tz.example/doc/x.pdf"]);
});

describe("the day a town's site prints over its news", () => {
  const now = new Date("2026-12-28T09:00:00+01:00"), url = "https://grad.example/2026/12/28/objava/";
  const own = (title: string, ...lines: string[]) => readOwnPage(`<html><body><main><h1>${title}</h1>${lines.map((line) => `<p>${line}</p>`).join("")}</main></body></html>`, url, (value) => parser.textForFingerprint(value), { title, now });
  const filler = "Grad je i ove godine pripremio bogat program za sve svoje sugrađane i goste, uz potporu brojnih udruga i suradnika.";
  it("is the day it was published, and not the day of an event", () => {
    // Seen on valpovo.hr: three reports became events "today", one of them at ten to two in the morning.
    expect(own("Vrhunski doživljaj na koncertu zborova", "28. pro 2026.", "28. 12. 2026.", `I sinoć je crkva bila ispunjena do posljednjeg mjesta. ${filler}`, "Koncert je počeo u 17:00 sati.").detail.startsAt).toBeUndefined();
    expect(own("Gradi se staza", "28. 12. 2026.", `Ukupna vrijednost projekta iznosi 75.068,25 eura, a širina 1.50 metara. ${filler}`).detail.startsAt).toBeUndefined();
  });
  it("tells a report by last night, unless it names an evening still to come", () => {
    expect(own("Nastavak bogatog programa", "28. 12. 2026.", `I sinoć je trg bio pun. ${filler}`, "Program se bliži vrhuncu u novogodišnjoj noći.")).toMatchObject({ over: true, fragment: null });
    expect(own("Nastavak bogatog programa", "28. 12. 2026.", `I sinoć je trg bio pun. ${filler}`, "Koncert klape je 30. prosinca u 19:00 sati, a doček 31. prosinca u 22:00 sata.").over).toBe(false);
  });
  it("asks whose the day is where a story dates something its title does not name", () => {
    const story = [`Uvodni dio akcije je iza nas, a građani su se odazvali u velikom broju. ${filler.repeat(16)}`, "Sljedeći na redu je Buvljak bez novca, koji se u novoj godini prvi put održava 9. siječnja 2027. godine u gradskom parku."];
    expect(own("Grad sve čišći: Uvodni dio priveden kraju, nova godina donosi velike akcije", ...story)).toMatchObject({ over: false, fragment: { text: expect.stringContaining("Buvljak bez novca") } });
    expect(own("Grad sve čišći: Uvodni dio priveden kraju, nova godina donosi velike akcije", ...story).detail.startsAt).toBeUndefined();
    expect(own("Razmjena: Buvljak u parku", ...story).detail.startsAt?.slice(0, 10)).toBe("2027-01-09");
  });
  it("hides no event of that day or a later one", () => {
    expect(own("Koncert zborova", "28. 12. 2026.", `Koncert zborova održat će se 28. prosinca u 19:00 sati u crkvi. ${filler}`).detail.startsAt).toBe("2026-12-28T19:00:00+01:00");
    expect(own("Koncert zborova", "28. 12. 2026.", `Koncert zborova održat će se 5. siječnja 2027. u 19:00 sati u crkvi. ${filler}`)).toMatchObject({ over: false, fragment: { text: expect.stringContaining("5. siječnja 2027.") } });
  });
});

describe("an event's own page, read without a model", () => {
  const now = new Date("2026-12-25T10:00:00Z");
  const html = (body: string) => `<meta property="og:image" content="/plakat.jpg"><article><h1>Koncert klape</h1><p>${body}</p><p>${"Klapa pjeva stare i nove pjesme u velikoj dvorani. ".repeat(5)}</p></article><aside>Sljedeće: 9. siječnja 2027. u 20:00</aside>`;
  const own = (body: string) => readOwnPage(html(body), "https://tz.example/klapa", (value) => parser.textForFingerprint(value), { now });
  const iso = (value?: string) => (value ? new Date(value).toISOString() : value);
  it("takes the one date and hour, the price, the picture and the text", () => {
    const read = own("Koncert je u petak, 8. siječnja 2027. u 19:00 sati. Cijena ulaznice je 7 €.");
    expect(read.detail).toMatchObject({ priceText: "7 €", isFree: false, imageUrl: "https://tz.example/plakat.jpg", description: expect.stringContaining("Klapa pjeva") });
    expect(iso(read.detail.startsAt)).toBe("2027-01-08T18:00:00.000Z");
    expect(read).toMatchObject({ fragment: null, warnings: [] });
  });
  it.each([
    ["no year", "Koncert je 8. siječnja u 19:00 sati u velikoj dvorani.", "2027-01-08T18:00:00.000Z", "godinu"],
    ["no hour", "Koncert je 8. siječnja 2027. u velikoj dvorani doma kulture.", "2027-01-07T23:00:00.000Z", "sat početka"],
  ])("says what to check with %s", (_name, body, start, warning) => {
    const read = own(body);
    expect(iso(read.detail.startsAt)).toBe(start);
    expect(read.warnings.join(" ")).toContain(warning);
  });
  it("leaves two dates to a reader, and hands over only the article", () => {
    const read = own("Koncert je 8. siječnja 2027. u 19:00 sati, a repriza 15. siječnja 2027. istog programa.");
    expect(read.detail.startsAt).toBeUndefined();
    expect(read.fragment).toMatchObject({ title: "Koncert klape", text: expect.stringContaining("repriza") });
    expect(read.fragment!.text).not.toContain("9. siječnja");
  });
  it("knows what is over, and asks nobody about a text without a date", () => {
    expect(own("Koncert je bio 8. siječnja 2025. u 19:00 sati u velikoj dvorani.")).toMatchObject({ over: true, fragment: null });
    expect(own("Klapa slavi svoju obljetnicu novim pjesmama.")).toMatchObject({ over: false, fragment: null });
  });
  it.each([
    ["a deadline and a door are not the event's", "Prijave do 28. prosinca. Turnir je 30. prosinca 2026. s početkom u 10:00 sati. Vrata se otvaraju u 9 sati.", { startsAt: "2026-12-30T10:00:00+01:00", isAllDay: false }],
    ["a run of days is one term", "Izložba traje od 20. prosinca 2026. do 10. siječnja 2027.", { startsAt: "2026-12-20T00:00:00+01:00", endsAt: "2027-01-10T23:59:00+01:00", isAllDay: true, hourMissing: false }],
    ["of two hours neither is taken", "Koncert je 30. prosinca 2026. u 18 ili 20 sati", { isAllDay: true, hourMissing: true }],
  ])("%s", (_name, text, day) => { expect(eventDay(text, { now })).toMatchObject(day); });
  it.each([
    ["Koncerti su 27., 28., 29. i 30. prosinca u 20 sati.", 4],
    ["Predstave su u 19:00 sati, u petak 8. siječnja 2027. i u subotu 9. siječnja 2027.", 2],
  ])("gives each evening of a list its hour: %s", (text, terms) => {
    const day = eventDay(text, { now });
    expect(day).toMatchObject({ isAllDay: false });
    expect((day as { occurrences: unknown[] }).occurrences).toHaveLength(terms);
  });
  it.each([
    "Koncert je 8. siječnja 2027. u 19:00 sati, a repriza 15. siječnja 2027. istog programa.",
    "Koncert je 8. siječnja 2027., a radionica 15. siječnja 2027. u 19:00 sati.",
  ])("does not lend one day's hour to another: %s", (text) => { expect(eventDay(text, { now })).toBeNull(); });
  it.each([
    ["one night over two lines (Core Event)", "31.12.2026. 22:00 sati –\ndo 01.01.2027. 06:00 sati\nKUPI ULAZNICU", { startsAt: "2026-12-31T22:00:00+01:00", endsAt: "2027-01-01T06:00:00+01:00" }],
    ["one night, and its two ends told again (Osijek.in)", "31 prosinca, 2026 @ 18:00 - 1 siječnja, 2027 @ 02:00\nOvogodišnji Advent počinje 28. studenoga koncertom na Trgu.\nPočetak: 31 prosinca @ 18:00\nKraj: 1 siječnja, 2027 @ 02:00", { startsAt: "2026-12-31T18:00:00+01:00", endsAt: "2027-01-01T02:00:00+01:00" }],
    ["a sentence that ends in a quotation mark", "U arhivu će 27. prosinca 2026. (u 12 sati) biti otvorena izložba 'Uzorni svećenik'. Ova izložba govori o svećeniku koji je rođen 1922. godine.", { startsAt: "2026-12-27T12:00:00+01:00" }],
  ])("reads %s", (_name, text, day) => {
    const read = eventDay(text, { now });
    expect(read).toMatchObject({ ...day, isAllDay: false });
    expect(read).not.toHaveProperty("occurrences");
  });
  it("keeps a late screening one screening, though it ends the next day", () => {
    const text = "30.12.2026. • sri •\n20:50 sati\nKUPI ULAZNICU\n02.01.2027. 21:20 sati –\ndo 03.01.2027. 00:05 sati\nKUPI ULAZNICU\n03.01.2027. • ned •\n20:00 sati";
    expect((eventDay(text, { now }) as { occurrences: { startsAt: string }[] }).occurrences.map((term) => term.startsAt.slice(0, 16))).toEqual(["2026-12-30T20:50", "2027-01-02T21:20", "2027-01-03T20:00"]);
  });
  it("is not over while its text names a day ahead, whatever month it opens with", () => {
    const text = "Čarolija je započela krajem mjeseca, u studenome 2026. godine, i traje sve do blagdana.</p><p>Čokoladni četvrtci su 10. i 17. prosinca u 17:00 sati.</p><p>Dječji doček Nove godine održat će se 31. prosinca u 17:00 sati na gradskom klizalištu.";
    expect(own(text)).toMatchObject({ over: false });
    expect(own("Izložba je otvorena od listopada 2026. do studenoga 2026. godine u velikoj dvorani.")).toMatchObject({ over: true });
  });
  it("reads a day without a year from when the text was published", () => {
    expect(eventDay("Koncert je 9. siječnja u 20 sati.", { published: "2026-12-20", now })).toMatchObject({ startsAt: "2027-01-09T20:00:00+01:00", yearAssumed: false });
    expect(eventDay("Koncert je 9. siječnja u 20 sati.", { published: "2025-12-20", now })).toBe("over");
  });
});

it("says so where the weekday a source prints is not that day's", () => {
  const own = (line: string) => readOwnPage(`<html><body><main><h1>Predstava Vlak u snijegu</h1><p>${line}</p></main></body></html>`, "https://dom.example/vlak", (value) => parser.textForFingerprint(value), { now: new Date("2026-12-20T10:00:00+01:00") }).warnings;
  expect(own("Predstava će se održati u nedjelju, 31. prosinca 2026. s početkom u 11:00 sati.")).toEqual(["Izvor uz datum piše „nedjelja”, a to je četvrtak. Provjerite datum."]);
  expect(own("Predstava će se održati u četvrtak, 31. prosinca 2026. s početkom u 11:00 sati.")).toEqual([]);
  expect(own("Predstava će se održati u četvrtak 31.12.2026. u 11:00 sati, a ulaznice su u prodaji od nedjelje, 27. prosinca.")).toEqual([]);
});

describe("a feed that carries an old post", () => {
  const now = new Date("2026-12-28T09:00:00+01:00");
  const reading = (text: string) => readListing(feedAsHtml(`<rss><channel><item><title>Kazališna sezona u Domu kulture</title><link>https://dom.example/sezona/</link><pubDate>Mon, 05 Oct 2026 07:27:19 +0000</pubDate><description><![CDATA[${text}]]></description></item></channel></rss>`), "https://dom.example/feed/", (html) => parser.textForFingerprint(html), parser, now);
  it("keeps it while its programme names days ahead", () => {
    const { candidates, leftOut } = reading("<p>Dom kulture poziva na novu sezonu predstava za djecu i odrasle.</p><p>Hamlet, 12. siječnja 2027.</p><p>Mišolovka, 19. veljače 2027.</p><p>Glembajevi, 5. ožujka 2027.</p>");
    expect(leftOut).toEqual([]);
    expect(candidates).toMatchObject([{ title: "Kazališna sezona u Domu kulture", startsAt: "", _open: true }]);
  });
  it("leaves it out where nothing is ahead", () => expect(reading("<p>Dom kulture poziva na novu sezonu predstava za djecu i odrasle.</p>").candidates).toEqual([]));
});
