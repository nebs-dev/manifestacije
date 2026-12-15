import { BadGatewayException, HttpException, Logger } from "@nestjs/common";
import Anthropic from "@anthropic-ai/sdk";
import { AiEventParserService } from "../src/ai-parser/ai-event-parser.service";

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

  it("keeps a single event whose title in the description is quoted „…\" before a comma (2026-12-15 shape)", async () => {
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
