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
  expect(html.match(/<article>/g)).toHaveLength(2);
  expect(html).toContain('<a href="https://tz.example/koncert">Koncert &amp; ples</a>');
  expect(html).toContain("8. siječnja 2027.");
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
  it("reads a day without a year from when the text was published", () => {
    expect(eventDay("Koncert je 9. siječnja u 20 sati.", { published: "2026-12-20", now })).toMatchObject({ startsAt: "2027-01-09T20:00:00+01:00", yearAssumed: false });
    expect(eventDay("Koncert je 9. siječnja u 20 sati.", { published: "2025-12-20", now })).toBe("over");
  });
});
