import { factsIn } from "../src/enrichment/facts";
import { missingValues, offeredBy } from "../src/enrichment/enrichment.service";

describe("facts a text states in so many words", () => {
  it("reads a price with the words it stands in", () => {
    expect(factsIn("Dođite!\nCijena ulaznice je 7,00 €.\nVidimo se.")).toMatchObject({ priceText: { value: "7 €", evidence: "Cijena ulaznice je 7,00 €." }, isFree: { value: false } });
  });
  it.each([["Ulaz je slobodan."], ["Ulaz slobodan do popunjenja mjesta."], ["Besplatan ulaz!"]])("reads a free entry: %s", (text) => {
    expect(factsIn(text).isFree?.value).toBe(true);
  });
  it.each([
    ["two prices", "Ulaznice: 5 € u pretprodaji, 8 € na dan koncerta."],
    ["free for some", "Ulaz je besplatan za djecu do 7 godina."],
    ["a prize", "Nagradni fond iznosi 500 €."],
    ["nothing said", "Koncert tamburaša u domu kulture."],
    ["not free", "Ulaz nije besplatan."],
    ["free, with a prize", "Turnir u belotu. Ulaz je slobodan, a nagradni fond iznosi 500 €."],
    ["free, with a team's fee", "Kotizacija za ekipe je 50 €. Ulaz za posjetitelje je slobodan."],
    ["free, with a price of drinks", "Ulaz slobodan. Cijena pića 3 €."],
    ["a price of drinks alone", "Koncert. Cijena pića 3 €."],
    ["a range", "Cijena ulaznice: 10-15 €"],
    ["a lowest price", "Ulaznice od 5 €."],
    ["a price for some", "Cijena ulaznice za umirovljenike je 3 €."],
    ["the price of drinks and of a child's ticket", "Piće 5 €.\nUlaznica za djecu 5 €."],
    ["free for some, said first", "Za djecu je ulaz besplatan, odrasli plaćaju na blagajni."],
    ["free for some, without the rest", "Za umirovljenike je ulaz besplatan."],
    ["what a ticket includes", "Ulaznica uključuje bon u vrijednosti 5 €."],
  ])("states no price: %s", (_name, text) => {
    expect(factsIn(text).priceText).toBeUndefined();
    expect(factsIn(text).isFree).toBeUndefined();
  });
  it("reads what one person pays, and what it is for", () => {
    expect(factsIn("Ulaznice po cijeni od 20 eura dostupne su na blagajni.").priceText?.value).toBe("20 €");
    expect(factsIn("Što je uključeno u 80 eura\nDoček stoji 80 eura po osobi, a u cijenu je uključena večera.").priceText?.value).toBe("80 € po osobi");
    expect(factsIn("Cijena: 10 EUR po djetetu za jedan dan").priceText?.value).toBe("10 € po djetetu za jedan dan");
    expect(factsIn("Večera stoji 80 € po osobi, a stol 200 €.").priceText).toBeUndefined();
    expect(factsIn("Nagrada iznosi 50 € po osobi.").priceText).toBeUndefined();
    // What one eats or sleeps for beside the event is no ticket; "večer" is an evening.
    for (const line of ["Večera 40 € po osobi", "Uz najavu je moguć ručak, 15 € po osobi.", "Noćenje s doručkom 35 € po osobi"]) expect(factsIn(line).priceText).toBeUndefined();
    expect(factsIn("Gala večer, 50 € po osobi").priceText?.value).toBe("50 € po osobi");
  });
  it("does not take a house number for a venue", () => {
    expect(factsIn("Film je u Društvenom domu (adresa: Klakar 26a).")).toMatchObject({ address: { value: "Klakar 26a" } });
    expect(factsIn("Film je u Društvenom domu (adresa: Klakar 26a).").venueName).toBeUndefined();
  });
  it("reads the first sentence whole", () => {
    expect(factsIn("Ulaznica 5 €. Vidimo se!").priceText).toEqual({ value: "5 €", evidence: "Ulaznica 5 €." });
  });
  it.each([
    ["a map", "Interaktivna karta grada: https://www.openstreetmap.org/abc"],
    ["a page beside a word about tickets", "Više na https://tz-nasice.hr, ulaznice na blagajni."],
  ])("does not take %s for a ticket link", (_name, text) => { expect(factsIn(text).ticketUrl).toBeUndefined(); });
  it("takes an address given right after the word for tickets", () => {
    expect(factsIn("Ulaznice: https://kulturni-centar.hr/kupi").ticketUrl?.value).toBe("https://kulturni-centar.hr/kupi");
  });
  it("tells a ticket shop from another link", () => {
    expect(factsIn("Ulaznice su na [Entriju](https://www.entrio.hr/event/kune-1).")).toMatchObject({ ticketUrl: { value: "https://www.entrio.hr/event/kune-1" } });
    const facts = factsIn("Više na https://tz.hr/program.");
    expect(facts.ticketUrl).toBeUndefined();
    expect(facts.link?.value).toBe("https://tz.hr/program");
  });
  it("reads a labelled place, and not two of them", () => {
    expect(factsIn("📍 Dom kulture, Trg slobode 3, Belišće")).toMatchObject({ venueName: { value: "Dom kulture" }, address: { value: "Trg slobode 3" } });
    expect(factsIn("Lokacija: Trg kralja Tomislava, Belišće")).toMatchObject({ address: { value: "Trg kralja Tomislava" } });
    expect(factsIn("Lokacija: uskoro")).toEqual({});
    expect(factsIn("Lokacija: Dom kulture\nLokacija: Gradski park").venueName).toBeUndefined();
  });
});

describe("only what an event lacks is offered to it", () => {
  const event = { title: "Koncert", description: "Opis koncerta koji je urednik napisao i potvrdio.", isFree: null, priceText: null, ticketUrl: null, sourceUrl: null, imageUrl: null,
    address: null, venueId: null, venue: null, city: { name: "Belišće", lat: null, lng: null }, cityName: "Belišće" } as never as Parameters<typeof missingValues>[0];
  const offered = offeredBy({ title: "Koncert", description: "Drugi, dulji opis iz izvora koji ne smije zamijeniti urednički.", isFree: false, priceText: "7 €", ticketUrl: "javascript:alert(1)", venueName: "Dom kulture", address: "Trg slobode 3" });
  it("keeps the editor's words and fills the gaps", () => {
    expect(Object.keys(missingValues(event, offered)).sort()).toEqual(["address", "isFree", "priceText", "venueName"]);
  });
  it("never replaces a stored value, nor puts a price on a free event", () => {
    const full = { ...event, isFree: true, venueId: 3, venue: { name: "Kino", address: "Radnička 1", lat: null, lng: null } } as typeof event;
    expect(missingValues(full, offered)).toEqual({});
  });
  it("does not take the town for a venue", () => {
    expect(missingValues(event, { venueName: { value: "Grad Belišće" } })).toEqual({});
  });
  it("an unknown price stays unknown", () => {
    expect(offeredBy({ title: "Koncert", isFree: null, priceText: "" })).toEqual({});
  });
});

it("does not take the price of something hired or tasted for the entry", () => {
  for (const text of ["Najam klizaljki stoji 3 € po osobi.", "Posudba skija je 10 € po osobi.", "Koncert je u subotu. Na štandu degustacija 10 € po osobi."]) expect(factsIn(text).priceText).toBeUndefined();
  expect(factsIn("Ulaznica stoji 10 € po osobi.").priceText?.value).toBe("10 € po osobi");
});
