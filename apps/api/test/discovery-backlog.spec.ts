import { planBacklog, type Row } from "../src/scripts/discovery-backlog";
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
