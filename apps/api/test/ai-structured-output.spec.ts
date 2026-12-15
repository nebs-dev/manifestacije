import { BadGatewayException, HttpException, Logger, UnprocessableEntityException } from "@nestjs/common";
import Anthropic from "@anthropic-ai/sdk";
import { parseFailureReason } from "../src/ai-parser/source-evidence";
import { AiEventParserService, EXTRACTION_OUTPUT_SCHEMA, repairUnescapedQuotes } from "../src/ai-parser/ai-event-parser.service";

jest.mock("@anthropic-ai/sdk", () => ({ __esModule: true, default: jest.fn() }));

/**
 * Structured outputs (output_config.format) make the provider constrain the
 * reply to a JSON Schema, so the reply always parses. It does not stop a bare
 * quote from ending a string early: that now yields valid JSON with the text
 * cut, which is why a „ left unclosed is flagged. The quote repair and the
 * salvage stay as the fallback for the cases the docs list as still able to
 * break the schema: a reply cut off at max_tokens, and a refusal.
 * https://platform.claude.com/docs/en/build-with-claude/structured-outputs
 */
describe("AI extraction with structured outputs", () => {
  const originalEnv = process.env;
  let create: jest.Mock;

  const event = (overrides: Record<string, unknown> = {}) => ({
    title: "Brace",
    description: "Glazbeni nastup na Adventskom sajmu.",
    startsAt: "2026-12-20T19:00:00",
    dateText: "20. prosinca 2026.",
    timeText: "19:00",
    endsAt: null,
    endDateText: "",
    endTimeText: "",
    isAllDay: false,
    occurrences: [],
    venueName: "Adventski sajam",
    address: "",
    city: "Đakovo",
    category: "glazba",
    isFree: null,
    priceText: "",
    ticketUrl: "",
    organizerName: "",
    imageUrl: "",
    confidence: 0.9,
    missingFields: [],
    warnings: [],
    ...overrides,
  });
  const reply = (text: string, stop_reason = "end_turn") =>
    create.mockResolvedValue({ content: [{ type: "text", text }], stop_reason });
  const source = "Brace nastupaju 20. prosinca 2026. u 19:00 na Adventskom sajmu u Đakovu. Druga večer: 21. prosinca 2026. u 20:00.";
  const parse = () => new AiEventParserService().parseBatchWithLlm({ rawText: source });

  beforeEach(() => {
    process.env = { ...originalEnv, ANTHROPIC_API_KEY: "synthetic-credential-never-log" };
    create = jest.fn();
    (Anthropic as unknown as jest.Mock).mockImplementation(() => ({ messages: { create } }));
    jest.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => { process.env = originalEnv; jest.restoreAllMocks(); jest.clearAllMocks(); });

  it("asks the provider for the extraction schema, on the same model", async () => {
    reply(JSON.stringify({ candidates: [event()] }));
    await parse();
    const request = create.mock.calls[0][0];
    expect(request.model).toBe("claude-haiku-4-5");
    expect(request.output_config).toEqual({ format: { type: "json_schema", schema: EXTRACTION_OUTPUT_SCHEMA } });
  });

  // The limits the API enforces (400 otherwise); a 400 here would fail every
  // extraction in production, and nothing short of a paid call would show it.
  it("keeps the schema inside the documented structured-output limits", () => {
    let optional = 0;
    let unions = 0;
    const unsupported = ["oneOf", "not", "minimum", "maximum", "multipleOf", "minLength", "maxLength", "pattern", "format", "maxItems", "minItems"];
    const walk = (node: Record<string, unknown>, path: string) => {
      for (const key of unsupported) expect({ path, key, present: key in node }).toEqual({ path, key, present: false });
      if (Array.isArray(node.type) || node.anyOf) unions++;
      if (node.type === "object") {
        const properties = node.properties as Record<string, Record<string, unknown>>;
        expect({ path, additionalProperties: node.additionalProperties }).toEqual({ path, additionalProperties: false });
        const required = new Set(node.required as string[]);
        optional += Object.keys(properties).filter((name) => !required.has(name)).length;
        for (const [name, child] of Object.entries(properties)) walk(child, `${path}.${name}`);
      }
      if (node.type === "array") walk(node.items as Record<string, unknown>, `${path}[]`);
    };
    walk(EXTRACTION_OUTPUT_SCHEMA as Record<string, unknown>, "$");
    expect(optional).toBeLessThanOrEqual(24);
    expect(unions).toBeLessThanOrEqual(16);
    expect(JSON.stringify(EXTRACTION_OUTPUT_SCHEMA)).not.toMatch(/\$ref|definitions/);
  });

  it("reads one event as a single source and two as a batch", async () => {
    reply(JSON.stringify({ candidates: [event()] }));
    const single = await parse();
    expect(single.sourceType).toBe("single");
    expect(single.candidates).toHaveLength(1);
    expect(single.candidates[0].startsAt).toBeTruthy();
    expect(single.candidates[0].occurrences).toBeUndefined();

    reply(JSON.stringify({ candidates: [event(), event({ title: "Druga večer", startsAt: "2026-12-21T20:00:00", dateText: "21. prosinca 2026.", timeText: "20:00" })] }));
    const batch = await parse();
    expect(batch.sourceType).toBe("batch");
    expect(batch.candidates.map((c) => c.title)).toEqual(["Brace", "Druga večer"]);
  });

  it("answers a refusal with a handled Croatian error and no candidates", async () => {
    create.mockResolvedValue({ content: [{ type: "text", text: "I can't help with that." }], stop_reason: "refusal" });
    const error = await parse().then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(HttpException);
    expect((error as HttpException).getStatus()).toBe(422);
    expect((error as HttpException).message).toMatch(/AI je odbio obraditi/);
  });

  it("refuses a refusal even when its text happens to be valid JSON", async () => {
    reply(JSON.stringify({ candidates: [event()] }), "refusal");
    await expect(parse()).rejects.toMatchObject({ status: 422 });
  });

  it("keeps the events that arrived before max_tokens, and says the reply was cut off", async () => {
    const full = JSON.stringify({ candidates: [event(), event({ title: "Druga večer" })] });
    reply(full.slice(0, full.indexOf("Druga večer") + 4), "max_tokens");
    const result = await parse();
    expect(result.candidates.map((c) => c.title)).toEqual(["Brace"]);
    expect(result.candidates[0].warnings.join(" ")).toMatch(/prekinut/);
    expect(result.candidates[0].confidence).toBeLessThanOrEqual(0.6);
  });

  it("flags even a complete-looking reply when it stopped at max_tokens", async () => {
    reply(JSON.stringify({ candidates: [event()] }), "max_tokens");
    const result = await parse();
    expect(result.candidates[0].warnings.join(" ")).toMatch(/prekinut/);
  });

  it("fails as 502 when max_tokens left nothing readable", async () => {
    reply('{"candidates": [{"title": "Bra', "max_tokens");
    await expect(parse()).rejects.toBeInstanceOf(BadGatewayException);
  });

  it("flags candidates rebuilt from a broken reply, so an editor checks the rest", async () => {
    // Not truncated, but the second object is not JSON; the first is kept.
    reply(`{"candidates": [${JSON.stringify(event())}, {"title": "X" "city": }]}`);
    const result = await parse();
    expect(result.candidates.map((c) => c.title)).toEqual(["Brace"]);
    expect(result.candidates[0].warnings.join(" ")).toMatch(/nije bio čitljiv/);
  });

  // Nothing short of a paid call proves the API accepts the schema. If it
  // ever refuses it (400, unbilled), extraction must not stop for everyone:
  // the same request goes once more without the schema, as before this change.
  // The SDK's own error, as the API returns it: the message sits in the
  // response body, not in a string the code has to guess at.
  const apiError = (status: number, message: string) => {
    const { APIError } = jest.requireActual("@anthropic-ai/sdk");
    return APIError.generate(status, { type: "error", error: { type: "invalid_request_error", message } }, undefined, new Headers());
  };

  it.each([
    ["the documented compile limit", "Schema is too complex for compilation"],
    ["an unsupported keyword in the schema", "output_config.format.schema: property 'minimum' is not supported"],
    ["the format block itself", "output_config.format.type: Input should be 'json_schema'"],
  ])("retries once without the schema when the API rejects structured outputs: %s", async (_case, message) => {
    create.mockRejectedValueOnce(apiError(400, message)).mockResolvedValueOnce({ content: [{ type: "text", text: JSON.stringify({ candidates: [event()] }) }], stop_reason: "end_turn" });
    const result = await parse();
    expect(result.candidates[0].title).toBe("Brace");
    expect(create).toHaveBeenCalledTimes(2);
    expect(create.mock.calls[0][0].output_config).toBeDefined();
    expect(create.mock.calls[1][0].output_config).toBeUndefined();
    expect(create.mock.calls[1][0].model).toBe("claude-haiku-4-5");
  });

  it.each([
    ["an oversized image", 400, "messages.0.content.1.image: image exceeds 5 MB maximum"],
    ["another field that mentions a schema", 400, "tools.0.input_schema: Field required"],
    ["a 400 with no recognisable message", 400, "Invalid request"],
    ["a server error that names output_config", 500, "output_config could not be processed"],
  ])("does not retry %s", async (_case, status, message) => {
    create.mockRejectedValue(apiError(status, message));
    await expect(parse()).rejects.toBeDefined();
    expect(create).toHaveBeenCalledTimes(1);
  });

  // Under the schema a bare ASCII quote meant to close „ ends the string, and
  // the reply stays valid JSON with the text cut at that point. The cut is
  // still visible: an opening „ that nothing closes.
  it("flags a title cut at an unescaped quote, which the schema cannot catch", async () => {
    reply(JSON.stringify({ candidates: [event({ title: "Koncert „Tamburaši" })] }));
    const [candidate] = (await parse()).candidates;
    expect(candidate.warnings.some((w) => /navodnik/i.test(w))).toBe(true);
    expect(candidate.confidence).toBeLessThanOrEqual(0.6);
  });

  it("flags a description cut the same way", async () => {
    reply(JSON.stringify({ candidates: [event({ description: "Nastupaju „Zlatni dukati i gosti." })] }));
    const [candidate] = (await parse()).candidates;
    expect(candidate.warnings.some((w) => /navodnik/i.test(w))).toBe(true);
  });

  it.each([
    ["Koncert „Tamburaši“"],
    ['Koncert „Tamburaši"'],
    ["Koncert »Tamburaši«"],
    ["Koncert Tamburaši"],
  ])("does not flag closed or absent quotes: %s", async (title) => {
    reply(JSON.stringify({ candidates: [event({ title })] }));
    const [candidate] = (await parse()).candidates;
    expect(candidate.warnings).toEqual([]);
  });

  it("adds no warning to a clean structured reply", async () => {
    reply(JSON.stringify({ candidates: [event()] }));
    const result = await parse();
    expect(result.candidates[0].warnings).toEqual([]);
  });
});

/**
 * The repair only ever turns a bare quote into an escaped one. These cases are
 * the ways that could go wrong; for each, the result must be either the text
 * the model meant or a parse failure that the caller turns into salvage with a
 * warning, never valid JSON carrying a different value.
 */
describe("repairUnescapedQuotes cannot silently change a value", () => {
  const meant = (value: string) => JSON.stringify({ description: value, city: "Osijek" });
  const bare = (value: string) => `{"description": "${value}", "city": "Osijek"}`;

  it.each([
    ["Croatian quote closed with ASCII", 'manifestacije „Svome gradu 2026." i sajma'],
    ["several titles in a row", 'zvuče „Bohemian Rhapsody", „Dancing Queen" i „Mamma Mia".'],
    ["quote before a full stop", 'predstava „Ero s onoga svijeta".'],
    ["quote at the very end", 'koncert „Tamburaši"'],
  ])("restores the meant value: %s", (_label, value) => {
    expect(JSON.parse(repairUnescapedQuotes(bare(value)))).toEqual(JSON.parse(meant(value)));
  });

  it.each([
    ["quote then a colon, as in a label", 'Napomena „Važno": ponesite kabanicu'],
    ["ASCII quote then comma then ASCII quote", 'pjesme "Hej", "Ti" i druge'],
    ["quote then closing bracket", 'popis "A"] i ostalo'],
  ])("never yields a different valid value: %s", (_label, value) => {
    let parsed: unknown;
    try { parsed = JSON.parse(repairUnescapedQuotes(bare(value))); } catch { return; }
    expect(parsed).toEqual(JSON.parse(meant(value)));
  });

  it("leaves valid JSON exactly as it was", () => {
    const valid = JSON.stringify({ description: 'Već escapeano: "citat", „hrvatski"', warnings: ["a", "b"], n: 1, ok: true, x: null });
    expect(repairUnescapedQuotes(valid)).toBe(valid);
  });
});

describe("refusal on paths that store the failure", () => {
  // Reparse, organizer submissions and screenshot uploads keep the source and
  // store a reason instead of throwing; a refusal must not read as a glitch
  // worth retrying.
  it("stores the refusal reason, not the generic one", () => {
    const reason = parseFailureReason(new UnprocessableEntityException("AI je odbio obraditi ovaj sadržaj."));
    expect(reason).toContain("odbio");
    expect(reason).not.toContain("pokušajte ponovno parsirati");
  });
});
