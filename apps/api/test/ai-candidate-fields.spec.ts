import Anthropic from "@anthropic-ai/sdk";
import { AiEventParserService } from "../src/ai-parser/ai-event-parser.service";

jest.mock("@anthropic-ai/sdk", () => ({ __esModule: true, default: jest.fn() }));

const create = jest.fn();
beforeEach(() => {
  process.env.ANTHROPIC_API_KEY = "unit-test-key";
  create.mockReset();
  (Anthropic as unknown as jest.Mock).mockImplementation(() => ({ messages: { create } }));
});
afterEach(() => { delete process.env.ANTHROPIC_API_KEY; });

/** What the reviewer gets when the model answers with these fields. */
async function parsed(fields: Record<string, unknown>) {
  const candidate = { title: "Filmska večer", startsAt: "", city: "Osijek", category: "film", isFree: null, priceText: "", ticketUrl: "", venueName: "", address: "", warnings: [], missingFields: [], ...fields };
  create.mockResolvedValue({ stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify({ candidates: [candidate] }) }], usage: { input_tokens: 1, output_tokens: 1 } });
  const result = await new AiEventParserService().parseBatchWithLlm({ screenshots: [{ base64: "aGk=", mediaType: "image/jpeg" }] });
  return result.candidates[0];
}

// Each case is a mistake the real model made in the intake evaluation of 2026-12-24.
describe("a street address the model put in the venue field", () => {
  it("moves to the empty address field", async () => {
    expect(await parsed({ venueName: "Šetalište kardinala Franje Šepera 6" })).toMatchObject({ venueName: "", address: "Šetalište kardinala Franje Šepera 6" });
  });
  it("moves without the city, which has its own field", async () => {
    expect(await parsed({ venueName: "Šetalište kardinala Franje Šepera 6, Osijek" })).toMatchObject({ venueName: "", address: "Šetalište kardinala Franje Šepera 6" });
  });
  it("is dropped as a venue when the address already states it", async () => {
    expect(await parsed({ venueName: "Trg slobode 3", address: "Trg slobode 3" })).toMatchObject({ venueName: "", address: "Trg slobode 3" });
  });
  it.each(["Trg slobode", "Galerija 21", "Dvorana Gradski vrt 2", "Kino Urania, Šetalište kardinala Franje Šepera 6"])("leaves a named place alone: %s", async (venueName) => {
    expect(await parsed({ venueName })).toMatchObject({ venueName, address: "" });
  });
  it("leaves both fields alone when they disagree", async () => {
    expect(await parsed({ venueName: "Ulica lipa 4", address: "Vukovarska 1" })).toMatchObject({ venueName: "Ulica lipa 4", address: "Vukovarska 1" });
  });
});

describe("a paid event with nothing said about a price", () => {
  it("becomes unknown", async () => {
    expect((await parsed({ isFree: false })).isFree).toBeNull();
  });
  it.each([{ priceText: "10 €" }, { ticketUrl: "https://ulaznice.example.hr/a" }, { description: "Ulaz uz kupljenu ulaznicu." }, { description: "Kotizacija se plaća na licu mjesta." }])("stays paid when the answer says why: %j", async (reason) => {
    expect((await parsed({ isFree: false, ...reason })).isFree).toBe(false);
  });
  it("leaves free entry alone", async () => {
    expect((await parsed({ isFree: true })).isFree).toBe(true);
  });
});

describe("a ticket link printed without https://", () => {
  it.each([["ulaznice.example.hr/jazz", "https://ulaznice.example.hr/jazz"], ["www.example.hr", "https://www.example.hr"], ["https://example.hr/a", "https://example.hr/a"], ["", ""]])("%s", async (printed, link) => {
    expect((await parsed({ ticketUrl: printed })).ticketUrl).toBe(link);
  });
  it("is empty when it is not a link: the form would refuse it", async () => {
    expect((await parsed({ ticketUrl: "na blagajni kina" })).ticketUrl).toBe("");
  });
});
