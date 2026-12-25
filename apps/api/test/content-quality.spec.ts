import { assessEvent, findDuplicatePairs, pairKey, type QualityEvent } from "../src/content-quality/content-quality";

const LONG = "Opis događaja dovoljno dug da ne bude označen kao prekratak, s detaljima programa, izvođača i svime što posjetitelj treba znati prije dolaska.";

function event(over: Partial<QualityEvent> = {}): QualityEvent {
  return {
    id: 1,
    title: "Koncert tamburaša u parku",
    slug: "koncert-tamburasa-u-parku",
    status: "PUBLISHED",
    description: LONG,
    startsAt: new Date("2026-12-27T18:30:00Z"),
    endsAt: new Date("2026-12-27T21:00:00Z"),
    isAllDay: false,
    isFree: true,
    priceText: null,
    ticketUrl: null,
    sourceUrl: "https://tz-dakovo.example/program",
    imageUrl: "https://res.cloudinary.example/a.jpg",
    address: "Trg Ante Starčevića 1",
    lat: 45.3,
    lng: 18.4,
    sourceType: "MANUAL",
    cityId: 5,
    cityName: "Đakovo",
    organizerId: 3,
    publishedAt: new Date("2026-12-10T10:00:00Z"),
    createdAt: new Date("2026-12-10T10:00:00Z"),
    city: { name: "Đakovo", slug: "dakovo" },
    venue: { name: "Gradski park", address: "Trg Ante Starčevića 1", lat: 45.3, lng: 18.4 },
    organizer: { name: "TZ Đakovo", websiteUrl: null },
    category: { slug: "glazba", name: "Glazba" },
    categories: [{ category: { slug: "glazba", name: "Glazba" } }],
    occurrences: [],
    ...over,
  };
}

const codes = (value: QualityEvent) => assessEvent(value).map((issue) => issue.code);

describe("content quality: a complete event", () => {
  it("raises nothing", () => {
    expect(assessEvent(event())).toEqual([]);
  });
});

describe("content quality: dates", () => {
  it("catches a month slip: Đakovački bušari entered for 30–31 December, its text says 30–31 January 2027 (event 1743)", () => {
    const issues = assessEvent(event({
      title: "Đakovo kroz pokladne maske: 33. Đakovački bušari pretvaraju korzo u pozornicu",
      description: "Đakovački bušari su najveća pokladna manifestacija istočne Hrvatske, a 2027. održavaju se 30. i 31. siječnja. Subota, 30. siječnja, počinje već u prijepodnevnim satima.",
      startsAt: new Date("2026-12-30T09:00:00Z"),
      endsAt: new Date("2026-12-31T21:00:00Z"),
      createdAt: new Date("2026-12-12T10:00:00Z"),
    }));
    expect(issues.find((issue) => issue.code === "date_month_mismatch")?.message).toBe("Upisan je 30.12.2026., a tekst navodi 30.01.2027.. Provjerite mjesec.");
  });

  it("does not doubt a New Year's Eve party for naming the year it welcomes", () => {
    expect(codes(event({ title: "Doček Nove 2027. u Vukovaru", slug: "docek-nove-2027-u-vukovaru", description: `${LONG} Dočekajte 2027. godinu s nama!`, startsAt: new Date("2026-12-31T21:00:00Z"), endsAt: null }))).toEqual([]);
  });

  it("doubts a year only when the text dates the same day in another year, not merely for being months ahead", () => {
    const april = { startsAt: new Date("2027-04-28T18:00:00Z"), endsAt: null, createdAt: new Date("2026-08-01T10:00:00Z") };
    expect(codes(event({ ...april, description: `${LONG} Koncert u travnju, ulaz od 19 sati.` }))).not.toContain("date_year");
    const stated = assessEvent(event({ ...april, description: `${LONG} Održava se 28. travnja 2026. u dvorani.` })).find((issue) => issue.code === "date_year");
    expect(stated?.message).toBe("Upisan je 28.04.2027., a tekst navodi 28.04.2026.. Provjerite godinu.");
  });

  it("flags a run of more than four months (an exhibition entered until 30.08.2027, event 620)", () => {
    const issues = assessEvent(event({ isAllDay: true, startsAt: new Date("2026-08-15T22:00:00Z"), endsAt: new Date("2027-08-30T21:59:00Z") }));
    expect(issues.map((issue) => issue.code)).toContain("long_run");
    expect(issues.find((issue) => issue.code === "long_run")?.message).toMatch(/^Traje 380 dana \(do 30\.08\.2027\.\)/);
  });

  it("flags one timed slot stretched over two weeks (a football tournament 26.12.–10.01., event 1794)", () => {
    expect(assessEvent(event({ startsAt: new Date("2026-12-26T15:30:00Z"), endsAt: new Date("2027-01-10T18:00:00Z") })).find((issue) => issue.code === "timed_long_range")?.severity).toBe("suggested");
    expect(codes(event({ isAllDay: true, startsAt: new Date("2026-12-18T23:00:00Z"), endsAt: new Date("2027-01-05T22:59:00Z") }))).not.toContain("timed_long_range");
  });

  it("an end before the start does not hide that the text names another day", () => {
    const wrong = event({ endsAt: new Date("2026-12-27T10:00:00Z"), description: `${LONG} Koncert je 3. veljače 2027. u 19 sati.` });
    const alone = codes({ ...wrong, endsAt: null } as never);
    const doubted = alone.filter((code) => code.startsWith("date_"));
    expect(doubted.length).toBeGreaterThan(0);
    expect(codes(wrong)).toEqual(expect.arrayContaining(["end_before_start", ...doubted]));
  });

  it("flags a midnight start on an event that is not all-day, and an end before the start", () => {
    expect(codes(event({ startsAt: new Date("2026-12-26T23:00:00Z"), endsAt: null }))).toContain("midnight_start");
    expect(codes(event({ endsAt: new Date("2026-12-27T10:00:00Z") }))).toContain("end_before_start");
  });
});

describe("content quality: location", () => {
  it("tells a missing venue that the description names from one nobody stated", () => {
    const named = assessEvent(event({ venue: null, address: "Đakovo", description: `${LONG}\n📍 Lokacija: KULTURNI CENTAR` })).find((issue) => issue.code === "missing_venue");
    expect(named?.evidence).toBe("in_text");
    const unknown = assessEvent(event({ venue: null, address: null })).find((issue) => issue.code === "missing_venue");
    expect(unknown?.evidence).toBeUndefined();
  });

  it("tells a known address that was not placed on the map from no location at all", () => {
    expect(assessEvent(event({ lat: null, lng: null, venue: { name: "Gradski park", address: "Trg 1", lat: null, lng: null } })).find((issue) => issue.code === "missing_coordinates")?.evidence).toBe("address_known");
    expect(assessEvent(event({ lat: null, lng: null, venue: null, address: null })).find((issue) => issue.code === "missing_coordinates")?.evidence).toBeUndefined();
  });
});

describe("content quality: identity", () => {
  it("flags a placeholder address (novi-dogadaj-3 is the Kutjevo ice rink, event 1837) but not a numbered edition", () => {
    expect(codes(event({ slug: "novi-dogadaj-3", title: "Otvorenje klizališta u Kutjevu" }))).toContain("placeholder_slug");
    expect(codes(event({ slug: "koncert-tamburasa-u-parku-2" }))).not.toContain("placeholder_slug");
  });

  it("flags Cyrillic letters hidden in Latin text", () => {
    expect(codes(event({ title: "Utorак, 22. prosinca - Božični koncerti" }))).toContain("mixed_script");
  });
});

describe("content quality: optional information is a suggestion, never more", () => {
  it("marks missing price, link, organizer, category, description and image as suggested", () => {
    const issues = assessEvent(event({ isFree: null, sourceUrl: null, organizer: null, categories: [{ category: { slug: "manifestacije", name: "Manifestacije" } }], description: "Kratko.", imageUrl: null }));
    expect(issues.map((issue) => issue.code).sort()).toEqual(["generic_category", "missing_image", "missing_link", "missing_organizer", "missing_price", "short_description"]);
    expect(issues.every((issue) => issue.severity === "suggested")).toBe(true);
  });

  it("says when the price is in the description but not in the field", () => {
    expect(assessEvent(event({ isFree: null, description: `${LONG} Ulaznice 10 € na blagajni.` })).find((issue) => issue.code === "missing_price")?.evidence).toBe("in_text");
  });

  it("does not ask for a price an organizer already gave as free, as text or as a ticket link", () => {
    expect(codes(event({ isFree: null, priceText: "5 EUR" }))).not.toContain("missing_price");
    expect(codes(event({ isFree: null, ticketUrl: "https://ulaznice.example" }))).not.toContain("missing_price");
  });
});

describe("content quality: probable duplicates", () => {
  const dakovo = (id: number, title: string, minutesLater = 0) => event({
    id,
    title,
    slug: `e-${id}`,
    startsAt: new Date(Date.parse("2026-12-30T18:30:00Z") + minutesLater * 60000),
    endsAt: null,
  });

  it("pairs the two entries of one concert and explains why", () => {
    const pairs = findDuplicatePairs([dakovo(1791, "Koncert – Kune"), dakovo(1338, "Kune"), dakovo(1500, "Koncert – Psihomodo pop")]);
    expect(pairs.map((pair) => pairKey(pair.a.id, pair.b.id))).toEqual(["1338:1791"]);
    expect(pairs[0].reasons).toEqual(expect.arrayContaining(["Isti ili bliski početak (do 30 minuta)", "Podudaranje mjesta"]));
  });

  // Production, December 2026: Đakovo's Advent concerts were entered twice,
  // without a venue, once at "Korzo" and once at the street's name. The entry
  // warning rightly refuses to call two different addresses the same event;
  // the review list shows the pair and says the place disagrees.
  it("shows the same act at the same start in one town even when the addresses disagree, and says so", () => {
    const at = (id: number, title: string, address: string) => ({ ...dakovo(id, title), venue: null, address, lat: null, lng: null });
    const pairs = findDuplicatePairs([at(1787, "Koncert – Gina & The Gee Gee's", "Ulica pape Ivana Pavla II."), at(1336, "Gina & The Gee Gee's", "Korzo")]);
    expect(pairs.map((pair) => pairKey(pair.a.id, pair.b.id))).toEqual(["1336:1787"]);
    expect(pairs[0].reasons).toEqual(["Naslov se podudara bez općenitih riječi (npr. „koncert”)", "Isti grad i početak", "Adresa se razlikuje: provjerite je li isto mjesto"]);
  });

  it("does not pair different events that merely share a town and a start", () => {
    const at = (id: number, title: string, address: string) => ({ ...dakovo(id, title), venue: null, address });
    expect(findDuplicatePairs([at(1, "Advent u Belišću", "Trg"), at(2, "Badnjak u Belišću", "Crkva")])).toEqual([]);
    expect(findDuplicatePairs([at(3, "Koncert – Kune", "Korzo"), at(4, "Koncert – Psihomodo pop", "Trg")])).toEqual([]);
    expect(findDuplicatePairs([at(5, "Kune", "Korzo"), { ...at(6, "Kune", "Trg"), startsAt: new Date(Date.parse("2026-12-30T18:30:00Z") + 3 * 3600000) }])).toEqual([]);
  });

  it("compares an event linked to the town with one that only names it", () => {
    const named = { ...dakovo(1338, "Kune"), cityId: null, city: null, cityName: "Đakovo" };
    expect(findDuplicatePairs([dakovo(1791, "Koncert – Kune"), named]).map((pair) => pairKey(pair.a.id, pair.b.id))).toEqual(["1338:1791"]);
  });

  it("never pairs events in different towns, and leaves out a pair marked as not a duplicate", () => {
    const osijek = { ...dakovo(2, "Kune"), cityId: 9, city: { name: "Osijek", slug: "osijek" }, cityName: "Osijek" };
    expect(findDuplicatePairs([dakovo(1, "Koncert – Kune"), osijek])).toEqual([]);
    expect(findDuplicatePairs([dakovo(1791, "Koncert – Kune"), dakovo(1338, "Kune")], new Set(["1338:1791"]))).toEqual([]);
  });
});

import { UserRole } from "@prisma/client";
import { GUARDS_METADATA } from "@nestjs/common/constants";
import { AdminContentQualityController } from "../src/content-quality/content-quality.controller";
import { ContentQualityService } from "../src/content-quality/content-quality.service";
import { JwtAuthGuard } from "../src/auth/jwt-auth.guard";

describe("content quality: the admin endpoint", () => {
  it("is for administrators only", () => {
    expect(Reflect.getMetadata("roles", AdminContentQualityController)).toEqual([UserRole.ADMIN]);
    expect(Reflect.getMetadata(GUARDS_METADATA, AdminContentQualityController)).toEqual([JwtAuthGuard]);
  });

  function prismaWith(rows: QualityEvent[], dismissed: { eventAId: number; eventBId: number }[] = []) {
    const prisma = {
      event: { findMany: jest.fn().mockResolvedValue(rows), count: jest.fn().mockResolvedValue(2), findUniqueOrThrow: jest.fn().mockResolvedValue({ status: "PUBLISHED" }), update: jest.fn(), delete: jest.fn() },
      contentFinding: { findMany: jest.fn().mockResolvedValue([]) }, eventDuplicateCandidate: { findMany: jest.fn().mockResolvedValue(dismissed), findUnique: jest.fn().mockResolvedValue(null), upsert: jest.fn().mockResolvedValue({}) },
      // Decisions run in a transaction on the same client; the race itself is
      // proven in PostgreSQL (content-quality.integration.spec.ts).
      $executeRaw: jest.fn(),
      $transaction: jest.fn(),
    };
    prisma.$transaction.mockImplementation((work: (tx: typeof prisma) => unknown) => work(prisma));
    return prisma;
  }

  it("reads upcoming published and waiting events in one query and reports only those with findings", async () => {
    const prisma = prismaWith([event({ id: 1 }), event({ id: 2, title: "Utorак, božićni koncert", slug: "utorak-bozicni-koncert" })]);
    const report = await new ContentQualityService(prisma as never, {} as never).report(new Date("2026-12-22T12:00:00Z"));
    expect(prisma.event.findMany).toHaveBeenCalledTimes(1);
    const where = prisma.event.findMany.mock.calls[0][0].where;
    expect(where.status).toEqual({ in: ["PUBLISHED", "PENDING_REVIEW"] });
    expect(where.OR[0]).toEqual({ startsAt: { gte: new Date("2026-12-21T12:00:00Z") } });
    expect(report.total).toBe(2);
    expect(report.events.map((row) => [row.id, row.href, row.issues.map((issue) => issue.code)])).toEqual([[2, "/admin/events/2", ["mixed_script"]]]);
    expect(report.counts).toEqual({ duplicate: 0, mixed_script: 1 });
  });

  it("leaves out pairs already decided in the duplicate queue, merged or dismissed", async () => {
    const prisma = prismaWith([]);
    await new ContentQualityService(prisma as never, {} as never).report();
    expect(prisma.eventDuplicateCandidate.findMany.mock.calls[0][0].where).toEqual({ status: { in: ["DISMISSED", "MERGED"] } });
  });

  it("leaves out a pair already dismissed in the duplicate queue", async () => {
    const rows = [event({ id: 1791, title: "Koncert – Kune", slug: "koncert-kune" }), event({ id: 1338, title: "Kune", slug: "kune" })];
    expect((await new ContentQualityService(prismaWith(rows) as never, {} as never).report()).duplicates.map((pair) => [pair.a.id, pair.b.id])).toEqual([[1791, 1338]]);
    expect((await new ContentQualityService(prismaWith(rows, [{ eventAId: 1338, eventBId: 1791 }]) as never, {} as never).report()).duplicates).toEqual([]);
  });

  it("records 'not a duplicate' in the duplicate queue, in a stable order, and never touches either event", async () => {
    const prisma = prismaWith([]);
    await expect(new ContentQualityService(prisma as never, {} as never).dismissPair(1791, 1338)).resolves.toEqual({ eventAId: 1338, eventBId: 1791, status: "DISMISSED" });
    expect(prisma.eventDuplicateCandidate.upsert).toHaveBeenCalledWith(expect.objectContaining({ where: { eventAId_eventBId: { eventAId: 1338, eventBId: 1791 } }, update: { status: "DISMISSED" } }));
    expect(prisma.event.update).not.toHaveBeenCalled();
    expect(prisma.event.delete).not.toHaveBeenCalled();
  });

  it("leaves an earlier decision in the duplicate queue as it was", async () => {
    const prisma = prismaWith([]);
    prisma.eventDuplicateCandidate.findUnique.mockResolvedValue({ status: "MERGED" });
    (prisma.eventDuplicateCandidate as Record<string, jest.Mock>).update = jest.fn();
    await expect(new ContentQualityService(prisma as never, {} as never).dismissPair(1791, 1338)).resolves.toEqual({ eventAId: 1338, eventBId: 1791, status: "MERGED" });
    expect(prisma.eventDuplicateCandidate.upsert).not.toHaveBeenCalled();
    expect((prisma.eventDuplicateCandidate as Record<string, jest.Mock>).update).not.toHaveBeenCalled();
  });

  it("archives the surplus event of a confirmed duplicate pair, keeps the other, and records the pair as merged", async () => {
    const prisma = prismaWith([]);
    const setStatus = jest.fn().mockResolvedValue({ id: 1791, status: "ARCHIVED" });
    const service = new ContentQualityService(prisma as never, { setEventStatus: setStatus } as never);
    await expect(service.archiveDuplicate({ keepId: 1338, archiveId: 1791 }, 7)).resolves.toEqual({ eventAId: 1338, eventBId: 1791, status: "MERGED", archivedId: 1791 });
    // Through the editor's own status change, so the public pages are revalidated as for any archive.
    expect(setStatus).toHaveBeenCalledWith(1791, "ARCHIVED", 7);
    expect(prisma.eventDuplicateCandidate.upsert).toHaveBeenCalledWith(expect.objectContaining({ where: { eventAId_eventBId: { eventAId: 1338, eventBId: 1791 } }, update: { status: "MERGED", reason: "Duplikat: arhiviran #1791, zadržan #1338 (Kvaliteta sadržaja)" } }));
    expect(prisma.event.delete).not.toHaveBeenCalled();
  });

  it("archives nothing when the pair was already judged different", async () => {
    const prisma = prismaWith([]);
    prisma.eventDuplicateCandidate.findUnique.mockResolvedValue({ status: "DISMISSED" });
    const setStatus = jest.fn();
    await expect(new ContentQualityService(prisma as never, { setEventStatus: setStatus } as never).archiveDuplicate({ keepId: 1338, archiveId: 1791 }, 7)).rejects.toThrow("nisu duplikati");
    expect(setStatus).not.toHaveBeenCalled();
  });

  it("archives again on the same record when the pair is already merged, keeping its reason current", async () => {
    const prisma = prismaWith([]);
    prisma.eventDuplicateCandidate.findUnique.mockResolvedValue({ status: "MERGED" });
    const setStatus = jest.fn().mockResolvedValue({ id: 1791, status: "ARCHIVED" });
    await expect(new ContentQualityService(prisma as never, { setEventStatus: setStatus } as never).archiveDuplicate({ keepId: 1338, archiveId: 1791 }, 7)).resolves.toMatchObject({ status: "MERGED", archivedId: 1791 });
    expect(setStatus).toHaveBeenCalledWith(1791, "ARCHIVED", 7);
    expect(prisma.eventDuplicateCandidate.upsert).toHaveBeenCalledTimes(1);
    expect(prisma.eventDuplicateCandidate.upsert).toHaveBeenCalledWith(expect.objectContaining({ where: { eventAId_eventBId: { eventAId: 1338, eventBId: 1791 } }, update: { status: "MERGED", reason: expect.stringContaining("arhiviran #1791, zadržan #1338") } }));
  });

  it("refuses to archive an event as a duplicate of itself", async () => {
    const setStatus = jest.fn();
    await expect(new ContentQualityService(prismaWith([]) as never, { setEventStatus: setStatus } as never).archiveDuplicate({ keepId: 5, archiveId: 5 }, 7)).rejects.toThrow("samog sebe");
    expect(setStatus).not.toHaveBeenCalled();
  });

  it("refuses a pair of one event, or of an event that does not exist", async () => {
    const prisma = prismaWith([]);
    await expect(new ContentQualityService(prisma as never, {} as never).dismissPair(5, 5)).rejects.toThrow("samog sebe");
    prisma.event.count.mockResolvedValue(1);
    await expect(new ContentQualityService(prisma as never, {} as never).dismissPair(5, 6)).rejects.toThrow("nije pronađen");
    expect(prisma.eventDuplicateCandidate.upsert).not.toHaveBeenCalled();
  });
});
