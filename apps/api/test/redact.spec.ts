import { redactString } from "../src/observability/redact";

describe("telemetry redaction: phone numbers and request IDs", () => {
  it("keeps a request ID whose first eight characters are digits starting with 0", () => {
    // Seen in CI: "02098719-…" became "[phone]-…", so the Referentni broj could no longer be looked up.
    for (const id of ["02098719-6cd7-44f5-a89b-738dcc063eda", "00385123-6cd7-44f5-a89b-738dcc063eda"]) {
      expect(redactString(id)).toBe(id);
      expect(redactString(`Referentni broj: ${id}.`)).toBe(`Referentni broj: ${id}.`);
    }
  });

  it("still removes phone numbers, also beside a request ID", () => {
    for (const phone of ["091 234 5678", "0912345678", "02098719", "031/234-567", "+385 91 234 5678", "00385 31 234 567", "02098719-6cd7"]) {
      expect(redactString(`Nazovite ${phone}`)).toContain("[phone]");
    }
    expect(redactString("02098719-6cd7-44f5-a89b-738dcc063eda, 091 234 5678")).toBe("02098719-6cd7-44f5-a89b-738dcc063eda, [phone]");
  });
});
