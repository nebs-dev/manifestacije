import { sourceDates } from "../src/ai-parser/date-evidence";
import { halvesOf, partsOf } from "../src/monitored-sources/programme-parts";
import { readOwnPage } from "../src/monitored-sources/detail-page";
import { AiEventParserService } from "../src/ai-parser/ai-event-parser.service";
import { FRAGMENT_CHARS } from "../src/ai-parser/discovery-reader";

const now = new Date("2026-12-27T10:00:00+01:00");
const day = (n: number) => new Date(Date.UTC(2026, 11, 27 + n));
const name = (n: number) => `${day(n).getUTCDate()}.${day(n).getUTCMonth() + 1}.${day(n).getUTCFullYear()}.`;
const evening = (n: number) => [`${name(n)}`, `19:00 Koncert sastava broj ${n + 100}`, `21:00 Projekcija filma broj ${n + 100}`];
const text = (from: number, to: number) => ["Program Doma kulture", "Dvorana Doma kulture, ulaz 5 €", ...Array.from({ length: to - from + 1 }, (_, i) => evening(from + i)).flat()].join("\n");

describe("a long programme put to a reader", () => {
  it("is left as it is while it is short, so an answer once paid for still counts", () => {
    const fragment = { title: "Program", text: text(1, 4), published: "2026-12-20" };
    expect(partsOf(fragment, now)).toEqual({ parts: [fragment], more: false });
  });
  it("loses the evenings that have been, with everything under them, before anybody is asked", () => {
    const { parts } = partsOf({ text: text(-20, 3) }, now);
    expect(parts).toHaveLength(1);
    expect(parts[0].text).toContain("Dvorana Doma kulture, ulaz 5 €");
    for (const n of [0, 1, 2, 3]) expect(parts[0].text).toContain(evening(n).join("\n"));
    for (const n of [-1, -4, -5, -7, -20]) expect(parts[0].text).not.toContain(`broj ${n + 100}`);
  });
  it("is cut between days, each evening in one part and none in two", () => {
    const { parts, more } = partsOf({ title: "Program", text: text(1, 24) }, now);
    expect(more).toBe(false);
    expect(parts.length).toBeGreaterThan(1);
    for (let n = 1; n <= 24; n++) expect(parts.filter((part) => part.text.includes(evening(n).join("\n")))).toHaveLength(1);
    for (const part of parts) { expect(part.title).toBe("Program"); expect(part.text.length).toBeLessThanOrEqual(FRAGMENT_CHARS); expect(part.text).toContain("Dvorana Doma kulture"); }
  });
  it("says so when it goes on past what is read of any text", () => {
    const { parts, more } = partsOf({ text: text(1, 260) }, now);
    expect(more).toBe(true);
    expect(parts[0].text).toContain("broj 101");
  });
  it("is cut at the same days whenever it is read, so that a part once answered is not asked about again", () => {
    const programme = text(1, 24), at = (n: number) => { const when = new Date(now.getTime() + n * 86_400_000); return partsOf({ text: programme }, when).parts.map((part) => part.passage ?? part.text); };
    const first = at(0);
    for (const later of [1, 2, 7, 15]) for (const part of at(later)) expect(first).toContain(part);
    expect(at(15).length).toBeLessThan(first.length);
  });
  it("keeps most of its cuts when the site takes down the evenings that have been", () => {
    const whole = partsOf({ text: text(0, 39) }, now).parts.map((part) => part.passage ?? part.text);
    for (const gone of [1, 2, 3]) {
      const later = partsOf({ text: text(gone, 39) }, now).parts.map((part) => part.passage ?? part.text);
      expect(later.filter((part) => !whole.includes(part)).length).toBeLessThanOrEqual(2);
    }
  });
  it("that goes by plays, each with dates months apart, is cut by its length alone", () => {
    const plays = Array.from({ length: 15 }, (_, n) => [`Predstava broj ${n + 100}`, ...[3, 24, 50].map((days) => `${name(days + n)} u 20 sati`)]).flat().join("\n");
    expect(partsOf({ text: `Repertoar kazališta\n${plays}` }, now).parts.length).toBeLessThanOrEqual(6);
  });
  it("that goes by plays, each with a date a week, is cut by its length alone too", () => {
    const plays = Array.from({ length: 10 }, (_, n) => [`Predstava broj ${n + 100}`, ...[0, 7, 14, 21, 28, 35].map((days) => `${name(days + n % 7 + 1)} u 20 sati`)]).flat().join("\n");
    expect(partsOf({ text: `Repertoar kazališta\n${plays}` }, now).parts.length).toBeLessThanOrEqual(8);
  });
  it("comes the same from an event's own page a week later", () => {
    const parser = new AiEventParserService(), intro = "Dom kulture poziva sve na bogat program. ".repeat(30);
    const html = `<html><body><main><h1>Program Doma kulture</h1><p>${intro}</p>${text(1, 24).split("\n").map((line) => `<p>${line}</p>`).join("")}</main></body></html>`;
    const at = (n: number) => { const when = new Date(now.getTime() + n * 86_400_000); return partsOf(readOwnPage(html, "https://dom.example/program", (value) => parser.textForFingerprint(value), { now: when }).fragment!, when).parts.map((part) => part.passage ?? part.text); };
    const first = at(0);
    for (const part of at(7)) expect(first).toContain(part);
  });
  it("is a programme too where each evening is one long line of a table", () => {
    const row = (n: number) => `${name(n)} u 20 sati – predstava broj ${n + 100} – redatelj i glumci poznati su publici diljem zemlje i inozemstva – ulaznice na blagajni kazališta i putem interneta svakim radnim danom`;
    const html = `<html><head><meta property="article:published_time" content="2026-11-28T08:00:00+01:00"></head><body><main><h1>Repertoar kazališta</h1><p>Donosimo repertoar.</p><table>${Array.from({ length: 22 }, (_, i) => `<tr><td>${row(-28 + i * 2)}</td></tr>`).join("")}</table></main></body></html>`;
    const own = readOwnPage(html, "https://kazaliste.example/repertoar", (some) => new AiEventParserService().textForFingerprint(some), { title: "Repertoar kazališta", now });
    const asked = partsOf(own.fragment!, now).parts.map((part) => part.text).join("\n");
    for (const n of [0, 2, 4, 6, 8, 10, 12, 14]) expect(asked).toContain(`predstava broj ${n + 100} `);
    for (const n of [-28, -14, -2]) expect(asked).not.toContain(`predstava broj ${n + 100} `);
  });
  it("is not what a story is that names three days in its sentences", () => {
    const sentence = (n: number) => `Dana ${name(n)} udruga je sudjelovala u velikoj i vrlo uspješnoj akciji uređenja okoliša u kojoj su brojni volonteri iz cijeloga grada zajedno posadili stabla.`;
    const fragment = { text: ["Buvljak bez novca održat će se na trgu u siječnju.", sentence(-9), sentence(-5), `Prvo izdanje je ${name(13)} u podne, a na njega su pozvani svi koji žele razmijeniti knjige, igračke i drugo što im više ne treba, uz glazbu i druženje.`].join("\n") };
    expect(partsOf(fragment, now)).toEqual({ parts: [fragment], more: false });
  });
  it("is asked again in halves, each evening under its own day", () => {
    const fragment = { text: ["Program", name(5), ...Array.from({ length: 14 }, (_, i) => `${8 + i}:00 Radionica ${i + 1}`)].join("\n") };
    const [first, second] = halvesOf(fragment, now);
    expect(second.text.split("\n").slice(0, 2)).toEqual([name(5), "15:00 Radionica 8"]);
    expect(first.text).toContain("14:00 Radionica 7");
    expect(first.text).not.toContain("Radionica 8");
    expect(halvesOf({ text: "Jedan red" }, now)).toEqual([]);
  });
  it("keeps what stands under the last two days of a month's programme", () => {
    // Seen on osijek031.com ("Advent u Belišću"): only the two bare dates were left of it.
    const parser = new AiEventParserService(), days = Array.from({ length: 26 }, (_, i) => evening(i - 24).join("\n")).join("\n");
    const html = `<html><body><main><h1>Advent u gradu</h1><p>${"Pozivamo vas u subotu, 28. studenoga, na svečano otvorenje uz druženje i pravi božićni ugođaj. ".repeat(3)}</p>${days.split("\n").map((line) => `<p>${line}</p>`).join("")}</main></body></html>`;
    const own = readOwnPage(html, "https://grad.example/advent", (value) => parser.textForFingerprint(value), { now, published: "2026-11-26" });
    const { parts } = partsOf(own.fragment!, now);
    expect(parts).toHaveLength(1);
    for (const n of [0, 1]) expect(parts[0].text).toContain(evening(n).join("\n"));
    expect(parts[0].text).not.toContain("broj 99");
  });
  it("reaches the reader whole from an event's own page, not only the lines that carry a date", () => {
    const parser = new AiEventParserService();
    const filler = "Dom kulture i ove sezone otvara vrata svima koji vole glazbu, film i druženje, uz podršku brojnih udruga i suradnika. ".repeat(6);
    const html = `<html><body><main><h1>Program Doma kulture</h1><p>${filler}</p>${text(-15, 30).split("\n").map((line) => `<p>${line}</p>`).join("")}</main></body></html>`;
    const own = readOwnPage(html, "https://dom.example/program", (value) => parser.textForFingerprint(value), { now });
    const { parts } = partsOf(own.fragment!, now);
    const all = parts.map((part) => part.text).join("\n");
    for (const n of [0, 1, 15, 30]) expect(all).toContain(`21:00 Projekcija filma broj ${n + 100}`);
    expect(all).not.toContain("broj 90\n");
  });
});

it("does not take a day in history for one ahead", () => {
  for (const line of ["odlukom od 23. siječnja 1934. osnovan je muzej", "rođen 5.1.1881., umro 1958.", "utemeljen 18. siječnja 1953"]) expect(sourceDates(line, now)).toEqual([]);
  expect(sourceDates("Proslava 23. siječnja 2027. u čast osnutka 23. siječnja 1934.", now)).toEqual(["2027-01-23"]);
  expect(sourceDates("Najviše 10. siječnja 1800 mjesta", now)).toEqual(["2027-01-10"]);
});

it("reads a run told in a sentence, and a day written without its space", () => {
  expect(sourceDates("12.veljače 2026 godine", now)).toEqual(["2026-02-12"]);
  const run = sourceDates("Izložba se otvara 15. siječnja i trajati će do 12.veljače 2027 godine.", now);
  expect([run[0], run[run.length - 1], run.length]).toEqual(["2027-01-15", "2027-02-12", 29]);
  expect(sourceDates("Otvara se 15. siječnja i trajati će do 12. veljače 2026.", now)[0]).toBe("2026-01-15");
  expect(sourceDates("Koncert je 15. siječnja, a prijave traju do 10. siječnja 2027.", now)).toEqual(["2027-01-10", "2027-01-15"]);
});

it("reads an ordinary programme by its days, whatever date stands at its foot", () => {
  for (const foot of ["Objavljeno: 19.12.2026.", "19.12.2026."]) {
    const { parts } = partsOf({ text: ["Program", ...Array.from({ length: 12 }, (_, n) => [name(n + 1), `Koncert ${n + 1}`]).flat(), foot].join("\n") }, now);
    for (const { text: part } of parts) expect(part.split("\n")[1]).toMatch(/^\d/);
  }
});

describe("a line longer than one part", () => {
  it("is read to its end", () => {
    const long = `${"Bogat program za cijelu obitelj uz glazbu i ples. ".repeat(60)}Na kraju nastupa Klapa Dunav u 21 sat.`;
    for (const lines of [[name(2), long], [`${name(2)} ${long}`]]) {
      const { parts, more } = partsOf({ text: ["Program Doma kulture", ...lines, name(3), "19:00 Koncert"].join("\n") }, now);
      expect(more).toBe(false);
      expect(parts.map((part) => part.text).join(" ")).toContain("Klapa Dunav u 21 sat");
      for (const part of parts) expect(part.text.length).toBeLessThanOrEqual(FRAGMENT_CHARS);
    }
  });
});
