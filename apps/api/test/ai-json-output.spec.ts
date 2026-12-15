import { BadGatewayException, HttpException, Logger } from "@nestjs/common";
import Anthropic from "@anthropic-ai/sdk";
import { AiEventParserService, repairUnescapedQuotes } from "../src/ai-parser/ai-event-parser.service";

jest.mock("@anthropic-ai/sdk", () => ({ __esModule: true, default: jest.fn() }));

/**
 * Production incident 2026-12-13 16:14 and 2026-12-15 16:19–16:21 (Europe/Zagreb):
 * POST /api/admin/event-sources/manual-email answered 500 because the model
 * opened a Croatian quotation mark („) inside a JSON string and closed it with
 * a plain ASCII quote that it did not escape. The first 200 characters of the
 * 2026-12-13 response, as logged, were:
 *
 *   "description": "Glazbeni nastup u sklopu manifestacije „Svome gradu za blagdane 2026." i Adventskog sajma u Đakovu.",
 *
 * The rest of each response below is synthetic, in the same shape.
 */
describe("AI output that is not strictly valid JSON", () => {
  const originalEnv = process.env;
  let create: jest.Mock;

  const reply = (text: string) => create.mockResolvedValue({ content: [{ type: "text", text }] });
  const parse = (rawText = "Brace nastupaju 20. prosinca 2026. u 19:00 na Adventskom sajmu u Đakovu.") =>
    new AiEventParserService().parseBatchWithLlm({ rawText });

  beforeEach(() => {
    process.env = { ...originalEnv, ANTHROPIC_API_KEY: "synthetic-credential-never-log" };
    create = jest.fn();
    (Anthropic as unknown as jest.Mock).mockImplementation(() => ({ messages: { create } }));
    jest.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => { process.env = originalEnv; jest.restoreAllMocks(); jest.clearAllMocks(); });

  it("keeps a listing whose description closes „ with an unescaped ASCII quote (2026-12-13 incident)", async () => {
    reply([
      "```json",
      "{",
      '  "candidates": [',
      "    {",
      '      "title": "Brace",',
      '      "description": "Glazbeni nastup u sklopu manifestacije „Svome gradu za blagdane 2026." i Adventskog sajma u Đakovu.",',
      '      "startsAt": "2026-12-20T19:00:00",',
      '      "dateText": "20. prosinca 2026.",',
      '      "timeText": "19:00",',
      '      "venueName": "Adventski sajam",',
      '      "city": "Đakovo",',
      '      "category": "glazba",',
      '      "confidence": 0.9,',
      '      "missingFields": [],',
      '      "warnings": []',
      "    }",
      "  ]",
      "}",
      "```",
    ].join("\n"));

    const result = await parse();

    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0].title).toBe("Brace");
    expect(result.candidates[0].description)
      .toBe('Glazbeni nastup u sklopu manifestacije „Svome gradu za blagdane 2026." i Adventskog sajma u Đakovu.');
    expect(result.candidates[0].city).toBe("Đakovo");
  });

  // The 2026-12-15 log shows only the first 200 characters, which end before
  // the fault; this shape is the assumed one, by analogy with 2026-12-13.
  it("keeps a single event whose description quotes titles „…\" before a comma (assumed 2026-12-15 shape)", async () => {
    reply([
      "```json",
      "{",
      '  "title": "Queen & ABBA Pod Svijećama",',
      '  "description": "Uz svijeće zvuče „Bohemian Rhapsody", „Dancing Queen" i „Mamma Mia".",',
      '  "startsAt": "2026-12-20T19:00:00",',
      '  "dateText": "20. prosinca 2026.",',
      '  "timeText": "19:00",',
      '  "city": "Osijek",',
      '  "category": "glazba",',
      '  "confidence": 0.9,',
      '  "missingFields": [],',
      '  "warnings": []',
      "}",
      "```",
    ].join("\n"));

    const result = await parse("Queen & ABBA Pod Svijećama, Osijek, 20. prosinca 2026. u 19:00");

    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0].title).toBe("Queen & ABBA Pod Svijećama");
    expect(result.candidates[0].description)
      .toBe('Uz svijeće zvuče „Bohemian Rhapsody", „Dancing Queen" i „Mamma Mia".');
  });

  it("keeps every candidate of a cut-off listing whose text holds a correctly escaped quote inside „…", async () => {
    // Cut off mid-way through the second candidate, as at max_tokens.
    reply([
      "```json",
      '{"candidates": [',
      '  {"title": "Prvi", "description": "U sklopu „Svome gradu\\" i sajma.", "city": "Đakovo", "category": "glazba"},',
      '  {"title": "Drugi", "description": "Nedovrš',
    ].join("\n"));

    const result = await parse();

    expect(result.candidates.map((c) => c.title)).toEqual(["Prvi"]);
    expect(result.candidates[0].description).toBe('U sklopu „Svome gradu" i sajma.');
    expect(result.candidates[0].city).toBe("Đakovo");
  });

  it("does not write the model's reply to the log when it cannot be read", async () => {
    const error = jest.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
    reply("Nažalost, ne mogu pročitati sadržaj koji je poslala urednica { nedovršeno");

    await parse().catch(() => undefined);

    expect(error).toHaveBeenCalled();
    expect(JSON.stringify(error.mock.calls)).not.toContain("urednica");
  });

  it("reports a reply without text as a handled AI failure", async () => {
    create.mockResolvedValue({ content: [{ type: "tool_use", id: "x", name: "y", input: {} }] });

    const error = await parse().catch((e: unknown) => e);

    expect(error).toBeInstanceOf(BadGatewayException);
  });

  it("reports output it cannot read as a handled AI failure with a Croatian message, not an unhandled 500", async () => {
    reply("Nažalost, ne mogu pročitati ovaj sadržaj { nedovršeno");

    const error = await parse().catch((e: unknown) => e);

    expect(error).toBeInstanceOf(BadGatewayException);
    expect((error as HttpException).getStatus()).toBe(502);
    const body = JSON.stringify((error as HttpException).getResponse());
    expect(body).toContain("AI nije vratio čitljiv rezultat");
    // The model's text is derived from the editor's submission: never echo it back.
    expect(body).not.toContain("Nažalost");
  });
});

describe("repairUnescapedQuotes", () => {
  const roundTrip = (json: string) => JSON.parse(repairUnescapedQuotes(json));

  it("escapes a quote that closes „ inside a string", () => {
    expect(roundTrip('{"d": "manifestacije „Advent 2026." i sajam", "c": "Đakovo"}'))
      .toEqual({ d: 'manifestacije „Advent 2026." i sajam', c: "Đakovo" });
  });

  it("leaves a correctly escaped quote inside „ alone", () => {
    expect(roundTrip('{"d": "„Svome gradu\\" i sajam", "c": "Đakovo", "x": "y"}'))
      .toEqual({ d: '„Svome gradu" i sajam', c: "Đakovo", x: "y" });
  });

  it("ends a string at its real closing quote even when a „ in it was never closed", () => {
    expect(roundTrip('{"d": "Koncert „Advent", "c": "Đakovo"}')).toEqual({ d: "Koncert „Advent", c: "Đakovo" });
    expect(roundTrip('{"d": "Koncert „Advent"}')).toEqual({ d: "Koncert „Advent" });
  });

  it("escapes a quote followed by a comma when what follows the comma is text, not JSON", () => {
    expect(roundTrip('{"d": "zvuče „Bohemian Rhapsody", „Dancing Queen" i drugo.", "c": "Osijek"}'))
      .toEqual({ d: 'zvuče „Bohemian Rhapsody", „Dancing Queen" i drugo.', c: "Osijek" });
    expect(roundTrip('{"d": "pjesma "Hallelujah", zatim ostalo", "c": "Osijek"}'))
      .toEqual({ d: 'pjesma "Hallelujah", zatim ostalo', c: "Osijek" });
  });

  it("does not change valid JSON", () => {
    const valid = JSON.stringify({ a: 'x „y" z', b: ["p", "q"], c: { d: 1, e: null, f: true }, g: "" });
    expect(repairUnescapedQuotes(valid)).toBe(valid);
  });

  // Known limit: ASCII quotes on both sides followed by `, "` look exactly
  // like the end of one string and the start of the next key.
  it("cannot repair a quoted phrase followed by a comma and another ASCII-quoted phrase", () => {
    expect(() => roundTrip('{"d": "zvuče "Queen", "ABBA" uz svijeće", "c": "Osijek"}')).toThrow();
  });
});
