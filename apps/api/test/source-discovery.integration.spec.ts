import { BadGatewayException } from "@nestjs/common";
import { discoveryKeysOf } from "../src/monitored-sources/discovery-identity";
import { PrismaClient } from "@prisma/client";
import { AiEventParserService } from "../src/ai-parser/ai-event-parser.service";
import { DuplicatesService } from "../src/duplicates/duplicates.service";
import { EnrichmentService } from "../src/enrichment/enrichment.service";
import { forgetSpendingForTests } from "../src/monitored-sources/ai-budget";
import { MonitoredSourcesService } from "../src/monitored-sources/monitored-sources.service";
import { politeFetch } from "../src/monitored-sources/source-fetch";

jest.mock("../src/monitored-sources/source-fetch", () => ({ ...jest.requireActual("../src/monitored-sources/source-fetch"), politeFetch: jest.fn(), imageIsReachable: jest.fn(async () => true) }));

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
  const readListing = parser.parseListingWithLlm.bind(parser);
  const model = { listing: jest.spyOn(parser, "parseListingWithLlm"), batch: jest.spyOn(parser, "parseBatchWithLlm"), windows: jest.spyOn(parser, "parseTextWindowsWithLlm") };
  const enrichment = new EnrichmentService(prisma as never, {} as never, { revalidate: jest.fn(async () => true) } as never, parser);
  const service = new MonitoredSourcesService(prisma as never, parser, new DuplicatesService(prisma as never), undefined, enrichment);
  const pages = new Map<string, { body: string; contentType?: string; bytes?: Buffer }>();
  const fetched: string[] = [];
  const down = new Set<string>();

  const day = (days: number, hour = "19:00") => `${new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10)}T${hour}:00`;
  const event = (name: string, startDate: string, over: object = {}) => ({ "@type": "Event", name, startDate, url: `${new URL(ONE).origin}/${encodeURIComponent(name)}`, description: `${name} u organizaciji grada, s bogatim programom za sve posjetitelje.`,
    image: `${new URL(ONE).origin}/${name.length}.jpg`, location: { name: "Dom kulture", address: { streetAddress: "Trg 1", addressLocality: TOWN } }, ...over });
  const jsonLd = (...events: object[]) => ({ body: `<html><body><h1>Događanja</h1><script type="application/ld+json">${JSON.stringify(events)}</script></body></html>` });
  const watch = (url: string, over: object = {}) => prisma.monitoredSource.create({ data: { name: `QA ${new URL(url).host}`, url, sourceType: "LISTING_PAGE", nextCheckAt: new Date(Date.now() + 86_400_000), ...over } });
  const check = async (id: number) => {
    await prisma.monitoredSource.update({ where: { id }, data: { contentFingerprint: null } });
    await service.runNow(id);
    const job = await prisma.ingestionJob.findFirstOrThrow({ where: { type: "SOURCE_CHECK", payload: { path: ["monitoredSourceId"], equals: id } }, orderBy: { id: "desc" } });
    if (job.status !== "DONE") throw new Error(`the check failed: ${job.error}`);
    return { status: job.status, error: job.error, result: job.result as { outcome: string; counts: Record<string, number>; partial: boolean; unread: number; toRetry: number; ai: { calls: number; postponed: number }; eventSourceId?: number } };
  };
  const cards = async () => (await prisma.eventSource.findMany({ where: { type: "SCRAPE_DISCOVERY", sourceUrl: { startsWith: "https://qa-otkri-" } }, orderBy: { id: "asc" } }))
    .flatMap((row) => (row.parsedJson as { candidates: { title: string; startsAt: string; description: string; priceText: string; warnings: string[]; _existingEventId?: number; venueName: string; city: string; missingFields: string[]; _alsoAt?: string[]; _discoveryKey?: string; _alsoKeys?: string[] }[] }).candidates);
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
    pages.clear(); down.clear(); fetched.length = 0;
    process.env.DISCOVERY_AI_DAILY_USD = "1000";
    forgetSpendingForTests();
    for (const spy of Object.values(model)) spy.mockReset().mockRejectedValue(new Error("a model call this test did not expect"));
    (politeFetch as jest.Mock).mockReset().mockImplementation(async (url: string) => {
      fetched.push(url);
      if (down.has(url)) return { outcome: "error", error: "HTTP 503", httpStatus: 503 };
      const page = pages.get(url);
      return page ? { outcome: "ok", httpStatus: 200, contentType: "text/html", etag: null, lastModified: null, finalUrl: url, ...page } : { outcome: "error", error: "HTTP 404", httpStatus: 404 };
    });
  });
  afterEach(async () => { delete process.env.DISCOVERY_AI_DAILY_USD; delete process.env.DISCOVERY_AI_CHECK_USD; await clean(); });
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
    model.listing.mockImplementation(readListing);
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

  const read = (title: string, startsAt: string, over: object = {}) => ({ title, description: `${title} u organizaciji grada.`, startsAt: startsAt && new Date(`${startsAt}+01:00`).toISOString(), endsAt: "", venueName: "Dom kulture", address: "Trg 1", city: TOWN, county: "", region: "", category: "zabava", isFree: null, priceText: "", ticketUrl: "", sourceUrl: "", organizerName: "", imageUrl: "", confidence: 0.8, missingFields: startsAt ? [] : ["startsAt"], warnings: [], ...over });
  const poster = (n: number) => ({ body: "", contentType: "image/jpeg", bytes: Buffer.from([0xff, 0xd8, n]) });
  const decide = (title: string, data: object) => prisma.discoveredEvent.updateMany({ where: { title, sourceScope: { startsWith: "qa-otkri-" } }, data });
  const source = (id: number) => prisma.monitoredSource.findUniqueOrThrow({ where: { id } });

  it("keeps the events of one programme apart, and shows the one added to it later", async () => {
    pages.set(ONE, poster(1));
    model.batch.mockResolvedValueOnce({ sourceType: "batch", candidates: [read("Izložba keramike", day(18, "18:00")), read("Turnir u šahu", day(18, "18:00"))] } as never);
    const { id } = await watch(ONE);
    expect((await check(id)).result.counts).toMatchObject({ new: 2 });
    const own = await published("Izložba keramike", day(18, "18:00"));
    await decide("Izložba keramike", { importedEventId: own.id });
    pages.set(ONE, poster(2));
    model.batch.mockResolvedValueOnce({ sourceType: "batch", candidates: [read("Izložba keramike", day(18, "18:00")), read("Turnir u šahu", day(18, "18:00")), read("Večer poezije", day(18, "18:00"))] } as never);
    expect((await check(id)).result.counts).toMatchObject({ new: 1, known: 2 });
    expect((await cards()).map((card) => card.title)).toEqual(["Izložba keramike", "Turnir u šahu", "Večer poezije"]);
  });

  it("dates an undated entry from its own page, and does not take the next edition for the last one", async () => {
    const own = `${new URL(ONE).origin}/pub-kviz-u-gradu`;
    pages.set(ONE, jsonLd(event("Pub kviz u gradu", "", { startDate: undefined, url: own })));
    pages.set(own, jsonLd(event("Pub kviz u gradu", day(6), { url: own })));
    const { id } = await watch(ONE);
    expect((await check(id)).result.counts).toMatchObject({ new: 1 });
    expect((await check(id)).result.counts).toMatchObject({ new: 0, known: 1 });
    expect(fetched.filter((url) => url === own)).toHaveLength(1);

    await decide("Pub kviz u gradu", { ignoredAt: new Date() });
    pages.set(own, jsonLd(event("Pub kviz u gradu", day(36), { url: own })));
    await prisma.discoveredSourceItem.updateMany({ where: { monitoredSourceId: id }, data: { parsedDetail: { startsAt: new Date(Date.now() - 86_400_000).toISOString(), title: "Pub kviz u gradu", _readAt: new Date().toISOString() } } });
    expect((await check(id)).result.counts).toMatchObject({ new: 1 });
  });

  it("holds an undated entry back while its own page is down, and comes back for it", async () => {
    const own = `${new URL(ONE).origin}/pub-kviz-u-gradu`;
    pages.set(ONE, jsonLd(event("Pub kviz u gradu", "", { startDate: undefined, url: own })));
    const { id } = await watch(ONE);
    down.add(own);
    expect((await check(id)).result).toMatchObject({ counts: { new: 0, failures: 1, expired: 0, irrelevant: 0 }, toRetry: 1 });
    expect(await source(id)).toMatchObject({ contentFingerprint: null, lastFullParseAt: null });
    down.clear();
    pages.set(own, jsonLd(event("Pub kviz u gradu", day(6), { url: own })));
    expect((await check(id)).result.counts).toMatchObject({ new: 1 });
    expect(await source(id)).toMatchObject({ contentFingerprint: expect.any(String) });
  });

  it("reads a list longer than one check may pay for over several, each part once", async () => {
    model.listing.mockImplementation(readListing);
    const names = ["Prvi", "Drugi", "Treći", "Četvrti", "Peti", "Šesti", "Sedmi"].map((name) => `${name} seoski sijelo`);
    const paragraphs = names.map((name, n) => `<p>${name}, ${day(10 + n).slice(0, 10)} u 19 sati. ${"Program traje cijelu večer. ".repeat(800)}</p>`);
    pages.set(ONE, { body: `<html><body><main>${paragraphs.join("")}</main></body></html>` });
    process.env.DISCOVERY_AI_CHECK_USD = "0.15";
    model.batch.mockImplementation(async (input) => {
      const { preparedText, telemetry } = input as unknown as { preparedText: string; telemetry: { onUsage: (use: object) => void } };
      telemetry.onUsage({ model: "claude-haiku-4-5", usage: { input_tokens: 0, output_tokens: 10_000 } });
      return { sourceType: "batch", candidates: names.flatMap((name, n) => (preparedText.includes(name) ? [read(name, day(10 + n))] : [])) } as never;
    });
    const { id } = await watch(ONE);
    const first = (await check(id)).result;
    expect(first).toMatchObject({ outcome: "postponed", counts: { new: 3 } });
    expect((await source(id)).nextCheckAt.getTime() - Date.now()).toBeLessThanOrEqual(6 * 3_600_000);
    expect((await service.list()).find((row) => row.id === id)?.stats.last).toMatchObject({ outcome: "postponed", partial: false });
    await check(id);
    expect((await check(id)).result).toMatchObject({ outcome: "changed", partial: false });
    expect((await cards()).map((card) => card.title).sort()).toEqual([...names].sort());
    expect(model.batch).toHaveBeenCalledTimes(names.length);
  });

  it("shows an editor what a source changed about an event we have", async () => {
    const [a, b] = [day(9), day(16)];
    const own = await published("Ježeva kućica", a, { occurrences: { create: [{ startsAt: new Date(`${a}+01:00`) }, { startsAt: new Date(`${b}+01:00`) }] } });
    const show = (days: string[], over: object = {}) => jsonLd(event("Ježeva kućica", days[0], { subEvent: days.map((startDate) => ({ startDate })), ...over }));
    pages.set(ONE, show([a, b]));
    const { id } = await watch(ONE);
    expect((await check(id)).result.counts).toMatchObject({ existing: 1, new: 0 });
    pages.set(ONE, show([a, b, day(23)]));
    expect((await check(id)).result.counts).toMatchObject({ new: 1 });
    pages.set(ONE, show([a, b, day(23)], { name: "OTKAZANO: Ježeva kućica" }));
    expect((await check(id)).result.counts).toMatchObject({ new: 1 });
    const shown = await cards();
    expect(shown.map((card) => card._existingEventId)).toEqual([own.id, own.id]);
    expect(shown[0].warnings.join(" ")).toContain(`Razlika prema događaju #${own.id}: termin.`);
    expect(shown[1].warnings.join(" ")).toContain("otkazano");
    // Told once.
    expect((await check(id)).result.counts).toMatchObject({ new: 0 });
  });

  it("tells a waiting card what changed at its source", async () => {
    pages.set(ONE, jsonLd(event("Zimski sajam", day(12), { offers: { price: "5" } })));
    const { id } = await watch(ONE);
    await check(id);
    pages.set(ONE, jsonLd(event("Zimski sajam", day(12), { offers: { price: "8" }, name: "Zimski sajam - OTKAZANO" })));
    await check(id);
    const [card, ...more] = await cards();
    expect(more).toEqual([]);
    expect(card.warnings.join(" ")).toContain("Izvor je u međuvremenu promijenio podatke: prema izvoru je otkazano; cijena „8");
  });

  it("tells the card of an event what another source later says about it, and remembers one decision for both", async () => {
    pages.set(ONE, jsonLd(event("Zimski sajam", day(12))));
    pages.set(TWO, jsonLd(event("Zimski sajam", day(12), { url: `${TWO}sajam` })));
    const [one, two] = [await watch(ONE), await watch(TWO)];
    await check(one.id);
    expect((await check(two.id)).result.counts).toMatchObject({ duplicates: 1 });
    pages.set(TWO, jsonLd(event("Zimski sajam", day(12), { url: `${TWO}sajam`, eventStatus: "https://schema.org/EventCancelled" })));
    await check(two.id);
    const [card, ...more] = await cards();
    expect(more).toEqual([]);
    expect(card.warnings.join(" ")).toContain("prema izvoru je otkazano");
    const known = await prisma.discoveredEvent.findMany({ where: { title: "Zimski sajam", sourceScope: { startsWith: "qa-otkri-" } } });
    expect(known.map((row) => row.identityKey).sort()).toEqual(discoveryKeysOf(card).sort());
  });

  it("shows a cancellation that may be about an event we have", async () => {
    await published("Kune", day(9), { address: "Trg Ante Starčevića 2" });
    pages.set(ONE, jsonLd(event("OTKAZANO: Kune", day(9), { location: { name: "Korzo", address: { addressLocality: TOWN } } }), event("OTKAZANO: Nepoznati sastav", day(10))));
    expect((await check((await watch(ONE)).id)).result.counts).toMatchObject({ new: 1, irrelevant: 1 });
  });

  it("goes on past a part the model cannot read, and does not buy it again", async () => {
    const part = (n: number) => `Koncert ${n}, ${day(n + 5).slice(8, 10)}.${day(n + 5).slice(5, 7)}.${day(n + 5).slice(0, 4)}. ${"Program i opis događanja. ".repeat(900)}`;
    pages.set(ONE, { body: `<html><body>${[1, 2, 3].map((n) => `<p>${part(n)}</p>`).join("")}</body></html>` });
    model.listing.mockImplementation(readListing);
    model.batch.mockImplementation(async (input) => {
      // Each part opens with the first line of the page, so the last name is its own.
      const n = Number([...((input as { preparedText?: string }).preparedText ?? "").matchAll(/Koncert (\d)/g)].at(-1)?.[1]);
      if (n === 2) throw new BadGatewayException("nečitljivo");
      return { sourceUrl: ONE, sourceType: "single", candidates: [read(`Koncert ${n}`, day(n + 5))] } as unknown as Awaited<ReturnType<typeof parser.parseBatchWithLlm>>;
    });
    const { id } = await watch(ONE);
    const { result } = await check(id);
    expect(result).toMatchObject({ partial: true, counts: { new: 2, failures: 1 } });
    const calls = model.batch.mock.calls.length;
    await prisma.monitoredSource.update({ where: { id }, data: { lastFullParseAt: null } });
    expect((await check(id)).result).toMatchObject({ partial: true });
    expect(model.batch).toHaveBeenCalledTimes(calls);
  });

  it("does not take a second showing for the one we have, nor a day for an hour", async () => {
    await published("Čudesna šuma", day(9, "18:00"), { address: "Trg 1" });
    pages.set(ONE, jsonLd(event("Čudesna šuma", day(9, "18:00")), event("Čudesna šuma", day(9, "18:30"), { url: `${ONE}drugo` })));
    const { id } = await watch(ONE);
    expect((await check(id)).result.counts).toMatchObject({ existing: 1, new: 1 });
    expect(await cards()).toMatchObject([{ startsAt: `${day(9, "18:30")}+01:00` }]);
  });

  it("keeps apart events at one place and hour whose names differ in a word that matters", async () => {
    await published("Kino Urania dječji film Snježna kraljica", day(9, "18:00"), { address: "Trg 1" });
    pages.set(ONE, jsonLd(event("Kino Urania dječji film Snježna družina", day(9, "18:00")), event("Kino Urania dječji film Ledena družina", day(9, "18:00"))));
    expect((await check((await watch(ONE)).id)).result.counts).toMatchObject({ new: 2, existing: 0, duplicates: 0 });
    pages.set(TWO, jsonLd(event("Kino Urania dječji film Ledena bajka", day(9, "18:00"))));
    expect((await check((await watch(TWO)).id)).result.counts).toMatchObject({ new: 1, duplicates: 0 });
  });

  it("takes a town given as the hall for the town", async () => {
    pages.set(ONE, jsonLd(event("44. Novogodišnja utrka", day(9), { location: { "@type": "Place", name: TOWN } })));
    await check((await watch(ONE)).id);
    const [card] = await cards();
    expect(card).toMatchObject({ city: TOWN, venueName: "" });
    expect(card.missingFields).not.toContain("city");
  });

  it("brings back what was set aside for an entry that was then turned down", async () => {
    const own = await published("Zimski sajam", day(12), { status: "PENDING_REVIEW", publishedAt: null });
    pages.set(ONE, jsonLd(event("Zimski sajam", day(12))));
    const { id } = await watch(ONE);
    expect((await check(id)).result.counts).toMatchObject({ existing: 1, new: 0 });
    await prisma.event.update({ where: { id: own.id }, data: { status: "REJECTED" } });
    expect((await check(id)).result.counts).toMatchObject({ new: 1 });
  });

  it("does not hide an event behind an unfinished draft", async () => {
    await published("Zimski sajam", day(12), { status: "DRAFT", publishedAt: null });
    pages.set(ONE, jsonLd(event("Zimski sajam", day(12))));
    expect((await check((await watch(ONE)).id)).result.counts).toMatchObject({ new: 1, existing: 0 });
    expect((await cards())[0].warnings.join(" ")).toContain("Možda isti kao događaj #");
  });

  it("shows an event once that a page lists twice, completed from both", async () => {
    pages.set(ONE, jsonLd(event("Zimski sajam", day(12), { description: "" }), event("Zimski sajam", day(12), { url: `${ONE}program`, offers: { price: "5" } })));
    expect((await check((await watch(ONE)).id)).result.counts).toMatchObject({ new: 1, duplicates: 1 });
    expect(await cards()).toMatchObject([{ priceText: expect.stringContaining("5"), description: expect.stringContaining("Zimski sajam") }]);
  });

  it("reads a programme or a further page again when it did not answer", async () => {
    const pdf = `${new URL(ONE).origin}/program.pdf`;
    pages.set(ONE, { body: jsonLd(event("Zimski sajam", day(12))).body.replace("</h1>", `</h1><a href="${pdf}">Program događanja</a>`) });
    const { id } = await watch(ONE);
    down.add(pdf);
    expect((await check(id)).result).toMatchObject({ counts: { failures: 1 }, toRetry: 1 });
    expect((await source(id)).contentFingerprint).toBeNull();
    pages.set(ONE, { body: jsonLd(event("Zimski sajam", day(12))).body.replace("</h1>", `</h1><a rel="next" href="/dogadanja/page/2/">»</a>`) });
    down.add(`${ONE}page/2/`);
    expect((await check(id)).result).toMatchObject({ partial: true });
    expect((await source(id)).contentFingerprint).toBeNull();
  });

  it("knows its events again after the source is given a town", async () => {
    pages.set(ONE, jsonLd(event("Zimski sajam", day(12), { url: undefined, location: { name: "Dom kulture" } })));
    const { id } = await watch(ONE);
    await check(id);
    await prisma.monitoredSource.update({ where: { id }, data: { cityName: TOWN } });
    expect((await check(id)).result.counts).toMatchObject({ new: 0, known: 1 });
  });

  it("reads every linked page of a bare list, some at each check", async () => {
    const links = Array.from({ length: 12 }, (_, n) => `${new URL(ONE).origin}/dogadanja/veliki-dogadaj-broj-${n + 1}/`);
    pages.set(ONE, { body: `<html><body><main>${links.map((url, n) => `<a href="${url}">Događaj ${n + 1}</a>`).join("")}</main></body></html>` });
    links.forEach((url, n) => pages.set(url, jsonLd(event(`Smotra ${"abcdefghijkl"[n].repeat(4)}`, day(8 + n), { url }))));
    model.listing.mockResolvedValue({ result: { sourceUrl: ONE, sourceType: "batch", candidates: [] }, stats: { windowsTotal: 1, windowsParsed: 1, beyond: 0, charsRead: 1, charsRecovered: 0, reason: "fits", mergedDuplicates: 0 } } as never);
    const { id } = await watch(ONE);
    expect((await check(id)).result).toMatchObject({ outcome: "postponed", unread: 2, counts: { new: 10 } });
    expect((await check(id)).result).toMatchObject({ outcome: "changed", unread: 0, counts: { new: 2, known: 10 } });
    expect(fetched.filter((url) => links.includes(url))).toHaveLength(12);
  });

  it("refuses to watch one page twice", async () => {
    await service.create({ name: "QA", url: ONE } as never);
    await expect(service.create({ name: "QA opet", url: ONE.replace("https://", "http://www.").replace(/\/$/, "") } as never)).rejects.toThrow("već prati");
  });
});
