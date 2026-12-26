import { BadGatewayException, ServiceUnavailableException } from "@nestjs/common";
import { applyPlan, planBacklog } from "../src/scripts/discovery-backlog";
import { AiBudget } from "../src/monitored-sources/ai-budget";
import { discoveryKeysOf } from "../src/monitored-sources/discovery-identity";
import { PrismaClient } from "@prisma/client";
import { AiEventParserService } from "../src/ai-parser/ai-event-parser.service";
import { DuplicatesService } from "../src/duplicates/duplicates.service";
import { EnrichmentService } from "../src/enrichment/enrichment.service";
import type { DiscoveryReader, FragmentEvent } from "../src/ai-parser/discovery-reader";
import { MonitoredSourcesService } from "../src/monitored-sources/monitored-sources.service";
import { parseZagrebWallTime } from "../src/common/zagreb-time";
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
  type Asked = { title?: string; text: string };
  type Options = { file?: object; telemetry: { onUsage: (use: object) => void } };
  /** The model behind the discovery reader: every request it gets, and what it answers for each fragment. */
  const model = jest.fn<Promise<{ readings: (FragmentEvent[] | null)[]; partial: boolean[] }>, [Asked[], Options]>();
  const editors = [jest.spyOn(parser, "parseListingWithLlm"), jest.spyOn(parser, "parseBatchWithLlm"), jest.spyOn(parser, "parseTextWindowsWithLlm")];
  const enrichment = new EnrichmentService(prisma as never, {} as never, { revalidate: jest.fn(async () => true) } as never, parser);
  const service = new MonitoredSourcesService(prisma as never, parser, new DuplicatesService(prisma as never), undefined, enrichment, { read: model } as unknown as DiscoveryReader);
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
    return { status: job.status, error: job.error, result: job.result as { outcome: string; counts: Record<string, number>; partial: boolean; unread: number; toRetry: number; ai: { calls: number; postponed: number }; leftOut: { title: string; reason: string }[]; eventSourceId?: number } };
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
    model.mockReset().mockRejectedValue(new Error("a model call this test did not expect"));
    for (const spy of editors) spy.mockReset().mockRejectedValue(new Error("discovery must not use the editors' extraction"));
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
    const card = (title: string, at: string) => `<article><h3><a href="/d/${title.length}">${title}</a></h3><p>${hr(at)} u 19:00 sati</p><p>${"Program za cijelu obitelj u dvorani doma kulture. ".repeat(12)}</p></article>`;
    pages.set(ONE, { body: jsonLd(event("Koncert puhačkog orkestra", day(9))).body.replace("<body>", `<body><main>${card("Koncert puhačkog orkestra", day(9))}${card("Lutkarska predstava za djecu", day(11))}${card("Ljetna smotra", day(-150))}</main>`) });
    const { id } = await watch(ONE);
    expect((await check(id)).result).toMatchObject({ counts: { new: 2, expired: 1 }, ai: { calls: 0 } });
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
    pages.set(ONE, prose("Koncert zbora", day(14)));
    const { id } = await watch(ONE);
    expect(await check(id)).toMatchObject({ status: "DONE", result: { outcome: "postponed", counts: { new: 0 }, ai: { calls: 0 } } });
    const source = await prisma.monitoredSource.findUniqueOrThrow({ where: { id } });
    expect(source).toMatchObject({ consecutiveFailures: 0, contentFingerprint: null, lastFullParseAt: null });
    expect(source.nextCheckAt.getTime() - Date.now()).toBeLessThanOrEqual(6 * 3_600_000);
  });

  /** "8. siječnja 2027." */
  const hr = (at: string) => `${Number(at.slice(8, 10))}. ${["siječnja", "veljače", "ožujka", "travnja", "svibnja", "lipnja", "srpnja", "kolovoza", "rujna", "listopada", "studenoga", "prosinca"][Number(at.slice(5, 7)) - 1]} ${at.slice(0, 4)}.`;
  /** A page that says it in running text, which only a reader can settle. */
  const prose = (...items: string[]) => ({ body: `<html><body><main>${items.flatMap((item, n) => (n % 2 ? [] : [`<p>Naši sugrađani ovih dana pripremaju se za ${item} koji počinje ${hr(items[n + 1])} u 19 sati.</p><p>${"Više o tome uskoro na ovoj stranici.</p><p>".repeat(45)}</p>`])).join("")}</main></body></html>` });
  const say = (title: string, at: string, over: Partial<FragmentEvent> = {}): FragmentEvent => ({ title, date: hr(at), time: "19 sati", until: "", place: "", price: "", free: "", ...over });
  const poster = (n: number) => ({ body: "", contentType: "image/jpeg", bytes: Buffer.from([0xff, 0xd8, n]) });
  /** Answers each fragment with the events whose name it holds, and bills for it. */
  let written = 100;
  const answers = (...events: FragmentEvent[]) => async (fragments: Asked[], { file, telemetry }: Options) => {
    telemetry.onUsage({ model: "claude-haiku-4-5", usage: { input_tokens: 1000, output_tokens: written } });
    return { partial: fragments.map(() => false), readings: fragments.map(({ text }) => events.filter((item) => file || text.includes(item.title))) };
  };
  const decide = (title: string, data: object) => prisma.discoveredEvent.updateMany({ where: { title, sourceScope: { startsWith: "qa-otkri-" } }, data });
  const source = (id: number) => prisma.monitoredSource.findUniqueOrThrow({ where: { id } });

  it("reads a poster once, says so on the card, and never pays for the same file again", async () => {
    pages.set(ONE, poster(3));
    model.mockImplementation(answers(say("Seoska zabava", day(18), { place: "Društveni dom" })));
    const { id } = await watch(ONE, { cityName: TOWN });
    await check(id);
    await check(id);
    expect(model).toHaveBeenCalledTimes(1);
    expect(await cards()).toMatchObject([{ title: "Seoska zabava", city: TOWN, venueName: "Društveni dom" }]);
    expect((await cards())[0].warnings.join(" ")).toContain("Pročitano s plakata");
  });

  it("keeps the events of one programme apart, and shows the one added to it later", async () => {
    const at = day(18, "18:00"), six = { time: "18:00" };
    pages.set(ONE, poster(1));
    model.mockImplementationOnce(answers(say("Izložba keramike", at, six), say("Turnir u šahu", at, six)));
    const { id } = await watch(ONE, { cityName: TOWN });
    expect((await check(id)).result.counts).toMatchObject({ new: 2 });
    const own = await published("Izložba keramike", at);
    await decide("Izložba keramike", { importedEventId: own.id });
    pages.set(ONE, poster(2));
    model.mockImplementationOnce(answers(say("Izložba keramike", at, six), say("Turnir u šahu", at, six), say("Večer poezije", at, six)));
    expect((await check(id)).result.counts).toMatchObject({ new: 1, known: 2 });
    expect((await cards()).map((card) => card.title)).toEqual(["Izložba keramike", "Turnir u šahu", "Večer poezije"]);
  });

  it("asks only about the text a page adds, and takes no date or price the text does not state", async () => {
    pages.set(ONE, prose("Koncert zbora", day(14)));
    model.mockImplementation(answers(say("Koncert zbora", day(14), { price: "15 €" }), say("Smotra folklora", day(16), { date: "31. svibnja 2030." })));
    const { id } = await watch(ONE, { cityName: TOWN });
    expect((await check(id)).result).toMatchObject({ counts: { new: 1 }, ai: { calls: 1 } });
    expect(await cards()).toMatchObject([{ title: "Koncert zbora", startsAt: parseZagrebWallTime(day(14).slice(0, 10), "19:00"), priceText: "", isFree: null }]);

    pages.set(ONE, prose("Koncert zbora", day(14), "Smotra folklora", day(16)));
    expect((await check(id)).result).toMatchObject({ counts: { new: 0, known: 1 } });
    expect(model).toHaveBeenCalledTimes(2);
    expect(model.mock.calls[1][0]).toHaveLength(1);
    expect(model.mock.calls[1][0][0].text).toContain("Smotra folklora");
  });

  it("loses nothing it read by itself when the provider is down, and asks again later", async () => {
    pages.set(ONE, { body: prose("Koncert zbora", day(14)).body.replace("</main>", `</main>${jsonLd(event("Zimski sajam", day(12))).body}`) });
    model.mockRejectedValue(new ServiceUnavailableException("nedostupno"));
    const { id } = await watch(ONE);
    expect((await check(id)).result).toMatchObject({ outcome: "postponed", counts: { new: 1, failures: 1 }, ai: { calls: 1 } });
    expect(await source(id)).toMatchObject({ contentFingerprint: null, consecutiveFailures: 0 });
    model.mockImplementation(answers(say("Koncert zbora", day(14))));
    expect((await check(id)).result).toMatchObject({ outcome: "changed", counts: { new: 1, known: 1 } });
  });

  it("shows one card for a film with all its screenings, and adds a later one to it", async () => {
    const programme = (...rows: [number, string, string][]) => ({ body: `<html><body><main><h1>Tjedni program</h1>${rows.map(([n, hour, film]) => `<h3>${day(n).slice(8, 10)}.${day(n).slice(5, 7)}.${day(n).slice(0, 4)}.</h3><p>${hour} ${film} (105 min)</p>`).join("")}</main></body></html>` });
    pages.set(ONE, programme([3, "18:00", "Dugi zimski film"], [3, "20:30", "Dugi zimski film"], [4, "20:30", "Kratki ljetni film"]));
    const { id } = await watch(ONE, { cityName: TOWN, venueName: "Kino" });
    expect((await check(id)).result).toMatchObject({ counts: { new: 2 }, ai: { calls: 0 } });
    pages.set(ONE, programme([3, "18:00", "Dugi zimski film"], [3, "20:30", "Dugi zimski film"], [4, "20:30", "Kratki ljetni film"], [5, "20:30", "Dugi zimski film"]));
    expect((await check(id)).result.counts).toMatchObject({ new: 0, known: 3, duplicates: 1 });
    const shown = await cards() as unknown as { title: string; occurrences?: { startsAt: string }[] }[];
    expect(shown.map((card) => [card.title, card.occurrences?.length])).toEqual([["Dugi zimski film", 3], ["Kratki ljetni film", undefined]]);
  });

  it("leaves out what is no event, and says what and why", async () => {
    pages.set(ONE, jsonLd(event("Zimski sajam", day(12)), event("JAVNI NATJEČAJ za zakup prostora", day(13)), event("Kino Urania – petak, 25. prosinca", day(14), { description: "Program po cjeniku." })));
    const { result } = await check((await watch(ONE)).id);
    expect(result.counts).toMatchObject({ new: 1 });
    expect(result.leftOut).toMatchObject([{ title: expect.stringContaining("NATJEČAJ") }, { title: expect.stringContaining("Kino Urania"), reason: "program kina bez popisa projekcija" }]);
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
    const names = Array.from({ length: 20 }, (_, n) => `${"abcdefghijklmnoprstu"[n].repeat(5)} sijelo`);
    pages.set(ONE, { body: `<html><body><main>${names.slice(0, 12).map((name, n) => prose(name, day(10 + n)).body).join("")}</main></body></html>` });
    model.mockImplementation(answers(...names.map((name, n) => say(name, day(10 + n)))));
    process.env.DISCOVERY_AI_CHECK_USD = "0.022";
    written = 2600;
    const { id } = await watch(ONE, { cityName: TOWN });
    const first = (await check(id)).result;
    expect(first).toMatchObject({ outcome: "postponed", counts: { new: 8 }, ai: { calls: 1, postponed: 1 } });
    expect((await source(id)).nextCheckAt.getTime() - Date.now()).toBeLessThanOrEqual(6 * 3_600_000);
    expect((await service.list()).find((row) => row.id === id)?.stats.last).toMatchObject({ outcome: "postponed", partial: false });
    process.env.DISCOVERY_AI_CHECK_USD = "1";
    expect((await check(id)).result).toMatchObject({ outcome: "changed", partial: false, counts: { new: 4, known: 8 } });
    written = 100;
    // No fragment was paid for twice.
    const paid = model.mock.calls.flatMap(([fragments]) => fragments.map(({ text }) => text));
    expect(new Set(paid).size).toBe(paid.length);
  });

  it("makes one card of an exhibition that running text repeats under every day", async () => {
    const body = Array.from({ length: 5 }, () => prose("sijelo pod lipom", day(12)).body).join("");
    pages.set(ONE, { body: `<html><body><main>${body.replace(/<\/?(?:html|body|main)>/g, "")}</main></body></html>` });
    model.mockImplementation(answers(say("sijelo pod lipom", day(12))));
    const { id } = await watch(ONE);
    expect((await check(id)).result.counts).toMatchObject({ new: 1 });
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
    pages.set(ONE, jsonLd(event("Zimski sajam", day(12))));
    pages.set(ONE, { body: pages.get(ONE)!.body.replace("</body>", `${prose("Koncert zbora", day(14)).body}</body>`) });
    model.mockRejectedValue(new BadGatewayException("nečitljivo"));
    const { id } = await watch(ONE);
    expect((await check(id)).result).toMatchObject({ outcome: "changed", counts: { new: 1, failures: 1 } });
    await prisma.monitoredSource.update({ where: { id }, data: { lastFullParseAt: null } });
    await check(id);
    expect(model).toHaveBeenCalledTimes(1);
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
    const { id } = await watch(ONE);
    expect((await check(id)).result).toMatchObject({ outcome: "postponed", unread: 2, counts: { new: 10 } });
    expect((await check(id)).result).toMatchObject({ outcome: "changed", unread: 0, counts: { new: 2, known: 10 } });
    expect(fetched.filter((url) => links.includes(url))).toHaveLength(12);
  });

  it("never lets checks running at once spend more than the day allows", async () => {
    process.env.DISCOVERY_AI_DAILY_USD = "0.05";
    // Whatever else was written down today counts too, so only this test's own jobs may be there.
    const [{ spent }] = await prisma.$queryRaw<{ spent: number }[]>`SELECT coalesce(sum((result->'ai'->>'costUsd')::float), 0)::float AS spent FROM "IngestionJob" WHERE type = 'SOURCE_CHECK' AND "createdAt" > now() - interval '1 day'`;
    process.env.DISCOVERY_AI_DAILY_USD = String(spent + 0.05);
    const { id } = await watch(ONE);
    const jobs = await Promise.all(Array.from({ length: 8 }, () => prisma.ingestionJob.create({ data: { type: "SOURCE_CHECK", status: "RUNNING", payload: { monitoredSourceId: id } } })));
    process.env.DISCOVERY_AI_CHECK_USD = "1";
    let sent = 0;
    const answers = await Promise.all(jobs.map((job) => new AiBudget(prisma as never, job.id, id).spend(0.02, async () => { sent += 1; await new Promise((resolve) => setTimeout(resolve, 20)); throw new Error("no answer"); }).catch(() => "sent")));
    expect(answers.filter((answer) => answer === "sent")).toHaveLength(2);
    expect(sent).toBe(2);
    const kept = await prisma.ingestionJob.findMany({ where: { id: { in: jobs.map((job) => job.id) } }, select: { result: true } });
    expect(kept.reduce((sum, { result }) => sum + ((result as { ai?: { costUsd: number } } | null)?.ai?.costUsd ?? 0), 0)).toBeCloseTo(0.04);
  });

  it("sets aside only the cards a plan names, keeps an editor's own decisions, and takes it all back", async () => {
    const key = `${TOWN}|backlog`;
    const cards = [{ title: "QA natječaj", startsAt: day(3), _status: "pending", _discoveryKey: `${key}|1` }, { title: "QA prošli koncert", startsAt: "2026-01-03T20:00:00+01:00", _status: "pending" }, { title: "QA budući koncert", startsAt: day(9), _status: "pending" }, { title: "QA odlučeno", startsAt: "2026-01-04T20:00:00+01:00", _status: "ignored" }];
    const row = await prisma.eventSource.create({ data: { type: "SCRAPE_DISCOVERY", status: "NEEDS_REVIEW", sourceUrl: "https://qa.example/", parsedJson: { candidates: cards } } });
    await prisma.discoveredEvent.create({ data: { identityKey: `${key}|1`, sourceScope: "qa.example", contentHash: "x", title: "QA natječaj", titleKey: "qa natjecaj", lastEventSourceId: row.id } });
    const held = async () => ((await prisma.eventSource.findUniqueOrThrow({ where: { id: row.id } })).parsedJson as { candidates: { _status: string }[] }).candidates;
    try {
      const item = (index: number, reason: "no-event" | "over") => ({ source: row.id, index, title: cards[index].title, startsAt: cards[index].startsAt, reason, note: "provjera" });
      const plan = { madeAt: new Date().toISOString(), items: [item(0, "no-event"), item(1, "over"), item(3, "over"), { ...item(2, "over"), title: "Drugi naslov" }] };
      expect(await applyPlan(prisma, plan)).toEqual({ packages: 1, cards: 2, leftAlone: 2 });
      expect((await held()).map((card) => card._status)).toEqual(["ignored", "ignored", "pending", "ignored"]);
      expect((await prisma.discoveredEvent.findUniqueOrThrow({ where: { identityKey: `${key}|1` } })).ignoredAt).not.toBeNull();
      expect(await applyPlan(prisma, plan)).toMatchObject({ cards: 0 });
      expect(await applyPlan(prisma, plan, true)).toMatchObject({ cards: 2 });
      expect(await held()).toEqual(cards);
      expect((await prisma.discoveredEvent.findUniqueOrThrow({ where: { identityKey: `${key}|1` } })).ignoredAt).toBeNull();
    } finally {
      await prisma.discoveredEvent.deleteMany({ where: { identityKey: `${key}|1` } });
      await prisma.eventSource.delete({ where: { id: row.id } });
    }
  });

  it("lets a repeated card go only while another stands for it, and takes back exactly what it wrote", async () => {
    const key = `${TOWN}|dvaput`, at = day(5);
    const cardOf = (n: number, over: object = {}) => ({ title: "QA sijelo", startsAt: at, _status: "pending", _discoveryKey: `${key}|${n}`, sourceUrl: `https://qa.example/${n}`, ...over });
    const add = (card: object) => prisma.eventSource.create({ data: { type: "SCRAPE_DISCOVERY", status: "NEEDS_REVIEW", sourceUrl: "https://qa.example/", parsedJson: { candidates: [card] } } });
    const [own, twin] = [await add(cardOf(1, { _alsoAt: ["https://qa.example/staro"] })), await add(cardOf(2))];
    await prisma.discoveredEvent.create({ data: { identityKey: `${key}|2`, sourceScope: "qa.example", contentHash: "x", title: "QA sijelo", titleKey: "qa sijelo", lastEventSourceId: twin.id } });
    const cardIn = async (id: number) => ((await prisma.eventSource.findUniqueOrThrow({ where: { id } })).parsedJson as { candidates: Record<string, unknown>[] }).candidates[0];
    const heldBy = async () => (await prisma.discoveredEvent.findUniqueOrThrow({ where: { identityKey: `${key}|2` } })).lastEventSourceId;
    const plan = { madeAt: new Date().toISOString(), items: [{ source: twin.id, index: 0, title: "QA sijelo", startsAt: at, reason: "repeated" as const, note: "provjera", into: { source: own.id, index: 0, title: "QA sijelo", startsAt: at } }] };
    try {
      expect(await applyPlan(prisma, plan)).toMatchObject({ cards: 1 });
      expect(await cardIn(own.id)).toMatchObject({ _alsoKeys: [`${key}|2`], _alsoAt: ["https://qa.example/staro", "https://qa.example/2"] });
      expect(await heldBy()).toBe(own.id);
      expect(await applyPlan(prisma, plan, true)).toMatchObject({ cards: 1 });
      expect([await cardIn(own.id), await cardIn(twin.id), await heldBy()]).toEqual([cardOf(1, { _alsoAt: ["https://qa.example/staro"] }), cardOf(2), twin.id]);
      await prisma.eventSource.update({ where: { id: own.id }, data: { parsedJson: { candidates: [cardOf(1, { _status: "ignored" })] } } });
      expect(await applyPlan(prisma, plan)).toEqual({ packages: 0, cards: 0, leftAlone: 1 });
      expect(await cardIn(twin.id)).toEqual(cardOf(2));
    } finally {
      await prisma.discoveredEvent.deleteMany({ where: { identityKey: `${key}|2` } });
      await prisma.eventSource.deleteMany({ where: { id: { in: [own.id, twin.id] } } });
    }
  });

  it("lets go of nothing that changed after the plan was made, and gives a package its own status back", async () => {
    const [past, ahead] = [day(-5), day(5)];
    const cards = [{ title: "QA film", startsAt: past, category: "film", _status: "pending" }, { title: "QA stari koncert", startsAt: past, _status: "pending" }, { title: "QA koncert", startsAt: ahead, _status: "pending" }];
    const row = await prisma.eventSource.create({ data: { type: "SCRAPE_DISCOVERY", status: "NEEDS_REVIEW", sourceUrl: "https://qa.example/", parsedJson: { candidates: cards } } });
    const now = () => prisma.eventSource.findUniqueOrThrow({ where: { id: row.id } });
    const states = async () => ((await now()).parsedJson as { candidates: { _status: string }[] }).candidates.map((card) => card._status);
    try {
      const plan = planBacklog([await now()], []);
      expect(plan.items).toHaveLength(2);
      const later = [{ ...cards[0], occurrences: [past, ahead].map((startsAt) => ({ startsAt })) }, ...cards.slice(1)];
      await prisma.eventSource.update({ where: { id: row.id }, data: { parsedJson: { candidates: later } } });
      expect(await applyPlan(prisma, plan)).toMatchObject({ cards: 1, leftAlone: 1 });
      expect(await states()).toEqual(["pending", "ignored", "pending"]);
      expect((await now()).status).toBe("NEEDS_REVIEW");
      await applyPlan(prisma, planBacklog([{ ...row, parsedJson: { candidates: [] } }, await now()], [], new Date(Date.now() + 10 * 86_400_000)));
      expect((await now()).status).toBe("LINKED");
      const all = planBacklog([{ ...row, parsedJson: { candidates: later } }], [], new Date(Date.now() + 10 * 86_400_000));
      expect(await applyPlan(prisma, all, true)).toMatchObject({ cards: 3 });
      expect(await now()).toMatchObject({ status: "NEEDS_REVIEW", parsedJson: { candidates: later } });
      // An editor who opens a card again and turns it down has decided it.
      await applyPlan(prisma, planBacklog([await now()], []));
      await prisma.eventSource.update({ where: { id: row.id }, data: { parsedJson: { candidates: ((await now()).parsedJson as { candidates: object[] }).candidates.map((card) => ({ ...card, _feedback: { decision: "rejected" } })) } } });
      expect(await applyPlan(prisma, all, true)).toMatchObject({ cards: 0 });
    } finally {
      await prisma.eventSource.delete({ where: { id: row.id } });
    }
  });

  it("shows an exhibition again that is extended after its card was set aside", async () => {
    pages.set(ONE, jsonLd(event("Izložba razglednica", day(-20), { endDate: day(1) })));
    const { id } = await watch(ONE);
    await check(id);
    const row = await prisma.eventSource.findFirstOrThrow({ where: { monitoredSourceId: id } });
    await applyPlan(prisma, planBacklog([row], [], new Date(Date.now() + 5 * 86_400_000)));
    expect((await check(id)).result.counts).toMatchObject({ new: 1 });
    pages.set(ONE, jsonLd(event("Izložba razglednica", day(-20), { endDate: day(40) })));
    expect((await check(id)).result.counts).toMatchObject({ new: 0 });
    const waiting = (await prisma.eventSource.findMany({ where: { monitoredSourceId: id } })).flatMap((some) => (some.parsedJson as { candidates: { _status?: string; warnings: string[] }[] }).candidates).filter((card) => card._status !== "ignored");
    expect(waiting).toHaveLength(1);
    expect(waiting[0].warnings.join()).toContain("promijenio podatke");
  });

  it("does not ask again about an event we have because one hall is worded in two ways", async () => {
    const at = day(9);
    pages.set(ONE, jsonLd(event("Zimska večer", at, { location: { name: "Klub Oxygene", address: { streetAddress: "Trg 1", addressLocality: TOWN } } })));
    const { id } = await watch(ONE);
    await check(id);
    const venue = await prisma.venue.create({ data: { name: "Club Oxygene", slug: "qa-club-oxygene", cityId: place.cityId, address: "Trg 1" } });
    const own = await published("Zimska večer", at, { venueId: venue.id });
    try {
      await decide("Zimska večer", { importedEventId: own.id, contentHash: "stari" });
      expect((await check(id)).result.counts).toMatchObject({ new: 0 });
    } finally {
      await prisma.event.delete({ where: { id: own.id } });
      await prisma.venue.deleteMany({ where: { slug: "qa-club-oxygene" } });
    }
  });

  it("asks for a poster again that did not arrive", async () => {
    const film = `${ONE}film-`, image = `${new URL(ONE).origin}/plakat.jpg`;
    pages.set(ONE, { body: `<html><body><main>${["Fjord", "Debi", "Vatra"].map((name, n) => `<div class="film"><h3><a href="${film}${n}">Film ${name}</a></h3></div>`).join("")}</main></body></html>` });
    for (const n of [0, 1, 2]) pages.set(`${film}${n}`, { body: `<html><head><meta property="og:image" content="${image}"></head><body><article><h1>Film</h1><p>${"Priča o ljudima i moru, u režiji poznatog redatelja i uz sjajnu glumačku postavu. ".repeat(4)}</p></article></body></html>` });
    down.add(image);
    const { id } = await watch(ONE, { cityName: TOWN });
    const first = await check(id);
    expect(first.result.toRetry).toBeGreaterThan(0);
    down.delete(image); pages.set(image, poster(7));
    model.mockImplementation(answers(say("Film", day(18))));
    expect((await check(id)).result.counts.new).toBeGreaterThan(0);
  });

  it("counts what a check spent before midnight against its own day's limit", async () => {
    const { id } = await watch(ONE);
    const job = await prisma.ingestionJob.create({ data: { type: "SOURCE_CHECK", status: "RUNNING", payload: { monitoredSourceId: id }, createdAt: new Date(Date.now() - 2 * 86_400_000), result: { ai: { costUsd: 0 } } } });
    const budget = new AiBudget(prisma as never, job.id, id);
    const request = async (onUsage: (use: never) => void) => { onUsage({ model: "claude-haiku-4-5", usage: { input_tokens: 100_000, output_tokens: 0 } } as never); return "ok"; };
    const answers: (string | null)[] = [];
    for (let n = 0; n < 5; n++) answers.push(await budget.spend(0.1, request));
    expect(answers.filter(Boolean)).toHaveLength(2);
  });

  it("notices a later change to an event turned down under the earlier way of reading", async () => {
    pages.set(ONE, jsonLd(event("Zimska škola", day(9), { offers: { price: "10", priceCurrency: "EUR" } })));
    const { id } = await watch(ONE);
    await check(id);
    await decide("Zimska škola", { ignoredAt: new Date(), contentHash: "stari" });
    expect((await check(id)).result.counts).toMatchObject({ new: 0 });
    pages.set(ONE, jsonLd(event("Zimska škola", day(9), { offers: { price: "25", priceCurrency: "EUR" } })));
    expect((await check(id)).result.counts).toMatchObject({ new: 1 });
  });

  it("shows two workshops at one hour, one listed and one only told of", async () => {
    const at = day(12);
    pages.set(ONE, { body: `${jsonLd(event("Radionica izrade nakita", at)).body.replace("</body></html>", "")}${prose("Radionica izrade čestitki", at).body.replace(/<\/?(?:html|body)>/g, "")}<p>${"Još vijesti iz grada, bez datuma i termina. ".repeat(60)}</p></body></html>` });
    model.mockImplementation(answers(say("Radionica izrade čestitki", at)));
    const { id } = await watch(ONE, { cityName: TOWN });
    await check(id);
    expect((await cards()).map((card) => card.title).sort()).toEqual(["Radionica izrade nakita", "Radionica izrade čestitki"].sort());
  });

  it("says so when the page now words an entry differently that already waits, and hides neither", async () => {
    // Seen on compas.com.hr: the hall moved into the title, and four events stood in the queue twice without a word.
    const at = day(9, "21:00"), hall = "gradski šator Udinska ulica", again = "već čeka pregled s istog izvora";
    const inTent = { location: { name: hall, address: { addressLocality: TOWN } } }, bare = { location: undefined };
    pages.set(ONE, jsonLd(event("Koncert grupe Grey Band", at, inTent)));
    const { id } = await watch(ONE);
    await check(id);
    pages.set(ONE, jsonLd(event(`Koncert grupe „Grey Band”, ${hall}`, at, bare), event(`Koncert grupe „Grey Band”, ${hall} – kasni nastup`, day(9, "23:00"), bare), event("Koncert grupe Joks Band", at, bare)));
    expect((await check(id)).result.counts).toMatchObject({ new: 3, duplicates: 0 });
    const said = Object.fromEntries((await cards()).map((card) => [card.title, card.warnings.join(" ")]));
    expect(said[`Koncert grupe „Grey Band”, ${hall}`]).toContain(`${again}: „Koncert grupe Grey Band”`);
    // Another hour or another name is another event, and nothing is said.
    expect(said[`Koncert grupe „Grey Band”, ${hall} – kasni nastup`]).not.toContain(again);
    expect(said["Koncert grupe Joks Band"]).not.toContain(again);
    expect((await check(id)).result.counts).toMatchObject({ new: 0, known: 3 });
  });

  it("refuses to watch one page twice", async () => {
    await service.create({ name: "QA", url: ONE } as never);
    await expect(service.create({ name: "QA opet", url: ONE.replace("https://", "http://www.").replace(/\/$/, "") } as never)).rejects.toThrow("već prati");
  });
});
