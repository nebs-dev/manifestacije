import { compareExtraction } from "../src/observability/extraction-feedback";

/**
 * Seam: the pure comparison between the model's candidate and what the editor
 * approved. Expected verdicts are worked examples, not recomputed.
 */
describe("comparing the model's candidate with the editor's approved event", () => {
  const ai = {
    title: "Queen & ABBA Pod Svijećama",
    startsAt: "2026-12-20T19:00:00+01:00",
    endsAt: null,
    venueName: "Kino Urania",
    address: "",
    city: "Osijek",
    category: "glazba",
  };
  const source = "Queen & ABBA Pod Svijećama — Kino Urania, Osijek, 20. prosinca u 19:00";

  it("approves without edits when every value was kept", () => {
    const fb = compareExtraction({ ai, final: { ...ai, startsAt: new Date("2026-12-20T18:00:00.000Z") }, decision: "approved_auto", sourceText: source });
    expect(fb.decision).toBe("approved");
    expect(fb.confirmedErrors).toEqual([]);
    expect(fb.fields.date).toEqual({ verdict: "correct", ai: "2026-12-20", final: "2026-12-20" });
    expect(fb.fields.startTime).toEqual({ verdict: "correct", ai: "19:00", final: "19:00" });
  });

  const now = new Date("2026-12-15T12:00:00Z");

  it("counts a corrected date, year and time as extraction errors when the source states the editor's values (the 5. prosinca → 2027-01-05 class)", () => {
    const fb = compareExtraction({ ai: { ...ai, startsAt: "2027-01-05T20:00:00+01:00" }, final: { ...ai, startsAt: "2026-12-05T19:00:00+01:00" }, decision: "approved_auto", sourceText: "Koncert 5. prosinca u 19:00, Kino Urania, Osijek", now });
    expect(fb.decision).toBe("approved_with_edits");
    expect(fb.fields.date?.verdict).toBe("extraction_error");
    expect(fb.fields.year).toEqual({ verdict: "extraction_error", ai: "2027", final: "2026" });
    expect(fb.fields.startTime).toEqual({ verdict: "extraction_error", ai: "20:00", final: "19:00" });
    expect(fb.confirmedErrors).toEqual(expect.arrayContaining(["date", "year", "startTime"]));
  });

  it("treats a reformatted or shortened title as an editorial change, not an error", () => {
    const shortened = compareExtraction({ ai, final: { ...ai, title: "Queen & ABBA" }, decision: "approved_auto", sourceText: source });
    const recased = compareExtraction({ ai, final: { ...ai, title: "QUEEN & ABBA POD SVIJEĆAMA" }, decision: "approved_auto", sourceText: source });
    expect(shortened.fields.title?.verdict).toBe("editorial");
    expect(recased.fields.title?.verdict).toBe("editorial");
    expect(shortened.confirmedErrors).toEqual([]);
  });

  it("flags a value that never appears in the source text as fabricated", () => {
    const fb = compareExtraction({ ai: { ...ai, venueName: "Dvorana Gradski vrt" }, final: ai, decision: "approved_auto", sourceText: source });
    expect(fb.fields.venue).toEqual({ verdict: "fabricated", ai: "Dvorana Gradski vrt", final: "Kino Urania" });
    expect(fb.confirmedErrors).toContain("venue");
  });

  it("does not judge fabrication without source text (screenshots)", () => {
    const fb = compareExtraction({ ai: { ...ai, venueName: "Dvorana Gradski vrt" }, final: ai, decision: "approved_auto" });
    expect(fb.fields.venue?.verdict).toBe("uncertain");
  });

  it("records a value the model missed, and a changed city as an error", () => {
    const fb = compareExtraction({ ai: { ...ai, startsAt: "", city: "Zagreb" }, final: { ...ai, startsAt: "2026-12-20T19:00:00+01:00" }, decision: "approved_auto", sourceText: source, now });
    expect(fb.fields.date).toEqual({ verdict: "missing", ai: null, final: "2026-12-20" });
    expect(fb.fields.city?.verdict).toBe("fabricated");
    const diacritics = compareExtraction({ ai: { ...ai, city: "Dakovo" }, final: { ...ai, city: "Đakovo" }, decision: "approved_auto" });
    expect(diacritics.fields.city?.verdict).toBe("editorial");
  });

  it("does not count the model's category as changed when the editor kept it and added another", () => {
    // Production, 2026-12-16: 8 of 8 matched events kept the model's category
    // and gained "manifestacije", which the editor's tick made primary; all 8
    // were scored as a changed category.
    const kept = compareExtraction({ ai, final: { ...ai, category: "manifestacije", categories: ["manifestacije", "glazba"] }, decision: "approved_auto", sourceText: source });
    expect(kept.fields.category).toEqual({ verdict: "editorial", ai: "glazba", final: "manifestacije" });
    const primary = compareExtraction({ ai, final: { ...ai, category: "glazba", categories: ["glazba", "manifestacije"] }, decision: "approved_auto", sourceText: source });
    expect(primary.fields.category?.verdict).toBe("correct");
    const replaced = compareExtraction({ ai, final: { ...ai, category: "kultura", categories: ["kultura", "manifestacije"] }, decision: "approved_auto", sourceText: source });
    expect(replaced.fields.category?.verdict).toBe("uncertain");
  });

  it("leaves a changed category undecided", () => {
    const fb = compareExtraction({ ai, final: { ...ai, category: "kultura" }, decision: "approved_auto", sourceText: source });
    expect(fb.fields.category?.verdict).toBe("uncertain");
    expect(fb.confirmedErrors).toEqual([]);
  });

  it("counts a different number of occurrences as an error when the source lists them", () => {
    const fb = compareExtraction({
      ai: { ...ai, occurrences: [{ startsAt: "2026-12-20T19:00:00+01:00" }] },
      final: { ...ai, occurrences: [{ startsAt: "2026-12-20T19:00:00+01:00" }, { startsAt: "2026-12-21T19:00:00+01:00" }] },
      decision: "approved_auto", sourceText: "Koncert 20. prosinca i 21. prosinca u 19:00", now,
    });
    expect(fb.fields.occurrences).toEqual({ verdict: "extraction_error", ai: ["2026-12-20 19:00"], final: ["2026-12-20 19:00", "2026-12-21 19:00"] });
  });

  it("records a rejection without judging fields", () => {
    const fb = compareExtraction({ ai, final: ai, decision: "rejected" });
    expect(fb).toMatchObject({ decision: "rejected", fields: {}, confirmedErrors: [] });
  });

  it("compares occurrence dates, not just how many there are", () => {
    const fb = compareExtraction({
      ai: { ...ai, occurrences: [{ startsAt: "2026-12-20T19:00:00+01:00" }, { startsAt: "2026-12-22T19:00:00+01:00" }] },
      final: { ...ai, occurrences: [{ startsAt: "2026-12-20T19:00:00+01:00" }, { startsAt: "2026-12-21T19:00:00+01:00" }] },
      decision: "approved_auto", sourceText: "Termini: 20. prosinca i 21. prosinca u 19:00", now,
    });
    expect(fb.fields.occurrences?.verdict).toBe("extraction_error");
  });

  it("judges invention on the venue's name, not on a geocoded or separate address", () => {
    const src = "Koncert u Kinu Urania, Osijek. Adresa: Šetalište kardinala Franje Šepera 8";
    const fb = compareExtraction({
      ai: { ...ai, venueName: "Kino Urania", address: "Šepera 8" },
      final: { ...ai, venueName: "Kino Urania", address: "Šetalište kardinala Franje Šepera 8, 31000 Osijek" },
      decision: "approved_auto", sourceText: src,
    });
    // "Kino Urania" is in the source as "Kinu Urania": inflected, not invented.
    expect(fb.fields.venue?.verdict).not.toBe("fabricated");
    expect(fb.confirmedErrors).not.toContain("venue");
  });

  it("marks a value a detail page supplied, and never calls it invented against the listing text", () => {
    const fb = compareExtraction({
      ai: { ...ai, startsAt: "2026-12-21T19:00:00+01:00", venueName: "Dvorana Gradski vrt", _enrichedFields: ["startsAt", "venueName"] },
      final: ai,
      decision: "approved_auto", sourceText: source,
    });
    // The detail page's text is not here to check against: changed, not confirmed.
    expect(fb.fields.date).toMatchObject({ verdict: "uncertain", fromEnrichment: true });
    expect(fb.fields.venue).toMatchObject({ verdict: "uncertain", fromEnrichment: true });
    expect(fb.fields.title?.fromEnrichment).toBeUndefined();
  });

  it("counts every difference as the model's against a known-correct answer (evaluations)", () => {
    const fb = compareExtraction({
      ai: { ...ai, startsAt: "2026-12-20T19:00:00+01:00", city: "Sesvete" }, final: { ...ai, startsAt: "2026-12-27T19:00:00+01:00", city: "Zagreb" },
      decision: "approved_auto", sourceText: "Koncert 20. prosinca u 19:00 (rezervni termin 27. prosinca), Sesvete", now, groundTruth: true,
    });
    expect(fb.fields.date?.verdict).toBe("extraction_error");
    expect(fb.fields.city?.verdict).toBe("extraction_error");
  });

  describe("an editor's correction is not an AI error without evidence", () => {
    it("leaves a moved date undecided when the source states both dates (a rescheduled event)", () => {
      const fb = compareExtraction({
        ai: { ...ai, startsAt: "2026-12-20T19:00:00+01:00" }, final: { ...ai, startsAt: "2026-12-27T19:00:00+01:00" },
        decision: "approved_auto", sourceText: "Koncert 20. prosinca u 19:00 (rezervni termin 27. prosinca), Kino Urania, Osijek", now,
      });
      expect(fb.fields.date?.verdict).toBe("uncertain");
      expect(fb.confirmedErrors).toEqual([]);
    });

    it("calls a date the source does not state an editorial change, not a miss", () => {
      const fb = compareExtraction({ ai: { ...ai, startsAt: "" }, final: { ...ai, startsAt: "2027-01-10T19:00:00+01:00" }, decision: "approved_auto", sourceText: source, now });
      expect(fb.fields.date?.verdict).toBe("editorial");
      expect(fb.confirmedErrors).toEqual([]);
    });

    it("leaves a changed time undecided when the source states both times", () => {
      const fb = compareExtraction({ ai, final: { ...ai, startsAt: "2026-12-20T20:30:00+01:00" }, decision: "approved_auto", sourceText: `${source}; ulaz od 19:00, početak u 20:30`, now });
      expect(fb.fields.startTime?.verdict).toBe("uncertain");
      expect(fb.confirmedErrors).toEqual([]);
    });

    it("leaves a canonicalised city undecided (a district renamed to its city)", () => {
      const fb = compareExtraction({ ai: { ...ai, city: "Sesvete" }, final: { ...ai, city: "Zagreb" }, decision: "approved_auto", sourceText: `${source}, Sesvete`, now });
      expect(fb.fields.city?.verdict).toBe("uncertain");
      expect(fb.confirmedErrors).toEqual([]);
    });

    it("confirms nothing for a screenshot source, where there is no text to check, but still records each change", () => {
      const fb = compareExtraction({
        ai: { ...ai, startsAt: "2027-01-05T20:00:00+01:00", city: "Zagreb", occurrences: [{ startsAt: "2027-01-05T20:00:00+01:00" }] },
        final: { ...ai, startsAt: "2026-12-05T19:00:00+01:00", occurrences: [{ startsAt: "2026-12-05T19:00:00+01:00" }] },
        decision: "approved_auto", now,
      });
      expect(fb.decision).toBe("approved_with_edits");
      expect(fb.fields.date?.verdict).toBe("uncertain");
      expect(fb.fields.year?.verdict).toBe("uncertain");
      expect(fb.fields.startTime?.verdict).toBe("uncertain");
      expect(fb.fields.city?.verdict).toBe("uncertain");
      expect(fb.fields.occurrences?.verdict).toBe("uncertain");
      expect(fb.confirmedErrors).toEqual([]);
    });

    it("does not count a value the model left empty on a screenshot as missed", () => {
      const fb = compareExtraction({ ai: { ...ai, startsAt: "" }, final: ai, decision: "approved_auto", now });
      expect(fb.fields.date?.verdict).toBe("uncertain");
      expect(fb.confirmedErrors).toEqual([]);
    });
  });
});
