import { fromGoogle, type GooglePlace, type ProviderPlace } from "../src/locations/geocoder";
import { cleanAddress, isLocatable, placeKey, placeMoved, pointAfterEdit, streetOf, validPoint } from "../src/locations/place";
import { lookupQueries, matchPlaces } from "../src/locations/place-match";

/**
 * Which provider answers are taken as an event's place. The answers have the
 * shape of real ones for real places in the region, with invented ids.
 */
type Spec = { name?: string; town: string; county?: string; municipality?: string; route?: string; number?: string; at: [number, number]; types?: string[]; country?: string; extent?: number };
function answer({ name, town, municipality, route, number, at, types = ["establishment"], country = "HR", extent = 0.002 }: Spec): GooglePlace {
  return {
    id: `place-${name ?? route ?? town}-${number ?? ""}`,
    location: { latitude: at[0], longitude: at[1] },
    displayName: { text: name ?? [route, number].filter(Boolean).join(" ") },
    types,
    addressComponents: [
      ...(number ? [{ longText: number, types: ["street_number"] }] : []),
      ...(route ? [{ longText: route, types: ["route"] }] : []),
      { longText: town, types: ["locality", "political"] },
      { longText: municipality ?? `Grad ${town}`, types: ["administrative_area_level_2", "political"] },
      { longText: "Hrvatska", shortText: country, types: ["country", "political"] },
    ],
    viewport: { low: { latitude: at[0] - extent, longitude: at[1] - extent }, high: { latitude: at[0] + extent, longitude: at[1] + extent } },
  };
}
const places = (...specs: Spec[]): ProviderPlace[] => specs.map(answer).map(fromGoogle).filter((place): place is ProviderPlace => place !== null);
const street = (text: string, town: string, ...specs: Spec[]) => matchPlaces({ kind: "street", text, query: "" }, town, places(...specs));
const venue = (text: string, town: string, ...specs: Spec[]) => matchPlaces({ kind: "venue", text, query: "" }, town, places(...specs));

describe("matching an address", () => {
  it("takes the house number asked for, diacritics and abbreviations aside", () => {
    expect(street("Ul. Ljudevita Gaja 28", "Čepin", { town: "Čepin", municipality: "Općina Čepin", route: "Ulica Ljudevita Gaja", number: "28", at: [45.5284, 18.5785] }))
      .toEqual(expect.objectContaining({ status: "RESOLVED", point: { lat: 45.5284, lng: 18.5785 }, street: "Ulica Ljudevita Gaja 28" }));
  });
  it("does not take a neighbouring house number", () => {
    expect(street("Županijska 9", "Osijek", { town: "Osijek", route: "Županijska ulica", number: "19", at: [45.55, 18.69] })).toEqual({ status: "AMBIGUOUS", reason: "no_house_number" });
  });
  it("rejects the same street in another town", () => {
    expect(street("Korzo 5", "Đakovo", { town: "Rijeka", route: "Korzo", number: "5", at: [45.3267, 14.4423] })).toEqual({ status: "NO_RESULT", reason: "other_town" });
  });
  it("rejects a place outside Croatia", () => {
    expect(street("Trg slobode 1", "Kneževo", { town: "Kneževo", route: "Trg slobode", number: "1", at: [44.49, 17.38], country: "BA" }).status).toBe("NO_RESULT");
  });
  it("places a short street without a number from the addresses on it", () => {
    const result = street("Ulica pape Ivana Pavla II.", "Đakovo",
      { name: "Kavana", town: "Đakovo", route: "Ulica pape Ivana Pavla II", number: "5", at: [45.3096, 18.4103] },
      { name: "Slastičarnica", town: "Đakovo", route: "Ulica Ivana Pavla II", number: "20", at: [45.3088, 18.4107] },
      { name: "Ured", town: "Đakovo", route: "Ulica pape Ivana Pavla II", number: "9", at: [45.3092, 18.4106] });
    expect(result).toEqual(expect.objectContaining({ status: "RESOLVED", point: { lat: 45.3092, lng: 18.4106 } }));
  });
  it("leaves a long street without a number to a person", () => {
    expect(street("Vukovarska ulica", "Osijek", { town: "Osijek", route: "Vukovarska ulica", at: [45.55, 18.7], types: ["route"], extent: 0.02 })).toEqual({ status: "AMBIGUOUS", reason: "long_street" });
  });
  it("tells a square from a street of the same name", () => {
    expect(street("Trg bana Jelačića 3", "Osijek", { town: "Osijek", route: "Ulica bana Jelačića", number: "3", at: [45.55, 18.7] }).status).not.toBe("RESOLVED");
  });
});

describe("matching a venue", () => {
  it("recognises the official name behind the one written", () => {
    expect(venue("zgrada Gradske uprave", "Đakovo", { name: "Gradska uprava Đakovo", town: "Đakovo", at: [45.3097, 18.4098] }).status).toBe("RESOLVED");
    expect(venue("Koncertna dvorana Franjo Krežma - KCO", "Osijek", { name: "Koncertna dvorana Franjo Krežma", town: "Osijek", at: [45.5559, 18.6952] }).status).toBe("RESOLVED");
  });
  it("does not take a different venue that shares a word", () => {
    expect(venue("Nacionalna knjižnica i čitaonica Kutjevo", "Kutjevo", { name: "Narodna knjižnica i čitaonica Kutjevo", town: "Kutjevo", at: [45.42, 17.88] })).toEqual({ status: "AMBIGUOUS", reason: "name_differs" });
    expect(venue("Bivša kino dvorana", "Orahovica", { name: "Stadion Orahovica", town: "Orahovica", at: [45.53, 17.88] }).status).toBe("NO_RESULT");
  });
  it("never takes a generic name, however alone it is", () => {
    expect(venue("Ispred Župne crkve", "Valpovo", { name: "Župna crkva Bezgrešnog začeća BDM", town: "Valpovo", at: [45.6593, 18.4182] })).toEqual({ status: "AMBIGUOUS", reason: "name_differs" });
  });
  it("never takes the town, the county or the town's centre for a venue", () => {
    expect(venue("Šetališna zona", "Požega", { name: "Požega", town: "Požega", at: [45.34, 17.68], types: ["locality", "political"] }).status).toBe("NO_RESULT");
    expect(venue("Požeško-slavonska županija", "Požega", { name: "Požeško-slavonska županija", town: "Požega", at: [45.3, 17.7], types: ["administrative_area_level_1", "political"] }).status).toBe("NO_RESULT");
  });
  it("leaves two far apart matches to a person", () => {
    expect(venue("Oxygene", "Osijek", { name: "Oxygene", town: "Osijek", at: [45.55, 18.68] }, { name: "Oxygene", town: "Osijek", at: [45.57, 18.72] })).toEqual({ status: "AMBIGUOUS", reason: "several_places" });
  });
  it("has nothing to say about an empty answer", () => {
    expect(venue("Galerija Waldinger", "Osijek")).toEqual({ status: "NO_RESULT", reason: "not_found" });
  });
});

/** Each of these was once taken for the place asked for. */
describe("near misses", () => {
  const osijek = (over: Partial<Spec>): Spec => ({ town: "Osijek", at: [45.55, 18.69], ...over });
  it("an outlying settlement is not the town whose municipality it is in", () => {
    expect(street("Kolodvorska 5", "Osijek", { town: "Višnjevac", municipality: "Grad Osijek", route: "Kolodvorska ulica", number: "5", at: [45.57, 18.62] })).toEqual({ status: "NO_RESULT", reason: "other_town" });
  });
  it("one address on a street without a number does not show how long the street is", () => {
    expect(street("Strossmayerova ulica", "Osijek", osijek({ name: "Pekara", route: "Strossmayerova ulica", number: "250" }))).toEqual({ status: "AMBIGUOUS", reason: "long_street" });
  });
  it.each([["Zagrebačka ulica 10", "Zagrebačka cesta", "10"], ["Drinska 5", "Drinska odvojak", "5"], ["Drinska 1. odvojak 5", "Drinska 2. odvojak", "5"]])("%s is not on %s", (asked, route, number) => {
    expect(street(asked, "Osijek", osijek({ route, number })).status).not.toBe("RESOLVED");
  });
  it.each([["Gajeva 28", "Ulica Ljudevita Gaja"], ["Ljudevita Gaja 28", "Gajeva ulica"], ["Krležina 28", "Ulica Miroslava Krleže"]])("%s is on %s", (asked, route) => {
    expect(street(asked, "Osijek", osijek({ route, number: "28" })).status).toBe("RESOLVED");
  });
  it.each([["Osnovna škola Ljudevita Gaja", "Srednja škola Ljudevita Gaja"], ["Crkva sv. Ivana Krstitelja", "Kapela sv. Ivana Krstitelja"]])("%s is not %s", (asked, name) => {
    expect(venue(asked, "Osijek", osijek({ name }))).toEqual({ status: "AMBIGUOUS", reason: "name_differs" });
  });
  it("a name that only says the kind of place is taken only when the town has one", () => {
    const hall = osijek({ name: "Sportska dvorana" });
    expect(venue("Sportska dvorana", "Osijek", hall).status).toBe("RESOLVED");
    expect(venue("Sportska dvorana", "Osijek", hall, osijek({ name: "Dvorana Gradski vrt", at: [45.54, 18.7] }))).toEqual({ status: "AMBIGUOUS", reason: "several_places" });
  });
  it("a numbered hall is not the other one", () => {
    expect(venue("Dvorana 1", "Osijek", osijek({ name: "Dvorana 2" })).status).not.toBe("RESOLVED");
    expect(venue("Dvorana 1", "Osijek", osijek({ name: "Dvorana 1" })).status).toBe("RESOLVED");
  });
  it.each([["9A", "9B", "AMBIGUOUS"], ["9a", "9 A", "RESOLVED"], ["9A", "9", "RESOLVED"], ["9", "9A", "RESOLVED"]])("house number %s, found %s: %s", (asked, number, status) => {
    expect(street(`Županijska ${asked}`, "Osijek", osijek({ route: "Županijska ulica", number })).status).toBe(status);
  });
  it("takes the exact house number when its neighbour is found too", () => {
    expect(street("Županijska 9", "Osijek", osijek({ route: "Županijska ulica", number: "9A", at: [45.551, 18.69] }), osijek({ route: "Županijska ulica", number: "9" }))).toMatchObject({ point: { lat: 45.55, lng: 18.69 } });
  });
  it("a venue found on another street than the one stated is left to a person", () => {
    const place = { venueName: "Restoran Mlin", address: "Županijska 9", cityName: "Osijek" };
    const byVenue = lookupQueries(place).find((query) => query.kind === "venue")!;
    expect(matchPlaces(byVenue, "Osijek", places(osijek({ name: "Restoran Mlin", route: "Vukovarska ulica", number: "200" })))).toEqual({ status: "AMBIGUOUS", reason: "address_differs" });
    expect(matchPlaces(byVenue, "Osijek", places(osijek({ name: "Restoran Mlin", route: "Županijska ulica", number: "11" }))).status).toBe("RESOLVED");
  });
});

describe("what is asked", () => {
  it("asks for the address first only when it has a house number", () => {
    expect(lookupQueries({ venueName: "Galerija Waldinger", address: "Fakultetska 7", cityName: "Osijek" }).map((q) => q.query)).toEqual(["Fakultetska 7, Osijek, Hrvatska", "Galerija Waldinger, Osijek, Hrvatska"]);
    expect(lookupQueries({ venueName: "Galerija Waldinger", address: "Fakultetska ulica", cityName: "Osijek" })[0].kind).toBe("venue");
  });
  it("needs a town, and a place within it", () => {
    expect(isLocatable({ venueName: "Dvorana", cityName: null })).toBe(false);
    expect(isLocatable({ address: "31000 Osijek, Hrvatska", cityName: "Osijek" })).toBe(false);
    expect(isLocatable({ venueName: "Dvorana", cityName: "Osijek" })).toBe(true);
  });
  it("reads streets and house numbers", () => {
    expect(streetOf("Kneza Trpimira 2/A")).toEqual({ street: "Kneza Trpimira", number: "2a" });
    expect(streetOf("Trg 30. svibnja")).toEqual({ street: "Trg 30. svibnja" });
    expect(streetOf("Matica umirovljenika")).toBeNull();
  });
});

describe("one place, one key", () => {
  it("does not depend on case, diacritics or a repeated town", () => {
    expect(placeKey({ venueName: "Galerija Waldinger", address: "Županijska 9, 31000 Osijek, Hrvatska", cityName: "Osijek" })).toBe(placeKey({ venueName: "galerija waldinger", address: "Zupanijska 9", cityName: "Grad Osijek" }));
  });
  it("is the same for a stored place whose text was cut", () => {
    const address = `Trg ${"a".repeat(195)} ${"b".repeat(40)}`;
    expect(placeKey({ address: address.slice(0, 200), cityName: "Osijek" })).toBe(placeKey({ address, cityName: "Osijek" }));
  });
  it("keeps the same venue name in two towns apart", () => {
    expect(placeKey({ venueName: "Dvorana", cityName: "Osijek" })).not.toBe(placeKey({ venueName: "Dvorana", cityName: "Zagreb" }));
  });
  it("drops an address that only repeats the town or the venue", () => {
    expect(cleanAddress({ venueName: "Gradski park", address: "Gradski park, Đakovo", cityName: "Đakovo" })).toBe("");
  });
});

describe("whether an edit moved the event", () => {
  const at = { venueName: "Oxygene", address: "Kapucinska 41", cityName: "Osijek" };
  it.each([
    ["another address", { ...at, address: "Županijska 9" }, true],
    ["another town", { ...at, cityName: "Zagreb" }, true],
    ["the same address written differently", { ...at, address: "kapucinska 41, Osijek" }, false],
    ["a renamed venue at the address", { ...at, venueName: "Klub Oxygene" }, false],
    ["the address removed, the venue kept", { ...at, address: "" }, false],
  ])("%s", (_name, after, moved) => expect(placeMoved(at, after)).toBe(moved));
  it("another venue without an address", () => {
    expect(placeMoved({ venueName: "Oxygene", cityName: "Osijek" }, { venueName: "Exit", cityName: "Osijek" })).toBe(true);
  });
  it("not the first venue of an event that named only its town", () => {
    expect(placeMoved({ cityName: "Osijek" }, { venueName: "Exit", cityName: "Osijek" })).toBe(false);
  });
  it("a point carried along to another place is dropped, a newly chosen one is not", () => {
    const old = { lat: 45.5, lng: 18.6 };
    const chosen = { lat: 45.6, lng: 18.7 };
    expect(pointAfterEdit(at, { ...at, address: "Županijska 9" }, old, old)).toBeNull();
    expect(pointAfterEdit(at, { ...at, address: "Županijska 9" }, old, chosen)).toEqual(chosen);
    expect(pointAfterEdit(at, at, old, old)).toEqual(old);
  });
});

it.each([[45.5, null], [null, 18.6], [0, 0], [91, 18], [45, 181], [Number.NaN, 18], ["45", "18"]])("(%s, %s) is not a point", (lat, lng) => expect(validPoint(lat, lng)).toBeNull());
