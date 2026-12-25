import { calendarAsHtml, eventsApiAsHtml, feedAsHtml, formatOf, nextPageUrl, programmePdfs } from "../src/monitored-sources/source-formats";
import { detailFacts } from "../src/monitored-sources/detail-page";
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
  it("leaves out what was cancelled", () => { expect(calendarAsHtml(ics("SUMMARY:A\r\nSTATUS:CANCELLED\r\nDTSTART:20270108T190000Z"))).toContain("[]"); });
});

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
  const facts = (body: string) => detailFacts(html(body), "https://tz.example/klapa", (value) => parser.textForFingerprint(value), now);
  it("takes the one date and hour, the price, the picture and the text", () => {
    const read = facts("Koncert je u petak, 8. siječnja 2027. u 19:00 sati. Cijena ulaznice je 7 €.");
    expect(read).toMatchObject({ priceText: "7 €", isFree: false, imageUrl: "https://tz.example/plakat.jpg", description: expect.stringContaining("Klapa pjeva") });
    expect(new Date(read.startsAt!).toISOString()).toBe("2027-01-08T18:00:00.000Z");
  });
  it.each([
    ["two dates", "Koncert je 8. siječnja 2027. u 19:00 sati, a repriza 15. siječnja 2027. istog programa."],
    ["no year", "Koncert je 8. siječnja u 19:00 sati u velikoj dvorani."],
    ["a day gone by", "Koncert je bio 8. siječnja 2025. u 19:00 sati u velikoj dvorani."],
    ["no hour", "Koncert je 8. siječnja 2027. u velikoj dvorani doma kulture."],
  ])("states no date with %s", (_name, body) => { expect(facts(body).startsAt).toBe(""); });
});
