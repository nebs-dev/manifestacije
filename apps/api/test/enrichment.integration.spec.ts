import { PrismaClient } from "@prisma/client";
import { AdminService } from "../src/admin/admin.service";
import { ContentQualityService } from "../src/content-quality/content-quality.service";
import { EnrichmentService, offeredBy } from "../src/enrichment/enrichment.service";
import { EventsService } from "../src/events/events.service";
import { LocationsService } from "../src/locations/locations.service";
import { PublicFeedService } from "../src/public-feed/public-feed.service";

/** Opt-in PostgreSQL test of completing existing events, with its audit trail, and of former addresses. */
const databaseUrl = process.env.REVISION_TEST_DATABASE_URL;
if (databaseUrl) {
  const url = new URL(databaseUrl);
  if (url.hostname !== "127.0.0.1" || url.port !== "5442" || url.pathname !== "/revision_qa") throw new Error("Enrichment integration tests require the isolated localhost:5442/revision_qa database");
}
const integration = databaseUrl ? describe : describe.skip;
const TOWN = "QA obograd";

integration("completing existing events, in PostgreSQL", () => {
  const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl || "postgresql://unused" } } });
  const cache = { revalidate: jest.fn(async () => true) };
  const duplicates = { detectForEvent: jest.fn(async () => []) };
  const geocoder = { provider: "google", requests: 0, locate: jest.fn(async () => null), search: jest.fn(async (query: string) => (query.startsWith("Gajeva 5")
    ? [{ id: "g5", name: "Gajeva 5", point: { lat: 45.301, lng: 18.401 }, types: ["premise"], country: "HR", towns: [TOWN], route: "Gajeva ulica", streetNumber: "5" }] : [])) };
  const parser = { extractJsonLdEvents: jest.fn(() => null), textForFingerprint: (html: string) => html, guessCategory: (text: string) => (/koncert/i.test(text) ? "glazba" : "") };
  const locations = new LocationsService(prisma as never, geocoder as never, cache as never);
  const events = new EventsService(prisma as never, duplicates as never, cache as never, locations);
  const email = new Proxy({}, { get: () => jest.fn(async () => undefined) });
  const admin = new AdminService(prisma as never, events, parser as never, duplicates as never, cache as never, email as never, {} as never, undefined, locations);
  const enrichment = new EnrichmentService(prisma as never, events, cache as never, parser as never, locations);
  const quality = new ContentQualityService(prisma as never, admin, locations);
  const feed = new PublicFeedService(prisma as never);

  let userId: number, cityId: number, categoryId: number, countyId: number, regionId: number, organizerId: number;
  const day = (days: number) => new Date(Date.now() + days * 86_400_000);
  const make = (over: object = {}) => prisma.event.create({ data: { title: "QA obo koncert", slug: `qa-obo-${Math.random().toString(36).slice(2)}`, description: "Opis koncerta u domu kulture, bez ijednog podatka o ulaznicama.",
    startsAt: day(9), status: "PUBLISHED", publishedAt: new Date(), cityId, countyId, regionId, cityName: TOWN, categoryId, ...over } as never });
  const row = (id: number) => prisma.event.findUniqueOrThrow({ where: { id }, include: { venue: true } });
  const findings = (eventId: number) => prisma.contentFinding.findMany({ where: { eventId }, orderBy: { id: "asc" } });
  const reported = async (id: number) => (await quality.report()).events.find((event) => event.id === id);

  const clean = async () => {
    const where = { cityName: TOWN };
    await prisma.eventRevision.deleteMany({ where: { event: where } });
    await prisma.eventSource.deleteMany({ where: { sourceUrl: { startsWith: "https://qa-obo." } } });
    await prisma.event.deleteMany({ where });
    await prisma.locationResolution.deleteMany({ where: { cityName: TOWN } });
    await prisma.venue.deleteMany({ where: { city: { name: TOWN } } });
  };

  beforeAll(async () => {
    await prisma.$connect();
    regionId = (await prisma.region.upsert({ where: { slug: "slavonija-i-baranja" }, update: {}, create: { name: "Slavonija i Baranja", slug: "slavonija-i-baranja" } })).id;
    countyId = (await prisma.county.upsert({ where: { slug: "qa-obo" }, update: {}, create: { name: "QA obo", slug: "qa-obo", regionId } })).id;
    organizerId = (await prisma.organizer.upsert({ where: { slug: "qa-obo" }, update: {}, create: { name: "QA obo", slug: "qa-obo" } })).id;
    cityId = (await prisma.city.upsert({ where: { slug: "qa-obograd" }, update: {}, create: { name: TOWN, slug: "qa-obograd", countyId, lat: 45.3, lng: 18.4 } })).id;
    categoryId = (await prisma.category.upsert({ where: { slug: "qa-obo" }, update: {}, create: { name: "QA obo", slug: "qa-obo" } })).id;
    userId = (await prisma.user.upsert({ where: { email: "qa-obo@example.test" }, update: {}, create: { name: "QA", email: "qa-obo@example.test", passwordHash: "x", role: "ADMIN" } })).id;
    await clean();
  });
  afterEach(async () => { await locations.idle(); await clean(); });
  afterAll(async () => {
    await prisma.city.deleteMany({ where: { slug: "qa-obograd" } });
    await prisma.county.deleteMany({ where: { slug: "qa-obo" } });
    await prisma.category.deleteMany({ where: { slug: "qa-obo" } });
    await prisma.organizer.deleteMany({ where: { slug: "qa-obo" } });
    await prisma.user.deleteMany({ where: { email: "qa-obo@example.test" } });
    await prisma.$disconnect();
  });

  it("fills what the event's own text states, says what it did, and does nothing the second time", async () => {
    const event = await make({ description: "Koncert u domu kulture.\nCijena ulaznice je 7 €.\nUlaznice: https://www.entrio.hr/event/qa" });
    expect(await enrichment.pass()).toMatchObject({ filled: 3, failed: 0 });
    expect(await row(event.id)).toMatchObject({ isFree: false, priceText: "7 €", ticketUrl: "https://www.entrio.hr/event/qa" });
    expect(await findings(event.id)).toEqual(expect.arrayContaining([expect.objectContaining({ field: "priceText", status: "APPLIED", previous: { value: null }, evidence: "Cijena ulaznice je 7 €.", source: "description", decidedByUserId: null })]));
    expect((await quality.report()).corrected.filter((item) => item.eventId === event.id)).toHaveLength(3);
    expect(await enrichment.pass()).toMatchObject({ filled: 0, suggested: 0 });
  });

  it("does not write back what an editor has since cleared", async () => {
    const event = await make({ description: "Cijena ulaznice je 7 €." });
    await enrichment.pass();
    expect(await row(event.id)).toMatchObject({ priceText: "7 €", isFree: false });
    await admin.updateEvent(event.id, { priceText: "" } as never);
    await prisma.event.update({ where: { id: event.id }, data: { isFree: null } });
    await enrichment.pass();
    expect(await row(event.id)).toMatchObject({ priceText: "", isFree: null });
  });

  it("only asks about a place the text names: other events at a venue, a pinned point and the town stay as they are", async () => {
    const venue = await prisma.venue.create({ data: { name: "Dom kulture", slug: "dom-kulture", cityId, address: "Gajeva 5", lat: 45.301, lng: 18.401 } });
    const event = await make({ description: "Koncert koji svi čekaju cijelu godinu.\nLokacija: Dom kulture, Ulica grada Vukovara 10", lat: 45.31, lng: 18.41 });
    await enrichment.pass();
    expect(await row(event.id)).toMatchObject({ venueId: null, address: null });
    const waiting = (await reported(event.id))!.suggestions;
    expect(waiting.map((item) => item.field).sort()).toEqual(["address", "venueName"]);
    for (const { id } of waiting.sort((a, b) => a.field.localeCompare(b.field))) expect((await enrichment.accept(id, userId)).filled).toHaveLength(1);
    expect(await row(event.id)).toMatchObject({ venueId: venue.id, address: "Ulica grada Vukovara 10", cityId, lat: 45.31, lng: 18.41 });
    expect(await prisma.venue.findUniqueOrThrow({ where: { id: venue.id } })).toMatchObject({ address: "Gajeva 5", lat: 45.301, lng: 18.401 });
    expect((await reported(event.id))?.suggestions ?? []).toEqual([]);
  });

  it("completing an event with a known venue leaves the venue's own address alone", async () => {
    const venue = await prisma.venue.create({ data: { name: "Dom kulture", slug: "dom-kulture", cityId, address: "Gajeva 5", lat: 45.301, lng: 18.401 } });
    const event = await make();
    await enrichment.fill(event.id, { venueName: { value: "Dom kulture" }, address: { value: "Korzo 2" } }, { source: "entry", userId });
    expect(await row(event.id)).toMatchObject({ venueId: venue.id, address: "Korzo 2" });
    expect((await prisma.venue.findUniqueOrThrow({ where: { id: venue.id } })).address).toBe("Gajeva 5");
  });

  it("moves a wrong point once: a person who puts it back is right", async () => {
    const wrong = { lat: 45.33, lng: 14.44 };
    const event = await make({ ...wrong, address: "Gajeva 5" });
    expect(await enrichment.pass()).toMatchObject({ moved: 1 });
    await prisma.event.update({ where: { id: event.id }, data: wrong });
    expect(await enrichment.pass()).toMatchObject({ moved: 0 });
    expect(await row(event.id)).toMatchObject(wrong);
  });

  it("another date in the source is offered whole: the length stays, and a date without an hour keeps the event's hour", async () => {
    const event = await make({ startsAt: new Date("2099-01-07T18:00:00Z"), endsAt: new Date("2099-01-07T20:00:00Z") });
    expect(await enrichment.suggestSchedule(event.id, { startsAt: "2099-01-06T23:00:00Z", isAllDay: true }, "x")).toBe(false);
    expect(await enrichment.suggestSchedule(event.id, { startsAt: "2099-01-08T23:00:00Z", isAllDay: true }, "x")).toBe(true);
    const [{ id }] = await findings(event.id);
    await enrichment.accept(id, userId);
    expect(await row(event.id)).toMatchObject({ startsAt: new Date("2099-01-09T18:00:00Z"), endsAt: new Date("2099-01-09T20:00:00Z"), isAllDay: false });
  });

  it("offers a category for an event left under Ostalo, and what the extraction it came from still holds", async () => {
    const other = (await prisma.category.upsert({ where: { slug: "ostalo" }, update: {}, create: { name: "Ostalo", slug: "ostalo" } })).id;
    const music = await prisma.category.upsert({ where: { slug: "glazba" }, update: {}, create: { name: "Glazba", slug: "glazba" } });
    const event = await make({ categoryId: other });
    await prisma.eventSource.create({ data: { eventId: event.id, type: "SCRAPE_DISCOVERY", sourceUrl: "https://qa-obo.example/plakat", status: "LINKED", parsedJson: { sourceUrl: "", sourceType: "single", candidates: [
      { title: "QA obo koncert", description: "", startsAt: event.startsAt.toISOString(), endsAt: "", city: TOWN, organizerName: "QA obo", priceText: "9 €", isFree: false, warnings: [], missingFields: [], _status: "created", _eventId: event.id }] } } });
    await enrichment.pass(new Date((event.id % 28) * 6 * 3_600_000));
    const waiting = (await reported(event.id))!.suggestions;
    expect(waiting.map((item) => `${item.field}=${(item.proposal as { value: unknown }).value}`).sort()).toEqual(["category=glazba", "isFree=false", "organizerName=QA obo", "priceText=9 €"]);
    for (const { id, field } of waiting) if (field === "category" || field === "organizerName") await enrichment.accept(id, userId);
    expect(await row(event.id)).toMatchObject({ categoryId: music.id, organizerId });
  });

  it("leaves an event alone while its organizer's change waits for review", async () => {
    const event = await make({ description: "Cijena ulaznice je 7 €." });
    await prisma.eventRevision.create({ data: { eventId: event.id, organizerId, baseUpdatedAt: event.updatedAt, baseFingerprint: "x", original: {}, proposed: {} } });
    await enrichment.pass();
    expect((await row(event.id)).priceText).toBeNull();
    await expect(enrichment.fill(event.id, { priceText: { value: "5 €" } }, { source: "entry", userId })).rejects.toThrow("Organizator je predložio");
  });

  it("moves a point out of another town only to a place found in the event's own", async () => {
    const wrong = { lat: 45.33, lng: 14.44 };
    const [found, unknown] = [await make({ ...wrong, address: "Gajeva 5" }), await make({ ...wrong, address: "Korzo" })];
    expect(await enrichment.pass()).toMatchObject({ moved: 1 });
    expect(await row(found.id)).toMatchObject({ lat: 45.301, lng: 18.401 });
    expect(await row(unknown.id)).toMatchObject(wrong);
    expect(await findings(found.id)).toEqual([expect.objectContaining({ code: "wrong_town_point", status: "APPLIED", previous: wrong })]);
    expect((await reported(unknown.id))?.issues.map((issue) => issue.code)).toContain("wrong_town_point");
  });

  it("completes an existing event from a candidate instead of creating another, once", async () => {
    const event = await make();
    const source = await prisma.eventSource.create({ data: { type: "SCRAPE_DISCOVERY", sourceUrl: "https://qa-obo.example/program", status: "PARSED", parsedJson: { sourceUrl: "", sourceType: "single", candidates: [
      { title: "Koncert: QA obo", description: "Drugi opis.", startsAt: day(9).toISOString(), endsAt: "", city: TOWN, venueName: "Dom kulture", address: "", isFree: true, priceText: "", ticketUrl: "", sourceUrl: "https://qa-obo.example/koncert", organizerName: "", imageUrl: "", confidence: 0.9, missingFields: [], warnings: [], _status: "pending" }] } } });
    const before = await prisma.event.count();
    expect((await enrichment.fillFromCandidate(source.id, 0, event.id, userId)).filled.sort()).toEqual(["isFree", "sourceUrl", "venueName"]);
    expect(await prisma.event.count()).toBe(before);
    expect(await row(event.id)).toMatchObject({ description: event.description, isFree: true, sourceUrl: "https://qa-obo.example/koncert", venue: { name: "Dom kulture" } });
    expect(await prisma.eventSource.findUniqueOrThrow({ where: { id: source.id } })).toMatchObject({ status: "LINKED", parsedJson: { candidates: [{ _status: "created", _eventId: event.id, _enriched: true }] } });
    await expect(enrichment.fillFromCandidate(source.id, 0, event.id, userId)).rejects.toThrow("već odlučeno");
  });

  it("of two editors giving one candidate to two events, only one event is completed", async () => {
    const [a, b] = [await make(), await make({ title: "QA obo drugi koncert" })];
    const source = await prisma.eventSource.create({ data: { type: "SCRAPE_DISCOVERY", sourceUrl: "https://qa-obo.example/dvojba", status: "PARSED", parsedJson: { sourceUrl: "", sourceType: "single", candidates: [
      { title: "Koncert: QA obo", description: "", startsAt: day(9).toISOString(), endsAt: "", city: TOWN, venueName: "", address: "", isFree: false, priceText: "9 €", ticketUrl: "", sourceUrl: "", organizerName: "", imageUrl: "", confidence: 0.9, missingFields: [], warnings: [], _status: "pending" }] } } });
    const results = await Promise.allSettled([a, b].map(({ id }) => enrichment.fillFromCandidate(source.id, 0, id, userId)));
    expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    const lost = results[0].status === "rejected" ? a : b;
    expect((await row(lost.id)).priceText).toBeNull();
    expect(await findings(lost.id)).toEqual([]);
  });

  it("of an accepted and a refused decision about one suggestion the first stands", async () => {
    for (let round = 0; round < 6; round++) {
      const event = await make();
      await enrichment.suggest(event.id, offeredBy({ title: "", priceText: "9 €", isFree: null as never }), "https://qa-obo.example");
      const [{ id }] = await findings(event.id);
      const results = await Promise.allSettled([enrichment.accept(id, userId), enrichment.refuse(id, userId)]);
      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      const [after] = await findings(event.id);
      expect([after.status, (await row(event.id)).priceText]).toEqual(results[0].status === "fulfilled" ? ["APPLIED", "9 €"] : ["DISMISSED", null]);
    }
  });

  it("a repair starts from the event as it now is, not as it was when asked for", async () => {
    const event = await make({ title: "QA obo izložba slika", startsAt: new Date("2099-01-07T17:00:00Z"), endsAt: new Date("2099-02-28T17:00:00Z") });
    let fixing: Promise<unknown> | undefined;
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Event" WHERE "id" = ${event.id} FOR UPDATE`;
      fixing = enrichment.fix(event.id, "exhibition_timed", userId);
      fixing.catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 300));
      await tx.event.update({ where: { id: event.id }, data: { description: "Opis koji je urednik upravo spremio." } });
    });
    await fixing;
    expect((await row(event.id)).description).toContain("urednik upravo spremio");
  });

  it("two changes of a public address at once leave both former ones working", async () => {
    const event = await make({ slug: "qa-obo-prvi" });
    await Promise.all([events.updateEvent(event.id, { slug: "qa-obo-drugi" }), events.updateEvent(event.id, { slug: "qa-obo-treci" })]);
    const { slug } = await row(event.id);
    const former = ["qa-obo-prvi", "qa-obo-drugi", "qa-obo-treci"].filter((value) => value !== slug);
    const redirects = await feed.eventRedirects();
    expect(former.map((value) => redirects[value])).toEqual([slug, slug]);
  });

  it("a source's suggestion waits for a person, and a refused one does not return", async () => {
    const event = await make();
    const offered = offeredBy({ title: "", priceText: "9 €", isFree: false });
    expect(await enrichment.suggest(event.id, offered, "https://qa-obo.example")).toBe(2);
    expect(await enrichment.suggest(event.id, offered, "https://qa-obo.example")).toBe(0);
    expect((await row(event.id)).priceText).toBeNull();
    const [free, price] = (await findings(event.id)).sort((a, b) => a.field.localeCompare(b.field));
    expect((await reported(event.id))?.suggestions).toHaveLength(2);
    await enrichment.accept(price.id, userId);
    expect((await row(event.id)).priceText).toBe("9 €");
    await enrichment.refuse(free.id, userId);
    expect(await enrichment.suggest(event.id, offered, "https://qa-obo.example")).toBe(0);
    expect((await reported(event.id))?.suggestions ?? []).toEqual([]);
    await expect(enrichment.refuse(free.id, userId)).rejects.toThrow("već odlučeno");
  });

  it("a dismissed finding stays away until its content changes", async () => {
    const event = await make({ endsAt: day(20) });
    const issue = (await reported(event.id))!.issues.find((item) => item.code === "timed_long_range")!;
    await enrichment.dismissIssue(event.id, issue.code, issue.fingerprint, userId);
    expect((await reported(event.id))?.issues.map((item) => item.code)).not.toContain("timed_long_range");
    await prisma.event.update({ where: { id: event.id }, data: { endsAt: day(40) } });
    expect((await reported(event.id))?.issues.map((item) => item.code)).toContain("timed_long_range");
  });

  it("gives a published event a proper address, and the old one keeps leading to it", async () => {
    const event = await make({ title: "QA obo izložba božićnica", slug: "novi-dogadaj-987" });
    expect((await reported(event.id))?.issues.find((item) => item.code === "placeholder_slug")).toMatchObject({ fix: "slug", state: "review" });
    await enrichment.fix(event.id, "placeholder_slug", userId);
    const { slug } = await row(event.id);
    expect(slug).toBe("qa-obo-izlozba-bozicnica");
    expect((await feed.eventRedirects())["novi-dogadaj-987"]).toBe(slug);
    await admin.setEventStatus(event.id, "DRAFT");
    expect((await feed.eventRedirects())["novi-dogadaj-987"]).toBeUndefined();
  });

  it("turns an exhibition in one long slot into its days, and keeps what was there", async () => {
    const event = await make({ title: "QA obo izložba slika", startsAt: new Date("2099-01-07T17:00:00Z"), endsAt: new Date("2099-02-28T17:00:00Z") });
    await enrichment.fix(event.id, "exhibition_timed", userId);
    expect(await row(event.id)).toMatchObject({ isAllDay: true, startsAt: new Date("2099-01-06T23:00:00Z"), description: expect.stringContaining("Početak: 07.01.2099. u 18:00.") });
    expect(await findings(event.id)).toEqual([expect.objectContaining({ code: "exhibition_timed", decidedByUserId: userId, previous: expect.objectContaining({ isAllDay: false, startsAt: "2099-01-07T17:00:00.000Z" }) })]);
  });
});
