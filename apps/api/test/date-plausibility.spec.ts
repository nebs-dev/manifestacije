import { datePlausibilityWarnings } from "../src/ai-parser/date-plausibility";

const NOW = new Date("2026-12-22T10:00:00+01:00");
const check = (date: string, dateText: string, sourceText = "", now = NOW) =>
  datePlausibilityWarnings({ date, dateText, sourceText, now });

describe("datePlausibilityWarnings", () => {
  describe("warns", () => {
    it("names both years when the source dates the same day in another year (event 85)", () => {
      const out = check("2027-03-28", "28.03.", "Proljetni sajam\nNedjelja 28.03.2026. od 10:00 do 14:00\nBijelo Brdo");
      expect(out).toHaveLength(1);
      expect(out[0]).toContain("2027");
      expect(out[0]).toContain("2026");
      expect(out[0]).toMatch(/godin/i);
    });

    it("warns for a written month with a different year", () => {
      expect(check("2027-03-28", "28. ožujka", "Sajam 28. ožujka 2026. u Bijelom Brdu")).toHaveLength(1);
    });

    it("warns when the year only appears in the evidence quote and differs", () => {
      expect(check("2027-03-28", "28.03.2026.", "")).toHaveLength(1);
    });

    it("warns about a date over six months ahead whose year is not stated", () => {
      const out = check("2027-07-10", "10. srpnja", "Koncert 10. srpnja u parku");
      expect(out).toHaveLength(1);
      expect(out[0]).toMatch(/6 mjeseci/);
    });

    it("judges each occurrence on its own evidence, not the series end", () => {
      expect(check("2026-12-30", "30.12.", "30.12. i 6.7.")).toEqual([]);
      expect(check("2027-07-06", "6.7.", "30.12. i 6.7.")).toHaveLength(1);
    });
  });

  describe("stays quiet", () => {
    it("far-future event whose year is stated next to the date", () => {
      expect(check("2027-07-10", "10. srpnja 2027.", "Koncert 10. srpnja 2027. u parku")).toEqual([]);
    });

    it("the same date in the evidence with its year", () => {
      expect(check("2026-03-28", "28.03.2026.", "28.03.2026.", new Date("2026-03-01T12:00:00Z"))).toEqual([]);
    });

    it("an ordinary near-future event with no year", () => {
      expect(check("2027-01-15", "15. siječnja", "15. siječnja u 20:00")).toEqual([]);
    });

    it("exactly six months ahead", () => {
      expect(check("2027-06-22", "22.6.", "22.6.")).toEqual([]);
    });

    it("every day of a multi-day range is supported", () => {
      const src = "Festival 28.–30.3.2026.";
      for (const d of ["2026-03-28", "2026-03-29", "2026-03-30"]) {
        expect(check(d, "28.–30.3.2026.", src, new Date("2026-03-01T12:00:00Z"))).toEqual([]);
      }
      expect(check("2027-03-29", "29.3.", src)).toHaveLength(1);
    });

    it("a range in the text that states the far-future year", () => {
      expect(check("2027-07-02", "1.–3. srpnja 2027.", "Festival 1.–3. srpnja 2027.")).toEqual([]);
    });

    it.each([
      ["a founding year", "Od 1998. godine, 25. godina tradicije. 28.03."],
      ["a copyright year", "© 2026 Udruga. 28.08. u 18:00"],
      ["a price", "Ulaznica 2026 kn. 28.08. u 18:00"],
      ["a phone number", "Info: 091 2026 2026. 28.08. u 18:00"],
      ["a URL", "https://example.hr/2026/03/28/sajam 28.08. u 18:00"],
      ["a previous edition", "Prošle godine 2025. posjetilo nas je 500 ljudi. 28.08. u 18:00"],
    ])("ignores %s", (_label, text) => {
      expect(check("2027-08-28", "28.08.", text, new Date("2026-12-22T10:00:00+01:00"))).toHaveLength(1); // far-future rule only
      expect(check("2026-08-28", "28.08.", text, new Date("2026-03-01T12:00:00Z"))).toEqual([]); // no year mismatch
    });

    it("an unrelated explicit date of another day/month", () => {
      expect(check("2027-01-15", "15.1.", "Prošlo izdanje: 3.5.2026. Ovo: 15.1.")).toEqual([]);
    });
  });

  describe("Europe/Zagreb day boundary", () => {
    // 22:30 UTC on 27 Sep is already 28 Sep, 00:30 in Zagreb: six months ahead is 28 Mar.
    const lateUtc = new Date("2026-09-27T22:30:00Z");
    it("measures six months from the Zagreb calendar day", () => {
      expect(check("2027-03-28", "28.3.", "28.3.", lateUtc)).toEqual([]);
      expect(check("2027-03-29", "29.3.", "29.3.", lateUtc)).toHaveLength(1);
    });
    it("all-day events are judged on their date alone", () => {
      expect(check("2027-03-28", "28.3.", "Cijeli dan 28.3.", lateUtc)).toEqual([]);
    });
  });
});
