import { AiEventParserService } from "../src/ai-parser/ai-event-parser.service";
import { dropPastCandidates } from "../src/ai-parser/candidate-filters";

// ── Fixtures ──────────────────────────────────────────────────────────────────

// Structured format (DD.MM.YYYY on its own line, used by older import paths)
const STRUCTURED_FIXTURE = `
Događanja koja nam slijede

Srpanj 2026

10.7.2026
Etno fest Baranja
Kneževi Vinogradi
Tradicijski festival bunjačke i šokačke kulture s glazbom, plesom i gastronomijom Baranje.

17.7.2026
Večer uz Dunav
Vukovar
Glazbeni program uz obalu Dunava. Besplatno.

24.7.2026
Vinkovačke jeseni – Ljetna predigra
Vinkovci
Folklorna priredba i izložba tradicijskog rukotvorstva.

Kolovoz 2026

5.8.2026
Đakovački vezovi
Đakovo
Međunarodni festival folklora. Ulaznica: 10 EUR.

12.8.2026
Slavonski maraton
Osijek
Trčanje uz rijeku Dravu kroz povijesni dio Osijeka.

Rujan 2026

6.9.2026
Gastro sajam – Slavonski specijaliteti
Našice
Sajam tradicijske hrane i pića. Besplatan ulaz.
`.trim();

// Real Visit Slavonija inline format: "DD.MM., Title – City" on one line, grouped by month heading.
// Covers all date patterns described in requirements.
const VISIT_SLAVONIA_INLINE_FIXTURE = `
Događanja koja nam slijede

LIPANJ 2026.

6./2026., Plava noć 2026. – Đakovo
6./2026., Putevima baranjskih vinogradara – Beli Manastir
Do 5.7., Copacabana Beach Bar sezona – Erdut
Do 5.7., Korzo Party – Osijek

SRPANJ 2026.

3.-4.7., Reunited Festival – Beli Manastir
3.-5.7., Picin Park Fest – Erdut
3.7.-28.8., Plaža Copacabana – Erdut
4.7., Koktejl party uz glazbu – Erdut
10.7., Etno-gastronomska večer – Vukovar
15.7., Vinkovački tamburaši – Vinkovci
20.7., Gastro sajam Slavonije – Našice

KOLOVOZ 2026.

12./2026., Zimski specijal – Osijek
6./2027., Ljetni festival folklora – Vinkovci
`.trim();

// ── Test suite ────────────────────────────────────────────────────────────────

describe("AiEventParserService", () => {
  let parser: AiEventParserService;

  beforeEach(() => {
    parser = new AiEventParserService();
  });

  // ── Existing structured-format tests (must keep passing) ──────────────────

  it("parses deterministic structured text (single event)", async () => {
    const parsed = await parser.parse({
      rawText: "Naslov: Koncert\nDatum: 2026-07-10\nVrijeme: 20:00\nGrad: Osijek\nKategorija: Glazba\nLokacija: Tvrđa\nBesplatno",
    });
    expect(parsed.title).toBe("Koncert");
    expect(parsed.city).toBe("Osijek");
    expect(parsed.isFree).toBe(true);
    expect(parsed.missingFields).toEqual([]);
  });

  it("extracts multiple candidates from a structured multi-event source page", async () => {
    const result = await parser.parseBatch({ rawText: STRUCTURED_FIXTURE });
    expect(result.sourceType).toBe("batch");
    expect(result.candidates.length).toBeGreaterThanOrEqual(4);
  });

  it("preserves sourceUrl on every candidate (structured)", async () => {
    const sourceUrl = "https://visitslavoniabaranja.com/event/dogadanja-koja-nam-slijede/";
    const result = await parser.parseBatch({ rawText: STRUCTURED_FIXTURE, sourceUrl });
    for (const c of result.candidates) {
      expect(c.sourceUrl).toBe(sourceUrl);
    }
  });

  it("extracts Osijek and other Slavonian cities from structured fixture", async () => {
    const result = await parser.parseBatch({ rawText: STRUCTURED_FIXTURE });
    const cities = result.candidates.map((c) => c.city).filter(Boolean);
    expect(cities.length).toBeGreaterThan(0);
    expect(cities).toContain("Osijek");
  });

  it("detects free admission from besplatno keyword (structured)", async () => {
    const result = await parser.parseBatch({ rawText: STRUCTURED_FIXTURE });
    const vukovarEvent = result.candidates.find((c) => c.city === "Vukovar");
    expect(vukovarEvent?.isFree).toBe(true);
  });

  it("marks startsAt missing when no date found in block", async () => {
    const result = await parser.parseBatch({
      rawText: "Festival Folklora\nOsijek\nVeliki folklor festival bez datuma",
    });
    expect(result.candidates[0].missingFields).toContain("startsAt");
    expect(result.candidates[0].warnings.some((w) => w.includes("Datum"))).toBe(true);
  });

  it("marks city missing when no known city found", async () => {
    const result = await parser.parseBatch({
      rawText: "Naslov: Ljetni Koncert\nDatum: 2026-07-15\nKategorija: Glazba\nNepoznato mjesto",
    });
    expect(result.candidates[0].missingFields).toContain("city");
  });

  it("all batch candidates with missing date/location have missingFields set", async () => {
    const result = await parser.parseBatch({ rawText: STRUCTURED_FIXTURE });
    for (const c of result.candidates) {
      if (c.missingFields.includes("startsAt") || c.missingFields.includes("city")) {
        expect(c.missingFields.length).toBeGreaterThan(0);
        expect(c.confidence).toBeLessThan(1.0);
      }
    }
  });

  it("strips HTML tags and parses events from HTML input", async () => {
    const rawHtml = `
      <html><body>
        <h2>Srpanj</h2>
        <div class="event">
          <span class="date">15.7.2026</span>
          <h3>Ljetni Koncert</h3>
          <p>Osijek, Tvrđa – Besplatno</p>
        </div>
        <div class="event">
          <span class="date">20.7.2026</span>
          <h3>Sajam hrane</h3>
          <p>Đakovo – Ulaznica 5 EUR</p>
        </div>
      </body></html>
    `;
    const result = await parser.parseBatch({ rawHtml });
    expect(result.candidates.length).toBeGreaterThanOrEqual(2);
    expect(result.candidates.some((c) => c.city === "Osijek")).toBe(true);
  });

  it("preserves paragraph breaks in parsed descriptions instead of flattening to one line", async () => {
    const result = await parser.parseBatch({
      rawText: `
15.7.2026
Ljetni koncert
Osijek

Prvi odlomak opisa događaja.

Drugi odlomak s dodatnim informacijama.
      `.trim(),
    });

    expect(result.candidates[0].description).toContain("Prvi odlomak opisa događaja.\n\nDrugi odlomak");
  });

  it("initialises all candidates with _status pending", async () => {
    const result = await parser.parseBatch({ rawText: STRUCTURED_FIXTURE });
    for (const c of result.candidates) {
      expect((c as any)._status).toBe("pending");
    }
  });

  // ── Confidence cap ────────────────────────────────────────────────────────

  it("never returns confidence of 1.0 for any parsed candidate", async () => {
    const result = await parser.parseBatch({ rawText: STRUCTURED_FIXTURE });
    for (const c of result.candidates) {
      expect(c.confidence).toBeLessThan(1.0);
    }
  });

  it("never returns confidence of 1.0 from inline fixture", async () => {
    const result = await parser.parseBatch({ rawText: VISIT_SLAVONIA_INLINE_FIXTURE });
    for (const c of result.candidates) {
      expect(c.confidence).toBeLessThan(1.0);
    }
  });

  // ── Visit Slavonija inline format ─────────────────────────────────────────

  it("detects Visit Slavonija inline style and returns sourceType batch", async () => {
    const result = await parser.parseBatch({ rawText: VISIT_SLAVONIA_INLINE_FIXTURE });
    expect(result.sourceType).toBe("batch");
  });

  it("extracts more than 10 candidates from inline fixture", async () => {
    const result = await parser.parseBatch({ rawText: VISIT_SLAVONIA_INLINE_FIXTURE });
    expect(result.candidates.length).toBeGreaterThan(10);
  });

  it("preserves sourceUrl on every candidate (inline)", async () => {
    const url = "https://visitslavoniabaranja.com/event/dogadanja-koja-nam-slijede/";
    const result = await parser.parseBatch({ rawText: VISIT_SLAVONIA_INLINE_FIXTURE, sourceUrl: url });
    for (const c of result.candidates) {
      expect(c.sourceUrl).toBe(url);
    }
  });

  it("initialises all inline candidates with _status pending", async () => {
    const result = await parser.parseBatch({ rawText: VISIT_SLAVONIA_INLINE_FIXTURE });
    for (const c of result.candidates) {
      expect((c as any)._status).toBe("pending");
    }
  });

  it("strips date prefix: '3.-4.7., Reunited Festival – ...' → title 'Reunited Festival'", async () => {
    const result = await parser.parseBatch({ rawText: VISIT_SLAVONIA_INLINE_FIXTURE });
    const reunited = result.candidates.find((c) => c.title === "Reunited Festival");
    expect(reunited).toBeDefined();
    expect(reunited!.title).toBe("Reunited Festival");
  });

  it("parses city correctly from '3.-4.7., Reunited Festival – Beli Manastir'", async () => {
    const result = await parser.parseBatch({ rawText: VISIT_SLAVONIA_INLINE_FIXTURE });
    const reunited = result.candidates.find((c) => c.title === "Reunited Festival");
    expect(reunited!.city).toBe("Beli Manastir");
  });

  it("prefers a known city in a comma-separated segment near the end", async () => {
    const result = await parser.parseBatch({
      rawText: "SRPANJ 2026.\n4.7., Ljetna večer – Dom kulture, program na otvorenom, Donji Miholjac",
    });
    expect(result.candidates[0].city).toBe("Donji Miholjac");
  });

  it("does not treat title fragments like 'festival pjevača amatera' as a city", async () => {
    const result = await parser.parseBatch({
      rawText: "SRPANJ 2026.\n4.7., Festival pjevača amatera – festival pjevača amatera",
    });
    expect(result.candidates[0].city).toBe("");
    expect(result.candidates[0].missingFields).toContain("city");
  });

  it("does not default city to Osijek for non-Osijek events", async () => {
    const result = await parser.parseBatch({ rawText: VISIT_SLAVONIA_INLINE_FIXTURE });
    // Reunited Festival is in Beli Manastir, not Osijek
    const reunited = result.candidates.find((c) => c.title === "Reunited Festival");
    expect(reunited!.city).not.toBe("Osijek");
    // Picin Park Fest is in Erdut
    const picin = result.candidates.find((c) => c.title === "Picin Park Fest");
    expect(picin?.city).not.toBe("Osijek");
  });

  it("sets city to Osijek only when source line actually contains Osijek", async () => {
    const result = await parser.parseBatch({ rawText: VISIT_SLAVONIA_INLINE_FIXTURE });
    const osijekEvents = result.candidates.filter((c) => c.city === "Osijek");
    // Only "Korzo Party – Osijek" and "Zimski specijal – Osijek" should have Osijek
    for (const e of osijekEvents) {
      // Verify the city came from the source line, not default
      expect(e.title).not.toBe("Reunited Festival");
      expect(e.title).not.toBe("Picin Park Fest");
    }
  });

  it("adds missingFields:startsAt and warning for month-only date lines", async () => {
    const result = await parser.parseBatch({ rawText: VISIT_SLAVONIA_INLINE_FIXTURE });
    // "6./2026., Plava noć 2026. – Đakovo" has month-only date
    const plava = result.candidates.find((c) => c.title.includes("Plava noć"));
    expect(plava).toBeDefined();
    expect(plava!.missingFields).toContain("startsAt");
    expect(plava!.warnings.some((w) => w.includes("exact date missing"))).toBe(true);
  });

  it("adds warning for 'Do' (end-date-only) lines", async () => {
    const result = await parser.parseBatch({ rawText: VISIT_SLAVONIA_INLINE_FIXTURE });
    const copacabana = result.candidates.find((c) => c.title.includes("Copacabana Beach Bar"));
    expect(copacabana).toBeDefined();
    expect(copacabana!.warnings.some((w) => w.includes("start date unknown"))).toBe(true);
  });

  it("parses cross-month range: startsAt July, endsAt August", async () => {
    const result = await parser.parseBatch({ rawText: VISIT_SLAVONIA_INLINE_FIXTURE });
    const plazaCopa = result.candidates.find((c) => c.title === "Plaža Copacabana");
    expect(plazaCopa).toBeDefined();
    expect(plazaCopa!.startsAt).toContain("-07-");
    expect(plazaCopa!.endsAt).toContain("-08-");
  });

  it("parses same-month range: both startsAt and endsAt in July", async () => {
    const result = await parser.parseBatch({ rawText: VISIT_SLAVONIA_INLINE_FIXTURE });
    const reunited = result.candidates.find((c) => c.title === "Reunited Festival");
    expect(reunited!.startsAt).toContain("-07-03");
    expect(reunited!.endsAt).toContain("-07-04");
  });

  it("parses single date: startsAt is set, endsAt empty", async () => {
    const result = await parser.parseBatch({ rawText: VISIT_SLAVONIA_INLINE_FIXTURE });
    const koktejl = result.candidates.find((c) => c.title.includes("Koktejl party"));
    expect(koktejl).toBeDefined();
    expect(koktejl!.startsAt).toContain("-07-04");
    expect(koktejl!.endsAt).toBe("");
  });

  it("confidence is lower for month-only date candidates than exact-date candidates", async () => {
    const result = await parser.parseBatch({ rawText: VISIT_SLAVONIA_INLINE_FIXTURE });
    const plava = result.candidates.find((c) => c.title.includes("Plava noć"))!;
    const koktejl = result.candidates.find((c) => c.title.includes("Koktejl party"))!;
    expect(plava.confidence).toBeLessThan(koktejl.confidence);
  });

  // ── HTML entity decoding ──────────────────────────────────────────────────

  it("decodes &#8211; (en dash) in HTML input", async () => {
    const rawHtml = `
      <html><body>
        <p>SRPANJ 2026.</p>
        <p>4.7., Ljetni koncert &#8211; Osijek</p>
        <p>10.7., Etno festival &#8211; Đakovo</p>
      </body></html>
    `;
    const result = await parser.parseBatch({ rawHtml });
    expect(result.candidates.length).toBeGreaterThanOrEqual(2);
    // After decoding &#8211; → –, parseTitleAndLocation should split on –
    const ljetni = result.candidates.find((c) => c.title === "Ljetni koncert");
    expect(ljetni).toBeDefined();
    expect(ljetni!.city).toBe("Osijek");
  });

  it("decodes &#8212; (em dash) in HTML input", async () => {
    const rawHtml = `<p>SRPANJ 2026.</p><p>5.7., Jazz večer &#8212; Vukovar</p>`;
    const result = await parser.parseBatch({ rawHtml });
    const jazz = result.candidates.find((c) => c.title === "Jazz večer");
    expect(jazz?.city).toBe("Vukovar");
  });

  it("decodes numeric HTML entities in general htmlToText", async () => {
    const rawHtml = `<p>Naslov: Koncert &#38; Festival</p><p>Datum: 2026-08-01</p><p>Grad: Osijek</p>`;
    const result = await parser.parseBatch({ rawHtml });
    // &#38; = & → title should contain &
    expect(result.candidates[0].title).toContain("&");
  });

  // ── Category inference ────────────────────────────────────────────────────

  it("does not assign glazba to events with only 'festival' in title", async () => {
    const result = await parser.parseBatch({
      rawText: "Naslov: Vinkovačke jeseni Festival\nDatum: 2026-09-01\nGrad: Vinkovci",
    });
    expect(result.candidates[0].category).not.toBe("glazba");
  });

  it("assigns tradicija-i-folklor to event with 'folklor' keyword", async () => {
    const result = await parser.parseBatch({
      rawText: "Naslov: Smotra folklora\nDatum: 2026-07-20\nGrad: Đakovo",
    });
    expect(result.candidates[0].category).toBe("tradicija-i-folklor");
  });

  it("assigns gastro to gastro events", async () => {
    // The taxonomy's real slug is "gastro" — "hrana-i-vino" doesn't exist as
    // a category, so guessing it silently fell through to "ostalo".
    const result = await parser.parseBatch({
      rawText: "Naslov: Gastro sajam specijaliteta\nDatum: 2026-08-10\nGrad: Našice",
    });
    expect(result.candidates[0].category).toBe("gastro");
  });

  it("assigns sport to maraton events", async () => {
    const result = await parser.parseBatch({
      rawText: "Naslov: Slavonski maraton\nDatum: 2026-09-15\nGrad: Osijek",
    });
    expect(result.candidates[0].category).toBe("sport");
  });

  // ── Slavonija/Baranja city coverage and image extraction ─────────────────

  it.each([
    "Donji Miholjac",
    "Erdut",
    "Čepin",
    "Belišće",
    "Darda",
    "Bilje",
    "Bizovac",
    "Kneževi Vinogradi",
    "Batina",
    "Aljmaš",
  ])("recognises common Slavonija/Baranja city: %s", async (city) => {
    const result = await parser.parseBatch({
      rawText: `SRPANJ 2026.\n4.7., Ljetna manifestacija – ${city}`,
    });
    expect(result.candidates[0].city).toBe(city);
    expect(result.candidates[0].missingFields).not.toContain("city");
  });

  it("normalises og:image to absolute URL and preserves source image URL", async () => {
    const result = await parser.parseBatch({
      sourceUrl: "https://example.hr/events/page",
      rawHtml: `
        <html>
          <head><meta property="og:image" content="/images/poster.jpg"></head>
          <body><p>SRPANJ 2026.</p><p>4.7., Ljetni koncert – Osijek</p></body>
        </html>
      `,
    });

    expect(result.candidates[0].imageUrl).toBe("https://example.hr/images/poster.jpg");
    expect(result.candidates[0].imageSourceUrl).toBe("https://example.hr/events/page");
  });

  it("normalises twitter:image to absolute URL", async () => {
    const result = await parser.parseBatch({
      sourceUrl: "https://example.hr/events/page",
      rawHtml: `
        <html>
          <head><meta name="twitter:image" content="poster.jpg"></head>
          <body><p>SRPANJ 2026.</p><p>4.7., Ljetni koncert – Osijek</p></body>
        </html>
      `,
    });

    expect(result.candidates[0].imageUrl).toBe("https://example.hr/events/poster.jpg");
  });

  it("reads explicit schema.org subEvent schedules", () => {
    const result = parser.extractJsonLdEvents(`
      <script type="application/ld+json">
      {
        "@context": "https://schema.org",
        "@type": "Event",
        "name": "Festival",
        "startDate": "2026-08-14",
        "endDate": "2026-08-16",
        "location": { "@type": "Place", "address": { "addressLocality": "Osijek" } },
        "subEvent": [
          { "@type": "Event", "startDate": "2026-08-14 08:00:00", "endDate": "2026-08-14 22:00:00" },
          { "@type": "Event", "startDate": "2026-08-15 10:00:00", "endDate": "2026-08-15 14:00:00" }
        ]
      }
      </script>
    `, "https://example.hr/festival");
    expect(result?.candidates[0].occurrences).toEqual([
      { startsAt: "2026-08-14T08:00:00+02:00", endsAt: "2026-08-14T22:00:00+02:00", isAllDay: false },
      { startsAt: "2026-08-15T10:00:00+02:00", endsAt: "2026-08-15T14:00:00+02:00", isAllDay: false },
    ]);
  });

  it("reads the unpadded dates one widespread calendar writes, and rejects what is no date", () => {
    const starts = (startDate: string) => parser.extractJsonLdEvents(`<script type="application/ld+json">${JSON.stringify({ "@type": "Event", name: "Koncert", startDate })}</script>`, "https://example.hr/")?.candidates[0]?.startsAt;
    expect(new Date(starts("2027-1-18T20:00+1:00")!).toISOString()).toBe("2027-01-18T19:00:00.000Z");
    expect(new Date(starts("2026-12-5T9:00+1:00")!).toISOString()).toBe("2026-12-05T08:00:00.000Z");
    expect(new Date(starts("2027-7-3")!).toISOString()).toBe("2027-07-02T22:00:00.000Z");
    expect(starts("2027-13-45T20:00+1:00") || "").toBe("");
    // A day the calendar does not have is not the one after it.
    for (const impossible of ["2027-02-30T20:00+01:00", "2027-2-30T20:00+1:00", "2027-02-29T20:00:00Z"]) expect(starts(impossible) || "").toBe("");
    expect(starts("2028-02-29T20:00+01:00")).toBe("2028-02-29T20:00+01:00");
  });

  it("does not manufacture occurrences from a schema.org date range", () => {
    const result = parser.extractJsonLdEvents(`
      <script type="application/ld+json">
      { "@context": "https://schema.org", "@type": "Event", "name": "Festival", "startDate": "2026-08-14", "endDate": "2026-08-16" }
      </script>
    `, "https://example.hr/festival");
    expect(result?.candidates[0].occurrences).toBeUndefined();
  });
});


describe("three-state parsed pricing", () => {
  it.each([undefined, null, "", "  ", "nepoznato"])("does not invent a free price from JSON-LD %s", price => {
    const parser = new AiEventParserService()
    const html = `<script type="application/ld+json">${JSON.stringify({ "@type": "Event", name: "Koncert", startDate: "2099-10-12T20:00:00+02:00", offers: { price } })}</script>`
    expect(parser.extractJsonLdEvents(html, "https://example.test")!.candidates[0].isFree).toBeNull()
  })
  it.each([[0, true], ["0", true], [18, false], ["18", false]])("parses established JSON-LD price %s", (price, expected) => {
    const html = `<script type="application/ld+json">${JSON.stringify({ "@type": "Event", name: "Koncert", startDate: "2099-10-12T20:00:00+02:00", offers: { price } })}</script>`
    expect(new AiEventParserService().extractJsonLdEvents(html, "https://example.test")!.candidates[0].isFree).toBe(expected)
  })
  it.each([["", null], ["Cijena: nije navedena. Ulaznica: provjerite kod organizatora.", null], ["Besplatno", true], ["Ulaznica: 10 EUR", false]])("parses explicit text pricing %s", async (price, expected) => {
    const parsed = await new AiEventParserService().parse({ rawText: `Naslov: Koncert\nDatum: 2099-10-12\nVrijeme: 20:00\nGrad: Osijek\n${price}` })
    expect(parsed.isFree).toBe(expected)
  })
})

// CodeQL js/loop-bound-injection (alert #24): the rule parser made one
// candidate per date it found, with no ceiling, so the size of a pasted or
// submitted text decided how much work followed — about 0.13 ms per candidate
// here, then every candidate matched against existing events, stored in
// parsedJson and rendered as a review card. A 10 MB body is ~170 000 of them.
describe("rule parser: bounded work per source", () => {
  const parser = new AiEventParserService();
  const LEFT_OUT = /^Izvor ima više događaja nego što se automatski čita: nije pročitano (?:(\d+) nadolazećih)?(?: i )?(?:(\d+) prošlih)? događaja\. Unesite ih zasebno\.$/;
  const note = (c: { warnings: string[] }) => c.warnings.find((w) => LEFT_OUT.test(w));
  /** What a card's note says was left unread, by kind. */
  const skipped = (c: { warnings: string[] }) => {
    const m = note(c)?.match(LEFT_OUT);
    return m ? { upcoming: Number(m[1] ?? 0), past: Number(m[2] ?? 0) } : null;
  };

  it("reads at most 100 events from one text, in source order, and tells every card how many it left out", async () => {
    const text = Array.from({ length: 2000 }, (_, i) => `${(i % 28) + 1}.${(i % 12) + 1}.2099. u 20:00\nKoncert broj ${i} u Osijeku, Trg slobode\n`).join("\n");
    const result = await parser.parseBatch({ rawText: text });
    expect(result.candidates).toHaveLength(100);
    expect(result.candidates[0].title).toContain("Koncert broj 0 ");
    expect(result.candidates[99].title).toContain("Koncert broj 99 ");
    // On every card, the way fetch and sub-page warnings are: any one of them
    // may be filtered out before an editor sees it.
    for (const candidate of result.candidates) expect(skipped(candidate)).toEqual({ upcoming: 1900, past: 0 });
  });

  // A season programme lists what already happened first. Past events are
  // dropped after parsing on the organizer and parse-URL paths, so a ceiling
  // that past events could fill would leave the editor with nothing — and no
  // warning, because the warning would be dropped with them.
  it("does not let past events use up the ceiling meant for upcoming ones", async () => {
    const past = Array.from({ length: 150 }, (_, i) => `${(i % 28) + 1}.${(i % 12) + 1}.2020. u 20:00\nProšli koncert ${i} u Osijeku, Trg slobode\n`);
    const upcoming = Array.from({ length: 120 }, (_, i) => `${(i % 28) + 1}.${(i % 12) + 1}.2099. u 20:00\nNovi koncert ${i} u Osijeku, Trg slobode\n`);
    const result = dropPastCandidates(await parser.parseBatch({ rawText: [...past, ...upcoming].join("\n") }));
    expect(result.candidates).toHaveLength(100);
    expect(result.candidates[0].title).toContain("Novi koncert 0 ");
    for (const candidate of result.candidates) expect(skipped(candidate)).toEqual({ upcoming: 20, past: 50 });
  });

  // A block dated today whose time has passed is dropped after parsing, like
  // any past event; counted as upcoming, it filled the ceiling and left later
  // events unread, and the note went with the cards that were dropped.
  describe("at a fixed moment: 12:00 in Zagreb on 19 December 2026", () => {
    beforeEach(() => {
      jest.useFakeTimers({ now: new Date("2026-12-19T11:00:00Z"), doNotFake: ["nextTick", "setImmediate", "setTimeout", "setInterval", "queueMicrotask", "performance"] });
    });
    afterEach(() => {
      jest.useRealTimers();
    });

    it("does not let today's events that have already started use up the ceiling meant for upcoming ones", async () => {
      const earlier = Array.from({ length: 100 }, (_, i) => `19.12.2026. u 08:00\nJutarnji koncert ${i} u Osijeku, Trg slobode\n`);
      const later = Array.from({ length: 120 }, (_, i) => `20.12.2026. u 20:00\nVečernji koncert ${i} u Osijeku, Trg slobode\n`);
      const result = dropPastCandidates(await parser.parseBatch({ rawText: [...earlier, ...later].join("\n") }));
      expect(result.candidates).toHaveLength(100);
      expect(result.candidates[0].title).toContain("Večernji koncert 0 ");
      expect(result.candidates[99].title).toContain("Večernji koncert 99 ");
      for (const candidate of result.candidates) expect(skipped(candidate)).toEqual({ upcoming: 20, past: 0 });
    });

    // The oracle is dropPastCandidates itself: a block dated today past the
    // ceiling is counted as upcoming exactly when its card would survive.
    it("counts a block dated today as past exactly when its card would be dropped", async () => {
      const variants = [
        "19.12.2026. u 08:00\nVečer koja je počela u Osijeku, Trg slobode",
        "19.12.2026. u 20:00\nVečer koja tek dolazi u Osijeku, Trg slobode",
        "19.12.2026. cijeli dan\nSajam cijeli dan u Osijeku, Trg slobode",
        "19.12.2026.\nDanas, bez navedenog sata, u Osijeku",
        "19.12.2026. u 11:59\nPočelo minutu prije podneva u Osijeku",
        "19.12.2026. u 12:00\nPočinje točno u podne u Osijeku",
        // Two dates: the card has no start to judge, so it is kept.
        "19.12.2026. u 08:00, ponovno 20. prosinca 2026.\nDva dana u Osijeku, Trg slobode",
      ];
      const filler = Array.from({ length: 100 }, (_, i) => `22.12.2026. u 20:00\nKoncert broj ${i} u Osijeku, Trg slobode\n`);
      const pastFiller = Array.from({ length: 100 }, (_, i) => `1.12.2026. u 20:00\nProšli koncert ${i} u Osijeku, Trg slobode\n`);
      const kinds = new Set<string>();
      // One variant at a time: two miscounted variants could otherwise cancel out.
      for (const variant of variants) {
        const alone = await parser.parseBatch({ rawText: variant });
        expect(alone.candidates).toHaveLength(1);
        const kind = dropPastCandidates(alone).candidates.length ? "upcoming" : "past";
        kinds.add(kind);
        const result = await parser.parseBatch({ rawText: [...filler, ...pastFiller, variant].join("\n") });
        expect({ variant, skipped: skipped(result.candidates[0]) }).toEqual({ variant, skipped: { upcoming: kind === "upcoming" ? 1 : 0, past: kind === "past" ? 1 : 0 } });
      }
      expect([...kinds].sort()).toEqual(["past", "upcoming"]);
    });

    // A block dated today is read for its dates and times, which costs about
    // ten times a date comparison; a text of nothing but today's events must
    // not buy that reading for every block.
    it("reads only a bounded number of today's blocks closely", async () => {
      const blocks = Array.from({ length: 80_000 }, (_, i) => `19.12.2026. u ${String(i % 12).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}\nKoncert broj ${i} u Osijeku, Trg slobode\n`);
      const started = performance.now();
      const result = await parser.parseBatch({ rawText: blocks.join("\n") });
      expect(performance.now() - started).toBeLessThan(1_000);
      expect(result.candidates).toHaveLength(200);
    }, 30_000);
  });

  it("applies the same ceiling to the month-heading listing format", async () => {
    const lines = Array.from({ length: 300 }, (_, i) => `${(i % 28) + 1}.7., Koncert broj ${i} – Osijek`);
    const result = await parser.parseBatch({ rawText: `Događanja koja nam slijede\n\nSRPANJ 2099.\n\n${lines.join("\n")}\n` });
    expect(result.candidates).toHaveLength(100);
    for (const candidate of result.candidates) expect(skipped(candidate)).toEqual({ upcoming: 200, past: 0 });
  });

  // The same past-first programme in the month-heading format. Lines past the
  // first 100 were only counted, never dated, so 100 past events left the
  // upcoming ones unread and dropPastCandidates then removed every card.
  it("does not let past month-heading lines use up the ceiling meant for upcoming ones", async () => {
    const past = Array.from({ length: 150 }, (_, i) => `${(i % 28) + 1}.7., Prošli koncert ${i} – Osijek`);
    const upcoming = Array.from({ length: 120 }, (_, i) => `${(i % 28) + 1}.7., Novi koncert ${i} – Osijek`);
    const text = `Događanja\n\nSRPANJ 2020.\n\n${past.join("\n")}\n\nSRPANJ 2099.\n\n${upcoming.join("\n")}\n`;
    const result = dropPastCandidates(await parser.parseBatch({ rawText: text }));
    expect(result.candidates).toHaveLength(100);
    expect(result.candidates[0].title).toBe("Novi koncert 0");
    expect(result.candidates[99].title).toBe("Novi koncert 99");
    for (const candidate of result.candidates) expect(skipped(candidate)).toEqual({ upcoming: 20, past: 50 });
  });

  // Every upcoming event was read; only past ones were left. The note must not
  // tell the editor that events are missing from the cards they see.
  it("says only past events were left unread when every upcoming one was read", async () => {
    const past = Array.from({ length: 150 }, (_, i) => `${(i % 28) + 1}.7., Prošli koncert ${i} – Osijek`);
    const upcoming = Array.from({ length: 10 }, (_, i) => `${(i % 28) + 1}.7., Novi koncert ${i} – Osijek`);
    const text = `Događanja\n\nSRPANJ 2020.\n\n${past.join("\n")}\n\nSRPANJ 2099.\n\n${upcoming.join("\n")}\n`;
    const result = dropPastCandidates(await parser.parseBatch({ rawText: text }));
    expect(result.candidates).toHaveLength(10);
    for (const candidate of result.candidates) {
      expect(skipped(candidate)).toEqual({ upcoming: 0, past: 50 });
      expect(note(candidate)).not.toMatch(/nadolazećih/);
    }
  });

  // Lines past the ceiling must be counted by the same rule that parses the
  // lines under it, or an event is left out with no note (or a note counts
  // a line that is not an event). The oracle is the parser itself, under the
  // ceiling: whatever it accepts there must be counted above it.
  it("counts lines past the ceiling exactly as it would parse them", async () => {
    const variants = [
      "5.7, Bez završne točke – Osijek",
      "5.7.,",
      "5.7., ",
      "3.-4.7, Raspon bez točke – Osijek",
      "3.7.-28.8, Prekomjesečni raspon – Erdut",
      "do 5.7, Do bez točke – Osijek",
      "6./2026, Samo mjesec – Osijek",
      "6./2026.,",
      "12.7.2099., Puni datum – Osijek",
      "Nije događaj, samo tekst",
    ];
    const heading = "Događanja\n\nSRPANJ 2099.\n\n";
    const accepted = (await parser.parseBatch({ rawText: `${heading}1.7., Prvi – Osijek\n${variants.join("\n")}\n` })).candidates.length - 1;
    const filler = Array.from({ length: 100 }, (_, i) => `${(i % 28) + 1}.7., Koncert broj ${i} – Osijek`);
    const result = await parser.parseBatch({ rawText: `${heading}${filler.join("\n")}\n${variants.join("\n")}\n` });
    expect(result.candidates).toHaveLength(100);
    expect(accepted).toBeGreaterThan(0);
    expect(skipped(result.candidates[0])).toEqual({ upcoming: accepted, past: 0 });
  });

  // The month-heading format used to parse every line and cut afterwards:
  // 80 000 lines took 3.2 s here, so a 10 MB body held the event loop for
  // about 12 s. Lines past the ceiling are now only dated and counted.
  it("stops parsing month-heading lines once the ceiling is reached", async () => {
    const lines = Array.from({ length: 80_000 }, (_, i) => `${(i % 28) + 1}.7., Koncert broj ${i} – Osijek`);
    const text = `Događanja koja nam slijede\n\nSRPANJ 2099.\n\n${lines.join("\n")}\n`;
    const started = performance.now();
    const result = await parser.parseBatch({ rawText: text });
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(skipped(result.candidates[0])).toEqual({ upcoming: 79_900, past: 0 });
  }, 30_000);

  it("leaves a source under the ceiling exactly as before", async () => {
    const result = await parser.parseBatch({ rawText: VISIT_SLAVONIA_INLINE_FIXTURE });
    expect(result.candidates.length).toBeLessThan(100);
    expect(result.candidates.some(note)).toBe(false);
  });
});
