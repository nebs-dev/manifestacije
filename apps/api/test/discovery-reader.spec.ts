import { BadGatewayException, ServiceUnavailableException, BadRequestException } from "@nestjs/common";
import Anthropic from "@anthropic-ai/sdk";
import { DiscoveryReader, FRAGMENT_CHARS, MAX_FRAGMENTS, NotBilledError, discoveryModel, parseReply, requestCeilingUsd, type FragmentEvent } from "../src/ai-parser/discovery-reader";
import { PaidReading } from "../src/monitored-sources/paid-reading";
import type { AiBudget } from "../src/monitored-sources/ai-budget";

jest.mock("@anthropic-ai/sdk", () => ({ __esModule: true, default: jest.fn() }));

const event = (n: number, over: object = {}) => ({ n, title: `Koncert ${n}`, date: "14. siječnja", time: "19 sati", until: "", place: "", price: "", free: "", ...over });
const reply = (body: unknown, over: object = {}) => ({ content: [{ type: "text", text: typeof body === "string" ? body : JSON.stringify(body) }], stop_reason: "end_turn", usage: { input_tokens: 500, output_tokens: 80 }, ...over });
const originalEnv = process.env;
let create: jest.Mock;
beforeEach(() => {
  process.env = { ...originalEnv, ANTHROPIC_API_KEY: "test-key" };
  delete process.env.DISCOVERY_AI_MODEL;
  create = jest.fn();
  (Anthropic as unknown as jest.Mock).mockReset().mockImplementation(() => ({ messages: { create } }));
});
afterAll(() => { process.env = originalEnv; });

describe("what discovery asks a model", () => {
  const reader = new DiscoveryReader();
  it("sends short fragments, no picture and no retry, and bounds the answer", async () => {
    create.mockResolvedValue(reply({ events: [event(1)], none: [2] }));
    const { readings } = await reader.read([{ title: "Koncert", text: "x".repeat(9_000), published: "2026-12-20" }, { text: "Natječaj" }]);
    expect(readings).toEqual([[expect.objectContaining({ title: "Koncert 1" })], []]);
    const [request] = create.mock.calls[0];
    expect(request).toMatchObject({ model: "claude-haiku-4-5", max_tokens: 2020 });
    expect(request).not.toHaveProperty("thinking");
    expect(request.messages[0].content).toHaveLength(1);
    expect(request.messages[0].content[0].text.length).toBeLessThan(FRAGMENT_CHARS + 200);
    expect((Anthropic as unknown as jest.Mock).mock.calls[0][0]).toMatchObject({ maxRetries: 0 });
  });
  it("has a model setting of its own, which no typing error can turn into a dearer one", async () => {
    process.env.DISCOVERY_AI_MODEL = "claude-haiku-5-5";
    create.mockResolvedValue(reply({ events: [], none: [1] }));
    await reader.read([{ text: "Najava" }]);
    expect(create.mock.calls[0][0]).toMatchObject({ model: "claude-haiku-5-5", thinking: { type: "disabled" } });
    process.env.DISCOVERY_AI_MODEL = "claude-opus-5-6";
    expect(discoveryModel()).toBe("claude-haiku-4-5");
  });
  it("keeps what a cut-off answer finished, and calls the rest unread", async () => {
    create.mockResolvedValue(reply(`{"events":[${JSON.stringify(event(1))},${JSON.stringify(event(2))},{"n":3,"tit`, { stop_reason: "max_tokens" }));
    const { readings } = await reader.read([1, 2, 3].map((n) => ({ text: `Najava ${n}` })));
    // The second may have had more to say when the answer stopped.
    expect(readings).toEqual([[expect.objectContaining({ title: "Koncert 1" })], null, null]);
    expect(parseReply("not json")).toBeNull();
  });
  it("does not take a text the answer says nothing about for one without events", async () => {
    create.mockResolvedValue(reply({ events: [event(1)], none: [] }));
    const two = await reader.read([{ text: "Koncert 1" }, { text: "Druga najava" }]);
    expect(two.readings).toEqual([[expect.objectContaining({ title: "Koncert 1" })], null]);
    // Asked alone and still nothing: then there is nothing.
    create.mockResolvedValue(reply({ events: [], none: [] }));
    expect((await reader.read([{ text: "Druga najava" }])).readings).toEqual([[]]);
  });
  it("keeps the finished part of one dense text, since asking again would end the same way", async () => {
    create.mockResolvedValue(reply(`{"events":[${JSON.stringify(event(1))},${JSON.stringify(event(1, { title: "Drugi" }))},{"n":1,"tit`, { stop_reason: "max_tokens" }));
    const { readings, partial } = await reader.read([{ text: "Program" }]);
    expect(readings[0]).toHaveLength(2);
    expect(partial).toEqual([true]);
  });
  it("does not take an account without credit for a text without events", async () => {
    create.mockRejectedValue(Object.assign(new Error("Your credit balance is too low"), { status: 400 }));
    await expect(reader.read([{ text: "Najava" }])).rejects.toBeInstanceOf(NotBilledError);
    await expect(reader.read([{ text: "" }], { file: { base64: "", mediaType: "image/png" } })).rejects.toBeInstanceOf(NotBilledError);
    create.mockRejectedValue(Object.assign(new Error("You have reached your specified API usage limits. You will regain access on 2027-01-01."), { status: 400 }));
    await expect(reader.read([{ text: "" }], { file: { base64: "", mediaType: "image/png" } })).rejects.toBeInstanceOf(NotBilledError);
    create.mockRejectedValue(Object.assign(new Error("Could not process image"), { status: 400 }));
    await expect(reader.read([{ text: "" }], { file: { base64: "", mediaType: "image/png" } })).rejects.not.toBeInstanceOf(NotBilledError);
  });
  it.each([[401, NotBilledError], [429, NotBilledError], [500, ServiceUnavailableException], [529, ServiceUnavailableException]])("HTTP %s is told apart from a refusal to read", async (status, kind) => {
    create.mockRejectedValue(Object.assign(new Error("provider"), { status }));
    const error = await reader.read([{ text: "Najava" }]).catch((some: unknown) => some);
    expect(error).toBeInstanceOf(kind);
    expect(error instanceof NotBilledError).toBe(kind === NotBilledError);
  });
  it("calls a refusal unreadable", async () => {
    create.mockResolvedValue(reply({ events: [], none: [] }, { stop_reason: "refusal" }));
    await expect(reader.read([{ text: "Najava" }])).rejects.toBeInstanceOf(BadGatewayException);
  });
  it("knows the most a request can cost before it is sent", () => {
    const full = Array.from({ length: MAX_FRAGMENTS }, () => ({ text: "ž".repeat(FRAGMENT_CHARS) }));
    expect(requestCeilingUsd([{ text: "Najava" }])).toBeLessThan(0.012);
    expect(requestCeilingUsd(full)).toBeLessThan(0.035);
    expect(requestCeilingUsd([{ text: "" }], { base64: "", mediaType: "application/pdf", pages: 5 })).toBeGreaterThan(requestCeilingUsd([{ text: "" }], { base64: "", mediaType: "image/png" }));
  });
});

describe("a text is paid for once", () => {
  const telemetry = { operation: "monitored_source.listing", ids: {}, contentOrigin: "automated" } as const;
  function paid(read: jest.Mock, room = Infinity) {
    const rows = new Map<string, object>();
    let left = room;
    const use = { resting: 0, postponed: 0 };
    const budget = { use, spend: async (_most: number, request: (onUsage: () => void) => unknown) => { if (left <= 0) { use.postponed += 1; return null; } left -= 1; return request(() => undefined); } } as unknown as AiBudget;
    const discoveredSourceItem = {
      findMany: async ({ where }: { where: { normalizedUrl: { in: string[] } } }) => where.normalizedUrl.in.flatMap((key) => (rows.has(key) ? [{ normalizedUrl: key, parsedDetail: rows.get(key), updatedAt: new Date() }] : [])),
      upsert: async ({ create: row }: { create: { normalizedUrl: string; parsedDetail: object } }) => { rows.set(row.normalizedUrl, row.parsedDetail); },
      deleteMany: async () => ({}),
    };
    return { rows, reading: () => new PaidReading({ discoveredSourceItem } as never, { read } as unknown as DiscoveryReader, budget, 1, "https://x.example/") };
  }
  const answered = () => jest.fn(async (fragments: { text: string }[]) => ({ partial: fragments.map(() => false), readings: fragments.map(({ text }): FragmentEvent[] => [{ ...event(1), title: text }]) }));
  const texts = (count: number, from = 0) => Array.from({ length: count }, (_, n) => ({ text: `Najava ${n + from}` }));

  it("asks for many in one request, and next time only for what is new", async () => {
    const read = answered(), page = paid(read);
    expect(await page.reading().texts(texts(10), { telemetry })).toHaveLength(10);
    expect(read.mock.calls.map(([fragments]) => fragments.length)).toEqual([MAX_FRAGMENTS, 2]);
    const again = await page.reading().texts([...texts(1, 99), ...texts(10)], { telemetry });
    expect(read).toHaveBeenCalledTimes(3);
    expect(read.mock.calls[2][0]).toEqual([{ text: "Najava 99" }]);
    expect(again[5].events).toMatchObject([{ title: "Najava 4" }]);
  });
  it("asks again after another model or question is set, and each day about \"today\"", async () => {
    const read = answered(), page = paid(read);
    await page.reading().texts(texts(1), { telemetry });
    process.env.DISCOVERY_AI_MODEL = "claude-haiku-5-5";
    await page.reading().texts(texts(1), { telemetry });
    expect(read).toHaveBeenCalledTimes(2);
    delete process.env.DISCOVERY_AI_MODEL;
    jest.useFakeTimers({ now: new Date("2026-12-25T10:00:00Z"), doNotFake: ["nextTick", "setImmediate"] });
    try {
      await page.reading().texts([{ text: "Koncert večeras u 20 sati" }], { telemetry });
      jest.setSystemTime(new Date("2026-12-26T10:00:00Z"));
      await page.reading().texts([{ text: "Koncert večeras u 20 sati" }], { telemetry });
    } finally { jest.useRealTimers(); }
    expect(read).toHaveBeenCalledTimes(4);
  });
  it("remembers that a text cannot be read, and not that the provider was down", async () => {
    const read = answered(), page = paid(read);
    read.mockRejectedValueOnce(new BadGatewayException()).mockRejectedValueOnce(new ServiceUnavailableException());
    const first = page.reading();
    expect(await first.texts(texts(1), { telemetry })).toEqual([{ events: [], unreadable: true }]);
    expect(await first.texts(texts(1, 5), { telemetry })).toEqual([{ events: null }]);
    expect(first.failures).toBe(2);
    await page.reading().texts([...texts(1), ...texts(1, 5)], { telemetry });
    expect(read).toHaveBeenCalledTimes(3);
    expect(read.mock.calls[2][0]).toEqual([{ text: "Najava 5" }]);
  });
  it("asks each text alone when one spoils the answer for all", async () => {
    const read = answered(), page = paid(read);
    read.mockImplementation(async (fragments) => { if (fragments.some(({ text }) => text === "Najava 1")) throw new BadGatewayException(); return { partial: fragments.map(() => false), readings: fragments.map(({ text }): FragmentEvent[] => [{ ...event(1), title: text }]) }; });
    const readings = await page.reading().texts(texts(3), { telemetry });
    expect(readings.map(({ unreadable, events }) => unreadable ? "x" : events?.[0].title)).toEqual(["Najava 0", "x", "Najava 2"]);
    expect(read).toHaveBeenCalledTimes(4);
  });
  it("does not hold a refused request against the texts, and does hold a refused text against itself", async () => {
    const read = answered(), page = paid(read);
    read.mockRejectedValue(new BadRequestException());
    expect((await page.reading().texts(texts(3), { telemetry })).every(({ events }) => events === null)).toBe(true);
    read.mockImplementation(async (fragments) => { if (fragments.some(({ text }) => text === "Najava 1")) throw new BadRequestException(); return { partial: fragments.map(() => false), readings: fragments.map((): FragmentEvent[] => []) }; });
    expect((await page.reading().texts(texts(3), { telemetry })).map(({ events, unreadable }) => (unreadable ? "x" : events))).toEqual([[], "x", []]);
  });
  it("takes at most so many new texts at a time, and goes on where it stopped", async () => {
    const read = answered(), page = paid(read);
    expect((await page.reading().texts(texts(5), { telemetry }, 3)).map(({ events }) => events !== null)).toEqual([true, true, true, false, false]);
    expect((await page.reading().texts(texts(5), { telemetry }, 3)).every(({ events }) => events)).toBe(true);
    expect(read.mock.calls.flatMap(([fragments]) => fragments)).toHaveLength(5);
  });
  it("leaves what the budget has no room for to a later check", async () => {
    const read = answered(), page = paid(read, 1);
    const readings = await page.reading().texts(texts(10), { telemetry });
    expect(readings.map(({ events }) => events !== null)).toEqual([...Array(8).fill(true), false, false]);
  });
  describe("a programme longer than one answer", () => {
    const days = Array.from({ length: 20 }, (_, n) => new Date(Date.now() + (n + 2) * 86_400_000).toISOString().slice(0, 10).split("-").reverse().map(Number).join("."));
    const programme = { title: "Program", text: ["Dom kulture", ...days.flatMap((day, n) => [`${day}.`, `19:00 Koncert ${n}`])].join("\n") };
    /** Names the first dozen of what it is given, as the model does. */
    const dozen = () => jest.fn(async (fragments: { text: string }[]) => { const all = fragments.map(({ text }): FragmentEvent[] => [...text.matchAll(/Koncert \d+/g)].map(([title]) => ({ ...event(1), title }))); return { partial: all.map((some) => some.length >= 12), readings: all.map((some) => some.slice(0, 12)), ai: { traceId: "t", model: "m" } }; });
    it("is read whole, in one request of several parts, and not paid for again", async () => {
      const read = dozen(), page = paid(read);
      const [reading] = await page.reading().texts([programme], { telemetry });
      expect(reading.events!.map(({ title }) => title)).toEqual(days.map((_day, n) => `Koncert ${n}`));
      expect(reading.partial).toBeUndefined();
      expect(reading.calls).toHaveLength(20);
      expect(read).toHaveBeenCalledTimes(1);
      expect((await page.reading().texts([programme], { telemetry }))[0].events).toHaveLength(20);
      expect(read).toHaveBeenCalledTimes(1);
    });
    it("is asked about once, though it is read again when some of its evenings have been", async () => {
      jest.useFakeTimers({ now: new Date(), doNotFake: ["nextTick", "setImmediate"] });
      try {
        const read = dozen(), page = paid(read);
        await page.reading().texts([programme], { telemetry });
        for (const later of [3, 4, 10]) {
          jest.setSystemTime(Date.now() + later * 86_400_000);
          const [reading] = await page.reading().texts([programme], { telemetry });
          expect(reading.events!.map(({ title }) => title)).toContain("Koncert 19");
        }
        expect(read).toHaveBeenCalledTimes(1);
      } finally { jest.useRealTimers(); }
    });
    it("is read to its end over several checks when one cannot hold it", async () => {
      const read = dozen(), page = paid(read), many = Array.from({ length: 60 }, (_, n) => new Date(Date.now() + (n + 2) * 86_400_000).toISOString().slice(0, 10).split("-").reverse().map(Number).join("."));
      const season = { text: ["Dom kulture", ...many.flatMap((day, n) => [`${day}.`, `19:00 Koncert ${n}`])].join("\n") };
      expect((await page.reading().texts([season], { telemetry }))[0].events).toBeNull();
      const [reading] = await page.reading().texts([season], { telemetry });
      expect(reading.events).toHaveLength(60);
      expect(reading.partial).toBeUndefined();
      // Each part once. How many there are depends on where in the week the first evening falls.
      const texts = read.mock.calls.flatMap(([fragments]) => fragments.map(({ text }) => text));
      expect(new Set(texts).size).toBe(texts.length);
      expect(texts.length).toBeLessThanOrEqual(10);
    });
    it("takes no more texts in a check than it may, its halves among them", async () => {
      const read = dozen(), page = paid(read), full = Array.from({ length: 12 }, (_, i) => ({ text: [`${days[0]}.`, `Dvorana ${i}`, ...Array.from({ length: 14 }, (_x, n) => `${n + 8}:00 Koncert ${i * 100 + n}`)].join("\n") }));
      await page.reading().texts(full, { telemetry }, 12);
      expect(read.mock.calls.flatMap(([fragments]) => fragments)).toHaveLength(12);
      for (let check = 0; check < 2; check++) await page.reading().texts(full, { telemetry }, 12);
      expect((await page.reading().texts(full, { telemetry }, 12)).every(({ events }) => events?.length === 14)).toBe(true);
    });
    it("goes on where one day alone fills the answer", async () => {
      const read = dozen(), page = paid(read), agenda = { text: [`${days[0]}.`, ...Array.from({ length: 18 }, (_, n) => `${n + 1}:00 Koncert ${n}`)].join("\n") };
      const [reading] = await page.reading().texts([agenda], { telemetry });
      expect(reading.events!.map(({ title }) => title).sort()).toEqual(Array.from({ length: 18 }, (_, n) => `Koncert ${n}`).sort());
      expect(reading.partial).toBeUndefined();
      expect(read).toHaveBeenCalledTimes(2);
    });
    it("is not taken as read while the budget has room for a part only", async () => {
      const read = dozen(), page = paid(read, 1), agenda = { text: [`${days[0]}.`, ...Array.from({ length: 18 }, (_, n) => `${n + 1}:00 Koncert ${n}`)].join("\n") };
      expect((await page.reading().texts([agenda], { telemetry }))[0].events).toBeNull();
    });
    it("keeps one film at one hour in two halls, and not one told with its hall and without", async () => {
      const film = (place: string) => ({ ...event(1), title: "Jumanji", place });
      const read = jest.fn(async (fragments: { text: string }[]) => ({ partial: fragments.map(() => false), readings: fragments.map((_text, n) => (n ? [film("Dvorana 2"), film(""), film("Kino Urania, Dvorana 1")] : [film("Dvorana 1"), film("Dvorana 10")])), ai: { traceId: "t", model: "m" } }));
      const [reading] = await paid(read as never).reading().texts([programme], { telemetry });
      expect(reading.events!.map(({ place }) => place)).toEqual(["Dvorana 1", "Dvorana 10", "Dvorana 2"]);
    });
  });
  it("reads one picture once, whatever is written beside it", async () => {
    const read = answered(), page = paid(read), bytes = Buffer.from([0xff, 0xd8, 1]);
    await page.reading().file(bytes, "image/jpeg", { title: "Prva objava", text: "" }, { telemetry });
    await page.reading().file(bytes, "image/jpeg", { title: "Druga objava", text: "" }, { telemetry });
    expect(read).toHaveBeenCalledTimes(1);
  });
});
