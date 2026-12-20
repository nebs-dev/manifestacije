import { PrismaClient, Prisma } from "@prisma/client";
import { DuplicatesService } from "../src/duplicates/duplicates.service";
import { EventsService } from "../src/events/events.service";
import { EventRevisionsService } from "../src/event-revisions/event-revisions.service";
import { OrganizerService } from "../src/organizers/organizer.service";
import { PublicFeedService } from "../src/public-feed/public-feed.service";
import { AdminService } from "../src/admin/admin.service";

// Opt-in PostgreSQL tests. Never fall back to the application's DATABASE_URL.
const databaseUrl = process.env.REVISION_TEST_DATABASE_URL;
if (databaseUrl) {
  const url = new URL(databaseUrl);
  if (url.hostname !== "127.0.0.1" || url.port !== "5442" || url.pathname !== "/revision_qa") {
    throw new Error("Round-trip tests require the isolated localhost:5442/revision_qa database");
  }
}
const integration = databaseUrl ? describe : describe.skip;

integration("database round-trips per request", () => {
  const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl || "postgresql://unused" } }, log: [{ emit: "event", level: "query" }] });
  const statements: string[] = [];
  (prisma as unknown as { $on: (e: "query", cb: (q: Prisma.QueryEvent) => void) => void }).$on("query", (q) => statements.push(q.query));
  const timings: Record<string, number> = {};
  const count = async (work: () => Promise<unknown>, label?: string) => { statements.length = 0; const t = Date.now(); await work(); if (label) timings[label] = Date.now() - t; return [...statements]; };

  const cache = { revalidate: jest.fn().mockResolvedValue(true) };
  // E-mail is a no-op stub, so the budgets count the request's own queries
  // only: the notification bookkeeping EmailService writes around each send
  // (EmailTrackingService) is not counted, and a regression there would not
  // show here. It runs after the event is saved, concurrently since ae654a4c.
  const email = { webUrl: "https://example.test", sendEventSubmitted: jest.fn(), sendAdminNewSubmission: jest.fn(), sendEventPublished: jest.fn(), sendAdminAutoPublished: jest.fn(), sendAdminEventRevision: jest.fn(), sendEventRevisionDecision: jest.fn() };
  const contacts = { syncEventSubmitter: jest.fn() };
  const duplicates = new DuplicatesService(prisma as never);
  const events = new EventsService(prisma as never, duplicates, cache as never);
  const revisions = new EventRevisionsService(prisma as never, events, cache as never, email as never);
  const organizer = new OrganizerService(prisma as never, events, {} as never, duplicates as never, email as never, contacts as never, cache as never, revisions);
  const feed = new PublicFeedService(prisma as never);
  const admin = new AdminService(prisma as never, events, {} as never, duplicates as never, cache as never, email as never, {} as never);
  let organizerId: number, userId: number, categoryId: number, cityId: number, eventId: number;

  beforeAll(async () => {
    await prisma.$connect();
    await prisma.eventRevision.deleteMany();
    await prisma.eventDuplicateCandidate.deleteMany();
    await prisma.eventSource.deleteMany();
    await prisma.event.deleteMany();
    await prisma.user.deleteMany();
    await prisma.organizer.deleteMany();
    organizerId = (await prisma.organizer.create({ data: { name: "QA organizator", slug: "qa-rt-organizator" } })).id;
    userId = (await prisma.user.create({ data: { email: "rt@example.test", name: "QA", passwordHash: "unused", role: "ORGANIZER", organizerId } })).id;
    const regionId = (await prisma.region.upsert({ where: { slug: "slavonija-i-baranja" }, update: {}, create: { name: "Slavonija i Baranja", slug: "slavonija-i-baranja" } })).id;
    const countyId = (await prisma.county.upsert({ where: { slug: "osjecko-baranjska" }, update: {}, create: { name: "Osječko-baranjska", slug: "osjecko-baranjska", regionId } })).id;
    cityId = (await prisma.city.upsert({ where: { slug: "osijek" }, update: {}, create: { name: "Osijek", slug: "osijek", countyId, lat: 45.55, lng: 18.69 } })).id;
    for (const name of ["Vukovar", "Đakovo", "Vinkovci", "Našice", "Valpovo", "Belišće", "Beli Manastir"]) {
      const slug = name.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/đ/g, "d").replace(/\s+/g, "-");
      await prisma.city.upsert({ where: { slug }, update: {}, create: { name, slug, countyId } });
    }
    categoryId = (await prisma.category.upsert({ where: { slug: "koncerti" }, update: {}, create: { name: "Koncerti", slug: "koncerti" } })).id;
    for (let i = 0; i < 40; i++) {
      await prisma.event.create({ data: {
        title: `Koncert ${i}`, slug: `rt-koncert-${i}`, description: "Opis", status: "PUBLISHED", publishedAt: new Date(), organizerId, cityId, countyId, regionId,
        cityName: "Osijek", categoryId, startsAt: new Date(Date.now() + (i + 1) * 86400000), categories: { create: { categoryId } },
      } });
    }
  });
  afterAll(async () => { await prisma.$disconnect(); });

  const organizerInput = () => ({
    title: "Koncert u Waldingeru", description: "Opis koncerta", cityName: "Osijek", categoryId,
    startsAt: new Date(Date.now() + 10 * 86400000).toISOString(), isFree: true,
    venueName: "Galerija Waldinger", address: "Županijska ulica 9, Osijek", lat: 45.56, lng: 18.68,
  });

  // Production's API and database have run in different regions, where every
  // round-trip costs ~150 ms: these counts, not local timings, decide how slow a
  // request is there. A budget only moves down unless a change says why.
  const BUDGET = {
    "POST /api/organizer/events": 30,
    "PUT /api/admin/events/:id": 19,
    "GET /api/admin/events/:id": 14,
    "GET /api/public/events": 18,
    "GET /api/public/events/:slug": 9,
  };

  it("keeps each request within its database round-trip budget", async () => {
    const report: Record<string, number> = {};
    const measure = async (label: keyof typeof BUDGET, work: () => Promise<unknown>, warm = work) => {
      await warm(); // statement caches and pool connections, as in a long-running process
      report[label] = (await count(work, label)).length;
    };
    let n = 0;
    const create = () => organizer.createEvent(organizerId, { ...organizerInput(), title: `Koncert u Waldingeru ${n++}` }, "org@example.test", userId);
    await measure("POST /api/organizer/events", create);
    eventId = (await prisma.event.findFirstOrThrow({ where: { title: { startsWith: "Koncert u Waldingeru" } } })).id;
    await measure("PUT /api/admin/events/:id", () => admin.updateEvent(eventId, { ...organizerInput(), title: `Izmjena ${n++}` }));
    await measure("GET /api/admin/events/:id", () => admin.event(eventId));
    await measure("GET /api/public/events", () => feed.events({}));
    await measure("GET /api/public/events/:slug", () => feed.event("rt-koncert-3"));
    if (process.env.ROUNDTRIP_REPORT) process.stdout.write(`${JSON.stringify({ roundTrips: report, ms: timings }, null, 2)}\n`);
    const overBudget = Object.entries(BUDGET).filter(([label, budget]) => report[label] > budget).map(([label, budget]) => `${label}: ${report[label]} > ${budget}`);
    expect(overBudget).toEqual([]);
  });
});
