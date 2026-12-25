import { PrismaClient } from "@prisma/client";
import { AiEventParserService } from "../src/ai-parser/ai-event-parser.service";
import { DuplicatesService } from "../src/duplicates/duplicates.service";
import { EnrichmentService } from "../src/enrichment/enrichment.service";
import { MonitoredSourcesService } from "../src/monitored-sources/monitored-sources.service";
import { politeFetch } from "../src/monitored-sources/source-fetch";

jest.mock("../src/monitored-sources/source-fetch", () => ({ politeFetch: jest.fn(), imageIsReachable: jest.fn(async () => true) }));

/** Opt-in PostgreSQL test of automated discovery: from a public page to the review queue, never past it. */
const databaseUrl = process.env.REVISION_TEST_DATABASE_URL;
if (databaseUrl) {
  const url = new URL(databaseUrl);
  if (url.hostname !== "127.0.0.1" || url.port !== "5442" || url.pathname !== "/revision_qa") throw new Error("Discovery integration tests require the isolated localhost:5442/revision_qa database");
}
const integration = databaseUrl ? describe : describe.skip;
const TOWN = "QA otkrigrad";
const [ONE, TWO] = ["https://qa-otkri-jedan.example.test/dogadanja/", "https://qa-otkri-dva.example.test/kalendar.ics"];

integration("discovering events from public sources, in PostgreSQL", () => {
  const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl || "postgresql://unused" } } });
  const parser = new AiEventParserService();
  const model = { listing: jest.spyOn(parser, "parseListingWithLlm"), batch: jest.spyOn(parser, "parseBatchWithLlm"), windows: jest.spyOn(parser, "parseTextWindowsWithLlm") };
  const enrichment = new EnrichmentService(prisma as never, {} as never, { revalidate: jest.fn(async () => true) } as never, parser);
  const service = new MonitoredSourcesService(prisma as never, parser, new DuplicatesService(prisma as never), undefined, enrichment);
  const pages = new Map<string, { body: string; contentType?: string; bytes?: Buffer }>();
  const fetched: string[] = [];

  const day = (days: number, hour = "19:00") => `${new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10)}T${hour}:00`;
  const event = (name: string, startDate: string, over: object = {}) => ({ "@type": "Event", name, startDate, url: `${new URL(ONE).origin}/${encodeURIComponent(name)}`, description: `${name} u organizaciji grada, s bogatim programom za sve posjetitelje.`,
    image: `${new URL(ONE).origin}/${name.length}.jpg`, location: { name: "Dom kulture", address: { streetAddress: "Trg 1", addressLocality: TOWN } }, ...over });
  const jsonLd = (...events: object[]) => ({ body: `<html><body><h1>Događanja</h1><script type="application/ld+json">${JSON.stringify(events)}</script></body></html>` });
  const watch = (url: string, over: object = {}) => prisma.monitoredSource.create({ data: { name: `QA ${new URL(url).host}`, url, sourceType: "LISTING_PAGE", nextCheckAt: new Date(Date.now() + 86_400_000), ...over } });
  const check = async (id: number) => {
    await prisma.monitoredSource.update({ where: { id }, data: { contentFingerprint: null } });
    await service.runNow(id);
    const job = await prisma.ingestionJob.findFirstOrThrow({ where: { type: "SOURCE_CHECK", payload: { path: ["monitoredSourceId"], equals: id } }, orderBy: { id: "desc" } });
    return { status: job.status, error: job.error, result: job.result as { outcome: string; counts: Record<string, number>; partial: boolean; ai: { calls: number; postponed: number }; eventSourceId?: number } };
  };
  const cards = async () => (await prisma.eventSource.findMany({ where: { type: "SCRAPE_DISCOVERY", sourceUrl: { startsWith: "https://qa-otkri-" } }, orderBy: { id: "asc" } }))
    .flatMap((row) => (row.parsedJson as { candidates: { title: string; priceText: string; warnings: string[]; _existingEventId?: number; venueName: string; city: string; _alsoAt?: string[] }[] }).candidates);
  let place: { cityId: number; countyId: number; regionId: number; categoryId: number };
  const published = (title: string, startsAt: string, over: object = {}) => prisma.event.create({ data: { title, slug: `qa-otkri-${Math.random().toString(36).slice(2)}`, description: "Opis.", startsAt: new Date(`${startsAt}+01:00`), status: "PUBLISHED", publishedAt: new Date(), cityName: TOWN, address: "Trg 1", ...place, ...over } as never });

  const clean = async () => {
    const own = { startsWith: "https://qa-otkri-" };
    const ids = (await prisma.monitoredSource.findMany({ where: { url: own }, select: { id: true } })).map((row) => row.id);
    for (const id of ids) await prisma.ingestionJob.deleteMany({ where: { payload: { path: ["monitoredSourceId"], equals: id } } });
    await prisma.discoveredEvent.deleteMany({ where: { sourceScope: { startsWith: "qa-otkri-" } } });
    await prisma.monitoredSource.deleteMany({ where: { url: own } });
    await prisma.eventSource.deleteMany({ where: { sourceUrl: own } });
    await prisma.event.deleteMany({ where: { cityName: TOWN } });
  };

  beforeAll(async () => {
    const regionId = (await prisma.region.upsert({ where: { slug: "slavonija-i-baranja" }, update: {}, create: { name: "Slavonija i Baranja", slug: "slavonija-i-baranja" } })).id;
    const countyId = (await prisma.county.upsert({ where: { slug: "qa-otkri" }, update: {}, create: { name: "QA otkri", slug: "qa-otkri", regionId } })).id;
    const cityId = (await prisma.city.upsert({ where: { slug: "qa-otkrigrad" }, update: {}, create: { name: TOWN, slug: "qa-otkrigrad", countyId } })).id;
    const categoryId = (await prisma.category.upsert({ where: { slug: "qa-otkri" }, update: {}, create: { name: "QA otkri", slug: "qa-otkri" } })).id;
    const far = await prisma.region.upsert({ where: { slug: "qa-otkri-daleko" }, update: {}, create: { name: "QA daleko", slug: "qa-otkri-daleko" } });
    const farCounty = await prisma.county.upsert({ where: { slug: "qa-otkri-daleko" }, update: {}, create: { name: "QA daleko", slug: "qa-otkri-daleko", regionId: far.id } });
    await prisma.city.upsert({ where: { slug: "qa-dalekograd" }, update: {}, create: { name: "QA dalekograd", slug: "qa-dalekograd", countyId: farCounty.id } });
    place = { cityId, countyId, regionId, categoryId };
    await clean();
  });
  beforeEach(() => {
    pages.clear(); fetched.length = 0;
    process.env.DISCOVERY_AI_DAILY_USD = "1000";
    for (const spy of Object.values(model)) spy.mockReset().mockRejectedValue(new Error("a model call this test did not expect"));
    (politeFetch as jest.Mock).mockReset().mockImplementation(async (url: string) => {
      fetched.push(url);
      const page = pages.get(url);
      return page ? { outcome: "ok", httpStatus: 200, contentType: "text/html", etag: null, lastModified: null, finalUrl: url, ...page } : { outcome: "error", error: "HTTP 404", httpStatus: 404 };
    });
  });
  afterEach(async () => { delete process.env.DISCOVERY_AI_DAILY_USD; await clean(); });
  afterAll(async () => {
    await prisma.city.deleteMany({ where: { slug: { in: ["qa-otkrigrad", "qa-dalekograd"] } } });
    await prisma.county.deleteMany({ where: { slug: { startsWith: "qa-otkri" } } });
    await prisma.region.deleteMany({ where: { slug: "qa-otkri-daleko" } });
    await prisma.category.deleteMany({ where: { slug: "qa-otkri" } });
    await prisma.$disconnect();
  });

  it("queues what is new, sets aside what is over or elsewhere, publishes nothing and asks no model", async () => {
    pages.set(ONE, jsonLd(event("Koncert puhačkog orkestra", day(9)), event("Zimski sajam", day(12)), event("Prošlogodišnji doček", day(-20)),
      event("Festival na moru", day(15), { location: { name: "Riva", address: { addressLocality: "QA dalekograd" } } })));
    const { id } = await watch(ONE);
    const before = await prisma.event.count();

    expect((await check(id)).result).toMatchObject({ outcome: "changed", counts: { new: 2, expired: 1, irrelevant: 1, existing: 0 }, ai: { calls: 0 } });
    expect((await cards()).map((card) => card.title)).toEqual(["Koncert puhačkog orkestra", "Zimski sajam"]);
    expect(await prisma.event.count()).toBe(before);

    // The same page again: nothing new, and no second card.
    expect((await check(id)).result.counts).toMatchObject({ new: 0, known: 2 });
    expect(await cards()).toHaveLength(2);
    expect((await service.list()).find((source) => source.id === id)?.stats).toMatchObject({ checks: 2, failed: 0, found: 2, waiting: 2, costUsd: 0 });
  });

  it("offers what the source adds to an event we have, and shows no second card for it", async () => {
    const own = await published("Koncert puhačkog orkestra", day(9));
    pages.set(ONE, jsonLd(event("Koncert puhačkog orkestra", day(9), { offers: { price: "7", priceCurrency: "EUR" } })));
    const { id } = await watch(ONE);

    expect((await check(id)).result.counts).toMatchObject({ new: 0, existing: 1 });
    expect(await cards()).toHaveLength(0);
    expect(await prisma.event.findUniqueOrThrow({ where: { id: own.id } })).toMatchObject({ priceText: null, updatedAt: own.updatedAt });
    expect(await prisma.contentFinding.findMany({ where: { eventId: own.id, field: "priceText" } })).toMatchObject([{ status: "SUGGESTED" }]);
    expect(await prisma.discoveredEvent.findFirst({ where: { importedEventId: own.id } })).toMatchObject({ timesQueued: 0, monitoredSourceId: id });
    expect((await check(id)).result.counts).toMatchObject({ existing: 0, known: 1 });
  });

  it("completes a card waiting from another source instead of adding a second one", async () => {
    pages.set(ONE, jsonLd(event("Maškare u gradu", day(20), { description: "" })));
    const compact = day(20).replace(/[-:]/g, "");
    pages.set(TWO, { contentType: "text/calendar", body: `BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nSUMMARY:Maškare u gradu\r\nDTSTART;TZID=Europe/Zagreb:${compact}\r\nLOCATION:Dom kulture\\, Trg 1\\, ${TOWN}\r\nDESCRIPTION:Povorka kreće ispred škole.\r\nEND:VEVENT\r\nEND:VCALENDAR` });
    const [one, two] = [await watch(ONE), await watch(TWO, { cityName: TOWN })];
    await check(one.id);

    expect((await check(two.id)).result.counts).toMatchObject({ new: 0, duplicates: 1 });
    expect(await cards()).toMatchObject([{ title: "Maškare u gradu", description: "Povorka kreće ispred škole." }]);
    expect((await check(two.id)).result.counts).toMatchObject({ new: 0, duplicates: 0, known: 1 });
  });

  it("shows both cards, with a hint, when two sources may mean different events", async () => {
    pages.set(ONE, jsonLd(event("Božićna radionica izrade ukrasa", day(9))));
    const other = ONE.replace("jedan", "tri");
    pages.set(other, jsonLd(event("Božićna radionica izrade ukrasa", day(9), { url: `${other}1`, location: { name: "Gradska knjižnica", address: { streetAddress: "Školska 4", addressLocality: TOWN } } })));
    await check((await watch(ONE)).id);
    expect((await check((await watch(other)).id)).result.counts).toMatchObject({ new: 1, duplicates: 0 });
    expect((await cards())[1].warnings.join(" ")).toContain("Možda isti događaj već čeka pregled iz drugog izvora");
  });

  it("reads the rest of a page that marks up only its featured event", async () => {
    const rest = { ...(parser.extractJsonLdEvents(jsonLd(event("Lutkarska predstava za djecu", day(11))).body, ONE)!) };
    const same = parser.extractJsonLdEvents(jsonLd(event("Koncert puhačkog orkestra", day(9))).body, ONE)!;
    model.listing.mockResolvedValue({ result: { ...rest, candidates: [...same.candidates, ...rest.candidates] }, stats: { windowsTotal: 1, windowsParsed: 1, charsRead: 1, charsRecovered: 0, reason: "fits", mergedDuplicates: 0 } } as never);
    pages.set(ONE, { body: jsonLd(event("Koncert puhačkog orkestra", day(9))).body.replace("<body>", `<body><main>${"<p>Lutkarska predstava za djecu u dvorani doma kulture.</p>".repeat(40)}</main>`) });
    const { id } = await watch(ONE);
    expect((await check(id)).result.counts).toMatchObject({ new: 2 });
    expect((await cards()).map((card) => card.title)).toEqual(["Koncert puhačkog orkestra", "Lutkarska predstava za djecu"]);
  });

  it("gives an event the town and hall of its source when the page names neither", async () => {
    pages.set(ONE, jsonLd(event("Ježeva kućica", day(8), { location: undefined })));
    const { id } = await watch(ONE, { cityName: TOWN, venueName: "Gradsko kazalište" });
    await check(id);
    expect(await cards()).toMatchObject([{ city: TOWN, venueName: "Gradsko kazalište" }]);
  });

  it("reads further pages, and says so when a list goes on past them", async () => {
    const page = (n: number) => ({ body: jsonLd(event(`Koncert broj ${["prvi", "drugi", "treći", "četvrti"][n - 1]}`, day(8 + n))).body.replace("</h1>", `</h1><a rel="next" href="/dogadanja/page/${n + 1}/">»</a>`) });
    pages.set(ONE, page(1));
    for (const n of [2, 3, 4]) pages.set(`${ONE}page/${n}/`, page(n));
    const { id } = await watch(ONE);
    expect((await check(id)).result).toMatchObject({ counts: { new: 3 }, partial: true, pages: 3 });
  });

  it("puts reading off when the budget is spent, without calling it a failure or read", async () => {
    process.env.DISCOVERY_AI_DAILY_USD = "0";
    pages.set(ONE, { body: `<html><body><main>Koncert 8. siječnja 2027. u 19:00, ${TOWN}.</main></body></html>` });
    const { id } = await watch(ONE);
    expect(await check(id)).toMatchObject({ status: "DONE", result: { outcome: "postponed", counts: { new: 0 }, ai: { calls: 0 } } });
    const source = await prisma.monitoredSource.findUniqueOrThrow({ where: { id } });
    expect(source).toMatchObject({ consecutiveFailures: 0, contentFingerprint: null, lastFullParseAt: null });
    expect(source.nextCheckAt.getTime() - Date.now()).toBeLessThanOrEqual(6 * 3_600_000);
  });

  it("reads a poster once, and never pays for the same file again", async () => {
    pages.set(ONE, { body: "", contentType: "image/jpeg", bytes: Buffer.from([0xff, 0xd8, 1, 2, 3]) });
    const candidate = { title: "Seoska zabava", description: "Zabava s tamburašima u društvenom domu.", startsAt: new Date(`${day(18)}+01:00`).toISOString(), endsAt: "", venueName: "Društveni dom", address: "", city: TOWN, county: "", region: "", category: "zabava", isFree: null, priceText: "", ticketUrl: "", sourceUrl: "", organizerName: "", imageUrl: "", confidence: 0.8, missingFields: [], warnings: [] };
    model.batch.mockResolvedValue({ sourceType: "batch", candidates: [candidate] } as never);
    const { id } = await watch(ONE);
    await check(id);
    await check(id);
    expect(model.batch).toHaveBeenCalledTimes(1);
    expect(await cards()).toMatchObject([{ title: "Seoska zabava", city: TOWN }]);
  });

  it("refuses to watch one page twice", async () => {
    await service.create({ name: "QA", url: ONE } as never);
    await expect(service.create({ name: "QA opet", url: ONE.replace("https://", "http://www.").replace(/\/$/, "") } as never)).rejects.toThrow("već prati");
  });
});
