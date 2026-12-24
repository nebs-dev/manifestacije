import { EventStatus } from "@prisma/client";
import { currentWeekendRange, zagrebLocalToUtc } from "../src/common/weekend";
import { PublicFeedService } from "../src/public-feed/public-feed.service";

const legacyVisibility = (now: Date) => {
  const key = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Zagreb", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
  const [y, m, d] = key.split("-").map(Number);
  const start = zagrebLocalToUtc(y, m, d);
  return { OR: [{ endsAt: { gt: now } }, { isAllDay: true, endsAt: { gte: start } }, { isAllDay: true, endsAt: null, startsAt: { gte: start } }, { endsAt: null, startsAt: { gte: now } }] };
};

const visibility = (now: Date) => ({
  OR: [
    { occurrences: { some: legacyVisibility(now) } },
    { AND: [{ occurrences: { none: {} } }, legacyVisibility(now)] },
  ],
});

const occurrenceOverlap = (start: Date, end: Date) => {
  const overlap = {
    startsAt: { lte: end },
    OR: [{ endsAt: { gt: start } }, { isAllDay: true, endsAt: { gte: start } }, { endsAt: null, startsAt: { gte: start } }],
  };
  return {
    OR: [
      { occurrences: { some: overlap } },
      { AND: [{ occurrences: { none: {} } }, overlap] },
    ],
  };
};

describe("PublicFeedService", () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it("issues the capped list and the fresh-starts list concurrently", async () => {
    // Each query is a database round-trip; awaited in turn, the public list paid for both.
    const pending: (() => void)[] = [];
    const findMany = jest.fn(() => new Promise((resolve) => pending.push(() => resolve([]))));
    const service = new PublicFeedService({ event: { findMany }, category: { findUnique: jest.fn() }, region: { findUnique: jest.fn() }, city: { findUnique: jest.fn() } } as never);
    const listing = service.events({});
    await new Promise((resolve) => setImmediate(resolve));
    expect(findMany).toHaveBeenCalledTimes(2);
    pending.forEach((release) => release());
    await expect(listing).resolves.toEqual([]);
  });

  it("retains fresh starts beyond the old result cap and demotes continuing ranges", async () => {
    jest.useFakeTimers().setSystemTime(new Date("2026-07-04T10:00:00Z"));
    const ongoing = Array.from({ length: 500 }, (_, id) => ({
      slug: `old-${id}`, startsAt: new Date("2026-06-01T18:00:00Z"), endsAt: new Date("2026-08-01T18:00:00Z"), occurrences: [],
    }));
    const tonight = { slug: "tonight", startsAt: new Date("2026-07-04T18:00:00Z"), endsAt: null, occurrences: [] };
    const scheduled = { slug: "scheduled", startsAt: new Date("2026-06-01T18:00:00Z"), endsAt: null, occurrences: [
      { startsAt: new Date("2026-07-04T16:00:00Z"), endsAt: new Date("2026-07-04T17:00:00Z") },
    ] };
    const prisma = { event: { findMany: jest.fn().mockResolvedValueOnce(ongoing).mockResolvedValueOnce([tonight, scheduled]) } };
    const rows = await new PublicFeedService(prisma as never).events({ weekend: "true" });
    expect(rows).toHaveLength(500);
    expect(rows.slice(0, 2).map((event) => event.slug)).toEqual(["scheduled", "tonight"]);
    expect(rows.some((event) => event.slug.startsWith("old-"))).toBe(true);
    const freshQuery = prisma.event.findMany.mock.calls[1][0];
    expect(freshQuery.where.status).toBe(EventStatus.PUBLISHED);
    expect(freshQuery.where.AND).toEqual(expect.arrayContaining([{
      OR: [{ startsAt: { gte: new Date("2026-07-03T22:00:00Z") } }, { occurrences: { some: { startsAt: { gte: new Date("2026-07-03T22:00:00Z") } } } }],
    }]));
  });

  it("queries only published public events", async () => {
    jest.useFakeTimers().setSystemTime(new Date("2026-07-03T12:00:00.000Z"));
    const prisma = { event: { findMany: jest.fn().mockResolvedValue([]) } };
    const service = new PublicFeedService(prisma as never);

    await service.events({});

    expect(prisma.event.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        status: EventStatus.PUBLISHED,
        AND: [visibility(new Date("2026-07-03T12:00:00.000Z"))],
      },
    }));
  });

  it("builds region, city and free filters before application-level search", async () => {
    jest.useFakeTimers().setSystemTime(new Date("2026-07-03T12:00:00.000Z"));
    const prisma = { event: { findMany: jest.fn().mockResolvedValue([]) } };
    const service = new PublicFeedService(prisma as never);

    await service.events({ region: "slavonija-i-baranja", city: "osijek", free: "true", search: "koncert" });

    expect(prisma.event.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        status: EventStatus.PUBLISHED,
        region: { slug: "slavonija-i-baranja" },
        city: { slug: "osijek" },
        isFree: true,
      }),
    }));
  });

  it("searches without Croatian diacritics and tolerates one-letter typos", async () => {
    jest.useFakeTimers().setSystemTime(new Date("2026-07-03T12:00:00.000Z"));
    const rows = [
      {
        id: 1,
        title: "Đakovački vezovi",
        description: "Folklorni program",
        startsAt: new Date("2026-07-05T18:00:00.000Z"),
        cityName: "Đakovo",
        address: "Strossmayerov trg, Đakovo",
        priceText: null,
        sourceUrl: null,
        organizer: { name: "TZ Đakovo", slug: "tz-dakovo", websiteUrl: null },
        venue: { name: "Centar za kulturu Đakovo", address: "Đakovo" },
        city: { name: "Đakovo", slug: "dakovo" },
        county: { name: "Osječko-baranjska", slug: "osjecko-baranjska" },
        region: { name: "Slavonija i Baranja", slug: "slavonija-i-baranja" },
        category: { name: "Manifestacije", slug: "manifestacije" },
        categories: [],
      },
      {
        id: 2,
        title: "Koncert u Osijeku",
        description: "Glazbeni program",
        startsAt: new Date("2026-07-06T18:00:00.000Z"),
        cityName: "Osijek",
        address: "Tvrđa, Osijek",
        priceText: null,
        sourceUrl: null,
        organizer: { name: "Organizator", slug: "organizator", websiteUrl: null },
        venue: { name: "Tvrđa", address: "Osijek" },
        city: { name: "Osijek", slug: "osijek" },
        county: { name: "Osječko-baranjska", slug: "osjecko-baranjska" },
        region: { name: "Slavonija i Baranja", slug: "slavonija-i-baranja" },
        category: { name: "Glazba", slug: "glazba" },
        categories: [],
      },
    ];
    const prisma = { event: { findMany: jest.fn().mockResolvedValue(rows) } };
    const service = new PublicFeedService(prisma as never);

    await expect(service.events({ search: "Dakovo" })).resolves.toEqual([rows[0]]);
    await expect(service.events({ search: "Osjek" })).resolves.toEqual([rows[1]]);
  });

  it("filters category through legacy category and EventCategory join", async () => {
    const prisma = { event: { findMany: jest.fn().mockResolvedValue([]) } };
    const service = new PublicFeedService(prisma as never);

    await service.events({ category: "glazba" });

    expect(prisma.event.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        AND: expect.arrayContaining([
          {
            OR: [
              { category: { slug: "glazba" } },
              { categories: { some: { category: { slug: "glazba" } } } },
            ],
          },
        ]),
      }),
    }));
  });

  it("keeps historical detail accessible while hiding past events from map and sitemap", async () => {
    jest.useFakeTimers().setSystemTime(new Date("2026-07-03T12:00:00.000Z"));
    const prisma = {
      event: {
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
      },
      region: { findMany: jest.fn().mockResolvedValue([]) },
      city: { findMany: jest.fn().mockResolvedValue([]) },
      category: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const service = new PublicFeedService(prisma as never);

    await service.event("event-slug");
    await service.mapEvents();
    await service.sitemapData();

    const visible = visibility(new Date("2026-07-03T12:00:00.000Z"));
    expect(prisma.event.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        slug: "event-slug",
        OR: [
          { status: EventStatus.PUBLISHED },
          { status: EventStatus.ARCHIVED, publishedAt: { not: null } },
        ],
      },
    }));
    const mapQuery = prisma.event.findMany.mock.calls[0][0];
    expect(mapQuery.where).toEqual({ status: EventStatus.PUBLISHED, AND: [visible] });
    expect(mapQuery).not.toHaveProperty("include");
    expect(mapQuery.select).toEqual(expect.objectContaining({
      slug: true,
      title: true,
      startsAt: true,
      lat: true,
      lng: true,
      occurrences: expect.any(Object),
    }));
    expect(mapQuery.select).not.toHaveProperty("description");
    expect(mapQuery.select).not.toHaveProperty("imageUrl");
    expect(prisma.event.findMany.mock.calls[1][0]).toEqual({
      where: { status: EventStatus.PUBLISHED, AND: [visible] },
      select: { slug: true, updatedAt: true },
    });
  });

  it("builds today, weekend and explicit date range filters deterministically", async () => {
    const now = new Date("2026-07-01T10:00:00.000Z");
    jest.useFakeTimers().setSystemTime(now);
    const prisma = { event: { findMany: jest.fn().mockResolvedValue([]) } };
    const service = new PublicFeedService(prisma as never);

    await service.events({ today: "true" });
    expect(prisma.event.findMany.mock.calls[0][0].where.AND).toEqual(expect.arrayContaining([
      occurrenceOverlap(new Date("2026-06-30T22:00:00.000Z"), new Date("2026-07-01T21:59:59.999Z")),
    ]));

    await service.events({ weekend: "true" });
    const weekend = currentWeekendRange(now);
    expect(prisma.event.findMany.mock.calls[2][0].where.AND).toEqual(expect.arrayContaining([
      occurrenceOverlap(weekend.start, weekend.end),
    ]));

    await service.events({ month: "true" });
    expect(prisma.event.findMany.mock.calls[4][0].where.AND).toEqual(expect.arrayContaining([
      occurrenceOverlap(new Date("2026-06-30T22:00:00.000Z"), new Date("2026-07-31T21:59:59.999Z")),
    ]));

    await service.events({ dateFrom: "2026-08-01", dateTo: "2026-08-31" });
    expect(prisma.event.findMany.mock.calls[6][0].where.AND).toEqual(expect.arrayContaining([
      occurrenceOverlap(new Date("2026-07-31T22:00:00.000Z"), new Date("2026-08-31T21:59:59.999Z")),
    ]));
  });

  it("returns sitemap data for published events and taxonomy", async () => {
    jest.useFakeTimers().setSystemTime(new Date("2026-07-03T12:00:00.000Z"));
    const prisma = {
      event: {
        findMany: jest.fn()
          .mockResolvedValueOnce([{ slug: "event", updatedAt: new Date("2026-07-01") }])
          .mockResolvedValueOnce([
            {
              city: { slug: "osijek" },
              region: { slug: "slavonija-i-baranja" },
              category: { slug: "glazba" },
              categories: [{ category: { slug: "festivali" } }],
            },
          ]),
      },
      // Second call per model is weekendScopes(): the 90-day window (SEO-15).
      region: {
        findMany: jest.fn()
          .mockResolvedValueOnce([{ slug: "slavonija" }])
          .mockResolvedValueOnce([{ slug: "slavonija" }, { slug: "dalmacija" }]),
      },
      city: {
        findMany: jest.fn()
          .mockResolvedValueOnce([{ slug: "osijek" }])
          .mockResolvedValueOnce([{ slug: "osijek" }, { slug: "karanac" }]),
      },
      category: { findMany: jest.fn().mockResolvedValue([{ slug: "glazba" }]) },
    };
    const service = new PublicFeedService(prisma as never);

    const data = await service.sitemapData();

    expect(prisma.event.findMany).toHaveBeenCalledWith({
      where: {
        status: EventStatus.PUBLISHED,
        AND: [visibility(new Date("2026-07-03T12:00:00.000Z"))],
      },
      select: { slug: true, updatedAt: true },
    });
    expect(data.events).toHaveLength(1);
    expect(data.regions).toHaveLength(1);
    expect(data.cities).toHaveLength(1);
    expect(data.categories).toHaveLength(1);
    expect(data.cityCategories).toEqual([
      { citySlug: "osijek", categorySlug: "festivali" },
      { citySlug: "osijek", categorySlug: "glazba" },
    ]);
    expect(data.regionCategories).toEqual([
      { regionSlug: "slavonija-i-baranja", categorySlug: "festivali" },
      { regionSlug: "slavonija-i-baranja", categorySlug: "glazba" },
    ]);
    // Quiet-weekend places are listed too, matching what the pages index.
    expect(data.weekendCities).toEqual([{ slug: "osijek" }, { slug: "karanac" }]);
    expect(data.weekendRegions).toEqual([{ slug: "slavonija" }, { slug: "dalmacija" }]);
  });
});


describe("public category inventory", () => {
  it("counts all published upcoming inventory, deduplicating primary/join categories", async () => {
    const prisma = {
      category: { findMany: jest.fn().mockResolvedValue([{ id: 1, slug: "glazba" }, { id: 2, slug: "sport" }, { id: 3, slug: "film" }]) },
      event: { findMany: jest.fn().mockResolvedValue(Array.from({ length: 501 }, () => ({ categoryId: 1, categories: [{ categoryId: 1 }, { categoryId: 2 }] }))) },
    };
    const service = new PublicFeedService(prisma as never);
    expect(await service.categories(true)).toEqual([
      { id: 1, slug: "glazba", upcomingCount: 501 }, { id: 2, slug: "sport", upcomingCount: 501 }, { id: 3, slug: "film", upcomingCount: 0 },
    ]);
    const query = prisma.event.findMany.mock.calls[0][0];
    expect(query.where.status).toBe(EventStatus.PUBLISHED);
    expect(query.where.AND).toBeDefined();
    expect(query.take).toBeUndefined();
  });
  it("keeps plain taxonomy requests unchanged", async () => {
    const prisma = { category: { findMany: jest.fn().mockResolvedValue([{ id: 1 }]) }, event: { findMany: jest.fn() } };
    expect(await new PublicFeedService(prisma as never).categories()).toEqual([{ id: 1 }]);
    expect(prisma.event.findMany).not.toHaveBeenCalled();
  });
});

describe("weekend index scopes (SEO-15)", () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it("returns places with an event inside the 90-day window, archived ones included", async () => {
    jest.useFakeTimers().setSystemTime(new Date("2026-10-26T09:00:00.000Z"));
    const prisma = {
      city: { findMany: jest.fn().mockResolvedValue([{ slug: "karanac" }, { slug: "osijek" }]) },
      region: { findMany: jest.fn().mockResolvedValue([{ slug: "slavonija-i-baranja" }]) },
    };

    const scopes = await new PublicFeedService(prisma as never).weekendScopes();

    expect(scopes).toEqual({ windowDays: 90, cities: ["karanac", "osijek"], regions: ["slavonija-i-baranja"] });
    for (const call of [prisma.city.findMany.mock.calls[0][0], prisma.region.findMany.mock.calls[0][0]]) {
      expect(call.where.events.some).toEqual({
        OR: [{ status: EventStatus.PUBLISHED }, { status: EventStatus.ARCHIVED, publishedAt: { not: null } }],
        startsAt: { gte: new Date("2026-07-28T09:00:00.000Z") },
      });
      expect(call.select).toEqual({ slug: true });
    }
  });

  it("counts an upcoming event too, so a new place is indexable from its first listing", async () => {
    const prisma = {
      city: { findMany: jest.fn().mockResolvedValue([{ slug: "lug" }]) },
      region: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const now = new Date("2026-10-26T09:00:00.000Z");

    await new PublicFeedService(prisma as never).weekendScopes(now);

    expect(prisma.city.findMany.mock.calls[0][0].where.events.some.startsAt.lte).toBeUndefined();
  });
});

describe("PublicFeedService: the public event contract", () => {
  // Internal actors and the organizer's contact details are not public data:
  // the detail once read the whole row (`include`), which sent the creating
  // and publishing user's ids and the organizer's e-mail and phone.
  const INTERNAL = ["createdByUserId", "publishedByUserId", "organizerId", "createdBy", "publishedBy", "sourceType", "status", "sources", "revisions"];
  const ORGANIZER_PRIVATE = ["email", "phone", "users", "description", "adminViewedAt"];
  const LIST_FIELDS = ["address", "categories", "category", "city", "cityName", "county", "description", "endsAt", "imageUrl", "isAllDay", "isFeatured", "isFree", "lat", "lng", "occurrences", "organizer", "priceText", "region", "slug", "sourceUrl", "startsAt", "ticketUrl", "title", "venue"];
  const DETAIL_FIELDS = [...LIST_FIELDS, "id"].sort();

  it("selects only public fields for the event detail", async () => {
    const prisma = { event: { findFirst: jest.fn().mockResolvedValue(null) } };
    await new PublicFeedService(prisma as never).event("event-slug");
    const query = prisma.event.findFirst.mock.calls[0][0];
    expect(query).not.toHaveProperty("include");
    for (const key of INTERNAL) expect({ key, selected: key in query.select }).toEqual({ key, selected: false });
    const organizer = query.select.organizer.select;
    for (const key of ORGANIZER_PRIVATE) expect({ key, selected: key in organizer }).toEqual({ key, selected: false });
    expect(organizer).toEqual({ id: true, name: true, slug: true, status: true, websiteUrl: true });
    expect(query.select).toEqual(expect.objectContaining({ id: true, slug: true, title: true, startsAt: true, occurrences: expect.anything(), categories: expect.anything() }));
    // An allow-list: a field added to the select must be added here on purpose.
    expect(Object.keys(query.select).sort()).toEqual(DETAIL_FIELDS);
    // No relation is read whole: a column added to it later would become public.
    for (const relation of ["organizer", "venue", "city", "county", "region", "category"]) expect({ relation, select: typeof query.select[relation]?.select }).toEqual({ relation, select: "object" });
    expect(typeof query.select.categories.select.category.select).toBe("object");
  });

  it("selects no internal actor for lists, search, the past archive and the map", async () => {
    const prisma = {
      event: { findMany: jest.fn().mockResolvedValue([]), count: jest.fn().mockResolvedValue(0) },
      $transaction: jest.fn((queries: Promise<unknown>[]) => Promise.all(queries)),
      category: { findMany: jest.fn().mockResolvedValue([]) },
      region: { findUnique: jest.fn().mockResolvedValue(null) },
      city: { findUnique: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([]) },
    };
    const service = new PublicFeedService(prisma as never);
    await service.events({});
    await service.events({ search: "jazz" });
    await service.pastEvents({});
    const listCalls = prisma.event.findMany.mock.calls.length;
    // Every list query (the featured strip, the page, search, the archive) uses the one allow-listed shape.
    const listQueries = prisma.event.findMany.mock.calls.slice(0, listCalls).map(([query]) => query);
    expect(listQueries.length).toBeGreaterThanOrEqual(3);
    for (const query of listQueries) expect(Object.keys(query.select).sort()).toEqual(LIST_FIELDS);
    await service.mapEvents();
    expect(prisma.event.findMany.mock.calls.length).toBeGreaterThanOrEqual(5);
    for (const [query] of prisma.event.findMany.mock.calls) {
      expect(query).not.toHaveProperty("include");
      for (const key of INTERNAL) expect({ key, selected: key in query.select }).toEqual({ key, selected: false });
      if (query.select.organizer) for (const key of ORGANIZER_PRIVATE) expect(key in query.select.organizer.select).toBe(false);
    }
  });
});
