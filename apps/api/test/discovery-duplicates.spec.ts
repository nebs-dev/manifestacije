import { probableDuplicate, type DuplicateRecord } from "../src/duplicates/duplicate-matching";
import { readFileSync } from "node:fs";
import { join } from "node:path";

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
