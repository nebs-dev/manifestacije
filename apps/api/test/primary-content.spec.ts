import { readFileSync } from "fs";
import { join } from "path";
import { brotliDecompressSync } from "zlib";
import { AiEventParserService } from "../src/ai-parser/ai-event-parser.service";
import { publishedDay, readOwnPage } from "../src/monitored-sources/detail-page";
import { primaryContent } from "../src/monitored-sources/primary-content";

type Expected = { url: string; title: string; /** Where the page says it is held, in the words of its own text. */ place?: string; reads?: "over" | "asks" | "nothing"; start?: string; end?: string; terms?: string[]; price?: string; free?: true; contains?: string; excludes?: string[] };
const folder = join(__dirname, "fixtures", "own-pages");
const expected = JSON.parse(readFileSync(join(folder, "expected.json"), "utf8")) as Expected[];
const pages = JSON.parse(brotliDecompressSync(readFileSync(join(folder, "html.json.br"))).toString("utf8")) as Record<string, string>;
const parser = new AiEventParserService();
const textOf = (html: string) => parser.textForFingerprint(html);
const flat = (text: string) => text.replace(/\s+/g, " ");

describe("the pages of real sources", () => {
  it.each(expected.map((page) => [page.url.replace(/^https:\/\/(?:www\.)?/, "").slice(0, 110), page] as const))("%s", (_name, page) => {
    const html = pages[page.url];
    const content = primaryContent(html, page.url);
    expect(content.complete).toBe(true);
    expect(content.title).toBe(page.title);
    for (const own of [page.contains, page.place]) if (own) expect(flat(content.text)).toContain(own);
    for (const other of page.excludes ?? []) {
      expect(flat(textOf(html))).toContain(other);
      expect(flat(content.text)).not.toContain(other);
    }

    const own = readOwnPage(html, page.url, textOf, { now: new Date(`${publishedDay(html) ?? "2026-12-27"}T08:00:00+01:00`) });
    const reads = own.over ? "over" : own.detail.startsAt ? undefined : own.fragment ? "asks" : "nothing";
    expect({
      reads,
      start: page.start && own.detail.startsAt?.slice(0, page.start.length),
      end: page.end && own.detail.endsAt?.slice(0, page.end.length),
      terms: own.detail.occurrences?.map((term) => term.startsAt.slice(0, 16)),
      price: own.detail.priceText, free: own.detail.isFree || undefined,
    }).toEqual({ reads: page.reads, start: page.start, end: page.end, terms: page.terms, price: page.price, free: page.free });
    // A day without an hour says so by its length: "2026-12-05" and not "2026-12-05T20:00".
    if (page.start) expect(own.detail.isAllDay).toBe(page.start.length === 10);
  });
});

/** How a page was read before: its first `<article>`, or its `<main>`, and else all of it. Kept here only to show what the pages above are about. */
function firstArticle(html: string): string {
  const article = /<article\b[^>]*>([\s\S]*?)<\/article>/i.exec(html)?.[1] ?? /<main\b[^>]*>([\s\S]*?)<\/main>/i.exec(html)?.[1];
  return flat(textOf(article && article.length > 200 ? article : html));
}
it("the first article of a page is another story, or brings other stories along, on the pages this was found on", () => {
  const wrong = (page: Expected) => !firstArticle(pages[page.url]).includes(page.contains ?? page.title) || (page.excludes ?? []).some((other) => firstArticle(pages[page.url]).includes(other));
  const failing = expected.filter(wrong).map(({ url }) => new URL(url).hostname.replace("www.", ""));
  const count = (host: string) => failing.filter((some) => some === host).length;
  expect({ plus: count("plusportal.hr"), czk: count("czk-djakovo.hr"), zoo: expected.filter(wrong).some(({ url }) => url.includes("osjecki-zoo")) }).toEqual({ plus: 39, czk: 3, zoo: true });
});

describe("which part of a page is its own", () => {
  const url = "https://portal.example/najave/koncert-klape";
  const now = new Date("2026-12-27T10:00:00+01:00");
  const card = (title: string, text = "Vijest o nečemu drugom, s dovoljno teksta da sliči na pravi članak i datumom 3. siječnja 2027. u 18:00 sati.") => `<article class="card"><h3><a href="/vijesti/${title.length}">${title}</a></h3><p>${text}</p></article>`;
  const document = (body: string, head = "") => `<!doctype html><html><head><title>Koncert klape | Portal</title>${head}</head><body><nav><a href="/">Naslovnica</a><a href="/k">Kontakt</a></nav>${body}<footer>Impressum portala, sva prava pridržana.</footer></body></html>`;
  const prose = "Klapa pjeva stare i nove pjesme u velikoj dvorani doma kulture, uz goste iz susjednih mjesta.";
  const read = (html: string) => ({ content: primaryContent(html, url), own: readOwnPage(html, url, textOf, { now }) });

  it("leaves out other stories, before the page's own and after it", () => {
    const { content, own } = read(document(`${card("Požar u skladištu")}${card("Novi vrtić")}<article><h1>Koncert klape</h1><p>${prose} Koncert je 9. siječnja 2027. u 20:00 sati.</p></article><section><h4>Povezani članci</h4>${card("Cijene goriva")}</section>`));
    expect(content.text).toContain("Klapa pjeva");
    expect(content.text).not.toMatch(/Požar|vrtić|Povezani|goriva|Vijest o nečemu/);
    expect(own.detail.startsAt).toBe("2027-01-09T20:00:00+01:00");
  });
  it("reads a text that stands in no paragraph and no article", () => {
    const { content, own } = read(document(`${card("Požar u skladištu")}<div class="body"><div class="t"><h1>Koncert klape</h1></div><div>${prose}<br>Subota, 9. siječnja 2027. u 20:00<br>Ulaznica 7 €</div></div>`));
    expect(content.text.split("\n")).toEqual(["Koncert klape", prose, "Subota, 9. siječnja 2027. u 20:00", "Ulaznica 7 €"]);
    expect(own.detail).toMatchObject({ startsAt: "2027-01-09T20:00:00+01:00", priceText: "7 €" });
  });
  it("keeps the rows of a table and the items of a list whole", () => {
    const { content } = read(document(`<main><h1>Koncert klape</h1><p>${prose}</p><table><tr><td>9. siječnja 2027.</td><td>20:00</td><td>Klapa Šokadija</td></tr><tr><td>10. siječnja 2027.</td><td>19:00</td><td>Klapa Dunav</td></tr></table><ul><li>Vrata se otvaraju u 19 sati</li><li>Parkiranje je besplatno</li></ul><figure><img src="a.jpg"><figcaption>Klapa na probi</figcaption></figure></main>`));
    expect(content.text.split("\n")).toEqual(expect.arrayContaining(["9. siječnja 2027. 20:00 Klapa Šokadija", "10. siječnja 2027. 19:00 Klapa Dunav", "Vrata se otvaraju u 19 sati", "Klapa na probi"]));
  });
  it("gathers a text split into containers, and the box with its day and place", () => {
    const { content, own } = read(document(`<main><div class="head"><h1>Koncert klape</h1></div><div class="part"><p>${prose}</p></div><div class="part"><p>Posebni gosti večeri su mladi tamburaši iz susjednog sela, koji sviraju zajedno od proljeća.</p></div><aside class="sidebar"><p>Datum: 9. siječnja 2027.</p><p>Vrijeme: 20:00</p><p>Lokacija: Dom kulture</p></aside></main>`));
    expect(content.text).toContain("mladi tamburaši");
    expect(own.detail).toMatchObject({ startsAt: "2027-01-09T20:00:00+01:00", venueName: "Dom kulture" });
  });
  it("does not call a page over that tells of last year's edition too", () => {
    const { own } = read(document(`<main><h1>Koncert klape</h1><p>${prose} Prvi je koncert bio 10. siječnja 2026. u 19:00 sati.</p><p>Ovogodišnji je 9. siječnja 2027. u 20:00 sati.</p></main>`));
    expect(own.over).toBe(false);
    expect(own.fragment?.text).toContain("9. siječnja 2027.");
  });
  it("asks nobody about a page that announces nothing", () => {
    const { content, own } = read(document(`<main><h1>Koncert klape</h1><p>${prose} Klapa je osnovana prije dvadeset godina i broji osam pjevača.</p></main>`));
    expect(content.complete).toBe(true);
    expect(own).toMatchObject({ over: false, fragment: null, warnings: [] });
    expect(own.detail.startsAt).toBeUndefined();
  });
  it.each([
    ["a page that is only a shell", document('<div id="app"></div>'), "no-text"],
    ["the front page served in its place", document(`<main><h1>Koncert klape</h1><p>${prose} 9. siječnja 2027. u 20:00</p></main>`, '<link rel="canonical" href="https://portal.example/">'), "other-address"],
  ])("says that it could not read %s, and takes no date from it", (_name, html, problem) => {
    const { content, own } = read(html);
    expect(content).toMatchObject({ complete: false, why: { problem } });
    expect(own).toMatchObject({ incomplete: true, over: false, fragment: null });
    expect(own.detail.startsAt).toBeUndefined();
    expect(own.warnings.join(" ")).toContain("nije pouzdano pročitan");
  });
  it("explains its choice in names and counts, never in the text", () => {
    const { content } = read(document(`${card("Požar u skladištu")}<article class="post"><h1>Koncert klape</h1><p>${prose.repeat(3)}</p></article>`));
    expect(content.why).toMatchObject({ title: "stated", from: "around-title", container: "article.post", removed: { stories: 1 } });
    expect(JSON.stringify(content.why)).not.toMatch(/Klapa|Koncert/);
  });
});

describe("a page that lists what is on, each entry with a page of its own", () => {
  const url = "https://kazaliste.example/dani-kazalista", now = new Date("2026-12-28T09:00:00+01:00");
  const intro = "<p>Gradsko kazalište i ove zime poziva ljubitelje teatra na bogat program gostovanja iz cijele Hrvatske, uz razgovore s glumcima nakon svake predstave.</p>";
  const shows: [string, string][] = [["Hamlet", "15. siječnja 2027. u 19:30"], ["Mišolovka, gostovanje HNK Zadar", "16. siječnja 2027. u 19:30"], ["Gospoda Glembajevi, HNK Osijek", "17. siječnja 2027. u 19:30"]];
  const cards = (tag: string) => shows.map(([title, day], i) => `<${tag} class="card"><h3><a href="/predstave/${i}">${title}</a></h3><p>${day}</p></${tag}>`).join("");
  const page = (title: string, body: string) => `<html><head><title>${title}</title></head><body><main><h1>${title}</h1>${body}</main></body></html>`;
  const read = (html: string, title: string) => readOwnPage(html, url, textOf, { title, now });

  it.each(["div", "article"])("puts a festival's programme to a reader, its entries in <%s>", (tag) => {
    const own = read(page("Dani kazališta", `${intro}<div class="program">${cards(tag)}</div>`), "Dani kazališta");
    expect(own.detail.startsAt).toBeUndefined();
    for (const [title, day] of shows) { expect(own.fragment?.text).toContain(title); expect(own.fragment?.text).toContain(day); }
  });
  it("takes no other event's day for that of a concert whose page gives none", () => {
    const own = read(page("Koncert klape Cambi", `${intro}<div class="program">${cards("div")}</div>`), "Koncert klape Cambi");
    expect(own.detail.startsAt).toBeUndefined();
    expect(own.fragment).toBeNull();
  });
  it("leaves the entries out where the festival gives its own days", () => {
    const own = read(page("Dani kazališta", `<p>Festival traje od 15. do 17. siječnja 2027. godine u Domu kulture.</p>${intro}<div>${cards("div")}</div>`), "Dani kazališta");
    expect(own.detail).toMatchObject({ startsAt: "2027-01-15T00:00:00+01:00" });
  });
});

describe("a page made to be slow", () => {
  const repeat = (part: string, chars: number) => part.repeat(Math.ceil(chars / part.length));
  it.each([
    ["headings of other stories", "<p>Tagovi</p>"], ["such headings with cards", "<p>Tagovi</p><div><h4><a href=\"/a\">Neka druga vijest</a></h4></div>"],
    ["boxes that stand aside", "<div class=\"related\">x</div>"], ["menus within menus", "<div class=\"menu\">a"], ["lists within lists", "<ul><li>a"], ["days on end", "<p>1.1.2027. u 19:00</p>"], ["ordinals", "1., "],
  ])("is read in a moment: %s", (_name, part) => {
    const html = `<html><head><title>Koncert klape</title></head><body><main><h1>Koncert klape</h1><p>Klapa pjeva stare i nove pjesme u dvorani doma kulture uz goste.</p>${repeat(part, 300_000)}</main></body></html>`;
    const from = Date.now();
    readOwnPage(html, "https://portal.example/najave/koncert", textOf, { now: new Date("2026-12-28T09:00:00+01:00") });
    expect(Date.now() - from).toBeLessThan(5_000);
  });
});

describe("a page whose markup carries more than one article", () => {
  const own = "Klapa Dunav nastupa 9. siječnja 2027. u 20 sati u Domu kulture, a ulaz je slobodan za sve posjetitelje koji dođu na vrijeme i zauzmu svoje mjesto.";
  const other = `Vatrogasci su ugasili požar u skladištu na rubu grada. ${"Šteta se još procjenjuje, a uzrok istražuje policija. ".repeat(12)}`;
  const ld = (...articles: [string, string][]) => `<script type="application/ld+json">${JSON.stringify({ "@graph": articles.map(([headline, articleBody]) => ({ "@type": "NewsArticle", headline, articleBody })) })}</script>`;
  const text = (body: string, ...articles: [string, string][]) => primaryContent(`<html><head><title>Koncert klape Dunav</title>${ld(...articles)}</head><body><main><h1>Koncert klape Dunav</h1>${body}</main></body></html>`, "https://portal.example/najave/koncert").text;
  it("keeps its own text beside a longer story", () => { const read = text(`<p>${own}</p>`, ["Koncert klape Dunav", own], ["Požar u skladištu", other]); expect(read).toContain("9. siječnja 2027."); expect(read).not.toContain("Vatrogasci"); });
  it("takes the one under its own name where the page shows none", () => { const read = text("<p>Učitavanje…</p>", ["Požar u skladištu", other], ["Koncert klape Dunav", own]); expect(read).toContain("9. siječnja 2027."); expect(read).not.toContain("Vatrogasci"); });
  it("takes its own when the markup gives it twice, with the portal's name", () => expect(text("<p>Učitavanje…</p>", ["Koncert klape Dunav | Portal", own], ["Koncert klape Dunav | Portal", own])).toContain("9. siječnja 2027."));
  it("takes the only one there is", () => expect(text("<p>Učitavanje…</p>", ["Klapa Dunav u gostima", own])).toContain("9. siječnja 2027."));
});
