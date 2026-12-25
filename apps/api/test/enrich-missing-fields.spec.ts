import { DuplicatesService } from "../src/duplicates/duplicates.service";
import { MonitoredSourcesService } from "../src/monitored-sources/monitored-sources.service";
import { AiBudget } from "../src/monitored-sources/ai-budget";
import type { ParsedEventCandidate, ParsedSourceResult } from "../src/ai-parser/ai-event-parser.service";

jest.mock("../src/monitored-sources/source-fetch", () => ({
  politeFetch: jest.fn(),
  imageIsReachable: jest.fn().mockResolvedValue(false),
}));
import { politeFetch } from "../src/monitored-sources/source-fetch";

/**
 * What a candidate says is missing after its detail page has been read.
 *
 * A cinema's weekly programme gives every film its screening times, but no
 * poster or synopsis, so each film's own page is fetched for those. The film
 * page has no screening times at all, and its parse rightly reports
 * `startsAt` as missing. The merged candidate keeps the listing's times, yet
 * it used to take the detail page's `missingFields` wholesale: every film
 * arrived in the review queue claiming a start it had, and a listing
 * candidate missing its city lost that flag whenever the detail page had one
 * (the merge never copies the city across). Observed on 2026-12-19: 13 of 13
 * enrichment parses of a weekly cinema programme reported `startsAt` missing,
 * while all 7 resulting candidates had a start.
 */

const LISTING = "https://kino-primjer.hr/tjedni-pregled/";

const candidate = (over: Partial<ParsedEventCandidate>): ParsedEventCandidate => ({
  title: "Film",
  description: "",
  startsAt: "2027-11-18T18:40:00+01:00",
  endsAt: "",
  venueName: "Kino Urania",
  address: "",
  city: "Osijek",
  county: "",
  region: "",
  category: "film",
  isFree: false,
  priceText: "",
  ticketUrl: "",
  sourceUrl: "",
  organizerName: "",
  imageUrl: "",
  confidence: 0.6,
  missingFields: [],
  warnings: [],
  ...over,
});

const slug = (title: string) => title.toLowerCase().replace(/\s+/g, "-");

async function checkListing(listing: ParsedEventCandidate[], detailFor: (title: string) => ParsedEventCandidate) {
  const stored: Record<string, unknown>[] = [];
  const nothing = { findMany: async () => [], findUnique: async () => null, updateMany: async () => ({ count: 0 }) };
  const prisma = {
    discoveredSourceItem: { findUnique: async () => null, upsert: async () => ({ status: "NEW", createdAt: new Date(0), updatedAt: new Date(0) }), updateMany: async () => ({ count: 0 }) },
    discoveredEvent: { ...nothing, upsert: async () => ({}), update: async () => ({}) },
    monitoredSource: { update: async () => ({}) },
    event: nothing,
    city: { findMany: async () => [] },
    eventSource: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        stored.push(data);
        return { id: stored.length, ...data };
      },
      findMany: async () => [],
    },
    detailPageCache: nothing,
    ingestionJob: { create: async () => ({ id: 1 }), update: async () => ({}) },
  };
  const result = (): ParsedSourceResult => ({ sourceUrl: LISTING, sourceType: "batch", candidates: listing.map((c) => ({ ...c })) });
  const detailTitle = (url: string) => listing.find((c) => url.endsWith(`/film/${slug(c.title)}`))?.title;
  const parser = {
    extractEventSubLinks: () => [],
    extractAllPageLinks: () => listing.map((c) => `https://kino-primjer.hr/film/${slug(c.title)}`),
    extractEmbeddedEvents: () => null,
    extractJsonLdEvents: () => null,
    textForFingerprint: (html: string) => html,
    crawlListingSubPages: async () => ({ subTexts: [], totalFound: 0, fetched: 0 }),
    parseListingWithLlm: async () => ({
      result: result(),
      stats: { windowsTotal: 1, windowsParsed: 1, charsRead: 0, charsRecovered: 0, reason: "fits" as const, mergedDuplicates: 0 },
    }),
    parseBatchWithLlm: async ({ sourceUrl }: { sourceUrl?: string }) => {
      const title = detailTitle(sourceUrl ?? "");
      return title ? { sourceUrl, sourceType: "single", candidates: [detailFor(title)] } : result();
    },
  };
  const service = new MonitoredSourcesService(prisma as never, parser as never, new DuplicatesService(null as never));
  await (service as never as { processListingPage(s: { id: number; url: string }, h: string, b: AiBudget): Promise<unknown> })
    .processListingPage({ id: 1, url: LISTING }, "<html><body>raspored</body></html>", new AiBudget(0));
  const candidates = stored.flatMap((row) => (row.parsedJson as ParsedSourceResult).candidates);
  return { stored, byTitle: (title: string) => candidates.find((c) => c.title === title) };
}

describe("missing fields after enrichment", () => {
  const fetchMock = politeFetch as jest.MockedFunction<typeof politeFetch>;

  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockImplementation(async (url: string) => ({ outcome: "ok" as const, httpStatus: 200, body: `<html><head><meta property="og:description" content="Sinopsis filma dovoljno dug za karticu."><meta property="og:image" content="/plakati/${url.split("/").pop()}.jpg"></head><body>${url}</body></html>`, etag: null, lastModified: null, finalUrl: url }));
  });
  afterEach(() => jest.clearAllMocks());

  // The film page: a synopsis and a poster, and no screening times.
  const filmPage = (title: string) => candidate({
    title,
    startsAt: "",
    description: "Sinopsis filma dovoljno dug za karticu.",
    imageUrl: `https://kino-primjer.hr/plakati/${slug(title)}.jpg`,
    missingFields: ["startsAt"],
  });

  it("does not report a start as missing when the listing supplied it", async () => {
    const { byTitle } = await checkListing([candidate({ title: "Ocevina Fatherland" })], filmPage);

    const film = byTitle("Ocevina Fatherland")!;
    expect(film.description).toBe("Sinopsis filma dovoljno dug za karticu.");
    expect(film.startsAt).toBe("2027-11-18T18:40:00+01:00");
    expect(film.missingFields).not.toContain("startsAt");
  });

  it("keeps a missing city flagged when the detail page reports something else missing", async () => {
    // The film page has the city but no times; the listing has the times but
    // no city. The merge copies neither city nor flag from the detail page.
    const { byTitle } = await checkListing(
      [candidate({ title: "Dina Treci Dio", city: "", missingFields: ["city"] })],
      filmPage,
    );

    const film = byTitle("Dina Treci Dio")!;
    expect(film.city).toBe("");
    expect(film.missingFields).toEqual(["city"]);
  });

  it("keeps a flag on a field the merge did not fill, even when the field holds a fallback value", async () => {
    // Normalisation writes "ostalo" into an unknown category, so the value is
    // never empty: only the flag says the category was not actually found.
    const { byTitle, stored } = await checkListing(
      [candidate({ title: "Nepoznata Kategorija Film", category: "ostalo", missingFields: ["category"] })],
      filmPage,
    );

    expect(byTitle("Nepoznata Kategorija Film")!.missingFields).toEqual(["category"]);
    expect(stored[0].status).toBe("NEEDS_REVIEW");
  });

  it("flags a required field that is still empty after the merge, even if neither page flagged it", async () => {
    const { byTitle, stored } = await checkListing(
      [candidate({ title: "Grad Nije Naveden", city: "", missingFields: [] })],
      (title) => ({ ...filmPage(title), city: "Osijek", missingFields: [] }),
    );

    expect(byTitle("Grad Nije Naveden")!.missingFields).toEqual(["city"]);
    expect(stored[0].status).toBe("NEEDS_REVIEW");
  });

  it("clears a start the detail page supplied, and keeps flags for what is still empty", async () => {
    const { byTitle } = await checkListing(
      [candidate({ title: "Zimska Bajka Premijera", startsAt: "", city: "", missingFields: ["startsAt", "city"] })],
      (title) => ({ ...filmPage(title), startsAt: "2027-11-19T17:00:00+01:00", missingFields: [] }),
    );

    const film = byTitle("Zimska Bajka Premijera")!;
    expect(film.startsAt).toBe("2027-11-19T17:00:00+01:00");
    expect(film.missingFields).toEqual(["city"]);
  });
});
