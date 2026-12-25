import { EventsService } from "../src/events/events.service";

/**
 * What a save does with an event's place, without a database: which point is
 * written, when the old one is dropped, and that the provider is never asked
 * before the save has answered. The real queries and the background lookup
 * are proven in locations.integration.spec.ts.
 */
const OSIJEK = { id: 1, name: "Osijek", slug: "osijek", lat: 45.55, lng: 18.69, countyId: 1, county: { regionId: 1, region: { slug: "slavonija-i-baranja" } } };
const POINT = { lat: 45.56, lng: 18.68 };
const RIJEKA = { lat: 45.3267, lng: 14.4423 };

function fixture(options: { event?: Record<string, unknown>; venue?: Record<string, unknown> | null; known?: typeof POINT | null } = {}) {
  const current = { id: 7, title: "Koncert", slug: "koncert", status: "PENDING_REVIEW", publishedAt: null, cityId: 1, cityName: "Osijek", regionId: 1, city: OSIJEK,
    address: "Kapucinska 41", lat: 45.561, lng: 18.681, venueId: null, venue: null, occurrences: [], startsAt: new Date("2099-01-01"), endsAt: null, ...options.event };
  const db = {
    eventSlugRedirect: { upsert: jest.fn(), deleteMany: jest.fn() },
    event: { findFirst: jest.fn().mockResolvedValue(null),
      findUnique: jest.fn(async ({ where }: { where: { id?: number } }) => (where.id ? current : null)),
      create: jest.fn(async ({ data }: { data: object }) => ({ id: 7, ...data })),
      update: jest.fn(async ({ data }: { data: object }) => ({ ...current, ...data })),
      count: jest.fn(async () => 0),
    },
    city: { findUnique: jest.fn(async () => OSIJEK), findFirst: jest.fn(async () => OSIJEK), findMany: jest.fn(async () => [OSIJEK]) },
    venue: { findUnique: jest.fn(async () => options.venue ?? null), upsert: jest.fn(async () => ({ id: 3 })) },
    category: { findUnique: jest.fn(async () => ({ id: 1 })), upsert: jest.fn(async () => ({ id: 1 })) },
    eventCategory: { upsert: jest.fn(), deleteMany: jest.fn() },
  };
  const locations = { onRecord: jest.fn(async () => options.known ?? null), settleSoon: jest.fn() };
  const events = new EventsService(db as never, { detectForEvent: jest.fn(async () => undefined) } as never, { revalidate: jest.fn() } as never, locations as never);
  const create = async (dto: object) => { await events.createFromDto({ title: "Koncert", cityName: "Osijek", ...dto } as never, {}); return db.event.create.mock.calls[0][0].data as Record<string, unknown>; };
  const update = async (dto: object) => { await events.updateEvent(7, dto as never); return db.event.update.mock.calls[0][0].data as Record<string, unknown>; };
  return { db, locations, events, create, update };
}

describe("creating an event", () => {
  it("puts an address without a venue on record and looks it up after the save", async () => {
    const { create, locations, db } = fixture();
    const data = await create({ address: "Županijska 9" });
    expect(data).toMatchObject({ address: "Županijska 9", lat: undefined, lng: undefined });
    expect(locations.onRecord).toHaveBeenCalledWith({ venueName: undefined, address: "Županijska 9", cityName: "Osijek" }, db);
    expect(locations.settleSoon.mock.invocationCallOrder[0]).toBeGreaterThan(db.event.create.mock.invocationCallOrder[0]);
  });
  it("uses a stored answer at once", async () => {
    const { create, locations } = fixture({ known: POINT });
    expect(await create({ venueName: "Oxygene" })).toMatchObject(POINT);
    expect(locations.settleSoon).not.toHaveBeenCalled();
  });
  it("reuses the venue's point at the venue's address, not at another", async () => {
    const venue = { id: 3, name: "Oxygene", address: "Kapucinska 41", ...POINT };
    expect(await fixture({ venue }).create({ venueName: "Oxygene", address: "Kapucinska 41, Osijek" })).toMatchObject(POINT);
    const moved = fixture({ venue });
    expect((await moved.create({ venueName: "Oxygene", address: "Županijska 9" })).lat).toBeUndefined();
    expect(moved.db.venue.upsert).toHaveBeenCalledWith(expect.objectContaining({ update: { address: "Županijska 9", lat: null, lng: null } }));
  });
  it("an address given for the event wins over a venue remembered by its point alone, which it keeps meanwhile", async () => {
    const { create, db } = fixture({ venue: { id: 3, name: "Oxygene", address: null, ...POINT } });
    expect((await create({ venueName: "Oxygene", address: "Županijska 9" })).lat).toBeUndefined();
    expect(db.venue.upsert).toHaveBeenCalledWith(expect.objectContaining({ update: { address: undefined, ...POINT } }));
  });
  it("keeps the point a person chose", async () => {
    const { create, locations } = fixture({ known: { lat: 45.5, lng: 18.6 } });
    expect(await create({ venueName: "Oxygene", ...POINT })).toMatchObject(POINT);
    expect(locations.onRecord).not.toHaveBeenCalled();
  });
  it("never stores a point in another town, nor the town's centre instead", async () => {
    const { create, locations } = fixture();
    const data = await create({ address: "Korzo 5", ...RIJEKA });
    expect([data.lat, data.lng]).toEqual([undefined, undefined]);
    expect(locations.onRecord).toHaveBeenCalled();
  });
  it.each([{ lat: 45.5 }, { lng: 18.6 }, { lat: 95, lng: 18 }, { lat: 0, lng: 0 }])("refuses %j", async (dto) => {
    const { create, db } = fixture();
    await expect(create({ address: "Županijska 9", ...dto })).rejects.toThrow("Neispravne koordinate");
    expect(db.event.create).not.toHaveBeenCalled();
  });
  it("leaves the lookup to the caller inside the caller's transaction", async () => {
    const { events, db, locations } = fixture();
    await events.createFromDto({ title: "Koncert", cityName: "Osijek", address: "Županijska 9" } as never, {}, db as never);
    expect(locations.onRecord).toHaveBeenCalled();
    expect(locations.settleSoon).not.toHaveBeenCalled();
    await events.afterTransactionalUpdate(7);
    expect(locations.settleSoon).toHaveBeenCalledWith(7);
  });
});

describe("editing an event", () => {
  it.each([
    ["title only", { title: "Novi naziv" }],
    ["the whole form, unchanged place", { title: "Novi naziv", cityName: "Osijek", address: "Kapucinska 41, Osijek", lat: 45.561, lng: 18.681 }],
    ["the address without its point", { address: "Kapucinska 41" }],
  ])("keeps the coordinates: %s", async (_name, dto) => {
    const { update, locations } = fixture();
    const data = await update(dto);
    expect("lat" in data || "lng" in data).toBe(false);
    expect(locations.onRecord).not.toHaveBeenCalled();
    expect(locations.settleSoon).not.toHaveBeenCalled();
  });
  it("drops the old point when the address changes, even if the form sends it again", async () => {
    const { update, locations } = fixture();
    expect(await update({ address: "Županijska 9", lat: 45.561, lng: 18.681 })).toMatchObject({ address: "Županijska 9", lat: null, lng: null });
    expect(locations.settleSoon).toHaveBeenCalledWith(7);
  });
  it("takes a newly chosen point with a new address", async () => {
    expect(await fixture().update({ address: "Županijska 9", ...POINT })).toMatchObject(POINT);
  });
  it("looks an event without coordinates up on any save", async () => {
    const { update, locations } = fixture({ event: { lat: null, lng: null } });
    await update({ title: "Novi naziv" });
    expect(locations.settleSoon).toHaveBeenCalledWith(7);
  });
  it("replaces a stored point that is in another town", async () => {
    const { update, locations } = fixture({ event: { address: "Korzo", ...RIJEKA } });
    expect(await update({ title: "Novi naziv" })).toMatchObject({ lat: null, lng: null });
    expect(locations.settleSoon).toHaveBeenCalledWith(7);
  });
  it("completes half a pair from the stored event, as an approved revision may send it", async () => {
    expect(await fixture().update({ lat: 45.57 })).toMatchObject({ lat: 45.57, lng: 18.681 });
  });
  describe("another venue", () => {
    const oxygene = { id: 3, name: "Oxygene", slug: "oxygene", cityId: 1, address: "Kapucinska 41", lat: 45.561, lng: 18.681 };
    const exit = { id: 4, name: "Exit", slug: "exit", cityId: 1, address: "Županijska 9", ...POINT };
    const at = { venueId: 3, venue: oxygene };
    it("known: the event moves to its address and point, and the venue stays as it was", async () => {
      const { update, db } = fixture({ event: at, venue: exit });
      expect(await update({ venueName: "Exit" })).toMatchObject({ venueId: 4, address: "Županijska 9", ...POINT });
      expect(db.venue.upsert).not.toHaveBeenCalled();
    });
    it("known, with the old point removed: still its address with its point", async () => {
      expect(await fixture({ event: at, venue: exit }).update({ venueName: "Exit", lat: null, lng: null })).toMatchObject({ address: "Županijska 9", ...POINT });
    });
    it("an address sent unchanged stays the event's own, and is not written to the venue", async () => {
      const { update, db } = fixture({ event: at, venue: exit });
      expect(await update({ venueName: "Exit", address: "Kapucinska 41" })).toMatchObject({ venueId: 4, address: "Kapucinska 41" });
      expect(db.venue.upsert).not.toHaveBeenCalled();
    });
    it("new: it is a new name at the event's address", async () => {
      const { update, db } = fixture({ event: at });
      expect("lat" in (await update({ venueName: "Klub Oxygene" }))).toBe(false);
      expect(db.venue.upsert).toHaveBeenCalledWith(expect.objectContaining({ create: expect.objectContaining({ address: "Kapucinska 41", lat: 45.561, lng: 18.681 }) }));
    });
  });
  it("an unrelated edit leaves a venue at another address alone", async () => {
    const venue = { id: 3, name: "Oxygene", slug: "oxygene", cityId: 1, address: "Županijska 9", ...POINT };
    const { update, db } = fixture({ event: { venueId: 3, venue }, venue });
    expect("lat" in (await update({ title: "Novi naziv", venueName: "Oxygene" }))).toBe(false);
    expect(db.venue.upsert).not.toHaveBeenCalled();
  });
  it("clears the coordinates on a move even when it read none: the old place may have been found meanwhile", async () => {
    expect(await fixture({ event: { lat: null, lng: null } }).update({ address: "Županijska 9" })).toMatchObject({ lat: null, lng: null });
  });
  it("removes a cleared point and looks the place up again", async () => {
    const { update, locations } = fixture();
    expect(await update({ address: "", lat: null, lng: null })).toMatchObject({ lat: null, lng: null });
    expect(locations.settleSoon).toHaveBeenCalledWith(7);
  });
});
