import { carryOut, expired, expiredSince, planBacklog, type Row } from "../src/monitored-sources/review-backlog";
import type { DuplicateRecord } from "../src/duplicates/duplicate-matching";

const now = new Date("2026-12-25T19:00:00Z");
const row = (id: number, candidates: object[], createdAt = "2026-12-24T10:00:00Z"): Row => ({ id, sourceUrl: `https://izvor${id}.example/`, createdAt, parsedJson: { candidates } });
const card = (title: string, startsAt: string, over: object = {}) => ({ title, startsAt, city: "Osijek", _status: "pending", ...over });
const published = [{ id: 1765, slug: "", status: "PUBLISHED", title: "Kandžija: Imendanski koncert", startsAt: "2026-12-26T19:00:00Z", cityName: "Osijek", venueName: "Club Oxygene" }] as unknown as DuplicateRecord[];

describe("what in the review queue needs no editor", () => {
  it("is what is over, published, repeated or no event, each with its reason", () => {
    const plan = planBacklog([
      row(1, [card("Koncert u kolovozu", "2026-08-13T20:00:00Z"), card("Vrijeme za bajku", "2026-9-13T"), card("Izložba", "2026-11-01T10:00:00Z", { endsAt: "2027-01-10T20:00:00Z" })]),
      row(2, [card("Club Oxygene: Kandžija – imendanski koncert u Osijeku", "2026-12-26T19:00:00Z", { venueName: "Club Oxygene" }), card("Javni natječaj za izbor ravnatelja", "2026-12-30T12:00:00Z"), card("Kino Urania – Subota, 26. prosinca 2026.", "2026-12-26T11:00:00Z")]),
      row(3, [card("Izložba", "2026-11-01T10:00:00Z", { endsAt: "2027-01-10T20:00:00Z", _discoveryKey: "k" })], "2026-12-20T10:00:00Z"),
      row(4, [card("Izložba", "2026-11-01T10:00:00Z", { endsAt: "2027-01-10T20:00:00Z", _discoveryKey: "k" })], "2026-12-21T10:00:00Z"),
    ], published, now);
    expect(plan.items.map(({ source, index, reason, eventId }) => [source, index, reason, eventId])).toEqual([
      [1, 0, "over", undefined], [1, 1, "over", undefined], [2, 0, "published", 1765], [2, 1, "no-event", undefined], [2, 2, "cinema-day", undefined], [3, 0, "repeated", undefined],
    ]);
    expect(plan.before).toEqual({ rows: 4, cards: 8 });
    expect(plan.after).toMatchObject({ rows: 2, cards: 2 });
  });
  it("leaves alone what is decided, what is only like something, and what still has a term ahead", () => {
    const plan = planBacklog([row(1, [
      card("Koncert u kolovozu", "2026-08-13T20:00:00Z", { _status: "created" }),
      card("Kandžija", "2026-12-28T19:00:00Z"),
      card("Fjord", "2026-12-20T19:00:00Z", { category: "film", occurrences: [{ startsAt: "2026-12-20T19:00:00Z" }, { startsAt: "2027-01-03T19:00:00Z" }] }),
      card("Sinoćnja zabava", "2026-12-25T01:00:00Z"),
      card("Bušari", ""),
    ])], published, now);
    expect(plan.items).toEqual([]);
    expect(plan.after.undated).toBe(1);
  });
  it("keeps a card that says something else than the event it matches", () => {
    const club = { venueName: "Club Oxygene" };
    const plan = planBacklog([row(1, [card("OTKAZANO: Kandžija – imendanski koncert", "2026-12-26T19:00:00Z", club)]), row(2, [card("Kandžija – imendanski koncert", "2026-12-26T19:00:00Z", { ...club, priceText: "25 €" })])], [{ ...published[0], priceText: "10 €" } as (typeof published)[number]], now);
    expect(plan.items.filter((item) => item.reason === "published")).toEqual([]);
    expect(plan.after.differ).toBeGreaterThan(0);
  });
  it("keeps an older card of a film that holds a screening the newer lacks, and a cancellation", () => {
    const film = (days: string[], over: object = {}) => card("Shrek 5", `2026-12-${days[0]}T18:00:00Z`, { category: "film", venueName: "Kino Urania", _discoveryKey: "shrek", occurrences: days.map((day) => ({ startsAt: `2026-12-${day}T18:00:00Z` })), ...over });
    expect(planBacklog([row(1, [film(["26", "30"])], "2026-12-20T10:00:00Z"), row(2, [film(["26", "27"])])], [], now).items).toEqual([]);
    expect(planBacklog([row(1, [film(["26", "30"])], "2026-12-20T10:00:00Z"), row(2, [film(["26"], { title: "OTKAZANO: Shrek 5" })])], [], now).items).toEqual([]);
    expect(planBacklog([row(1, [film(["26"])], "2026-12-20T10:00:00Z"), row(2, [film(["26", "27"])])], [], now).items).toMatchObject([{ source: 1, reason: "repeated", into: { source: 2, index: 0, title: "Shrek 5" } }]);
  });
  it("does not call two names on one programme page and day a repeat", () => {
    const at = "2026-12-28T18:00:00Z", url = "https://izvor1.example/program";
    expect(planBacklog([row(1, [card("Klapa Cambi", at, { sourceUrl: url }), card("Izložba starih razglednica", at, { sourceUrl: url })])], [], now).items).toEqual([]);
  });
  it("remembers what the card said that stands for a repeated one", () => {
    const at = "2026-12-28T18:00:00Z";
    const [item] = planBacklog([1, 2].map((id) => row(id, [card("Klapa Cambi", at, { _discoveryKey: "k" })])), [], now).items;
    expect(item).toMatchObject({ reason: "repeated", into: { said: expect.any(String) } });
  });
  it("lets go of an old announcement that never got a date", () => {
    expect(planBacklog([row(1, [card("Mačak u šeširu", "")], "2026-09-01T10:00:00Z")], [], now).byReason.stale).toBe(1);
  });
});

describe("what leaves the review queue by itself", () => {
  // Monday 28 December 2026, 6:30 in Zagreb.
  const morning = new Date("2026-12-28T05:30:00Z");
  const gone = (some: object[], at = morning) => expired([row(1, some)], at).map((item) => item.title);
  it("is an event whose last day has gone by", () => {
    expect(gone([
      card("Koncert sinoć", "2026-12-27T20:00:00+01:00"),
      card("Turneja", "2026-12-20T20:00:00+01:00", { occurrences: [{ startsAt: "2026-12-20T20:00:00+01:00" }, { startsAt: "2026-12-26T20:00:00+01:00" }] }),
      card("Božićna pošta", "2026-12-01T00:00:00+01:00", { endsAt: "2026-12-25T23:59:00+01:00", isAllDay: true }),
      card("Krivo upisan kraj", "2026-12-26T00:00:00+01:00", { endsAt: "2026-09-01T23:59:00+02:00", isAllDay: true }),
    ])).toEqual(["Koncert sinoć", "Turneja", "Božićna pošta", "Krivo upisan kraj"]);
  });
  it("is nothing that may still be on, has a term ahead, or gives no day", () => {
    expect(gone([
      card("Koncert večeras", "2026-12-28T20:00:00+01:00"),
      card("Jutarnja radionica", "2026-12-28T05:00:00+01:00"),
      card("Izložba s krajem", "2026-11-01T10:00:00+01:00", { endsAt: "2027-01-10T20:00:00+01:00" }),
      card("Fjord", "2026-12-20T19:00:00+01:00", { category: "film", occurrences: [{ startsAt: "2026-12-20T19:00:00+01:00" }, { startsAt: "2027-01-03T19:00:00+01:00" }] }),
      card("Bušari", ""),
    ])).toEqual([]);
  });
  it("does not take midnight for the day before: a whole day lasts until it is over", () => {
    const day = [card("Božićni koncert", "2026-12-28T00:00:00+01:00", { isAllDay: true }), card("Advent", "2026-11-24T00:00:00+01:00", { endsAt: "2026-12-28T00:00:00+01:00", isAllDay: true })];
    expect(gone(day, new Date("2026-12-28T20:00:00Z"))).toEqual([]);
    expect(expired([row(1, day)], new Date("2026-12-29T08:00:00Z")).map((item) => item.note)).toEqual(["Završilo 2026-12-28.", "Završilo 2026-12-28."]);
  });
  it("lets a night out end in the morning, in Zagreb's time", () => {
    const party = card("Zabava", "2026-12-26T23:00:00+01:00"), late = card("Noćna zabava", "2026-12-26T23:00:00+01:00", { endsAt: "2026-12-27T05:00:00+01:00" });
    expect(gone([party], new Date("2026-12-27T04:59:00Z"))).toEqual([]);
    expect(gone([party, late], new Date("2026-12-27T05:01:00Z"))).toEqual(["Zabava"]);
    expect(gone([late], morning)).toEqual(["Noćna zabava"]);
  });
  it("does not end an exhibition, a course or a fair because it has begun", () => {
    const opened = [card("Izložba slika", "2026-12-04T18:00:00+01:00", { category: "izlozbe" }), card("Tečaj plesa svaki utorak", "2026-12-01T19:00:00+01:00"), card("Božićni sajam", "2026-11-28T00:00:00+01:00", { isAllDay: true })];
    expect(gone(opened)).toEqual([]);
    // Nor does it wait for ever for an end nobody gives.
    expect(gone(opened, new Date("2027-03-10T08:00:00Z"))).toEqual(["Izložba slika", "Tečaj plesa svaki utorak", "Božićni sajam"]);
  });
  it("is nothing whose own text says that it goes on", () => {
    const begun = [
      card("Čitateljski klub", "2026-12-01T18:00:00+01:00", { description: "Klub se sastaje svaki utorak u 18 sati." }),
      card("Radionice crtanja", "2026-12-07T18:00:00+01:00", { description: "Svakog ponedjeljka u knjižnici." }),
      card("Zimska čarolija na trgu", "2026-12-01T18:00:00+01:00", { description: "Program traje do 6. siječnja 2027." }),
      card("Priča o moru", "2026-12-01T18:00:00+01:00", { description: "Može se razgledati do kraja siječnja." }),
      card("Zimska priča", "2026-12-01T18:00:00+01:00", { description: "Radovi se mogu razgledati do kraja mjeseca." }),
      card("Zima u gradu", "2026-12-01T18:00:00+01:00", { description: "Program traje cijeli mjesec." }),
      card("Škola klizanja", "2026-12-01T18:00:00+01:00"),
    ];
    expect(gone(begun)).toEqual([]);
    expect(gone(begun, new Date("2027-03-10T08:00:00Z"))).toHaveLength(7);
    expect(gone([card("Koncert klape", "2026-12-20T20:00:00+01:00", { description: "Klapa pjeva od 1998. godine, a ulaznice su od 1. prosinca u prodaji." })])).toEqual(["Koncert klape"]);
  });
  it("stays where a person put it back, whoever had set it aside", () => {
    const cards = [card("Koncert", "2026-12-20T20:00:00+01:00")], plan = expired([row(1, cards)], morning);
    const aside = carryOut(cards, plan, false, "2026-12-28T05:30:00Z", undefined, "PARSED", "backlog").cards;
    const back = carryOut(aside, plan, true, "").cards;
    expect(back).toMatchObject([{ title: "Koncert", _status: "pending" }]);
    expect(expired([row(1, back)], morning)).toEqual([]);
  });
  it("is never a card somebody decided or put back", () => {
    const over = "2026-12-20T20:00:00+01:00", setAside = { by: "expiry", reason: "over", note: "", at: "2026-12-21T06:00:00Z" };
    expect(gone([card("Unesen", over, { _status: "created" }), card("Odbijen", over, { _status: "ignored" }), card("Vraćen", over, { _setAside: setAside })])).toEqual([]);
  });
  it("comes back by its own plan, and stays", () => {
    const cards = [card("Koncert", "2026-12-20T20:00:00+01:00")];
    const let_go = carryOut(cards, expired([row(1, cards)], morning), false, "2026-12-28T05:30:00Z", undefined, "PARSED", "expiry").cards;
    expect(let_go).toMatchObject([{ _status: "ignored", _setAside: { by: "expiry", reason: "over", note: "Završilo 2026-12-20." } }]);
    expect(expiredSince([row(1, let_go)], new Date("2026-12-28T06:00:00Z"))).toEqual([]);
    const back = carryOut(let_go, expiredSince([row(1, let_go)], new Date("2026-12-28T05:00:00Z")), true, "").cards;
    expect(back).toMatchObject([{ title: "Koncert", _status: "pending" }]);
    expect(expired([row(1, back)], morning)).toEqual([]);
  });
});
