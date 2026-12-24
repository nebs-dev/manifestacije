import { GEO_LOOKUP_TIMEOUT_MS } from "../src/common/croatia-geo";
import { fromNominatim, Geocoder } from "../src/locations/geocoder";

/** The provider client: what it sends, how long it waits and when it stops asking. `fetch` is always a mock. */
describe("geocoder", () => {
  const realFetch = global.fetch;
  const realKey = process.env.GOOGLE_PLACES_API_KEY;
  const reply = (status: number, body: unknown = {}) => jest.fn(async () => new Response(JSON.stringify(body), { status })) as jest.Mock;

  beforeEach(() => { process.env.GOOGLE_PLACES_API_KEY = "test-key"; });
  afterEach(() => {
    jest.useRealTimers();
    global.fetch = realFetch;
    if (realKey === undefined) delete process.env.GOOGLE_PLACES_API_KEY; else process.env.GOOGLE_PLACES_API_KEY = realKey;
  });

  it("asks Google for the needed fields only, biased to the town", async () => {
    const fetchMock = reply(200, { places: [{ id: "a", location: { latitude: 45.5, longitude: 18.6 } }, { id: "no-point" }] });
    global.fetch = fetchMock as never;
    const found = await new Geocoder().search("Trg 1, Osijek", { lat: 45.55, lng: 18.69 });
    expect(found).toEqual([expect.objectContaining({ id: "a", point: { lat: 45.5, lng: 18.6 } })]);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://places.googleapis.com/v1/places:searchText");
    expect(init.headers["X-Goog-FieldMask"].split(",")).toEqual(["places.id", "places.location", "places.addressComponents", "places.displayName", "places.types", "places.viewport"]);
    expect(JSON.parse(init.body)).toEqual(expect.objectContaining({ regionCode: "HR", pageSize: 5, locationBias: expect.anything() }));
  });

  it("falls back to OpenStreetMap, within Croatia, without a key", async () => {
    delete process.env.GOOGLE_PLACES_API_KEY;
    const fetchMock = reply(200, [{ lat: "45.55", lon: "18.69", name: "Tvrđa", category: "tourism", type: "attraction", address: { city: "Osijek", country_code: "hr", road: "Trg" } }]);
    global.fetch = fetchMock as never;
    expect(await new Geocoder().search("Tvrđa, Osijek")).toEqual([expect.objectContaining({ name: "Tvrđa", country: "HR", towns: ["Osijek"] })]);
    expect(String(fetchMock.mock.calls[0][0])).toContain("countrycodes=hr");
  });

  it("recognises a street in an OpenStreetMap answer", () => {
    expect(fromNominatim({ lat: "45.55", lon: "18.69", name: "Trg", category: "highway", type: "residential" })?.types).toEqual(["route"]);
    expect(fromNominatim({ lat: "45.55", lon: "18.69", name: "Osijek", category: "boundary", type: "administrative" })?.types).toEqual(["political"]);
  });

  it("asks OpenStreetMap at most once a second", async () => {
    delete process.env.GOOGLE_PLACES_API_KEY;
    jest.useFakeTimers();
    const at: number[] = [];
    global.fetch = jest.fn(async () => { at.push(Date.now()); return new Response("[]", { status: 200 }); }) as never;
    const geocoder = new Geocoder();
    const all = Promise.all([geocoder.search("a"), geocoder.search("b"), geocoder.search("c")]);
    await jest.advanceTimersByTimeAsync(3000);
    await all;
    expect(at[1] - at[0]).toBeGreaterThanOrEqual(1000);
    expect(at[2] - at[1]).toBeGreaterThanOrEqual(1000);
  });

  it("sends nothing that was already waiting when the provider refused", async () => {
    const fetchMock = jest.fn(async () => { await new Promise((resolve) => setImmediate(resolve)); return new Response("{}", { status: 429 }); });
    global.fetch = fetchMock as never;
    const geocoder = new Geocoder();
    const results = await Promise.allSettled(Array.from({ length: 10 }, (_, i) => geocoder.search(String(i))));
    expect(results.every((r) => r.status === "rejected")).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("gives up on an answer that does not come", async () => {
    jest.useFakeTimers();
    global.fetch = jest.fn((_url: unknown, init?: RequestInit) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
    })) as never;
    const pending = expect(new Geocoder().search("Trg 1, Osijek")).rejects.toMatchObject({ kind: expect.stringMatching(/timeout|unavailable/) });
    await jest.advanceTimersByTimeAsync(GEO_LOOKUP_TIMEOUT_MS);
    await pending;
  });

  it.each([[429, "rate_limited"], [403, "denied"]])("stops asking for a while after %s", async (status, kind) => {
    const fetchMock = reply(status);
    global.fetch = fetchMock as never;
    const geocoder = new Geocoder();
    await expect(geocoder.search("a")).rejects.toMatchObject({ kind });
    await expect(geocoder.search("b")).rejects.toMatchObject({ kind: "rate_limited" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not pause after one failed request", async () => {
    global.fetch = reply(503) as never;
    const geocoder = new Geocoder();
    await expect(geocoder.search("a")).rejects.toMatchObject({ kind: "unavailable" });
    global.fetch = reply(200, { places: [] }) as never;
    await expect(geocoder.search("a")).resolves.toEqual([]);
  });

  it("keeps a bounded number of requests in flight and a daily limit", async () => {
    let active = 0, most = 0;
    const fetchMock = jest.fn(async () => {
      most = Math.max(most, ++active);
      await new Promise((resolve) => setImmediate(resolve));
      active -= 1;
      return new Response("{}", { status: 200 });
    });
    global.fetch = fetchMock as never;
    const geocoder = new Geocoder();
    const results = await Promise.allSettled(Array.from({ length: 310 }, (_, i) => geocoder.search(String(i))));
    expect(most).toBeLessThanOrEqual(4);
    expect(fetchMock).toHaveBeenCalledTimes(300);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(10);
  });

  it("says when Google no longer has a place", async () => {
    global.fetch = reply(404) as never;
    await expect(new Geocoder().locate("gone")).resolves.toBeNull();
  });
});
