import { probableDuplicate, type DuplicateRecord } from "../src/duplicates/duplicate-matching";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MonitoredSourcesService, withMore } from "../src/monitored-sources/monitored-sources.service";
import { sameSourceEntry } from "../src/monitored-sources/same-source-entry";

type Side = { title: string; startsAt: string; endsAt?: string; isAllDay?: boolean; venueName?: string | null; address?: string | null };
const pairs = JSON.parse(readFileSync(join(__dirname, "fixtures/hand-found-duplicates.json"), "utf8")) as { candidate: Side & { city?: string }; event: Side & { id: number; cityName: string } }[];

/**
 * The sixteen candidates of the first full discovery run that an editor would
 * have had to recognise by hand as events already published. None of them was
 * recognised then. The records are as they stood, public data only.
 */
const record = (event: object) => ({ slug: "", status: "PUBLISHED", ...event }) as DuplicateRecord;
const input = (candidate: { city?: string }) => ({ ...candidate, cityName: candidate.city });

describe("events the queue once showed as new", () => {
  it.each(pairs.map((pair) => [pair.candidate.title, pair.event.title, pair] as const))("%s = %s", (_a, _b, { candidate, event }) => {
    const match = probableDuplicate(input(candidate), record(event));
    expect(match).not.toBeNull();
    expect(match!.reasons.length).toBeGreaterThan(1);
  });
  it("settles without a person only the ones where nothing disagrees", () => {
    const settled = pairs.filter(({ candidate, event }) => probableDuplicate(input(candidate), record(event))?.certain).map(({ event }) => event.id);
    expect(settled.sort()).toEqual([1214, 1372, 1508, 1556, 1657, 1744, 1765].sort());
  });
  it("names the hour that differs instead of deciding", () => {
    const wine = pairs.find(({ event }) => event.id === 1278)!;
    expect(probableDuplicate(input(wine.candidate), record(wine.event))).toMatchObject({ certain: false, reasons: expect.arrayContaining(["Sat se razlikuje: 16:00 i 15:00"]) });
  });
  it("takes none of them for another of the sixteen", () => {
    const wrong = pairs.flatMap(({ candidate, event }) => pairs.filter((other) => other.event.id !== event.id && probableDuplicate(input(candidate), record(other.event))?.certain).map((other) => [candidate.title, other.event.title]));
    expect(wrong).toEqual([]);
  });
});

describe("the known pairs of the audit of 27 December 2026", () => {
  const osijek = (title: string, startsAt: string, over: object = {}) => ({ title, cityName: "Osijek", startsAt, ...over });
  const match = (a: object, b: object) => probableDuplicate(a, record({ id: 1, ...b }));
  const choir = osijek("Kapucinska crkva: Božićni koncert Pjevačkog društva svetog Josipa Osijek", "2026-12-27T20:00:00+01:00", { venueName: "Kapucinska crkva", address: "Kapucinska 41" });
  it("one choir at one hour under two names of its church is shown as a likely pair, and not settled", () => {
    const found = match(osijek("Crkva sv. Jakova: Božićni koncert PD sv. Josipa Osijek 2026.", "2026-12-27T20:00:00+01:00"), choir);
    expect(found).toMatchObject({ certain: false });
    expect(found!.reasons.join()).toMatch(/Mjesto održavanja se razlikuje/);
    // Another choir in that church, and that choir on another evening, are something else.
    expect(match(osijek("Crkva sv. Jakova: Božićni koncert zbora sv. Cecilije", "2026-12-27T20:00:00+01:00"), choir)).toBeNull();
    expect(match(osijek("Crkva sv. Jakova: Božićni koncert PD sv. Josipa Osijek 2026.", "2026-12-28T20:00:00+01:00"), choir)).toBeNull();
  });
  it("a hall named by its initials in the title is that hall", () => {
    const hnk = { ...osijek("Novogodišnji koncert", "2026-12-27T20:00:00+01:00", { endsAt: "2026-12-30T20:00:00+01:00", venueName: "Hrvatsko narodno kazalište u Osijeku", address: "Županijska 9" }), occurrences: ["27", "28", "29", "30"].map((day) => ({ startsAt: `2026-12-${day}T20:00:00+01:00` })) };
    expect(match(osijek("Glazbeni vatromet za kraj godine: Novogodišnji koncert stiže na pozornicu HNK-a Osijek", "2026-12-27T00:00:00+01:00", { endsAt: "2026-12-30T23:59:00+01:00", isAllDay: true }), hnk)).toMatchObject({ certain: false });
    expect(match(osijek("Novogodišnji koncert u Osijeku", "2026-12-28T20:00:00+01:00"), hnk)).toMatchObject({ kind: "same", certain: false });
    expect(match(osijek("Glazbeni vatromet za kraj godine: Novogodišnji koncert u Domu tehnike", "2026-12-27T00:00:00+01:00", { isAllDay: true }), hnk)?.certain ?? false).toBe(false);
  });
  it("the company that runs a town's cinemas is not a hall of its own", () => {
    const film = (title: string, venueName: string, hour = "18:30") => osijek(title, `2026-12-29T${hour}:00+01:00`, { venueName, isFilm: true });
    expect(match(film("Jumanji: Otvoreni svijet", "Kino Urania - Osijek"), film("Jumanji: Otvoreni svijet", "Kinematografi Osijek"))?.certain).toBe(true);
    expect(match(film("Jumanji: Otvoreni svijet", "CineStar Osijek"), film("Jumanji: Otvoreni svijet", "Kino Urania"))?.certain ?? false).toBe(false);
    // The town's cinemas are not every cinema in the town: shown beside each other, and for a person to settle.
    for (const other of ["CineStar Osijek", "Kino Europa"]) for (const [a, b] of [[other, "Kinematografi Osijek"], ["Kinematografi Osijek", other]]) expect(match(film("Jumanji: Otvoreni svijet", a), film("Jumanji: Otvoreni svijet", b))).toMatchObject({ certain: false });
    expect(match(film("Jumanji: Otvoreni svijet", "Kino Urania", "21:00"), film("Jumanji: Otvoreni svijet", "Kinematografi Osijek"))?.certain ?? false).toBe(false);
  });
  it("Infišacije from the town's own calendar is offered as the organizer's event", () => {
    const own = { title: "INFIŠACIJE", cityName: "Nova Gradiška", startsAt: "2027-01-18T20:00:00+01:00", endsAt: "2027-01-18T21:00:00+01:00", venueName: "Dom Kulture", address: "Dom kulture Nova Gradiška" };
    const listed = { title: "KAZALIŠNA PREDSTAVA – INFIŠACIJE – HNK ZADAR", cityName: "Nova Gradiška", startsAt: "2027-01-18T20:00:00+01:00" };
    expect(match(listed, own)).not.toBeNull();
    expect(match({ ...listed, venueName: "Dom Kulture Nova Gradiška" }, own)?.certain).toBe(true);
    expect(match({ ...listed, title: "KAZALIŠNA PREDSTAVA – MIŠOLOVKA – HNK ZADAR" }, own)?.certain ?? false).toBe(false);
  });
  it.each([["Gina & The Gee Gee's", "Koncert – Gina & The Gee Gee's"], ["Marija Radonić i Libreto band", "Koncert: Marija Radonić & Libreto Band"], ["Kune", "Koncert – Kune"], ["DJ Bula", "Koncert: DJ Bula"], ["Royal", "Silvestarska noć – Doček 2027. uz grupu Royal"]])("Đakovo: %s and %s are a pair, in two wordings of one square", (a, b) => {
    const at = { cityName: "Đakovo", startsAt: "2026-12-30T19:30:00+01:00" };
    expect(match({ ...at, title: a, venueName: "Korzo", address: "Korzo, Đakovo" }, { ...at, title: b, ...(a === "Royal" ? {} : { address: "Ulica pape Ivana Pavla II." }) })).not.toBeNull();
    expect(match({ ...at, title: a, venueName: "Korzo" }, { ...at, title: "Koncert: Songkillers", address: "Ulica pape Ivana Pavla II." })).toBeNull();
  });
});

describe("the pairs the evaluation of 28 December 2026 found without a hint", () => {
  it("knows an announcement by the name it announces", () => {
    expect(probableDuplicate({ title: "Najava manifestacije – 33. Đakovački bušari", cityName: "Đakovo", startsAt: "2027-01-30T00:00:00+01:00", isAllDay: true }, record({ id: 1743, title: "Đakovo kroz pokladne maske: 33. Đakovački bušari pretvaraju korzo u pozornicu", cityName: "Đakovo", startsAt: "2027-01-30T10:00:00+01:00", endsAt: "2027-01-31T22:00:00+01:00", occurrences: [30, 31].map((day) => ({ startsAt: `2027-01-${day}T10:00:00+01:00`, endsAt: `2027-01-${day}T22:00:00+01:00`, isAllDay: false })) }))).toMatchObject({ kind: "likely" });
  });
  const children = record({ id: 1738, title: "Nova godina počinje u podne: dječji doček u Pleternici s balonima dobrih želja", cityName: "Pleternica", startsAt: "2026-12-31T10:00:00+01:00", endsAt: "2026-12-31T14:00:00+01:00" });
  const welcome = (hour: string, over: object = {}) => probableDuplicate({ title: "Doček Nove godine", cityName: "Pleternica", venueName: "Trg bećarca", startsAt: `2026-12-31T${hour}:00+01:00`, ...over }, children);
  it("asks about an hour that falls within the other's", () => { expect(welcome("11:00")).toMatchObject({ kind: "likely", certain: false }); });
  it("but not about the evening's own", () => { expect(welcome("22:00")).toBeNull(); expect(welcome("14:00")).toBeNull(); });
});

describe("no hint where there is nothing to compare", () => {
  const at = { cityName: "Osijek", startsAt: "2026-12-31T20:00:00+01:00" };
  it.each([
    ["two houses, each with its own welcome to the new year", { title: "Gardens industry: Doček Nove, 2027. godine" }, { title: "Axmann Pub – Doček Nove godine", venueName: "Axmann pub" }],
    ["the word for the season", { title: "Kako životinje provode zimu? Radionice za djecu" }, { title: "Dom tehnike: 19. Zima u Domu tehnike", venueName: "Dom tehnike" }],
  ])("%s", (_name, a, b) => { expect(probableDuplicate({ ...at, ...a }, record({ id: 1, ...at, ...b }))).toBeNull(); });
  it.each([
    ["the square's own, with and without who plays", { title: "Doček Nove 2027. godine uz Giuliana" }, { title: "Doček Nove godine", venueName: "Trg Ante Starčevića" }],
    ["the town in front of the name", { title: "Osijek: Doček Nove 2027. godine" }, { title: "Doček Nove godine", venueName: "Trg Ante Starčevića" }],
  ])("but still for %s", (_name, a, b) => { expect(probableDuplicate({ ...at, ...a }, record({ id: 1, ...at, ...b }))).toMatchObject({ certain: false }); });
});

describe("events that only look alike", () => {
  const at = (day: string, hour = "19:00") => `2027-01-${day}T${hour}:00+01:00`;
  const a = (title: string, over: object = {}) => ({ title, cityName: "Osijek", startsAt: at("15"), ...over });
  it.each([
    ["a tournament in another town", a("Božićni malonogometni turnir", { cityName: "Lipik" }), a("Božićni malonogometni turnir", { cityName: "Đakovo" })],
    ["a play on another day", a("Mišolovka", { venueName: "HNK" }), a("Mišolovka", { venueName: "HNK", startsAt: at("16") })],
    ["a tribute act and the act", a("Večer Olivera: Axmann Pub", { venueName: "Axmann Pub" }), a("Večer s Giulianom", { venueName: "Trg slobode" })],
    ["exhibitions in two branches", a("Izložba dječjih radova", { venueName: "Ogranak Donji grad" }), a("Izložba slikarskih radova", { venueName: "Ogranak Industrijska četvrt" })],
    ["a sequel", a("Kung Fu Panda", { isFilm: true }), a("Kung Fu Panda 4", { isFilm: true })],
    ["a workshop told only by its day", a("Kreativna radionica za djecu", { startsAt: at("15", "00:00"), isAllDay: true }), a("Kreativna radionica za djecu: izrada lampiona", { venueName: "Muzej Slavonije", startsAt: at("15", "10:00") })],
    ["two halls with a common word in the titles", a("Gradski muzej Našice: Radionica lampiona", { venueName: "Gradski muzej Našice" }), a("Gradski muzej Pejačević: Radionica lampiona", { venueName: "Gradski muzej Pejačević" })],
    ["two open days", a("Dan otvorenih vrata Gradske knjižnice"), a("Dan otvorenih vrata FERIT-a")],
    ["one for children and one for all", a("Dječji maskenbal", { venueName: "Dom kulture" }), a("Veliki maskenbal", { venueName: "Dom kulture", startsAt: at("15", "19:30") })],
    ["one for children and one that does not say, without the hour", a("Maskenbal", { venueName: "Dom kulture", startsAt: at("15", "00:00"), isAllDay: true }), a("Dječji maskenbal", { venueName: "Dom kulture", startsAt: at("15", "17:00") })],
    ["a concert and the one for children", a("Novogodišnji koncert", { venueName: "HNK", startsAt: at("15", "00:00"), isAllDay: true }), a("Novogodišnji koncert za djecu", { venueName: "HNK" })],
    ["two welcomes to the new year", a("Hotel Lug: Doček Nove godine"), a("Restoran River: Doček Nove godine")],
  ])("%s is never settled as one", (_name, one, other) => {
    expect(probableDuplicate(one, record({ id: 1, ...other }))?.certain ?? false).toBe(false);
  });
  it("one film at one hour is one screening, whoever lists it", () => {
    const own = record({ id: 1, title: "Jumanji: Otvoreni svijet", cityName: "Osijek", startsAt: at("15", "18:30"), isFilm: true });
    expect(probableDuplicate({ title: "Jumanji", cityName: "Osijek", venueName: "Kino Urania", startsAt: at("15", "18:30"), isFilm: true }, own)?.certain).toBe(true);
    expect(probableDuplicate({ title: "Jumanji", cityName: "Osijek", venueName: "Kino Urania", startsAt: at("15", "20:30"), isFilm: true }, own)?.certain ?? false).toBe(false);
  });
});

describe("what one source gives in two forms", () => {
  const entry = (over: object = {}) => ({ title: "Jumanji", startsAt: "", endsAt: "", isAllDay: false, venueName: "", city: "Osijek", sourceUrl: "https://kino.example/", ...over });
  const ahead = { startsAt: "2027-01-09T19:00:00+01:00" }, one = (held: object, stated: object) => sameSourceEntry(entry(held) as never, entry(stated) as never, "https://kino.example/");
  it("does not take hall 1 for hall 10", () => {
    for (const [a, b] of [["Dvorana 1", "Dvorana 10"], ["Dvorana 10", "Dvorana 1"], ["Dvorana 1", "Dvorana 2"]]) expect(one({ venueName: a }, { venueName: b, ...ahead })).toBe(false);
  });
  it("knows a hall whose name only says more", () => {
    for (const [a, b] of [["Dvorana 1", "Dvorana 1"], ["Dom kulture", "Dom kulture Osijek"], ["Kino Urania, Dvorana 1", "Dvorana 1"], ["", "Dvorana 1"]]) expect(one({ venueName: a }, { venueName: b, ...ahead })).toBe(true);
  });
  const service = new MonitoredSourcesService({} as never, {} as never, {} as never) as unknown as { tellsEvenings(candidate: object, listed: object[]): boolean };
  it("keeps an announcement for another hall than the one the evenings are listed in", () => {
    const at = (day: number) => `2027-01-${String(day).padStart(2, "0")}T19:00:00+01:00`, listed = [9, 10].map((day) => entry({ title: "Hamlet", category: "kazaliste", startsAt: at(day), venueName: "Velika dvorana", _screening: true }));
    const told = (venueName: string) => service.tellsEvenings(entry({ title: "Hamlet", startsAt: at(9), venueName, occurrences: [9, 10].map((day) => ({ startsAt: at(day) })) }), listed);
    expect([told(""), told("Velika dvorana"), told("Velika dvorana HNK"), told("Mala dvorana")]).toEqual([true, true, true, false]);
  });
  it("puts together the terms two entries of one event give", () => {
    const card = (days: number[], venueName = "") => entry({ title: "Hamlet", _discoveryKey: "k", venueName, startsAt: `2027-01-0${days[0]}T19:00:00+01:00`, ...(days.length > 1 ? { occurrences: days.map((day) => ({ startsAt: `2027-01-0${day}T19:00:00+01:00` })) } : {}) }) as never;
    const days = (cards: { occurrences?: { startsAt: string }[] }[]) => cards.map(({ occurrences }) => (occurrences ?? []).map(({ startsAt }) => Number(startsAt.slice(8, 10))));
    expect(days(withMore([card([5, 7])], [card([5, 6])]))).toEqual([[5, 6, 7]]);
    expect(days(withMore([card([5])], [card([5, 6])]))).toEqual([[5, 6]]);
    expect(days(withMore([card([5, 6])], [card([5])]))).toEqual([[5, 6]]);
    const allDay = { ...(card([5, 6]) as object), occurrences: [5, 6].map((day) => ({ startsAt: `2027-01-0${day}T00:00:00+01:00`, isAllDay: true })) } as never;
    for (const [a, b] of [[allDay, card([5, 6])], [card([5, 6]), allDay]]) expect(days(withMore([a], [b]))).toEqual([[5, 6]]);
    expect(withMore([card([5, 7], "Velika dvorana")], [card([5, 6], "Mala dvorana")])).toHaveLength(2);
  });
});
