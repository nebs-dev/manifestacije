import { PrismaClient } from "@prisma/client";
import { AdminService } from "../src/admin/admin.service";
import { AiIntakeService } from "../src/ai-intake/ai-intake.service";
import { ContentQualityService } from "../src/content-quality/content-quality.service";
import { EventsService } from "../src/events/events.service";
import { LocationsBackfill } from "../src/locations/backfill";
import { GeocoderError, type ProviderPlace } from "../src/locations/geocoder";
import { LocationsService } from "../src/locations/locations.service";
import { OrganizerService } from "../src/organizers/organizer.service";
import * as posthog from "../src/observability/posthog";

/**
 * Opt-in PostgreSQL test of automatic placing on the real schema, through the
 * real services of every path an event is entered by. Only the provider is a
 * stand-in: it knows three places and counts what it is asked.
 */
const databaseUrl = process.env.REVISION_TEST_DATABASE_URL;
if (databaseUrl) {
  const url = new URL(databaseUrl);
  if (url.hostname !== "127.0.0.1" || url.port !== "5442" || url.pathname !== "/revision_qa") {
    throw new Error("Location integration tests require the isolated localhost:5442/revision_qa database");
  }
}
const integration = databaseUrl ? describe : describe.skip;

const TOWN = "QA lokgrad";
const place = (name: string, lat: number, lng: number, extra: Partial<ProviderPlace> = {}): ProviderPlace => ({ id: `id-${name}`, name, point: { lat, lng }, types: ["establishment"], country: "HR", towns: [TOWN], ...extra });
const GAJEVA = place("Gajeva 28", 45.01, 16.01, { route: "Gajeva ulica", streetNumber: "28" });
const WALDINGER = place("Galerija Waldinger", 45.02, 16.02, { route: "Fakultetska ulica", streetNumber: "7" });

integration("automatic placing, in PostgreSQL", () => {
  const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl || "postgresql://unused" } } });
  const asked: string[] = [];
  let failure: GeocoderError | null = null;
  const geocoder = {
    provider: "google" as const,
    get requests() { return asked.length; },
    search: jest.fn(async (query: string): Promise<ProviderPlace[]> => {
      asked.push(query);
      await new Promise((resolve) => setTimeout(resolve, 5));
      if (failure) throw failure;
      if (query.startsWith("Gajeva")) return [GAJEVA];
      if (query.startsWith("Galerija Waldinger")) return [WALDINGER];
      if (query.startsWith("Klub Dva")) return [place("Klub Dva", 45.01, 16.01), place("Klub Dva", 45.05, 16.05)];
      if (query.startsWith("Korzo")) return [place("Korzo 5", 45.33, 14.44, { route: "Korzo", streetNumber: "5", towns: ["Rijeka"] })];
      return [];
    }),
    locate: jest.fn(async (): Promise<{ lat: number; lng: number } | null> => null),
  };
  const cache = { revalidate: jest.fn(async () => true) };
  const duplicates = { detectForEvent: jest.fn(), check: jest.fn(async () => ({ matches: [], hiddenMatch: false })) };
  const email = new Proxy({}, { get: () => jest.fn(async () => undefined) });
  const parser = { extractJsonLdEvents: jest.fn(() => null), parseBatchWithLlm: jest.fn(), textForFingerprint: (html: string) => html };
  const locations = new LocationsService(prisma as never, geocoder as never, cache as never);
  const events = new EventsService(prisma as never, duplicates as never, cache as never, locations);
  const admin = new AdminService(prisma as never, events, parser as never, duplicates as never, cache as never, email as never, {} as never, undefined, locations);
  const organizers = new OrganizerService(prisma as never, events, parser as never, duplicates as never, email as never, { syncEventSubmitter: jest.fn() } as never, cache as never, undefined, locations);
  const intake = new AiIntakeService(prisma as never, parser as never, duplicates as never, events, organizers, admin, cache as never, {} as never, locations);
  const quality = new ContentQualityService(prisma as never, admin, locations);
  const backfill = new LocationsBackfill(prisma as never, geocoder as never, cache as never);

  const future = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();
  const dto = (over: object = {}) => ({ title: "QA lok koncert", description: "Opis", startsAt: future(10), cityName: TOWN, ...over }) as never;
  const pointOf = async (id: number) => { const e = await prisma.event.findUniqueOrThrow({ where: { id } }); return e.lat === null ? null : [e.lat, e.lng]; };
  const candidate = (title: string, over: object = {}) => ({ title, description: "Opis", startsAt: future(12), endsAt: "", dateText: "12.", timeText: "20", isAllDay: false, venueName: "", address: "", city: TOWN,
    category: "qa-koncert", isFree: null, priceText: "", ticketUrl: "", sourceUrl: "", organizerName: "", imageUrl: "", confidence: 0.9, missingFields: [], warnings: [], ...over });
  let organizer: { id: number; userId: number };
  let adminId: number;
  let cityId: number;
  let categoryId: number;

  beforeAll(async () => {
    await prisma.$connect();
    jest.spyOn(posthog, "captureServerEvent").mockImplementation(() => undefined);
    const regionId = (await prisma.region.upsert({ where: { slug: "slavonija-i-baranja" }, update: {}, create: { name: "Slavonija i Baranja", slug: "slavonija-i-baranja" } })).id;
    const countyId = (await prisma.county.upsert({ where: { slug: "qa-zupanija" }, update: {}, create: { name: "QA županija", slug: "qa-zupanija", regionId } })).id;
    cityId = (await prisma.city.upsert({ where: { slug: "qa-lokgrad" }, update: { countyId }, create: { name: TOWN, slug: "qa-lokgrad", countyId, lat: 45, lng: 16 } })).id;
    await prisma.county.update({ where: { id: countyId }, data: { regionId } });
    categoryId = (await prisma.category.upsert({ where: { slug: "qa-koncert" }, update: {}, create: { name: "QA koncert", slug: "qa-koncert" } })).id;
    const row = await prisma.organizer.upsert({ where: { slug: "qa-lok" }, update: {}, create: { name: "QA lok", slug: "qa-lok", status: "TRUSTED" } });
    const user = await prisma.user.upsert({ where: { email: "qa-lok@example.test" }, update: {}, create: { email: "qa-lok@example.test", name: "QA", passwordHash: "unused", role: "ORGANIZER", organizerId: row.id } });
    organizer = { id: row.id, userId: user.id };
    adminId = (await prisma.user.upsert({ where: { email: "qa-lok-admin@example.test" }, update: {}, create: { email: "qa-lok-admin@example.test", name: "QA", passwordHash: "unused", role: "ADMIN" } })).id;
  });
  beforeEach(async () => {
    await locations.idle();
    // Disposable database with synthetic fixtures only.
    await prisma.eventRevision.deleteMany();
    await prisma.aiIntakeRun.deleteMany();
    await prisma.eventDuplicateCandidate.deleteMany();
    await prisma.sourceDocument.deleteMany();
    await prisma.eventSource.deleteMany();
    await prisma.event.deleteMany();
    await prisma.venue.deleteMany({ where: { cityId } });
    await prisma.locationResolution.deleteMany();
    await prisma.ingestionJob.deleteMany({ where: { type: "GEOCODE" } });
    asked.length = 0;
    failure = null;
    jest.clearAllMocks();
  });
  afterAll(async () => {
    await locations.idle();
    await prisma.organizer.updateMany({ where: { slug: "qa-lok" }, data: { status: "CLAIMED" } });
    await prisma.$disconnect();
  });

  it("admin: a known address is on the map without any further step", async () => {
    const event = await admin.createEvent(dto({ address: "Gajeva 28", status: "PUBLISHED" }), adminId);
    await locations.idle();
    expect(await pointOf(event.id)).toEqual([45.01, 16.01]);
    expect(asked).toEqual([`Gajeva 28, ${TOWN}, Hrvatska`]);
    expect(cache.revalidate).toHaveBeenLastCalledWith("events");
  });

  it("organizer: a known venue in a known town is placed, remembered and gets its street", async () => {
    const event = await organizers.createEvent(organizer.id, dto({ venueName: "Galerija Waldinger" }), undefined, organizer.userId);
    await locations.idle();
    expect(await prisma.event.findUniqueOrThrow({ where: { id: event.id } })).toMatchObject({ lat: 45.02, lng: 16.02, address: "Fakultetska ulica 7" });
    expect(await prisma.venue.findFirstOrThrow({ where: { cityId, name: "Galerija Waldinger" } })).toMatchObject({ lat: 45.02, lng: 16.02 });
    const next = await organizers.createEvent(organizer.id, dto({ venueName: "Galerija Waldinger" }), undefined, organizer.userId);
    expect(next.lat).toBe(45.02);
    expect(asked).toHaveLength(1);
  });

  it("the save answers before the provider does", async () => {
    let release!: () => void;
    geocoder.search.mockImplementationOnce(async () => { await new Promise<void>((resolve) => { release = resolve; }); return [GAJEVA]; });
    const event = await admin.createEvent(dto({ address: "Gajeva 28" }), adminId);
    expect(await pointOf(event.id)).toBeNull();
    while (!release) await new Promise((resolve) => setTimeout(resolve, 5));
    release();
    await locations.idle();
    expect(await pointOf(event.id)).toEqual([45.01, 16.01]);
  });

  it("a weekly series and a copy ask for their shared place once", async () => {
    const series = await admin.createEvent(dto({ address: "Gajeva 28", repeatWeeklyUntil: future(31) }), adminId) as { _seriesEventIds?: number[]; id: number };
    const copy = await admin.duplicateEvent(series.id, adminId);
    await locations.idle();
    for (const id of [...series._seriesEventIds!, copy.id]) expect(await pointOf(id)).toEqual([45.01, 16.01]);
    expect(series._seriesEventIds!.length).toBeGreaterThan(2);
    expect(asked).toHaveLength(1);
  });

  it("the same place wanted by many at once is one request", async () => {
    const rows = await Promise.all(Array.from({ length: 8 }, () => locations.resolve({ address: "Gajeva 28", cityName: TOWN })));
    expect(new Set(rows.map((row) => row.id)).size).toBe(1);
    expect(asked).toHaveLength(1);
  });

  it("AI-first, organizer: the batch shows where each event is before anything is saved, with one request per place", async () => {
    parser.parseBatchWithLlm.mockResolvedValueOnce({ sourceUrl: "", sourceType: "batch", candidates: [
      candidate("Prvi", { address: "Gajeva 28" }), candidate("Drugi", { address: "Gajeva 28" }), candidate("Treći", { venueName: "Galerija Waldinger" }), candidate("Četvrti", { venueName: "Klub Dva" })] });
    const actor = { channel: "organizer" as const, organizerId: organizer.id, userId: organizer.userId, email: "qa-lok@example.test" };
    const started = await intake.start(actor as never, { text: "Program" } as never);
    await intake.settled(started.id);
    const view = await intake.read(actor as never, started.id);
    expect(view.candidates.map((c) => c.lat ?? null)).toEqual([45.01, 45.01, 45.02, null]);
    expect(view.candidates.map((c) => Boolean(c.locationNote))).toEqual([false, false, false, true]);
    expect(asked).toHaveLength(3);
    const body = (index: number, over: object = {}) => {
      const c = view.candidates[index];
      return { candidateIndex: index, dateConfirmed: true, event: { title: c.title, description: "Opis", startsAt: c.startsAt, cityName: c.city, venueName: c.venueName || undefined, address: c.address || undefined, lat: c.lat, lng: c.lng, ...over } };
    };
    // The second one's address is corrected in the review, its old point still attached.
    const { results } = await intake.submitOrganizer(actor as never, started.id, [body(0), body(1, { address: "Nepoznata 3" }), body(2), body(3)] as never);
    await locations.idle();
    expect(await Promise.all(results.map((r) => pointOf(r.eventId!)))).toEqual([[45.01, 16.01], null, [45.02, 16.02], null]);
    expect(asked).toHaveLength(4);
  });

  it("AI-first, admin: a single event read from a source is created with its point, or a corrected address with its own", async () => {
    parser.parseBatchWithLlm.mockResolvedValue({ sourceUrl: "", sourceType: "batch", candidates: [candidate("Prvi", { venueName: "Galerija Waldinger" }), candidate("Drugi", { venueName: "Galerija Waldinger" })] });
    const source = await admin.createManualEmail({ rawText: "Program", useLlm: true } as never);
    const first = await admin.createEventFromSource(source.id, 0, undefined, true, adminId);
    const second = await admin.createEventFromSource(source.id, 1, { venueName: "Galerija Waldinger", address: "Gajeva 28" } as never, false, adminId);
    await locations.idle();
    expect(await pointOf(first.event.id)).toEqual([45.02, 16.02]);
    expect(await pointOf(second.event.id)).toEqual([45.01, 16.01]);
  });

  it("places discovered candidates from what is on record, and asks the provider nothing", async () => {
    await prisma.venue.create({ data: { name: "QA lok dvorana", slug: "qa-lok-dvorana-zapis", address: "Trg 3", lat: 45.03, lng: 16.03, cityId } });
    try {
      asked.length = 0;
      const { candidates } = await locations.placeCandidates({ sourceUrl: "", sourceType: "batch", candidates: [candidate("QA lok u dvorani", { venueName: "QA lok dvorana" }), candidate("QA lok u Gajevoj", { address: "Gajeva 28", venueName: "Nova dvorana" }), candidate("QA lok drugdje", { address: "Gajeva 28", venueName: "QA lok dvorana" })] } as never, { fillAddress: true, knownOnly: true });
      expect(asked).toEqual([]);
      expect(candidates).toMatchObject([{ lat: 45.03, lng: 16.03, address: "Trg 3" }, { address: "Gajeva 28" }, { address: "Gajeva 28" }]);
      expect(candidates[1].lat).toBeUndefined();
      // Another address than the hall's: its point is not this one's.
      expect(candidates[2].lat).toBeUndefined();
    } finally { await prisma.venue.deleteMany({ where: { slug: "qa-lok-dvorana-zapis" } }); }
  });

  it("a monitored source's candidate gets its street and point, one already decided is not looked up", async () => {
    const parsed = await locations.placeCandidates({ sourceUrl: "", sourceType: "batch", candidates: [
      candidate("Novi", { venueName: "Galerija Waldinger" }), { ...candidate("Stari", { address: "Gajeva 28" }), _existingEventId: 5 }] } as never, { fillAddress: true });
    expect(parsed.candidates[0]).toMatchObject({ address: "Fakultetska ulica 7", lat: 45.02, lng: 16.02 });
    expect(parsed.candidates[1].lat).toBeUndefined();
    expect(asked).toHaveLength(1);
  });

  it("an address change finds the new place; an unrelated edit asks nothing and moves nothing", async () => {
    const event = await admin.createEvent(dto({ address: "Gajeva 28" }), adminId);
    await locations.idle();
    await admin.updateEvent(event.id, { title: "Drugi naziv", address: "Gajeva 28", lat: 45.01, lng: 16.01 } as never);
    await locations.idle();
    expect(asked).toHaveLength(1);
    expect(await pointOf(event.id)).toEqual([45.01, 16.01]);
    await admin.updateEvent(event.id, { address: "Galerija Waldinger", lat: 45.01, lng: 16.01 } as never);
    await locations.idle();
    expect(await pointOf(event.id)).toEqual([45.02, 16.02]);
  });

  it("an ambiguous place, one in another town and an unknown one stay without a point, each with its reason", async () => {
    const make = (title: string, over: object) => admin.createEvent(dto({ title, status: "PUBLISHED", ...over }), adminId);
    const ambiguous = await make("Dva kluba", { venueName: "Klub Dva" });
    const elsewhere = await make("Na korzu", { address: "Korzo 5" });
    const townOnly = await make("Samo grad", {});
    await locations.idle();
    for (const event of [ambiguous, elsewhere, townOnly]) expect(await pointOf(event.id)).toBeNull();
    const report = await quality.report();
    const issue = (id: number) => report.events.find((event) => event.id === id)!.issues.find((i) => /coordinates|location_/.test(i.code))!;
    expect(issue(ambiguous.id)).toMatchObject({ code: "location_ambiguous", severity: "important", message: expect.stringContaining("Više mjesta") });
    expect(issue(elsewhere.id)).toMatchObject({ code: "missing_coordinates", message: expect.stringContaining("drugom gradu") });
    expect(issue(townOnly.id)).toMatchObject({ code: "missing_coordinates", message: expect.stringContaining("Nema dovoljno podataka") });
    // Settled answers are not asked for again, by a retry or by another event.
    const before = asked.length;
    await locations.retryDue(new Date(Date.now() + 90 * 86_400_000));
    await make("Opet dva kluba", { venueName: "Klub Dva" });
    await locations.idle();
    expect(asked).toHaveLength(before);
  });

  it("an outage does not stop the save, is nobody's task, and is retried by itself with growing waits", async () => {
    failure = new GeocoderError("timeout");
    const event = await admin.createEvent(dto({ address: "Gajeva 28", status: "PUBLISHED" }), adminId);
    await locations.idle();
    const row = () => prisma.locationResolution.findFirstOrThrow();
    expect(await row()).toMatchObject({ status: "PROVIDER_ERROR", reason: "timeout", attempts: 1 });
    expect((await quality.report()).events.find((e) => e.id === event.id)!.issues).toContainEqual(expect.objectContaining({ code: "location_pending", severity: "suggested" }));
    // Not due yet: nothing is asked.
    await locations.retryDue();
    expect(asked).toHaveLength(1);
    const first = (await row()).nextAttemptAt!;
    jest.useFakeTimers({ doNotFake: ["setTimeout", "setImmediate", "nextTick", "setInterval", "queueMicrotask"], now: first.getTime() + 1000 });
    try {
      failure = new GeocoderError("rate_limited");
      await locations.retryDue(new Date());
      const second = await row();
      expect(second).toMatchObject({ attempts: 2, reason: "rate_limited" });
      expect(second.nextAttemptAt!.getTime() - Date.now()).toBeGreaterThan(5 * 60_000);
      failure = null;
      jest.setSystemTime(second.nextAttemptAt!.getTime() + 1000);
      await locations.retryDue(new Date());
    } finally { jest.useRealTimers(); }
    expect(await pointOf(event.id)).toEqual([45.01, 16.01]);
    expect(asked).toHaveLength(3);
  });

  it("after the last wait a person is told, and the place is still tried weekly while an event needs it", async () => {
    const event = await prisma.event.create({ data: { title: "Čeka", slug: "qa-ceka", description: "", categoryId, startsAt: new Date(future(60)), cityId, cityName: TOWN, address: "Gajeva 28", status: "PUBLISHED" } });
    failure = new GeocoderError("unavailable");
    await prisma.locationResolution.create({ data: { key: "gajeva 28||qa lokgrad", address: "Gajeva 28", cityName: TOWN, status: "PROVIDER_ERROR", attempts: 7, nextAttemptAt: new Date(0) } });
    // Nobody needs this one any more.
    await prisma.locationResolution.create({ data: { key: "stara 1||qa lokgrad", address: "Stara 1", cityName: TOWN, status: "PENDING" } });
    expect(await locations.retryDue()).toEqual({ due: 1, applied: 0 });
    const row = await prisma.locationResolution.findFirstOrThrow({ where: { address: "Gajeva 28" } });
    expect(row.attempts).toBe(8);
    expect(row.nextAttemptAt!.getTime() - Date.now()).toBeGreaterThan(6 * 86_400_000);
    expect((await quality.report()).events.find((e) => e.id === event.id)!.issues).toContainEqual(expect.objectContaining({ code: "missing_coordinates", message: expect.stringContaining("Sustav pokušava i dalje") }));
    await locations.retryDue();
    expect(asked).toHaveLength(1);
  });

  it("publishing an older event looks its place up, one at a time or many at once", async () => {
    const old = (slug: string, address: string) => prisma.event.create({ data: { title: slug, slug: `qa-${slug}`, description: "", categoryId, startsAt: new Date(future(5)), cityId, cityName: TOWN, address, status: "DRAFT" } });
    const [one, two, three] = [await old("jedan", "Gajeva 28"), await old("dva", "Galerija Waldinger"), await old("tri", "Gajeva 28")];
    await admin.setEventStatus(one.id, "PUBLISHED", adminId);
    await locations.idle();
    await admin.bulkSetStatus([two.id, three.id], "PUBLISHED", adminId);
    await locations.idle();
    expect(await Promise.all([one, two, three].map((e) => pointOf(e.id)))).toEqual([[45.01, 16.01], [45.02, 16.02], [45.01, 16.01]]);
    expect(asked).toHaveLength(2);
  });

  it("merging a misspelled venue into the right one finds its events", async () => {
    const source = await prisma.venue.create({ data: { name: "Galerja Vald", slug: "galerja-vald", cityId } });
    const target = await prisma.venue.create({ data: { name: "Galerija Waldinger", slug: "galerija-waldinger", cityId } });
    const event = await prisma.event.create({ data: { title: "Izložba", slug: "qa-izlozba", description: "", categoryId, startsAt: new Date(future(5)), cityId, cityName: TOWN, venueId: source.id, status: "PUBLISHED" } });
    await admin.mergeVenues(source.id, target.id);
    await locations.idle();
    expect(await pointOf(event.id)).toEqual([45.02, 16.02]);
  });

  it("one place that fails does not keep the others' change off the public pages", async () => {
    const make = (slug: string, address: string) => prisma.event.create({ data: { title: slug, slug: `qa-${slug}`, description: "", categoryId, startsAt: new Date(future(5)), cityId, cityName: TOWN, address, status: "PUBLISHED" } });
    const good = await make("dobar", "Gajeva 28");
    const bad = await make("los", "Nepoznata 3");
    const answer = geocoder.search.getMockImplementation()!;
    geocoder.search.mockImplementation(async (query) => { if (query.startsWith("Nepoznata")) throw new Error("bug"); return answer(query); });
    try { await expect(locations.settle([bad.id, good.id])).rejects.toThrow("bug"); } finally { geocoder.search.mockImplementation(answer); }
    expect(await pointOf(good.id)).toEqual([45.01, 16.01]);
    expect(cache.revalidate).toHaveBeenCalledWith("events");
  });

  it("a stored point too far from the event's town is given as a reason, not as pending", async () => {
    await prisma.locationResolution.create({ data: { key: "gajeva 28||qa lokgrad", address: "Gajeva 28", cityName: TOWN, status: "RESOLVED", lat: 43.5, lng: 16.4 } });
    const event = await admin.createEvent(dto({ address: "Gajeva 28", status: "PUBLISHED" }), adminId);
    await locations.idle();
    expect(await pointOf(event.id)).toBeNull();
    expect((await quality.report()).events.find((e) => e.id === event.id)!.issues).toContainEqual(expect.objectContaining({ code: "missing_coordinates", message: expect.stringContaining("drugom gradu") }));
  });

  it("a lookup lost with the process is picked up by the scheduled pass", async () => {
    await prisma.event.create({ data: { title: "Izgubljen", slug: "qa-izgubljen", description: "", categoryId, startsAt: new Date(future(5)), cityId, cityName: TOWN, address: "Gajeva 28", status: "PUBLISHED" } });
    await locations.onRecord({ address: "Gajeva 28", cityName: TOWN });
    expect(await locations.retryDue()).toEqual({ due: 1, applied: 1 });
  });

  it("never overwrites a point chosen while the lookup ran, nor an event with a waiting revision", async () => {
    const event = await prisma.event.create({ data: { title: "Utrka", slug: "qa-utrka", description: "", categoryId, startsAt: new Date(future(5)), cityId, cityName: TOWN, address: "Gajeva 28", organizerId: organizer.id } });
    const stale = (await prisma.event.findMany({ where: { id: event.id }, include: { venue: true, city: true } }))[0];
    await prisma.event.update({ where: { id: event.id }, data: { lat: 45.5, lng: 16.5 } });
    expect(await locations.apply(stale, GAJEVA.point)).toBe(false);
    await prisma.event.update({ where: { id: event.id }, data: { lat: null, lng: null, address: "Druga 1" } });
    expect(await locations.apply(stale, GAJEVA.point)).toBe(false);
    await prisma.event.update({ where: { id: event.id }, data: { address: "Gajeva 28" } });
    const revision = await prisma.eventRevision.create({ data: { eventId: event.id, organizerId: organizer.id, original: {}, proposed: {}, baseUpdatedAt: new Date(), baseFingerprint: "x" } });
    expect(await locations.apply(stale, GAJEVA.point)).toBe(false);
    await prisma.eventRevision.delete({ where: { id: revision.id } });
    expect(await locations.apply(stale, GAJEVA.point)).toBe(true);
  });

  it("renews Google's coordinates before 30 days, moving every event at the place, and forgets unused ones", async () => {
    const event = await admin.createEvent(dto({ address: "Gajeva 28" }), adminId);
    await locations.idle();
    await locations.resolve({ venueName: "Galerija Waldinger", cityName: TOWN });
    expect(await locations.refreshExpiring()).toEqual({ renewed: 0, moved: 0, dropped: 0 });
    geocoder.locate.mockResolvedValue({ lat: 45.011, lng: 16.011 });
    expect(await locations.refreshExpiring(new Date(Date.now() + 26 * 86_400_000))).toEqual({ renewed: 1, moved: 1, dropped: 1 });
    expect(geocoder.locate).toHaveBeenCalledTimes(1);
    expect(await pointOf(event.id)).toEqual([45.011, 16.011]);
  });

  it("asks again by name for a place Google no longer knows by its id", async () => {
    const event = await admin.createEvent(dto({ address: "Gajeva 28" }), adminId);
    await locations.idle();
    geocoder.locate.mockResolvedValue(null);
    geocoder.search.mockImplementationOnce(async () => [{ ...GAJEVA, id: "id-new", point: { lat: 45.012, lng: 16.012 } }]);
    expect(await locations.refreshExpiring(new Date(Date.now() + 26 * 86_400_000))).toEqual({ renewed: 1, moved: 1, dropped: 0 });
    expect(await pointOf(event.id)).toEqual([45.012, 16.012]);
    expect(await prisma.locationResolution.findFirstOrThrow()).toMatchObject({ placeId: "id-new" });
  });

  it("does not follow a place that Google now puts in another town", async () => {
    const event = await admin.createEvent(dto({ address: "Gajeva 28" }), adminId);
    await locations.idle();
    geocoder.locate.mockResolvedValue({ lat: 43.5, lng: 16.4 });
    await locations.refreshExpiring(new Date(Date.now() + 26 * 86_400_000));
    expect(await pointOf(event.id)).toEqual([45.01, 16.01]);
  });

  describe("backfill", () => {
    const old = (slug: string, over: object) => prisma.event.create({ data: { title: slug, slug: `qa-${slug}`, description: "Opis", categoryId, startsAt: new Date(future(5)), cityId, cityName: TOWN, status: "PUBLISHED", ...over } });

    it("plans without writing, applies only what is certain and only coordinates, once, and can be taken back", async () => {
      const a = await old("a", { address: "Gajeva 28" });
      const b = await old("b", { address: "Gajeva 28", status: "PENDING_REVIEW" });
      const unclear = await old("c", { address: "Korzo 5" });
      const confirmed = await old("d", { address: "Gajeva 28", lat: 45.3, lng: 16.3 });
      const bare = await old("e", {});
      const past = await old("f", { address: "Gajeva 28", startsAt: new Date(Date.now() - 9 * 86_400_000) });

      const plan = await backfill.plan();
      expect(plan.entries.map((e) => [e.result.status, e.eventIds])).toEqual([["RESOLVED", [a.id, b.id]], ["NO_RESULT", [unclear.id]]]);
      expect(plan.insufficient).toEqual([bare.id]);
      expect(asked).toHaveLength(2);
      expect(await prisma.locationResolution.count()).toBe(0);
      expect(await pointOf(a.id)).toBeNull();

      const run = await backfill.apply(plan);
      expect(run.applied.map((e) => e.id)).toEqual([a.id, b.id]);
      expect(await prisma.event.findUniqueOrThrow({ where: { id: a.id } })).toEqual({ ...a, lat: 45.01, lng: 16.01 });
      expect(await prisma.event.findUniqueOrThrow({ where: { id: confirmed.id } })).toEqual(confirmed);
      expect(await pointOf(past.id)).toBeNull();
      expect(asked).toHaveLength(2);
      expect(cache.revalidate).toHaveBeenCalledWith("events");
      expect((await prisma.ingestionJob.findUniqueOrThrow({ where: { id: run.jobId } })).result).toEqual({ applied: run.applied });

      const again = await backfill.apply(plan);
      expect(again).toMatchObject({ applied: [], skipped: [a.id, b.id] });
      expect((await backfill.plan()).entries.map((e) => e.eventIds)).toEqual([[unclear.id]]);

      await prisma.event.update({ where: { id: b.id }, data: { lat: 45.4, lng: 16.4 } });
      expect(await backfill.rollback(run.jobId)).toEqual({ cleared: [a.id], kept: [b.id] });
      await locations.retryDue();
      expect(await pointOf(a.id)).toBeNull();
      expect(await pointOf(b.id)).toEqual([45.4, 16.4]);
    });

    it("taking back also withdraws an answer that was held back from its event", async () => {
      const event = await old("h", { address: "Gajeva 28", organizerId: organizer.id });
      const plan = await backfill.plan();
      const revision = await prisma.eventRevision.create({ data: { eventId: event.id, organizerId: organizer.id, original: {}, proposed: {}, baseUpdatedAt: new Date(), baseFingerprint: "x" } });
      const run = await backfill.apply(plan);
      expect(run).toMatchObject({ applied: [], skipped: [event.id] });
      await backfill.rollback(run.jobId);
      await prisma.eventRevision.delete({ where: { id: revision.id } });
      await locations.retryDue();
      expect(await pointOf(event.id)).toBeNull();
    });

    it("leaves an event edited after the plan alone", async () => {
      const event = await old("g", { address: "Gajeva 28" });
      const plan = await backfill.plan();
      await prisma.event.update({ where: { id: event.id }, data: { address: "Druga 1" } });
      expect(await backfill.apply(plan)).toMatchObject({ applied: [], skipped: [event.id] });
    });
  });
});
