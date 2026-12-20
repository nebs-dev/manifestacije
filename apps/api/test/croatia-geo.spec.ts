import { fallbackCityGeo, normalizeCountyName, COUNTY_TO_REGION_SLUG, lookupVenueGeo, lookupCityGeo, GEO_LOOKUP_TIMEOUT_MS } from "../src/common/croatia-geo";

describe("croatia geo fallback", () => {
  it("maps Rijeka to Primorsko-goranska and Istra/Kvarner without network lookup", () => {
    const geo = fallbackCityGeo("Rijeka");

    expect(geo).toEqual(expect.objectContaining({ countyName: "Primorsko-goranska" }));
    expect(COUNTY_TO_REGION_SLUG[geo!.countyName]).toBe("istra-i-kvarner");
  });

  it("maps Varaždin to Varaždinska and Međimurje/Zagorje without network lookup", () => {
    const geo = fallbackCityGeo("Varaždin");

    expect(geo).toEqual(expect.objectContaining({ countyName: "Varaždinska" }));
    expect(COUNTY_TO_REGION_SLUG[geo!.countyName]).toBe("medimurje-i-zagorje");
  });

  it("maps Drniš to Šibensko-kninska and Dalmacija without network lookup", () => {
    const geo = fallbackCityGeo("Drniš");

    expect(geo).toEqual(expect.objectContaining({ countyName: "Šibensko-kninska" }));
    expect(COUNTY_TO_REGION_SLUG[geo!.countyName]).toBe("dalmacija");
  });

  it("maps Belišće to Osječko-baranjska and Slavonija/Baranja without network lookup", () => {
    const geo = fallbackCityGeo("Belišće");

    expect(geo).toEqual(expect.objectContaining({ countyName: "Osječko-baranjska" }));
    expect(COUNTY_TO_REGION_SLUG[geo!.countyName]).toBe("slavonija-i-baranja");
  });

  it("normalizes county names returned by external geocoders", () => {
    expect(normalizeCountyName("Primorsko-goranska županija")).toBe("Primorsko-goranska");
    expect(normalizeCountyName("Primorje-Gorski Kotar County")).toBe("Primorsko-goranska");
    expect(normalizeCountyName("Sibenik-Knin County")).toBe("Šibensko-kninska");
    expect(normalizeCountyName("Varaždinska županija")).toBe("Varaždinska");
    expect(normalizeCountyName("Osijek-Baranja County")).toBe("Osječko-baranjska");
  });
});

describe("geocoding never holds a save hostage", () => {
  const realFetch = global.fetch;
  let signals: AbortSignal[];

  beforeEach(() => {
    jest.useFakeTimers();
    signals = [];
    delete process.env.GOOGLE_PLACES_API_KEY;
    // A provider that accepts the connection and never answers, which is what
    // a throttled or overloaded Nominatim looks like from the API.
    global.fetch = jest.fn((_url: unknown, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      if (signal) {
        signals.push(signal);
        signal.addEventListener("abort", () => reject(new Error("aborted")));
      }
    })) as typeof fetch;
  });
  afterEach(() => {
    jest.useRealTimers();
    global.fetch = realFetch;
  });

  it("gives up on a venue lookup that does not answer and keeps the save going", async () => {
    const result = lookupVenueGeo({ address: "Županijska 9", venueName: "Galerija Waldinger", cityName: "Osijek" });
    // One timeout per query (address, then venue name).
    await jest.advanceTimersByTimeAsync(GEO_LOOKUP_TIMEOUT_MS);
    await jest.advanceTimersByTimeAsync(GEO_LOOKUP_TIMEOUT_MS);
    await expect(result).resolves.toBeNull();
    expect(signals).toHaveLength(2);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
  });

  it("gives up on a city lookup that does not answer and falls back to the built-in table", async () => {
    const result = lookupCityGeo("Belišće");
    await jest.advanceTimersByTimeAsync(GEO_LOOKUP_TIMEOUT_MS);
    await expect(result).resolves.toEqual(expect.objectContaining({ countyName: "Osječko-baranjska" }));
    expect(signals).toHaveLength(1);
  });
  it("still returns the point when the provider answers in time", async () => {
    // The body is read inside the deadline and handed on as a new Response:
    // this pins that the reply survives that, and no timer is left running.
    global.fetch = jest.fn(async () => new Response(JSON.stringify([{ lat: "45.5550", lon: "18.6955", address: { road: "Županijska" } }]), { status: 200 })) as typeof fetch;
    const result = await lookupVenueGeo({ address: "Županijska 9", cityName: "Osijek" });
    expect(result).toEqual(expect.objectContaining({ lat: 45.555, lng: 18.6955 }));
    expect(jest.getTimerCount()).toBe(0);
  });

  it("gives up on a reply whose body stalls after the headers arrived", async () => {
    // Headers in time, then nothing: the deadline must cover the body too.
    global.fetch = jest.fn(async (_url: unknown, init?: RequestInit) => {
      const signal = init?.signal;
      if (signal) signals.push(signal);
      const body = new ReadableStream({ start(controller) { signal?.addEventListener("abort", () => controller.error(new Error("aborted"))); } });
      return new Response(body, { status: 200 });
    }) as typeof fetch;
    const result = lookupVenueGeo({ address: "Županijska 9", cityName: "Osijek" });
    await jest.advanceTimersByTimeAsync(GEO_LOOKUP_TIMEOUT_MS);
    await expect(result).resolves.toBeNull();
    expect(signals[0]?.aborted).toBe(true);
  });
});
