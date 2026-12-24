import { NotificationsService } from "../src/admin/notifications.service";
import { NotificationsController } from "../src/admin/notifications.controller";
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException, INestApplication, ValidationPipe } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { JwtModule, JwtService } from "@nestjs/jwt";
import { PrismaClient } from "@prisma/client";
import { AdminDuplicateCheckController, OrganizerDuplicateCheckController } from "../src/duplicates/duplicates.controller";
import { DuplicatesService } from "../src/duplicates/duplicates.service";
import { EventsService } from "../src/events/events.service";
import { EventRevisionsService } from "../src/event-revisions/event-revisions.service";
import { revisionEventInclude } from "../src/event-revisions/revision-content";
import { OrganizerService } from "../src/organizers/organizer.service";
import { PublicFeedService } from "../src/public-feed/public-feed.service";
import { AdminController } from "../src/admin/admin.controller";
import { OrganizerClaimService } from "../src/organizer-claims/organizer-claim.service";
import { AdminService } from "../src/admin/admin.service";
import { PrismaService } from "../src/prisma/prisma.service";
import { UploadsService } from "../src/admin/uploads.service";
import { OrganizerController } from "../src/organizers/organizer.controller";
import { AdminEventRevisionsController, OrganizerEventRevisionsController } from "../src/event-revisions/event-revisions.controller";
import { PublicFeedController } from "../src/public-feed/public-feed.controller";
import { EventPreviewService } from "../src/events/event-preview.service";
import { currentWeekendRange } from "../src/common/weekend";

// Opt-in PostgreSQL tests. Never fall back to the application's DATABASE_URL.
const databaseUrl = process.env.REVISION_TEST_DATABASE_URL;
if (databaseUrl) {
  const url = new URL(databaseUrl);
  if (url.hostname !== "127.0.0.1" || url.port !== "5442" || url.pathname !== "/revision_qa") {
    throw new Error("Revision integration tests require the isolated localhost:5442/revision_qa database");
  }
}
const integration = databaseUrl ? describe : describe.skip;

integration("EventRevision PostgreSQL workflow", () => {
  const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl || "postgresql://unused" } } });
  const cache = { revalidate: jest.fn().mockResolvedValue(true) };
  const duplicates = { detectForEvent: jest.fn().mockResolvedValue(undefined) };
  const email = { webUrl: "https://example.test", sendAdminEventRevision: jest.fn(), sendEventRevisionDecision: jest.fn(), sendEventPublished: jest.fn() };
  const notifications = new NotificationsService(prisma as never);
  const events = new EventsService(prisma as never, duplicates as never, cache as never);
  const revisions = new EventRevisionsService(prisma as never, events, cache as never, email as never);
  const organizer = new OrganizerService(prisma as never, events, {} as never, duplicates as never, email as never, {} as never, cache as never, revisions);
  const feed = new PublicFeedService(prisma as never);
  const parser = { parseBatchWithLlm: jest.fn(), extractJsonLdEvents: jest.fn() };
  const admin = new AdminService(prisma as never, events, parser as never, duplicates as never, cache as never, email as never, {} as never);
  let organizerId: number, otherId: number, userId: number, adminId: number, secondAdminId: number, categoryId: number, otherCategory: number, cityId: number, regionId: number, countyId: number;
  let eventId: number;
  let app: INestApplication, baseUrl: string, jwt: JwtService;
  const request = (path: string, user?: number, method = "GET", body?: object) => fetch(`${baseUrl}${path}`, {
    method, headers: { "Content-Type": "application/json", ...(user ? { Authorization: `Bearer ${jwt.sign({ id: user })}` } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const snapshot = () => prisma.event.findUniqueOrThrow({ where: { id: eventId }, include: revisionEventInclude });
  const submit = async (input: object = { title: "Predloženi koncert" }) => {
    await organizer.updateEvent(organizerId, eventId, input, userId);
    return prisma.eventRevision.findFirstOrThrow({ where: { eventId, status: "PENDING" } });
  };
  const approve = (revision: { id: number; version: number }) => revisions.decide(revision.id, adminId, revision.version, "APPROVED");
  const reject = (revision: { id: number; version: number }) => revisions.decide(revision.id, adminId, revision.version, "REJECTED", "Provjerite raspored.");

  beforeAll(async () => {
    await prisma.$connect();
    // This database is disposable and contains synthetic fixtures only.
    await prisma.eventDuplicateCandidate.deleteMany();
    await prisma.eventSource.deleteMany();
    await prisma.event.deleteMany();
    await prisma.user.deleteMany();
    await prisma.organizer.deleteMany();
    const org = await prisma.organizer.create({ data: { name: "QA organizator", slug: "qa-organizator", email: "unrelated-scraped@example.test" } });
    organizerId = org.id;
    otherId = (await prisma.organizer.create({ data: { name: "QA drugi", slug: "qa-drugi" } })).id;
    userId = (await prisma.user.create({ data: { email: "submitter@example.test", name: "QA autor", passwordHash: "unused", role: "ORGANIZER", organizerId } })).id;
    adminId = (await prisma.user.create({ data: { email: "admin@example.test", name: "Vanesa", passwordHash: "unused", role: "ADMIN" } })).id;
    secondAdminId = (await prisma.user.create({ data: { email: "andrijana-notifications@example.test", name: "Andrijana", passwordHash: "unused", role: "ADMIN" } })).id;
    regionId = (await prisma.region.upsert({ where: { slug: "qa-regija" }, update: {}, create: { name: "QA regija", slug: "qa-regija" } })).id;
    countyId = (await prisma.county.upsert({ where: { slug: "qa-zupanija" }, update: {}, create: { name: "QA županija", slug: "qa-zupanija", regionId } })).id;
    cityId = (await prisma.city.upsert({ where: { slug: "qa-grad" }, update: {}, create: { name: "QA grad", slug: "qa-grad", countyId, lat: 45, lng: 16 } })).id;
    categoryId = (await prisma.category.upsert({ where: { slug: "qa-koncert" }, update: {}, create: { name: "QA koncert", slug: "qa-koncert" } })).id;
    otherCategory = (await prisma.category.upsert({ where: { slug: "qa-festival" }, update: {}, create: { name: "QA festival", slug: "qa-festival" } })).id;
    const module = await Test.createTestingModule({
      imports: [JwtModule.register({ secret: "isolated-revision-fixture-secret" })],
      controllers: [NotificationsController, AdminDuplicateCheckController, OrganizerDuplicateCheckController, AdminController, OrganizerController, AdminEventRevisionsController, OrganizerEventRevisionsController, PublicFeedController],
      providers: [
        { provide: NotificationsService, useValue: notifications },
        { provide: DuplicatesService, useValue: new DuplicatesService(prisma as never) }, { provide: AdminService, useValue: admin }, { provide: OrganizerClaimService, useValue: {} },
        { provide: PrismaService, useValue: prisma }, { provide: OrganizerService, useValue: organizer },
        { provide: EventRevisionsService, useValue: revisions }, { provide: PublicFeedService, useValue: feed }, { provide: UploadsService, useValue: {} },
        // AdminController gained a preview service after this opt-in suite was
        // last run; without it Nest refuses to build the module and every test
        // here fails before touching the database.
        { provide: EventPreviewService, useValue: { previewLink: jest.fn() } },
      ],
    }).compile();
    app = module.createNestApplication();
    app.setGlobalPrefix("api"); app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await app.listen(0, "127.0.0.1"); baseUrl = await app.getUrl(); jwt = module.get(JwtService);
  });
  beforeEach(async () => {
    jest.clearAllMocks();
    await prisma.adminNotificationRead.deleteMany();
    await prisma.adminNotification.deleteMany();
    email.sendAdminEventRevision.mockResolvedValue(undefined);
    email.sendEventRevisionDecision.mockResolvedValue(undefined);
    await prisma.eventDuplicateCandidate.deleteMany();
    await prisma.eventSource.deleteMany();
    await prisma.event.deleteMany();
    eventId = (await prisma.event.create({ data: {
      title: "Objavljeni koncert", slug: "qa-objavljeni-koncert", description: "Izvorni opis", status: "PUBLISHED", organizerId,
      cityId, countyId, regionId, cityName: "QA grad", categoryId, isAllDay: false, isFree: false, isFeatured: true, createdByUserId: userId,
      startsAt: new Date("2099-09-05T18:00:00Z"), endsAt: new Date("2099-09-05T20:00:00Z"),
      publishedAt: new Date("2026-10-01T12:00:00Z"), priceText: "10 EUR", ticketUrl: "https://tickets.example.test",
      sourceUrl: "https://source.example.test", imageUrl: "https://images.example.test/poster.jpg", address: "Izvorna adresa", lat: 45, lng: 16,
      categories: { create: { categoryId } },
    } })).id;
  });
  afterAll(async () => { await app?.close(); await prisma.$disconnect(); });

  const noticeList = async (user = adminId) => (await request("/api/admin/notifications", user)).json() as Promise<{ items: { key: string; kind: string; readAt: string | null; entityId: number; href: string; requiresAction: boolean }[]; total: number }>;
  const noticeCounts = async (user = adminId) => (await request("/api/admin/notifications/counts", user)).json();
  const pendingSubmission = () => prisma.event.create({ data: { title: "Nova prijava", description: "Opis", categoryId, slug: `qa-pending-${Date.now()}`, startsAt: new Date("2099-10-10T12:00:00Z"), organizerId, createdByUserId: userId, sourceType: "ORGANIZER_FORM", status: "PENDING_REVIEW" } });
  const discovery = (candidates: object[]) => prisma.eventSource.create({ data: { type: "SCRAPE_DISCOVERY", status: "PARSED", parsedJson: { candidates } } });

  describe("EVT-09/10 pricing", () => {
    it.each([true, false, null])("admin inline updates pricing %s without touching optional values", async isFree => {
      const response = await request(`/api/admin/events/${eventId}`, adminId, "PUT", { isFree })
      expect(response.status).toBe(200)
      expect(await snapshot()).toMatchObject({ isFree, priceText: "10 EUR", ticketUrl: "https://tickets.example.test", status: "PUBLISHED" })
      const publicEvent = await feed.event("qa-objavljeni-koncert")
      expect(publicEvent).toMatchObject({ isFree })
    })
    it("preserves UNKNOWN during unrelated admin and organizer edits, including approval", async () => {
      await prisma.event.update({ where: { id: eventId }, data: { isFree: null } })
      expect((await request(`/api/admin/events/${eventId}`, adminId, "PUT", { description: "Novi opis" })).status).toBe(200)
      expect((await snapshot()).isFree).toBeNull()
      const revision = await submit({ title: "Novi naslov" })
      expect(revision.proposed).toMatchObject({ isFree: null })
      await approve(revision)
      expect(await snapshot()).toMatchObject({ isFree: null, priceText: "10 EUR", ticketUrl: "https://tickets.example.test" })
    })
    it.each([true, false, null])("holds organizer pricing %s until revision approval", async isFree => {
      await prisma.event.update({ where: { id: eventId }, data: { isFree: isFree === false ? true : false } })
      const before = await snapshot()
      const response = await request(`/api/organizer/events/${eventId}`, userId, "PUT", { isFree })
      expect(response.status).toBe(200)
      expect((await snapshot()).isFree).toBe(before.isFree)
      const revision = await prisma.eventRevision.findFirstOrThrow({ where: { eventId, status: "PENDING" } })
      expect(revision.proposed).toMatchObject({ isFree })
      await approve(revision)
      expect(await snapshot()).toMatchObject({ isFree, priceText: "10 EUR", ticketUrl: "https://tickets.example.test" })
    })
    it.each([true, false, null])("persists explicitly selected manual creation pricing %s", async isFree => {
      for (const [path, actor] of [["/api/admin/events", adminId], ["/api/organizer/events", userId]] as const) {
        const response = await request(path, actor, "POST", { title: "Ručni unos", description: "Opis", categoryId, cityId, startsAt: "2099-10-12T18:00:00Z", isFree, ticketUrl: "https://tickets.example.test" })
        expect(response.status).toBe(201)
        expect(await response.json()).toMatchObject({ isFree, ticketUrl: "https://tickets.example.test" })
      }
    })
    it("imports an unknown parsed candidate without a manual default", async () => {
      const source = await prisma.eventSource.create({ data: { type: "SCRAPE_DISCOVERY", status: "PARSED", parsedJson: { candidates: [{ title: "Uvezeni koncert", description: "Opis", startsAt: "2099-10-12T18:00:00Z", city: "QA grad", category: "qa-koncert", isFree: null, priceText: "", _status: "pending" }] } } })
      const created = await admin.createEventFromSource(source.id, 0, undefined, false, adminId)
      expect(created.event.isFree).toBeNull()
    })
    it.each([true, false, null])("filters pricing %s independently", async isFree => {
      await prisma.event.update({ where: { id: eventId }, data: { isFree } })
      const value = isFree === null ? "null" : String(isFree)
      const query = encodeURIComponent(JSON.stringify([{ field: "isFree", op: "equals", value }]))
      const response = await request(`/api/admin/events?fieldFilters=${query}`, adminId)
      expect(response.status).toBe(200)
      const result = await response.json()
      expect(result.items.map((row: { id: number }) => row.id)).toContain(eventId)
      const other = encodeURIComponent(JSON.stringify([{ field: "isFree", op: "equals", value: isFree === true ? "false" : "true" }]))
      expect((await (await request(`/api/admin/events?fieldFilters=${other}`, adminId)).json()).items).toHaveLength(0)
    })
    it("rejects unauthorized inline writes and invalid pricing values", async () => {
      expect((await request(`/api/admin/events/${eventId}`, undefined, "PUT", { isFree: null })).status).toBe(401)
      expect((await request(`/api/admin/events/${eventId}`, userId, "PUT", { isFree: null })).status).toBe(401)
      expect((await request(`/api/admin/events/${eventId}`, adminId, "PUT", { isFree: "UNKNOWN" })).status).toBe(400)
      expect((await snapshot()).isFree).toBe(false)
    })
  })

  describe("per-admin notifications", () => {
    it("records new registration once and opening the list does not mark it read", async () => {
      const org = await prisma.organizer.create({ data: { name: "Nova registracija", slug: "qa-new-registration" } });
      const user = await prisma.user.create({ data: { email: "new-registration@example.test", name: "Nova", role: "ORGANIZER", passwordHash: "unused", organizerId: org.id } });
      try {
        await request("/api/admin/organizers", adminId);
        expect((await noticeList()).items).toEqual([expect.objectContaining({ kind: "organizer", readAt: null, href: `/admin/organizers?organizerId=${org.id}`, requiresAction: false })]);
        const detail = await request(`/api/admin/organizers/${org.id}`, adminId); expect(detail.status).toBe(200);
        expect((await noticeCounts()).unread).toBe(0); expect((await noticeCounts(secondAdminId)).unread).toBe(1);
        expect(await prisma.organizer.findUnique({ where: { id: org.id } })).toMatchObject({ adminViewedAt: null, status: "UNCLAIMED" });
        await prisma.user.update({ where: { id: user.id }, data: { name: "Promjena profila" } });
        expect(await prisma.adminNotification.count({ where: { kind: "organizer", entityId: org.id } })).toBe(1);
      } finally { await prisma.user.delete({ where: { id: user.id } }); await prisma.organizer.delete({ where: { id: org.id } }); }
    });
    it("keeps reads independent for Vanesa and Andrijana across sessions and requests", async () => {
      await pendingSubmission(); const [item] = (await noticeList()).items;
      const response = await request("/api/admin/notifications/read", adminId, "POST", { key: item.key, userId: secondAdminId }); expect(response.status).toBe(201);
      expect((await noticeList()).items[0].readAt).not.toBeNull();
      expect((await noticeList(secondAdminId)).items[0].readAt).toBeNull();
      expect((await noticeCounts()).unread).toBe(0); expect((await noticeCounts()).pending).toBe(1);
      expect((await noticeCounts(secondAdminId)).unread).toBe(1);
    });
    it("viewing one event reads only that event without publishing it", async () => {
      const event = await pendingSubmission(); await discovery([{ title: "Za pregled" }]);
      expect((await request(`/api/admin/events/${event.id}`, adminId)).status).toBe(200);
      expect((await noticeCounts()).unread).toBe(1); expect((await noticeCounts()).pending).toBe(2);
      expect((await prisma.event.findUniqueOrThrow({ where: { id: event.id } })).status).toBe("PENDING_REVIEW");
      expect((await noticeCounts(secondAdminId)).unread).toBe(2);
    });
    it("mark-all affects only the authenticated admin and arrivals after it remain unread", async () => {
      await pendingSubmission(); await discovery([{ title: "Novi kandidat" }]);
      expect((await request("/api/admin/notifications/read-all", adminId, "POST", { userId: secondAdminId })).status).toBe(201);
      expect((await noticeCounts()).unread).toBe(0); expect((await noticeCounts()).pending).toBe(2);
      expect((await noticeCounts(secondAdminId)).unread).toBe(2);
      await discovery([{ title: "Kasniji kandidat" }]); expect((await noticeCounts()).unread).toBe(1);
    });
    it("handles repeated and concurrent individual/bulk reads idempotently", async () => {
      await pendingSubmission(); await discovery([{ title: "Novi kandidat" }]); const [item] = (await noticeList()).items;
      const results = await Promise.all(Array.from({ length: 12 }, (_, i) => request(`/api/admin/notifications/${i % 2 ? "read-all" : "read"}`, adminId, "POST", { key: item.key })));
      expect(results.every(response => response.status === 201)).toBe(true);
      expect(await prisma.adminNotificationRead.count({ where: { userId: adminId } })).toBe(2);
      const firstRead = (await noticeList()).items[0].readAt;
      await request("/api/admin/notifications/read", adminId, "POST", { key: item.key });
      expect((await noticeList()).items[0].readAt).toEqual(firstRead);
      expect((await noticeCounts(secondAdminId)).unread).toBe(2);
    });
    it("suppresses imported/ignored monitored candidates and legacy imported metadata", async () => {
      await discovery([{ _existingEventId: eventId }, { _status: "created" }, { _status: "ignored" }]);
      await discovery([]);
      await prisma.eventSource.create({ data: { type: "SCRAPE_DISCOVERY", status: "NEEDS_REVIEW", parsedJson: { title: "Legacy", _existingEventId: eventId } } });
      expect((await noticeCounts()).unread).toBe(0);
      const mixed = await discovery([{ _existingEventId: eventId }, { title: "Treba pregled" }]);
      expect((await noticeCounts()).categories.discovery).toMatchObject({ unread: 1, pending: 1 });
      await prisma.eventSource.update({ where: { id: mixed.id }, data: { parsedJson: { candidates: [{ _status: "created" }, { _status: "ignored" }] } } });
      expect((await noticeCounts()).unread).toBe(0);
    });
    it("keeps empty organizer submissions reviewable while empty monitored batches stay quiet", async () => {
      const source = await prisma.eventSource.create({ data: { organizerId, type: "MANUAL", status: "NEEDS_REVIEW", rawText: "Sadržaj za ručni pregled", parsedJson: { candidates: [] } } });
      await discovery([]);
      expect((await noticeCounts()).categories.source).toMatchObject({ unread: 1, pending: 1 });
      expect((await noticeCounts()).categories.discovery).toMatchObject({ unread: 0, pending: 0 });
      await prisma.eventSource.update({ where: { id: source.id }, data: { status: "REJECTED" } });
      expect((await noticeList()).total).toBe(0);
    });
    it("reads a source individually and stops counting completed sources", async () => {
      const source = await prisma.eventSource.create({ data: { organizerId, type: "URL", status: "NEW", sourceUrl: "https://example.test" } });
      await discovery([{ title: "Drugi" }]);
      expect((await noticeCounts()).categories.source.unread).toBe(1);
      expect((await request(`/api/admin/event-sources/${source.id}`, adminId)).status).toBe(200);
      expect((await noticeCounts()).unread).toBe(1); expect((await noticeCounts(secondAdminId)).unread).toBe(2);
      expect((await prisma.eventSource.findUniqueOrThrow({ where: { id: source.id } })).adminViewedAt).toBeNull();
      await prisma.eventSource.update({ where: { id: source.id }, data: { status: "LINKED", eventId } });
      expect((await noticeCounts(secondAdminId)).pending).toBe(1);
    });
    it("distinguishes trusted auto-publications and avoids notices from admin and routine updates", async () => {
      const published = await prisma.event.create({ data: { title: "Pouzdani događaj", description: "Opis", categoryId, slug: "qa-trusted-notice", startsAt: new Date(), status: "PUBLISHED", organizerId, createdByUserId: userId, sourceType: "ORGANIZER_FORM", publishedAt: new Date() } });
      expect((await noticeList()).items).toEqual([expect.objectContaining({ kind: "autoPublished", requiresAction: false, href: `/admin/events/${published.id}` })]);
      expect((await noticeCounts()).pending).toBe(0);
      await prisma.event.update({ where: { id: published.id }, data: { title: "Ažuriran naslov" } });
      await prisma.eventSource.create({ data: { type: "MANUAL", adminViewedAt: new Date() } });
      await prisma.event.create({ data: { title: "Admin kopija", slug: "qa-admin-copy", description: "QA", categoryId, startsAt: new Date(), status: "PUBLISHED", organizerId, createdByUserId: adminId, sourceType: "ORGANIZER_FORM" } });
      expect((await noticeList()).total).toBe(1);
      expect((await noticeList()).items[0]).toMatchObject({ title: "Ažuriran naslov" });
    });
    it("reuses pending revision notifications with separate versioned read state", async () => {
      const revision = await submit();
      expect((await noticeList()).items).toEqual([expect.objectContaining({ kind: "revision", key: `revision:${revision.id}:1` })]);
      expect((await request(`/api/admin/event-revisions/${revision.id}`, adminId)).status).toBe(200);
      expect((await noticeCounts()).unread).toBe(0); expect((await noticeCounts()).revisions).toBe(1);
      expect((await noticeCounts(secondAdminId)).unread).toBe(1);
      await organizer.updateEvent(organizerId, eventId, { title: "Zamijenjen prijedlog" }, userId);
      expect((await noticeCounts()).unread).toBe(1); expect((await noticeList()).total).toBe(1);
      expect((await request("/api/admin/notifications/read", adminId, "POST", { key: `revision:${revision.id}:1` })).status).toBe(404);
      const current = await prisma.eventRevision.findUniqueOrThrow({ where: { id: revision.id } }); await approve(current);
      expect((await noticeCounts()).unread).toBe(0); expect((await noticeCounts()).revisions).toBe(0);
    });
    it("removes reviewed event submissions from counts even for admins who did not read them", async () => {
      const event = await pendingSubmission(); expect((await noticeCounts()).pending).toBe(1);
      await prisma.event.update({ where: { id: event.id }, data: { status: "REJECTED" } });
      expect((await noticeList()).total).toBe(0); expect((await noticeCounts(secondAdminId)).unread).toBe(0);
    });
    it("guards every route and rejects invalid keys/page parameters without state writes", async () => {
      await pendingSubmission();
      for (const [path, method] of [["", "GET"], ["/counts", "GET"], ["/read", "POST"], ["/read-all", "POST"]]) {
        expect((await request(`/api/admin/notifications${path}`, undefined, method)).status).toBe(401);
        expect((await request(`/api/admin/notifications${path}`, userId, method)).status).toBe(401);
      }
      for (const key of ["x' OR 1=1", "notice:0", "revision:1", "notice:1;DELETE"]) expect((await request("/api/admin/notifications/read", adminId, "POST", { key })).status).toBe(400);
      expect((await request("/api/admin/notifications/read", adminId, "POST", { key: "notice:999999999" })).status).toBe(404);
      expect((await request("/api/admin/notifications?page=-1", adminId)).status).toBe(400);
      expect(await prisma.adminNotificationRead.count()).toBe(0);
    });
    it("paginates notifications with complete counts and no shared list-open writes", async () => {
      for (let i = 0; i < 35; i++) await discovery([{ title: `Kandidat ${i}` }]);
      const first = await noticeList(); const second = await (await request("/api/admin/notifications?page=2", adminId)).json();
      expect(first.items).toHaveLength(30); expect(second.items).toHaveLength(5); expect(first.total).toBe(35);
      expect(new Set([...first.items, ...second.items].map(item => item.key)).size).toBe(35);
      expect((await noticeCounts()).unread).toBe(35); expect(await prisma.adminNotificationRead.count()).toBe(0);
    });
  });

  const duplicateInput = () => ({ title: "Objavljeni koncert", startsAt: "2099-09-05T20:00:00+02:00", cityId });
  it("checks duplicates through authenticated HTTP without mutating events, sources, taxonomy, cache or review queue", async () => {
    const before = await snapshot(), count = await prisma.event.count();
    const found = await request("/api/admin/duplicates/check", adminId, "POST", duplicateInput());
    expect(found.status).toBe(201); expect((await found.json()).matches[0]).toMatchObject({ id: eventId, title: before.title, href: `/admin/events/${eventId}` });
    expect(await snapshot()).toEqual(before); expect(await prisma.event.count()).toBe(count);
    expect(await prisma.eventDuplicateCandidate.count()).toBe(0); expect(await prisma.eventSource.count()).toBe(0);
    expect(cache.revalidate).not.toHaveBeenCalled(); expect(duplicates.detectForEvent).not.toHaveBeenCalled();
    // Advisory: the user may knowingly submit the same content anyway.
    expect((await request("/api/organizer/events", userId, "POST", { ...duplicateInput(), categoryId, description: "Svjestan nastavak" })).status).toBe(201);
    expect(await prisma.event.count()).toBe(count + 1);
  });

  it("protects foreign draft details even when an organizer spoofs owner/role fields", async () => {
    await prisma.event.update({ where: { id: eventId }, data: { status: "DRAFT", organizerId: otherId, publishedAt: null } });
    const response = await request("/api/organizer/duplicates/check", userId, "POST", { ...duplicateInput(), organizerId: otherId, role: "ADMIN" });
    expect(response.status).toBe(201); expect(await response.json()).toEqual({ matches: [], hiddenMatch: true });
    const adminResult = await (await request("/api/admin/duplicates/check", adminId, "POST", duplicateInput())).json();
    expect(adminResult.matches[0].id).toBe(eventId);
    await prisma.event.update({ where: { id: eventId }, data: { organizerId } });
    const own = await (await request("/api/organizer/duplicates/check", userId, "POST", duplicateInput())).json();
    expect(own.matches[0].href).toBe(`/organizer/events/${eventId}`);
    await prisma.event.update({ where: { id: eventId }, data: { organizerId: otherId, status: "PUBLISHED" } });
    const pub = await (await request("/api/organizer/duplicates/check", userId, "POST", duplicateInput())).json();
    expect(pub.matches[0].href).toBe("/eventi/qa-objavljeni-koncert"); expect(pub.hiddenMatch).toBe(false);
  });

  it("guards both duplicate-check endpoints and rejects malformed/oversized input", async () => {
    for (const endpoint of ["/api/admin/duplicates/check", "/api/organizer/duplicates/check"]) {
      expect((await request(endpoint, undefined, "POST", duplicateInput())).status).toBe(401);
      expect((await request(endpoint, endpoint.includes("/admin/") ? userId : adminId, "POST", duplicateInput())).status).toBe(401);
    }
    expect((await request("/api/admin/duplicates/check", adminId, "POST", { ...duplicateInput(), title: "a".repeat(501) })).status).toBe(400);
    expect((await request("/api/admin/duplicates/check", adminId, "POST", { ...duplicateInput(), occurrences: Array(53).fill({ startsAt: "2099-09-05T18:00:00Z" }) })).status).toBe(400);
    await prisma.user.update({ where: { id: userId }, data: { organizerId: null } });
    expect((await request("/api/organizer/duplicates/check", userId, "POST", duplicateInput())).status).toBe(403);
    await prisma.user.update({ where: { id: userId }, data: { organizerId } });
  });

  const sourceFixture = async (count = 1, legacy = false) => {
    const candidate = { title: "QA uvoz Đurđevačka večer", description: "QA opis", startsAt: "2099-07-10T18:00:00Z", endsAt: "", city: "QA grad", category: "qa-koncert", venueName: "", address: "", organizerName: "", sourceUrl: "", imageUrl: "", warnings: ["Ručno pregledano"], missingFields: [], confidence: 0.9, _status: "pending" };
    return prisma.eventSource.create({ data: { type: "MANUAL", organizerId, rawText: "QA fixture", parsedJson: legacy ? candidate : { sourceUrl: "", sourceType: "batch", sourceImageUrl: "https://images.example.test/source.jpg", customMetadata: "sačuvano", candidates: Array.from({ length: count }, (_, i) => ({ ...candidate, title: `${candidate.title} ${i}` })) } } });
  };

  it.each([false, true])("serializes repeated/concurrent imports of one %s candidate atomically", async legacy => {
    const source = await sourceFixture(1, legacy), before = await prisma.event.count();
    const decisions = await Promise.all([request(`/api/admin/event-sources/${source.id}/create-event`, adminId, "POST", {}), request(`/api/admin/event-sources/${source.id}/create-event`, adminId, "POST", {})]);
    expect(decisions.map(r => r.status).sort()).toEqual([201, 409]);
    expect(await prisma.event.count()).toBe(before + 1);
    const stored = await prisma.eventSource.findUniqueOrThrow({ where: { id: source.id } });
    expect(stored.status).toBe("LINKED");
    const parsed = stored.parsedJson as { candidates?: Array<{ _status: string; _eventId: number }> };
    const imported = await prisma.event.findUniqueOrThrow({ where: { id: legacy ? stored.eventId! : parsed.candidates![0]._eventId } });
    expect(imported.createdByUserId).toBe(adminId);
    expect((await request(`/api/admin/event-sources/${source.id}/create-event`, adminId, "POST", {})).status).toBe(409);
    expect(duplicates.detectForEvent).toHaveBeenCalledTimes(1);
  });

  it("preserves all candidate decisions/source metadata during concurrent imports of different candidates", async () => {
    const source = await sourceFixture(2);
    const results = await Promise.all([0, 1].map(candidateIndex => request(`/api/admin/event-sources/${source.id}/create-event`, adminId, "POST", { candidateIndex })));
    expect(results.map(r => r.status)).toEqual([201, 201]);
    const stored = await prisma.eventSource.findUniqueOrThrow({ where: { id: source.id } });
    expect(stored.parsedJson).toMatchObject({ customMetadata: "sačuvano", sourceImageUrl: "https://images.example.test/source.jpg", candidates: [expect.objectContaining({ _status: "created", warnings: ["Ručno pregledano"] }), expect.objectContaining({ _status: "created" })] });
    expect(stored.status).toBe("LINKED");
    expect((await request(`/api/admin/event-sources/${source.id}/ignore-candidate`, adminId, "POST", { candidateIndex: 0 })).status).toBe(409);
  });

  it("rolls back event and candidate changes together if import fails", async () => {
    const source = await sourceFixture(), before = await prisma.event.count();
    await expect(admin.createEventFromSource(source.id, 0, { categoryIds: [categoryId, 2147483000] }, false, adminId)).rejects.toThrow();
    expect(await prisma.event.count()).toBe(before);
    expect((await prisma.eventSource.findUniqueOrThrow({ where: { id: source.id } })).parsedJson).toEqual(source.parsedJson);
    expect(cache.revalidate).not.toHaveBeenCalled(); expect(duplicates.detectForEvent).not.toHaveBeenCalled();
  });

  it("tells AI tracing that a re-parse reads stored text, so it is never captured, whoever submitted it", async () => {
    const fromOrganizer = await sourceFixture();
    const fromEditor = await prisma.eventSource.update({ where: { id: (await sourceFixture()).id }, data: { organizerId: null } });
    parser.parseBatchWithLlm.mockResolvedValue(fromOrganizer.parsedJson);
    await admin.reparseSource(fromOrganizer.id);
    expect(parser.parseBatchWithLlm.mock.calls.at(-1)?.[0].telemetry).toMatchObject({ operation: "admin.source_reparse", contentOrigin: "stored_source" });
    await admin.reparseSource(fromEditor.id);
    expect(parser.parseBatchWithLlm.mock.calls.at(-1)?.[0].telemetry).toMatchObject({ operation: "admin.source_reparse", contentOrigin: "stored_source" });
  });

  it("reparse retains processed candidate status/index and legacy organizer responses hide stored private hints", async () => {
    const source = await sourceFixture(2);
    await admin.createEventFromSource(source.id, 0, undefined, false, adminId);
    await admin.ignoreCandidate(source.id, 1);
    const before = await prisma.eventSource.findUniqueOrThrow({ where: { id: source.id } });
    parser.parseBatchWithLlm.mockResolvedValue(before.parsedJson);
    const after = await admin.reparseSource(source.id);
    // Legacy single-image evidence is kept and also normalized into the EVT-07 list.
    expect(after.parsedJson).toEqual({ ...(before.parsedJson as object), sourceImageUrls: ["https://images.example.test/source.jpg"] }); expect(after.status).toBe("LINKED");
    const parsed = before.parsedJson as { candidates: Record<string, unknown>[] };
    await prisma.eventSource.update({ where: { id: source.id }, data: { parsedJson: { ...parsed, candidates: parsed.candidates.map(c => ({ ...c, _existingEventId: 123456 })) } } });
    const listed = await organizer.listSources(organizerId);
    expect(JSON.stringify(listed)).not.toContain("123456");
    expect((await prisma.eventSource.findUniqueOrThrow({ where: { id: source.id } })).parsedJson).toMatchObject({ candidates: [expect.objectContaining({ _existingEventId: 123456 }), expect.anything()] });
  });

  it("records authenticated creators on organizer and admin HTTP creation, ignoring body attribution", async () => {
    const dto = { title: "QA novi unos", description: "QA opis", cityId, categoryId, startsAt: "2099-07-10T20:00:00+02:00", createdByUserId: adminId };
    const orgResponse = await request("/api/organizer/events", userId, "POST", { ...dto, organizerId: otherId });
    expect(orgResponse.status).toBe(201);
    const orgEvent = await orgResponse.json();
    expect(orgEvent).toMatchObject({ createdByUserId: userId, organizerId, status: "PENDING_REVIEW" });
    const adminResponse = await request("/api/admin/events", adminId, "POST", { ...dto, createdByUserId: userId, organizerId: otherId });
    expect(adminResponse.status).toBe(201);
    const adminEvent = await adminResponse.json();
    expect(adminEvent).toMatchObject({ createdByUserId: adminId, organizerId: otherId });
    await request(`/api/admin/events/${orgEvent.id}`, adminId, "PUT", { title: "Admin izmjena", createdByUserId: adminId });
    await request(`/api/admin/events/${orgEvent.id}/approve`, adminId, "POST");
    expect(await prisma.event.findUniqueOrThrow({ where: { id: orgEvent.id } })).toMatchObject({ createdByUserId: userId, status: "PUBLISHED" });
    await request(`/api/organizer/events/${adminEvent.id}`, userId, "PUT", { title: "Krađa", createdByUserId: userId });
    expect(await prisma.event.findUniqueOrThrow({ where: { id: adminEvent.id } })).toMatchObject({ createdByUserId: adminId, title: dto.title });
  });

  it("attributes newly duplicated and weekly-created events to the acting admin", async () => {
    const duplicate = await request(`/api/admin/events/${eventId}/duplicate`, adminId, "POST");
    expect(duplicate.status).toBe(201);
    expect(await duplicate.json()).toMatchObject({ createdByUserId: adminId, status: "DRAFT" });
    const series = await admin.createEvent({ title: "QA tjedni unos", cityId, categoryId, startsAt: "2099-07-10T18:00:00Z", repeatWeeklyUntil: "2099-07-24T18:00:00Z" }, adminId);
    expect(await prisma.event.findMany({ where: { title: series.title }, select: { createdByUserId: true } })).toEqual(Array(3).fill({ createdByUserId: adminId }));
    expect((await snapshot()).createdByUserId).toBe(userId);
    const split = await admin.splitIntoWeeklySeries(eventId, { firstDate: "2099-07-10", repeatWeeklyUntil: "2099-07-24", startTime: "20:00" }, adminId);
    expect((await snapshot()).createdByUserId).toBe(userId);
    expect(await prisma.event.findMany({ where: { id: { in: split._seriesEventIds.slice(1) } }, select: { createdByUserId: true } })).toEqual(Array(2).fill({ createdByUserId: adminId }));
  });

  it("counts organizer association separately from creator and preserves filtering/pagination", async () => {
    const created = await admin.createEvent({ title: "Admin za organizatora", cityId, categoryId, organizerId }, adminId);
    await prisma.event.update({ where: { id: created.id }, data: { createdAt: new Date("2026-07-10T22:00:00Z") } });
    await prisma.event.update({ where: { id: eventId }, data: { createdAt: new Date("2026-07-10T21:59:59.999Z") } });
    const orgs = await (await request("/api/admin/organizers", adminId)).json();
    expect(orgs.find((org: { id: number }) => org.id === organizerId)).toMatchObject({ eventCount: 2, hasUser: true });
    expect(orgs.find((org: { id: number }) => org.id === otherId)).toMatchObject({ eventCount: 0 });
    const list = await (await request(`/api/admin/events?organizerId=${organizerId}&pageSize=1&sortBy=createdAt&sortDir=asc`, adminId)).json();
    expect(list).toMatchObject({ total: 2, pageCount: 1, pageSize: 10 });
    expect(list.items[0]).toMatchObject({ id: eventId, createdBy: { id: userId } });
    const filtered = await (await request(`/api/admin/events?organizerId=${organizerId}&createdByUserId=${adminId}&createdFrom=2026-07-11&createdTo=2026-07-11`, adminId)).json();
    expect(filtered.total).toBe(1); expect(filtered.items[0].id).toBe(created.id);
    expect((await admin.allEvents({ organizerId: String(otherId), createdByUserId: String(adminId) })).total).toBe(0);
    expect((await admin.allEvents({ createdByUserId: String(adminId), createdTo: "2026-07-10" })).total).toBe(0);
  });

  it("reports selected-period counts for named admins, organizer accounts and unknown historical authors without backfill", async () => {
    const andrijana = await prisma.user.create({ data: { email: "andrijana@example.test", name: "Andrijana", role: "ADMIN", passwordHash: "unused" } });
    const base = { description: "QA", categoryId, organizerId, startsAt: new Date("2099-07-10T18:00:00Z"), createdAt: new Date("2026-01-10T23:00:00Z") };
    await prisma.event.createMany({ data: [
      { ...base, title: "Vanesa unos", slug: "qa-vanesa", createdByUserId: adminId },
      { ...base, title: "Andrijana unos", slug: "qa-andrijana", createdByUserId: andrijana.id },
      { ...base, title: "Nepoznati unos", slug: "qa-nepoznato", createdByUserId: null },
    ] });
    await prisma.event.update({ where: { id: eventId }, data: { createdAt: new Date("2026-01-11T22:59:59.999Z") } });
    const query = `organizerId=${organizerId}&createdFrom=2026-01-11&createdTo=2026-01-11`;
    const report = await (await request(`/api/admin/events/creator-report?${query}&createdByUserId=${adminId}`, adminId)).json();
    expect(report).toMatchObject({ total: 4, adminCount: 2, organizerCount: 1, unknownCount: 1, organizer: { id: organizerId } });
    expect(report.creators).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "Vanesa", count: 1 }), expect.objectContaining({ name: "Andrijana", count: 1 }), expect.objectContaining({ id: userId, count: 1 }),
    ]));
    expect(JSON.stringify(report)).not.toContain("passwordHash");
    const unknown = await admin.allEvents({ createdByUserId: "unknown", createdFrom: "2026-01-11", createdTo: "2026-01-11" });
    expect(unknown.total).toBe(1); expect(unknown.items[0]).toMatchObject({ createdByUserId: null, createdBy: null });
    expect((await admin.eventCreatorReport({ createdFrom: "2025-01-01", createdTo: "2025-01-01" })).creators).toEqual(expect.arrayContaining([expect.objectContaining({ name: "Vanesa", count: 0 })]));
    expect((await prisma.event.findUniqueOrThrow({ where: { slug: "qa-nepoznato" } })).createdByUserId).toBeNull();
  });

  it("applies existing creator column filters and null checks", async () => {
    await prisma.event.update({ where: { id: eventId }, data: { createdByUserId: adminId } });
    expect((await admin.allEvents({ fieldFilters: JSON.stringify([{ field: "createdBy", op: "contains", value: "vAnEsA" }]) })).total).toBe(1);
    expect((await admin.allEvents({ fieldFilters: JSON.stringify([{ field: "createdBy", op: "empty" }]) })).total).toBe(0);
    await prisma.event.update({ where: { id: eventId }, data: { createdByUserId: null } });
    expect((await admin.allEvents({ fieldFilters: JSON.stringify([{ field: "createdBy", op: "empty" }]) })).total).toBe(1);
  });

  it.each(["2026-03-29", "2026-10-25"])("uses complete Zagreb creation dates across DST on %s", async date => {
    const start = date === "2026-03-29" ? "2026-03-28T23:00:00Z" : "2026-10-24T22:00:00Z";
    const end = date === "2026-03-29" ? "2026-03-29T21:59:59.999Z" : "2026-10-25T22:59:59.999Z";
    for (const createdAt of [start, end]) {
      await prisma.event.update({ where: { id: eventId }, data: { createdAt: new Date(createdAt) } });
      expect((await admin.allEvents({ createdFrom: date, createdTo: date })).total).toBe(1);
    }
    await prisma.event.update({ where: { id: eventId }, data: { createdAt: new Date(new Date(end).getTime() + 1) } });
    expect((await admin.allEvents({ createdFrom: date, createdTo: date })).total).toBe(0);
  });

  it.each(["organizerId=-1", "createdByUserId=abc", "createdFrom=2026-02-30", "createdFrom=2026-10-09&createdTo=2026-10-08"])("rejects invalid filters %s", async query => {
    expect((await request(`/api/admin/events?${query}`, adminId)).status).toBe(400);
    expect((await request(`/api/admin/events/creator-report?${query}`, adminId)).status).toBe(400);
  });

  it.each(["/api/admin/events/creator-report", "/api/admin/events", "/api/admin/organizers"])("keeps %s admin-only", async path => {
    expect((await request(path)).status).toBe(401);
    expect((await request(path, userId)).status).toBe(401);
  });

  it("exercises authenticated organizer-to-admin HTTP approval with the real database and validation pipe", async () => {
    const before = await (await request("/api/public/events/qa-objavljeni-koncert")).json();
    // Status and publication time are not part of the public contract; they are read from the row.
    const stored = await prisma.event.findUniqueOrThrow({ where: { id: eventId }, select: { status: true, publishedAt: true } });
    const response = await request(`/api/organizer/events/${eventId}`, userId, "PUT", { title: "HTTP prijedlog", slug: "hijack", status: "DRAFT", endsAt: null });
    expect(response.status).toBe(200);
    const saved = await response.json();
    expect(saved).toMatchObject({ id: eventId, status: "PUBLISHED", pendingRevision: true });
    expect(await (await request("/api/public/events/qa-objavljeni-koncert")).json()).toEqual(before);
    expect((await request(`/api/admin/event-revisions/${saved.revision.id}`, userId)).status).toBe(401);
    expect((await request(`/api/admin/event-revisions/${saved.revision.id}`)).status).toBe(401);
    const otherUser = await prisma.user.create({ data: { email: "other@example.test", name: "Drugi", passwordHash: "unused", role: "ORGANIZER", organizerId: otherId } });
    expect((await request(`/api/organizer/event-revisions/${saved.revision.id}`, otherUser.id)).status).toBe(404);
    const detail = await (await request(`/api/admin/event-revisions/${saved.revision.id}`, adminId)).json();
    expect(detail.changes.map((row: { field: string }) => row.field)).toEqual(expect.arrayContaining(["title", "endsAt"]));
    expect((await request(`/api/admin/event-revisions/${saved.revision.id}/approve`, adminId, "POST", {})).status).toBe(400);
    const decision = await request(`/api/admin/event-revisions/${saved.revision.id}/approve`, adminId, "POST", { version: detail.version });
    expect(decision.status).toBe(201);
    const after = await (await request("/api/public/events/qa-objavljeni-koncert")).json();
    expect(after).toMatchObject({ id: eventId, slug: before.slug, title: "HTTP prijedlog", endsAt: null });
    // The public response carries no internal or personal field (it once did).
    for (const field of ["status", "publishedAt", "createdByUserId", "publishedByUserId", "sourceType", "organizerId"]) expect(after).not.toHaveProperty(field);
    if (after.organizer) for (const field of ["email", "phone", "contactEmail", "contactPhone", "userId"]) expect(after.organizer).not.toHaveProperty(field);
    expect(await prisma.event.findUniqueOrThrow({ where: { id: eventId }, select: { status: true, publishedAt: true } })).toEqual({ status: "PUBLISHED", publishedAt: stored.publishedAt });
    expect((await request(`/api/admin/event-revisions/${saved.revision.id}/approve`, adminId, "POST", { version: detail.version })).status).toBe(409);
  });

  it("keeps every published field and public feed unchanged throughout submission/rejection", async () => {
    const weekend = currentWeekendRange(new Date());
    await prisma.event.update({ where: { id: eventId }, data: { startsAt: weekend.start, endsAt: new Date(weekend.end.getTime() + 3600000) } });
    const original = await snapshot();
    const detail = await feed.event(original.slug), listing = await feed.events({}), map = await feed.mapEvents();
    const calendarQuery = { dateFrom: weekend.start.toISOString().slice(0, 10), dateTo: weekend.end.toISOString().slice(0, 10) };
    const calendar = await feed.events(calendarQuery), weekendEvents = await feed.events({ weekend: "true" });
    expect(weekendEvents).toHaveLength(1); expect(calendar).toHaveLength(1);
    const revision = await submit({ title: "Privatni prijedlog", venueName: "Nova dvorana", categoryIds: [otherCategory], cityName: "Novi grad za pregled" });
    expect(await snapshot()).toEqual(original);
    expect(await feed.event(original.slug)).toEqual(detail);
    expect(await feed.events({})).toEqual(listing);
    expect(await feed.mapEvents()).toEqual(map);
    expect(await feed.events(calendarQuery)).toEqual(calendar);
    expect(await feed.events({ weekend: "true" })).toEqual(weekendEvents);
    expect(await prisma.city.findFirst({ where: { name: "Novi grad za pregled" } })).toBeNull();
    expect(await prisma.venue.findFirst({ where: { name: "Nova dvorana" } })).toBeNull();
    expect(cache.revalidate).not.toHaveBeenCalled();
    await reject(revision);
    expect(await snapshot()).toEqual(original);
    expect(cache.revalidate).not.toHaveBeenCalled();
    expect(email.sendEventRevisionDecision).toHaveBeenCalledWith("submitter@example.test", expect.objectContaining({ approved: false, reason: "Provjerite raspored." }), eventId);
  });

  it("replaces one pending proposal, preserves partial edits and invalidates stale review versions", async () => {
    const first = await submit();
    const next = await submit({ description: "Novi opis" });
    expect(next.id).toBe(first.id); expect(next.version).toBe(2);
    expect(next.proposed).toMatchObject({ title: "Predloženi koncert", description: "Novi opis" });
    expect(await prisma.eventRevision.count({ where: { eventId, status: "PENDING" } })).toBe(1);
    await expect(approve(first)).rejects.toBeInstanceOf(ConflictException);
    await expect(reject(first)).rejects.toBeInstanceOf(ConflictException);
    expect((await snapshot()).title).toBe("Objavljeni koncert");
    await submit({ description: "Novi opis" });
    expect(email.sendAdminEventRevision).toHaveBeenCalledTimes(2); // identical retry sends nothing
  });

  it("a corrected address in a resubmitted proposal does not keep the point chosen for the earlier one", async () => {
    await submit({ address: "Nova 1", lat: 45.01, lng: 16.01 });
    const second = await submit({ address: "Nova 2" });
    expect((await prisma.eventRevision.findUniqueOrThrow({ where: { id: second.id } })).proposed).toMatchObject({ address: "Nova 2", lat: 45, lng: 16 });
    const third = await submit({ title: "Samo naslov" });
    expect((await prisma.eventRevision.findUniqueOrThrow({ where: { id: third.id } })).proposed).toMatchObject({ address: "Nova 2", title: "Samo naslov" });
  });

  it("atomically approves content, nullable fields, categories and location while preserving public identity", async () => {
    const before = await snapshot();
    const revision = await submit({ title: "Odobreni naslov", description: "Novi opis", endsAt: null, isFree: null, priceText: null,
      ticketUrl: null, sourceUrl: null, imageUrl: null, categoryIds: [otherCategory], venueName: "QA dvorana", address: "Nova adresa", lat: null, lng: null });
    const comparison = await revisions.detail(revision.id);
    expect(comparison.changes.map(row => row.field)).toEqual(expect.arrayContaining(["title", "description", "endsAt", "isFree", "priceText", "ticketUrl", "sourceUrl", "imageUrl", "categoryIds", "venueName", "address", "lat", "lng"]));
    expect(comparison.changes.find(row => row.field === "endsAt")).toEqual({ field: "endsAt", original: before.endsAt!.toISOString(), proposed: null });
    const decision = await approve(revision);
    expect(decision).toMatchObject({ status: "APPROVED", reviewedByUserId: adminId });
    expect(decision.reviewedAt).toBeInstanceOf(Date);
    const after = await snapshot();
    expect(after).toMatchObject({ id: eventId, title: "Odobreni naslov", slug: before.slug, status: before.status, organizerId, isFeatured: true,
      publishedAt: before.publishedAt, createdByUserId: userId, endsAt: null, isFree: null, priceText: null, ticketUrl: null, sourceUrl: null, imageUrl: null, lat: null, lng: null });
    expect(after.categories.map(row => row.categoryId)).toEqual([otherCategory]);
    expect(after.venue?.name).toBe("QA dvorana");
    expect(cache.revalidate.mock.calls).toEqual([["events"], ["taxonomy"]]);
    expect(duplicates.detectForEvent).toHaveBeenCalledTimes(1);
    expect(email.sendEventPublished).not.toHaveBeenCalled();
    expect(email.sendEventRevisionDecision).toHaveBeenCalledWith("submitter@example.test", expect.objectContaining({ approved: true }), eventId);
  });

  it.each([
    ["single-day", "2099-01-09T20:00:00+01:00", "2099-01-09T22:00:00+01:00", false, "2099-01-09T19:00:00.000Z", "2099-01-09T21:00:00.000Z"],
    ["overnight", "2099-07-10T22:00:00+02:00", "2099-07-11T02:00:00+02:00", false, "2099-07-10T20:00:00.000Z", "2099-07-11T00:00:00.000Z"],
    ["multi-day", "2099-07-10T10:00:00+02:00", "2099-07-13T20:00:00+02:00", false, "2099-07-10T08:00:00.000Z", "2099-07-13T18:00:00.000Z"],
    ["all-day", "2099-07-10T00:00:00+02:00", "2099-07-13T23:59:59+02:00", true, "2099-07-09T22:00:00.000Z", "2099-07-13T21:59:59.999Z"],
    ["DST", "2027-03-28T01:00:00+01:00", "2027-03-28T04:00:00+02:00", false, "2027-03-28T00:00:00.000Z", "2027-03-28T02:00:00.000Z"],
  ])("preserves %s schedule timestamps", async (_name, startsAt, endsAt, isAllDay, expectedStart, expectedEnd) => {
    const revision = await submit({ startsAt, endsAt, isAllDay });
    await approve(revision);
    const event = await snapshot();
    expect(event.startsAt.toISOString()).toBe(expectedStart);
    expect(event.endsAt?.toISOString()).toBe(expectedEnd);
    expect(event.occurrences).toHaveLength(0);
  });

  it("adds, edits, removes occurrences and clears individual ends only at approval", async () => {
    await prisma.eventOccurrence.createMany({ data: [
      { eventId, startsAt: new Date("2099-09-05T18:00:00Z"), endsAt: new Date("2099-09-05T20:00:00Z") },
      { eventId, startsAt: new Date("2099-09-12T18:00:00Z") },
    ] });
    const before = await snapshot(), kept = before.occurrences[0];
    const revision = await submit({ occurrences: [
      { id: kept.id, startsAt: kept.startsAt.toISOString(), endsAt: null, isAllDay: false },
      { startsAt: "2099-09-19T20:00:00+02:00", endsAt: "2099-09-20T02:00:00+02:00", isAllDay: false },
    ] });
    expect(await snapshot()).toEqual(before);
    expect((await revisions.detail(revision.id)).changes.map(row => row.field)).toContain("occurrences");
    await approve(revision);
    const after = await snapshot();
    expect(after.occurrences).toHaveLength(2);
    expect(after.occurrences[0]).toMatchObject({ id: kept.id, endsAt: null });
    expect(after.occurrences[1].endsAt?.toISOString()).toBe("2099-09-20T00:00:00.000Z");
    expect(after.endsAt?.toISOString()).toBe("2099-09-20T00:00:00.000Z");
    await expect(submit({ occurrences: [{ id: before.occurrences[1].id, startsAt: "2099-09-22T18:00:00Z" }] })).rejects.toBeInstanceOf(BadRequestException);
  });

  it("rejects cross-organizer event, user and revision access without leaking or changing content", async () => {
    const before = await snapshot(), revision = await submit();
    await expect(revisions.saveOrganizerEdit(eventId, otherId, userId, { title: "Krađa" })).rejects.toBeInstanceOf(ForbiddenException);
    await expect(revisions.saveOrganizerEdit(eventId, organizerId, adminId, { title: "Krađa" })).rejects.toBeInstanceOf(ForbiddenException);
    await expect(revisions.detail(revision.id, otherId)).rejects.toBeInstanceOf(NotFoundException);
    expect(await snapshot()).toEqual(before);
  });

  it("strips protected fields at submission and again at approval", async () => {
    const before = await snapshot();
    const revision = await submit({ title: "Siguran naslov", slug: "hijack", status: "DRAFT", organizerId: otherId, isFeatured: false, publishedAt: null, countyName: "fake" });
    expect(revision.proposed).not.toHaveProperty("slug");
    await prisma.eventRevision.update({ where: { id: revision.id }, data: { proposed: { ...revision.proposed as object, slug: "stored-hijack", organizerId: otherId, status: "ARCHIVED", isFeatured: false } } });
    await approve(revision);
    const after = await snapshot();
    for (const key of ["id", "slug", "organizerId", "status", "isFeatured", "publishedAt", "createdAt", "sourceType", "createdByUserId"] as const) expect(after[key]).toEqual(before[key]);
  });

  it.each(["title", "categories", "owner"])("blocks approval against newer admin %s edits", async field => {
    const revision = await submit();
    if (field === "title") await events.updateEvent(eventId, { title: "Admin verzija" });
    if (field === "categories") await prisma.eventCategory.create({ data: { eventId, categoryId: otherCategory } });
    if (field === "owner") await prisma.event.update({ where: { id: eventId }, data: { organizerId: otherId } });
    const afterAdmin = await snapshot();
    cache.revalidate.mockClear();
    expect((await revisions.detail(revision.id)).conflict).toBe(true);
    await expect(approve(revision)).rejects.toBeInstanceOf(ConflictException);
    expect(await snapshot()).toEqual(afterAdmin);
    expect(cache.revalidate).not.toHaveBeenCalled();
    if (field !== "owner") {
      const resubmission = await submit({ title: "Ponovno pregledano" });
      expect((await revisions.detail(resubmission.id)).conflict).toBe(false);
      await approve(resubmission);
    }
  });

  it("allows only one of concurrent approve/reject decisions and one set of postcommit effects", async () => {
    const revision = await submit();
    const outcomes = await Promise.allSettled([approve(revision), reject(revision)]);
    expect(outcomes.filter(row => row.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.filter(row => row.status === "rejected")).toHaveLength(1);
    expect(email.sendEventRevisionDecision).toHaveBeenCalledTimes(1);
    await expect(approve(revision)).rejects.toBeInstanceOf(ConflictException);
    await expect(reject(revision)).rejects.toBeInstanceOf(ConflictException);
    const saved = await prisma.eventRevision.findUniqueOrThrow({ where: { id: revision.id } });
    expect(cache.revalidate).toHaveBeenCalledTimes(saved.status === "APPROVED" ? 2 : 0);
  });

  it("blocks an approval racing an independently committing admin transaction", async () => {
    const revision = await submit();
    let locked!: () => void, release!: () => void;
    const acquired = new Promise<void>(resolve => { locked = resolve; });
    const released = new Promise<void>(resolve => { release = resolve; });
    const write = prisma.$transaction(async tx => {
      await tx.event.update({ where: { id: eventId }, data: { title: "Istodobna admin izmjena" } });
      locked(); await released;
    });
    await acquired;
    const decision = approve(revision).then(() => "unexpected approval", error => error);
    await new Promise(resolve => setImmediate(resolve));
    release(); await write;
    expect(await decision).toBeInstanceOf(ConflictException);
    expect((await snapshot()).title).toBe("Istodobna admin izmjena");
    expect(cache.revalidate).not.toHaveBeenCalled();
  });

  it("enforces the one-pending SQL constraint independently of application checks", async () => {
    const revision = await submit();
    const { id, createdAt, updatedAt, ...data } = revision;
    await expect(prisma.eventRevision.create({ data: data as never })).rejects.toMatchObject({ code: "P2002" });
  });

  it("rolls back all content, venue, categories and occurrence writes on an approval error", async () => {
    const before = await snapshot(), revision = await submit({ title: "Rollback", venueName: "QA rollback venue" });
    await prisma.eventRevision.update({ where: { id: revision.id }, data: { proposed: { ...revision.proposed as object, categoryIds: [categoryId, 2147483000] } } });
    await expect(approve(revision)).rejects.toThrow();
    expect(await snapshot()).toEqual(before);
    expect(await prisma.venue.findFirst({ where: { name: "QA rollback venue" } })).toBeNull();
    expect((await prisma.eventRevision.findUniqueOrThrow({ where: { id: revision.id } })).status).toBe("PENDING");
    expect(cache.revalidate).not.toHaveBeenCalled();
    expect(email.sendEventRevisionDecision).not.toHaveBeenCalled();
  });

  it("email failures never roll back successful operations or use scraped organizer recipients", async () => {
    email.sendAdminEventRevision.mockRejectedValue(new Error("provider failure"));
    email.sendEventRevisionDecision.mockRejectedValue(new Error("provider failure"));
    const revision = await submit();
    await approve(revision);
    expect((await snapshot()).title).toBe("Predloženi koncert");
    expect(email.sendEventRevisionDecision.mock.calls[0][0]).toBe("submitter@example.test");
    expect(email.sendEventPublished).not.toHaveBeenCalled();
  });

  it("includes revisions in pending counts even after the admin last-seen cutoff", async () => {
    await submit();
    expect(await admin.pendingCounts(adminId)).toMatchObject({ revisions: 1, events: 0 });
    expect((await revisions.listPending()).items[0]).toMatchObject({ eventId, organizer: { name: "QA organizator" }, submittedBy: { email: "submitter@example.test" } });
  });

  it("preserves never-published submission behavior without creating a revision", async () => {
    await prisma.event.update({ where: { id: eventId }, data: { status: "DRAFT", publishedAt: null } });
    await organizer.updateEvent(organizerId, eventId, { title: "Nacrt" }, userId);
    expect(await snapshot()).toMatchObject({ title: "Nacrt", status: "PENDING_REVIEW", publishedAt: null });
    expect(await prisma.eventRevision.count({ where: { eventId } })).toBe(0);
    expect(duplicates.detectForEvent).toHaveBeenCalledTimes(1);
  });

  it.each([{ ticketUrl: "javascript:alert(1)" }, { sourceUrl: "data:text/html,x" }, { startsAt: "2099-09-05T20:00:00" }, { endsAt: "2099-09-04T20:00:00Z" }])("rejects unsafe or ambiguous proposal input %j", async input => {
    await expect(submit(input)).rejects.toBeInstanceOf(BadRequestException);
    expect(await prisma.eventRevision.count({ where: { eventId } })).toBe(0);
  });

  it("preserves legacy invalid links on unrelated proposals and permits clearing them", async () => {
    await prisma.event.update({ where: { id: eventId }, data: { ticketUrl: "racesmanager", sourceUrl: "javascript:legacy" } });
    let revision = await submit();
    await approve(revision);
    expect(await snapshot()).toMatchObject({ ticketUrl: "racesmanager", sourceUrl: "javascript:legacy" });
    revision = await submit({ ticketUrl: null, sourceUrl: null });
    await approve(revision);
    expect(await snapshot()).toMatchObject({ ticketUrl: null, sourceUrl: null });
  });

  it("does not rewrite shared venues or taxonomy when only a title is approved", async () => {
    const venue = await prisma.venue.upsert({ where: { slug_cityId: { slug: "qa-shared", cityId } }, update: {}, create: { name: "QA shared", slug: "qa-shared", cityId, address: "Venue adresa", lat: 46, lng: 17 } });
    await prisma.event.update({ where: { id: eventId }, data: { venueId: venue.id } });
    const originalVenue = await prisma.venue.findUnique({ where: { id: venue.id } });
    const originalCity = await prisma.city.findUnique({ where: { id: cityId } });
    await approve(await submit());
    expect(await prisma.venue.findUnique({ where: { id: venue.id } })).toEqual(originalVenue);
    expect(await prisma.city.findUnique({ where: { id: cityId } })).toEqual(originalCity);
  });

  it("previews city resolution from a changed address before admin review", async () => {
    const otherCity = await prisma.city.upsert({ where: { slug: "qa-drugi-grad" }, update: {}, create: { name: "QA drugi grad", slug: "qa-drugi-grad", countyId } });
    const revision = await submit({ address: "Ulica 1, QA drugi grad" });
    expect(revision.proposed).toMatchObject({ cityId: otherCity.id, cityName: "QA drugi grad" });
    expect((await revisions.detail(revision.id)).changes.map(change => change.field)).toContain("cityName");
    await approve(revision);
    expect(await snapshot()).toMatchObject({ cityId: otherCity.id, cityName: "QA drugi grad", address: "Ulica 1, QA drugi grad" });
  });

  it("keeps rich-text formatting through an organizer revision and approval, without HTML (EVT-03)", async () => {
    const markdown = "**Program**\n\n- *Ulaz* besplatan\n- [Ulaznice](https://tickets.example.test/a?b=1&c=2)";
    const response = await request(`/api/organizer/events/${eventId}`, userId, "PUT", { description: `${markdown}<script>alert(1)</script><iframe src="https://x.test"></iframe>` });
    expect(response.status).toBe(200);
    expect((await snapshot()).description).toBe("Izvorni opis");
    const revision = await prisma.eventRevision.findFirstOrThrow({ where: { eventId, status: "PENDING" } });
    await approve(revision);
    expect((await snapshot()).description).toBe(markdown);
  });

  it("lists only ended public events in the past archive, newest first and paginated (PUB-06)", async () => {
    const h = 3600_000, now = Date.now();
    const zagrebMidnight = (offsetDays: number) => {
      const day = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Zagreb" }).format(new Date(now + offsetDays * 24 * h));
      const [y, m, d] = day.split("-").map(Number);
      const probe = new Date(Date.UTC(y, m - 1, d));
      const offset = Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Zagreb", hour: "2-digit", hourCycle: "h23" }).format(probe));
      return new Date(probe.getTime() - offset * h);
    };
    const base = { description: "Opis", organizerId, cityId, countyId, regionId, categoryId, cityName: "QA grad" };
    const make = (slug: string, data: Record<string, unknown>) => prisma.event.create({ data: { ...base, title: slug, slug, status: "PUBLISHED", publishedAt: new Date(now - 30 * 24 * h), ...data } as never });
    await make("qa-past-overnight-ended", { startsAt: new Date(now - 6 * h), endsAt: new Date(now - h) });
    await make("qa-past-overnight-running", { startsAt: new Date(now - 3 * h), endsAt: new Date(now + h) });
    await make("qa-past-yesterday-allday", { startsAt: zagrebMidnight(-1), isAllDay: true });
    await make("qa-past-today-allday", { startsAt: zagrebMidnight(0), isAllDay: true });
    await make("qa-past-multiday-running", { startsAt: new Date(now - 72 * h), endsAt: new Date(now + 48 * h) });
    await make("qa-past-old-single", { startsAt: new Date(now - 240 * h) });
    await make("qa-past-occurrence-future", { startsAt: new Date(now - 100 * h), occurrences: { create: [{ startsAt: new Date(now - 100 * h) }, { startsAt: new Date(now + 100 * h) }] } });
    await make("qa-past-occurrences-done", { startsAt: new Date(now - 200 * h), occurrences: { create: [{ startsAt: new Date(now - 200 * h) }, { startsAt: new Date(now - 150 * h), endsAt: new Date(now - 149 * h) }] } });
    await make("qa-past-archived-published", { startsAt: new Date(now - 300 * h), status: "ARCHIVED" });
    await make("qa-past-archived-never-public", { startsAt: new Date(now - 300 * h), status: "ARCHIVED", publishedAt: null });
    await make("qa-past-draft", { startsAt: new Date(now - 300 * h), status: "DRAFT", publishedAt: null });
    await make("qa-past-rejected", { startsAt: new Date(now - 300 * h), status: "REJECTED", publishedAt: null });

    const response = await request("/api/public/past-events?page=1&pageSize=6");
    expect(response.status).toBe(200);
    const first = await response.json();
    const second = await (await request("/api/public/past-events?page=2&pageSize=6")).json();
    const slugs = [...first.items, ...second.items].map((e: { slug: string }) => e.slug);
    expect(slugs).toEqual(["qa-past-overnight-ended", "qa-past-yesterday-allday", "qa-past-occurrences-done", "qa-past-old-single", "qa-past-archived-published"]);
    expect(first).toMatchObject({ total: 5, page: 1, pageSize: 6, pageCount: 1 });
    expect(second.items).toEqual([]);
    // Upcoming feed never includes them.
    const upcoming = (await (await request("/api/public/events")).json()).map((e: { slug: string }) => e.slug);
    for (const slug of slugs) expect(upcoming).not.toContain(slug);
    expect(upcoming).toEqual(expect.arrayContaining(["qa-past-overnight-running", "qa-past-today-allday", "qa-past-multiday-running", "qa-past-occurrence-future"]));
    // Bounded page size.
    expect((await (await request("/api/public/past-events?pageSize=100000")).json()).pageSize).toBe(48);
  });

  describe("organizer submissions survive AI failure (P1-B)", () => {
    const submitEmail = { webUrl: "https://example.test", sendEventSubmitted: jest.fn(), sendAdminNewSubmission: jest.fn() };
    const submitter = () => new OrganizerService(prisma as never, events, parser as never, duplicates as never, submitEmail as never, { syncEventSubmitter: jest.fn() } as never, cache as never, revisions);
    const parsed = (title: string) => ({ sourceUrl: "", sourceType: "single", candidates: [{
      title, description: "Opis", startsAt: "2099-11-20T20:00:00", endsAt: "", venueName: "Dvorana", address: "", city: "QA grad", county: "", region: "",
      category: "QA koncert", isFree: true, priceText: "", ticketUrl: "", sourceUrl: "", organizerName: "", imageUrl: "", confidence: 0.9, missingFields: [], warnings: [], _status: "pending",
    }] });
    const unavailable = () => Object.assign(new Error("unavailable"), { getStatus: () => 503 });

    it("stores the submission in PostgreSQL, exposes it to admins, and lets an admin re-parse the stored poster", async () => {
      parser.parseBatchWithLlm.mockRejectedValueOnce(unavailable());
      const out = await submitter().submitSource(organizerId, { rawText: "Plakat koncerta", screenshotBase64: "cG9zdGVy", screenshotMediaType: "image/png" }, "submitter@example.test", userId);
      expect(out).toMatchObject({ parseStatus: "pending_review", status: "NEEDS_REVIEW" });
      const row = await prisma.eventSource.findUniqueOrThrow({ where: { id: out.id } });
      expect(row).toMatchObject({ organizerId, rawText: "Plakat koncerta", status: "NEEDS_REVIEW" });
      expect(row.parsedJson).toMatchObject({ candidates: [], parseError: expect.any(String), pendingScreenshots: [{ mediaType: "image/png", base64: "cG9zdGVy" }] });
      expect(await prisma.event.count({ where: { title: "QA parsirani plakat" } })).toBe(0);

      const list = await (await request("/api/admin/event-sources", adminId)).json();
      const listed = list.items.find((item: { id: number }) => item.id === out.id);
      expect(listed.parsedJson).toMatchObject({ hasPendingScreenshot: true, parseError: expect.any(String) });
      expect(JSON.stringify(listed)).not.toContain("cG9zdGVy");
      const detail = await (await request(`/api/admin/event-sources/${out.id}`, adminId)).json();
      expect(detail.parsedJson.pendingScreenshots).toEqual([{ mediaType: "image/png", base64: "cG9zdGVy" }]);
      expect(JSON.stringify(await organizer.listSources(organizerId))).not.toContain("cG9zdGVy");

      parser.parseBatchWithLlm.mockResolvedValueOnce(parsed("QA parsirani plakat"));
      const reparsed = await admin.reparseSource(out.id);
      expect(parser.parseBatchWithLlm).toHaveBeenLastCalledWith(expect.objectContaining({ screenshots: [{ base64: "cG9zdGVy", mediaType: "image/png" }] }));
      expect(reparsed.parsedJson).toMatchObject({ submissionKey: expect.any(String), candidates: [expect.objectContaining({ title: "QA parsirani plakat" })] });
      expect(reparsed.parsedJson).not.toHaveProperty("parseError");
      // The original poster stays as evidence for later supplements and retries (EVT-07/08).
      expect(reparsed.parsedJson).toMatchObject({ pendingScreenshots: [{ mediaType: "image/png", base64: "cG9zdGVy" }] });
      expect(await prisma.event.count({ where: { title: "QA parsirani plakat" } })).toBe(0);
    });

    it("serializes concurrent identical submissions into one row and retries the failed parse in place", async () => {
      parser.parseBatchWithLlm.mockRejectedValue(unavailable());
      const service = submitter();
      const dto = { sourceUrl: "https://facebook.com/events/qa-p1b", rawText: "Koncert 20.11." };
      const results = await Promise.all([1, 2, 3].map(() => service.submitSource(organizerId, dto, undefined, userId)));
      expect(new Set(results.map((r) => r.id)).size).toBe(1);
      expect(await prisma.eventSource.count({ where: { organizerId } })).toBe(1);

      parser.parseBatchWithLlm.mockReset().mockResolvedValueOnce(parsed("QA ponovljeni"));
      const retry = await service.submitSource(organizerId, dto, undefined, userId);
      expect(retry).toMatchObject({ id: results[0].id, parseStatus: "parsed", alreadySubmitted: true });
      expect(await prisma.eventSource.count({ where: { organizerId } })).toBe(1);
      expect(submitEmail.sendAdminNewSubmission).toHaveBeenCalledTimes(1);
      // Another organizer sending identical content still gets their own row.
      parser.parseBatchWithLlm.mockResolvedValueOnce(parsed("QA drugi organizator"));
      await service.submitSource(otherId, dto);
      expect(await prisma.eventSource.count()).toBe(2);
    });
  });

  describe("supplemental re-parse (EVT-07/08)", () => {
    const base = { description: "QA opis", endsAt: "", city: "QA grad", category: "qa-koncert", venueName: "", address: "", organizerName: "", sourceUrl: "", imageUrl: "", warnings: [], missingFields: [], confidence: 0.9 };
    const fresh = (...candidates: Record<string, unknown>[]) => ({ sourceUrl: "", sourceType: "batch", candidates: candidates.map((c) => ({ ...base, ...c, _status: "pending" })) });
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==", "base64").toString("base64");
    const twoCandidateSource = async () => {
      const source = await prisma.eventSource.create({ data: { type: "MANUAL", organizerId, rawText: "Plakat bez sata", status: "NEEDS_REVIEW", parsedJson: {
        sourceUrl: "", sourceType: "batch", sourceImageUrl: "https://images.example.test/poster.jpg", customMetadata: "sačuvano",
        pendingScreenshots: [{ mediaType: "image/png", base64: png }],
        candidates: [
          { ...base, title: "QA jesenski koncert", startsAt: "", missingFields: ["startsAt"], _status: "pending" },
          { ...base, title: "QA već uvezeno", startsAt: "2099-07-11T18:00:00Z", _status: "pending" },
        ] } } });
      await admin.createEventFromSource(source.id, 1, undefined, false, adminId);
      return prisma.eventSource.findUniqueOrThrow({ where: { id: source.id } });
    };
    const supplement = (id: number, body: object, user = adminId) => request(`/api/admin/event-sources/${id}/supplement`, user, "POST", body);

    it("text supplement proposes fields for open candidates without overwriting them or created decisions", async () => {
      const source = await twoCandidateSource();
      const eventsBefore = await prisma.event.count();
      parser.parseBatchWithLlm.mockResolvedValueOnce(fresh(
        { title: "QA jesenski koncert", startsAt: "2099-11-20T20:00:00+01:00", priceText: "10 EUR" },
        { title: "QA već uvezeno", startsAt: "2099-07-11T18:00:00Z", description: "Drugačiji opis" },
        { title: "QA novi dio programa", startsAt: "2099-11-21T18:00:00+01:00" },
      ));
      const response = await supplement(source.id, { text: "Koncert počinje u 20 sati, ulaz 10 EUR.", expectedUpdatedAt: source.updatedAt.toISOString() });
      expect(response.status).toBe(201);
      expect(parser.parseBatchWithLlm).toHaveBeenLastCalledWith(expect.objectContaining({ rawText: "Plakat bez sata", supplementText: "Koncert počinje u 20 sati, ulaz 10 EUR.", screenshots: [{ mediaType: "image/png", base64: png }] }));
      const stored = await prisma.eventSource.findUniqueOrThrow({ where: { id: source.id } });
      const json = stored.parsedJson as { candidates: Record<string, unknown>[]; supplements: Record<string, unknown>[]; customMetadata: string };
      const before = source.parsedJson as { candidates: Record<string, unknown>[] };
      expect(json.customMetadata).toBe("sačuvano");
      expect(json.candidates[0]).toMatchObject({ title: "QA jesenski koncert", startsAt: "", _status: "pending", _proposal: { startsAt: "2099-11-20T20:00:00+01:00", priceText: "10 EUR" } });
      expect(json.candidates[1]).toEqual(before.candidates[1]);
      expect(json.candidates[2]).toMatchObject({ title: "QA novi dio programa", _status: "pending", _fromSupplement: true });
      expect(json.supplements).toEqual([expect.objectContaining({ text: "Koncert počinje u 20 sati, ulaz 10 EUR.", byUserId: adminId, imageUrls: [] })]);
      expect(await prisma.event.count()).toBe(eventsBefore);
    });

    it("image-only and text+image supplements send every stored image in one request", async () => {
      const source = await twoCandidateSource();
      parser.parseBatchWithLlm.mockResolvedValue(fresh({ title: "QA jesenski koncert", startsAt: "2099-11-20T20:00:00+01:00" }));
      const second = Buffer.from("drugi-plakat").toString("base64");
      expect((await supplement(source.id, { screenshots: [{ base64: second, mediaType: "image/jpeg" }] })).status).toBe(201);
      expect(parser.parseBatchWithLlm).toHaveBeenLastCalledWith(expect.objectContaining({ screenshots: [{ mediaType: "image/png", base64: png }, { mediaType: "image/jpeg", base64: second }] }));
      const third = Buffer.from("treci-plakat").toString("base64");
      expect((await supplement(source.id, { text: "Dvorana QA", screenshots: [{ base64: third, mediaType: "image/webp" }] })).status).toBe(201);
      const last = parser.parseBatchWithLlm.mock.calls.at(-1)![0];
      expect(last.screenshots).toHaveLength(3);
      expect(last.supplementText).toBe("Dvorana QA");
      const json = (await prisma.eventSource.findUniqueOrThrow({ where: { id: source.id } })).parsedJson as { supplements: unknown[] };
      expect(json.supplements).toHaveLength(2);
      // Lists never carry inline image bytes.
      const listed = await (await request("/api/admin/event-sources", adminId)).json();
      expect(JSON.stringify(listed)).not.toContain(second);
      expect(JSON.stringify(listed)).not.toContain(png);
    });

    it("keeps the supplement when parsing fails and lets a retry succeed without duplicating it", async () => {
      const source = await twoCandidateSource();
      parser.parseBatchWithLlm.mockRejectedValueOnce(Object.assign(new Error("timeout"), { getStatus: () => 503 }));
      const failed = await supplement(source.id, { text: "Početak u 19 h" });
      expect(failed.status).toBe(503);
      expect((await failed.json()).message).toBe("Dopuna je spremljena, ali automatska obrada nije uspjela. Pokušajte ponovno za nekoliko minuta.");
      let json = (await prisma.eventSource.findUniqueOrThrow({ where: { id: source.id } })).parsedJson as { candidates: unknown[]; supplements: unknown[]; parseError?: string };
      expect(json.supplements).toHaveLength(1);
      expect(json.parseError).toEqual(expect.any(String));
      expect(json.candidates).toEqual((source.parsedJson as { candidates: unknown[] }).candidates);

      parser.parseBatchWithLlm.mockResolvedValueOnce(fresh({ title: "QA jesenski koncert", startsAt: "2099-11-20T19:00:00+01:00" }));
      expect((await supplement(source.id, { text: "Početak u 19 h" })).status).toBe(201);
      json = (await prisma.eventSource.findUniqueOrThrow({ where: { id: source.id } })).parsedJson as typeof json;
      expect(json.supplements).toHaveLength(1);
      expect(json).not.toHaveProperty("parseError");
      expect(json.candidates[0]).toMatchObject({ _proposal: { startsAt: "2099-11-20T19:00:00+01:00" } });
    });

    it("rejects a supplement based on a stale view, empty input, and non-admin callers", async () => {
      const source = await twoCandidateSource();
      expect((await supplement(source.id, { text: "x", expectedUpdatedAt: "2000-01-01T00:00:00.000Z" })).status).toBe(409);
      expect((await supplement(source.id, {})).status).toBe(400);
      expect([401, 403]).toContain((await supplement(source.id, { text: "x" }, userId)).status);
      expect((await request(`/api/admin/event-sources/${source.id}/supplement`, undefined, "POST", { text: "x" })).status).toBe(401);
      expect(parser.parseBatchWithLlm).not.toHaveBeenCalled();
    });

    it("proposes event changes without writing the event or touching a pending revision, traceably and idempotently", async () => {
      const revision = await submit({ title: "Organizatorov prijedlog" });
      const before = await snapshot();
      parser.parseBatchWithLlm.mockResolvedValue(fresh({ title: "Objavljeni koncert", description: "Izvorni opis", startsAt: "2099-09-05T21:00:00+02:00", priceText: "15 EUR", venueName: "Nova dvorana" }));
      const body = { text: "Novi početak 21 h, ulaznica 15 EUR, Nova dvorana." };
      const first = await request(`/api/admin/events/${eventId}/supplement-parse`, adminId, "POST", body);
      expect(first.status).toBe(201);
      const out = await first.json();
      expect(out.proposal).toEqual({ startsAt: "2099-09-05T21:00:00+02:00", priceText: "15 EUR", venueName: "Nova dvorana" });
      expect(parser.parseBatchWithLlm).toHaveBeenLastCalledWith(expect.objectContaining({ supplementText: body.text, rawText: expect.stringContaining("Naziv: Objavljeni koncert") }));
      // The model reads the event's stored details too, which may be an
      // organizer's text: AI tracing must never capture it.
      expect(parser.parseBatchWithLlm.mock.calls.at(-1)?.[0].telemetry).toMatchObject({ operation: "admin.event_supplement", contentOrigin: "stored_source" });
      expect(await snapshot()).toEqual(before);
      expect(await prisma.eventRevision.findUniqueOrThrow({ where: { id: revision.id } })).toMatchObject({ status: "PENDING", version: revision.version });
      const trace = await prisma.eventSource.findUniqueOrThrow({ where: { id: out.sourceId } });
      expect(trace).toMatchObject({ eventId, rawText: body.text, status: "LINKED" });
      expect(trace.parsedJson).toMatchObject({ proposal: out.proposal, supplements: [expect.objectContaining({ byUserId: adminId })] });
      const again = await (await request(`/api/admin/events/${eventId}/supplement-parse`, adminId, "POST", body)).json();
      expect(again.sourceId).toBe(out.sourceId);
      expect(await prisma.eventSource.count({ where: { eventId } })).toBe(1);

      parser.parseBatchWithLlm.mockRejectedValueOnce(new Error("bad json"));
      const failed = await request(`/api/admin/events/${eventId}/supplement-parse`, adminId, "POST", { text: "Druga dopuna" });
      expect(failed.status).toBe(503);
      expect(await snapshot()).toEqual(before);
      expect(await prisma.eventSource.count({ where: { eventId } })).toBe(2);
      expect([401, 403]).toContain((await request(`/api/admin/events/${eventId}/supplement-parse`, userId, "POST", body)).status);
    });
  });
});
