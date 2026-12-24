import { ValidationPipe } from "@nestjs/common";
import Anthropic from "@anthropic-ai/sdk";
import { AiEventParserService } from "../src/ai-parser/ai-event-parser.service";
import { StartIntakeDto } from "../src/ai-intake/ai-intake.dto";
import { ScreenshotInputDto } from "../src/ai-parser/screenshot.dto";
import { correctedFields, fieldOrigins, unconfirmedDate } from "../src/ai-intake/field-origins";
import { applyShared } from "../src/ai-intake/shared-fields";
import { DEFAULT_ORGANIZER_AI_DAILY_LIMIT, dailyLimitMessage, isStaleRun, organizerDailyLimit, zagrebDayStart } from "../src/ai-intake/intake-limits";

jest.mock("@anthropic-ai/sdk", () => ({ __esModule: true, default: jest.fn() }));

const candidate = (overrides: Record<string, unknown> = {}) => ({
  title: "Koncert", description: "Opis", startsAt: "2099-12-20T19:00:00+01:00", endsAt: "", city: "Osijek", venueName: "Dvorana", address: "",
  category: "glazba", isFree: null, priceText: "", ticketUrl: "", imageUrl: "", missingFields: [] as string[], warnings: [] as string[], ...overrides,
});

describe("what the model extracted, was unsure of, and left empty", () => {
  it("separates extracted, uncertain and missing fields, and asks to confirm an assumed year", () => {
    const origins = fieldOrigins(candidate({ warnings: ["Godina nije navedena; provjerite pretpostavljenu godinu 2099."], address: "" }));
    expect(origins.extracted).toEqual(expect.arrayContaining(["title", "city", "venueName", "category", "description"]));
    expect(origins.uncertain).toEqual(["startsAt"]);
    expect(origins.missing).toEqual(expect.arrayContaining(["address", "endsAt", "price", "ticketUrl", "imageUrl"]));
    expect(origins).toMatchObject({ yearAssumed: true, confirmDate: true });
  });

  it("keeps an unknown price unknown: neither free nor paid is invented", () => {
    expect(fieldOrigins(candidate()).missing).toContain("price");
    expect(fieldOrigins(candidate({ isFree: true })).extracted).toContain("price");
    expect(fieldOrigins(candidate({ priceText: "10 €" })).extracted).toContain("price");
  });

  it("treats a missing date as missing, not uncertain, and still asks for it", () => {
    const origins = fieldOrigins(candidate({ startsAt: "", missingFields: ["startsAt"], warnings: ["Datum nije pronađen – needs manual date"] }));
    expect(origins.missing).toContain("startsAt");
    expect(origins.uncertain).not.toContain("startsAt");
    expect(origins.confirmDate).toBe(true);
  });

  it("does not report the fallback category as extracted", () => {
    expect(fieldOrigins(candidate({ category: "ostalo" })).missing).toContain("category");
  });

  it("names the fields the person changed, ignoring case and spacing, and the same instant in another notation", () => {
    const ai = candidate();
    expect(correctedFields(ai, { ...ai, title: "  koncert ", startsAt: "2099-12-20T18:00:00.000Z" })).toEqual([]);
    expect(correctedFields(ai, { ...ai, title: "Božićni koncert", startsAt: "2099-12-21T18:00:00.000Z", isFree: true })).toEqual(["title", "startsAt", "price"]);
  });
});

describe("the organizer's daily AI limit", () => {
  it("is 20 by default, configurable, and zero switches it off", () => {
    expect(DEFAULT_ORGANIZER_AI_DAILY_LIMIT).toBe(20);
    expect(organizerDailyLimit({})).toBe(20);
    expect(organizerDailyLimit({ ORGANIZER_AI_DAILY_LIMIT: "5" })).toBe(5);
    expect(organizerDailyLimit({ ORGANIZER_AI_DAILY_LIMIT: "0" })).toBe(0);
    expect(organizerDailyLimit({ ORGANIZER_AI_DAILY_LIMIT: "-3" })).toBe(20);
    expect(organizerDailyLimit({ ORGANIZER_AI_DAILY_LIMIT: "lots" })).toBe(20);
    expect(dailyLimitMessage(20)).toMatch(/svih 20 AI obrada.*ručno/);
    expect(dailyLimitMessage(0)).toMatch(/ručno/);
  });

  it("resets at midnight in Zagreb, in winter and in summer time", () => {
    // 00:30 in Zagreb on 21 December is still 20 December in UTC.
    expect(zagrebDayStart(new Date("2026-12-20T23:30:00Z")).toISOString()).toBe("2026-12-20T23:00:00.000Z");
    expect(zagrebDayStart(new Date("2026-12-20T22:30:00Z")).toISOString()).toBe("2026-12-19T23:00:00.000Z");
    expect(zagrebDayStart(new Date("2026-07-01T10:00:00Z")).toISOString()).toBe("2026-06-30T22:00:00.000Z");
  });
});

describe("a scanned PDF sent to the model", () => {
  const originalEnv = process.env;
  let create: jest.Mock;
  beforeEach(() => {
    process.env = { ...originalEnv, ANTHROPIC_API_KEY: "synthetic-key", LANGFUSE_PUBLIC_KEY: "", LANGFUSE_SECRET_KEY: "" };
    create = jest.fn().mockResolvedValue({ content: [{ type: "text", text: JSON.stringify({ candidates: [] }) }] });
    (Anthropic as unknown as jest.Mock).mockImplementation(() => ({ messages: { create } }));
  });
  afterEach(() => { process.env = originalEnv; });

  it("goes as one document block before the instructions, and is read page by page", async () => {
    const parser = new AiEventParserService();
    await parser.parseBatchWithLlm({ documents: [{ base64: "JVBERi0xLjQK" }], rawText: "Program adventa" });
    const content = create.mock.calls[0][0].messages[0].content;
    expect(content[0]).toEqual({ type: "document", source: { type: "base64", media_type: "application/pdf", data: "JVBERi0xLjQK" } });
    expect(JSON.stringify(content)).toContain("PDF programa");
  });

  it("reads windows one model call each and merges an event repeated across two windows", async () => {
    const event = { title: "Koncert Kune", city: "Osijek", category: "glazba", startsAt: "2099-12-30T19:30:00", dateText: "30. prosinca 2099.", timeText: "19:30", confidence: 0.9 };
    create.mockResolvedValue({ content: [{ type: "text", text: JSON.stringify({ candidates: [event] }) }] });
    const parser = new AiEventParserService();
    const text = "Koncert Kune, Osijek, 30. prosinca 2099. u 19:30";
    const result = await parser.parseTextWindowsWithLlm({ windows: [`[Stranica 1]\n${text}`, `[Stranica 2]\n${text}`] });
    expect(create).toHaveBeenCalledTimes(2);
    expect(result.candidates).toHaveLength(1);
  });
});

describe("stale runs", () => {
  it("never declares a run dead while the longest legal run (4 PDF windows, ~24 min) may still be going", () => {
    const now = Date.parse("2026-12-23T12:00:00Z");
    const at = (minutes: number) => ({ status: "running", createdAt: new Date(now - minutes * 60_000) });
    expect(isStaleRun(at(25), now)).toBe(false);
    expect(isStaleRun(at(31), now)).toBe(true);
    expect(isStaleRun({ ...at(90), status: "failed" }, now)).toBe(false);
    expect(isStaleRun(undefined, now)).toBe(false);
  });
});

describe("shared values for several candidates", () => {
  const candidate = { title: "Koncert", city: "", venueName: "Hrvatski dom", address: "", category: "glazba", isFree: null, priceText: "", ticketUrl: "", lat: 45.3, lng: 19 };

  it("fills only empty fields, leaves an equal one alone, and reports a different one without touching it", () => {
    const { next, applied, conflicts } = applyShared(candidate, { city: "Vukovar", venueName: "Kino Vukovar", category: " Glazba ", isFree: true, priceText: "" }, false);
    expect(applied).toEqual(["city", "isFree"]);
    expect(conflicts).toEqual(["venueName"]);
    expect(next).toMatchObject({ city: "Vukovar", venueName: "Hrvatski dom", category: "glazba", isFree: true, priceText: "" });
    // A new city means the old coordinates no longer describe the place.
    expect(next).not.toHaveProperty("lat");
  });

  it("overwrites a different value only when asked to", () => {
    const { next, applied, conflicts } = applyShared(candidate, { venueName: "Kino Vukovar" }, true);
    expect(applied).toEqual(["venueName"]);
    expect(conflicts).toEqual([]);
    expect(next.venueName).toBe("Kino Vukovar");
  });

  it("changes nothing for blank values, and keeps coordinates when no place field changed", () => {
    const { next, applied } = applyShared(candidate, { ticketUrl: "  ", city: "" }, true);
    expect(applied).toEqual([]);
    expect(next).toEqual(candidate);
  });
});

describe("unconfirmed dates on submission", () => {
  const assumed = { ...fieldOriginsInput(), startsAt: "2027-01-16T18:00:00.000Z", warnings: ["Godina nije navedena u izvoru."] };

  it("refuses the model's own assumed date unless confirmed, and accepts a date the person changed", () => {
    expect(unconfirmedDate(assumed, "2027-01-16T18:00:00.000Z", undefined)).toBe(true);
    expect(unconfirmedDate(assumed, "2027-01-16T19:00:00+01:00", false)).toBe(true);
    expect(unconfirmedDate(assumed, undefined, false)).toBe(true);
    expect(unconfirmedDate(assumed, "2027-01-16T18:00:00.000Z", true)).toBe(false);
    expect(unconfirmedDate(assumed, "2027-01-23T18:00:00.000Z", undefined)).toBe(false);
    expect(unconfirmedDate({ ...assumed, warnings: [] }, "2027-01-16T18:00:00.000Z", undefined)).toBe(false);
  });
});

function fieldOriginsInput() {
  return { title: "Koncert", description: "", startsAt: "", endsAt: "", city: "Osijek", venueName: "", address: "", category: "glazba", isFree: null, priceText: "", ticketUrl: "", imageUrl: "", missingFields: [], warnings: [] as string[] };
}

describe("the intake form as it arrives over HTTP (multipart: every field is a string)", () => {
  // Matches main.ts. It drops every property a class does not declare, so
  // images parsed into plain objects used to arrive empty and answer 500.
  const pipe = new ValidationPipe({ whitelist: true, transform: true });
  const parse = (body: Record<string, unknown>) => pipe.transform(body, { type: "body", metatype: StartIntakeDto }) as Promise<StartIntakeDto>;
  const image = { base64: "QUFB", mediaType: "image/png" };

  it("keeps the images, their type and their hosted copy, and drops what was not asked for", async () => {
    const dto = await parse({ text: "Koncert", screenshots: JSON.stringify([image, { ...image, imageUrl: "https://res.cloudinary.com/x/a.jpg", extra: 1 }]) });
    expect(dto.screenshots).toEqual([image, { ...image, imageUrl: "https://res.cloudinary.com/x/a.jpg" }]);
    expect(dto.screenshots?.every((shot) => shot instanceof ScreenshotInputDto)).toBe(true);
  });

  it.each([
    ["not JSON", "[{"],
    ["not a list", JSON.stringify(image)],
    ["a list of something else", JSON.stringify(["QUFB", null])],
    ["an unsupported type", JSON.stringify([{ ...image, mediaType: "image/svg+xml" }])],
    ["broken base64", JSON.stringify([{ ...image, base64: "<svg>" }])],
    ["an unsafe address", JSON.stringify([{ ...image, imageUrl: "javascript:alert(1)" }])],
    ["too many images", JSON.stringify(Array(5).fill(image))],
  ])("refuses images that are %s with 400, never 500", async (_name, screenshots) => {
    await expect(parse({ text: "Koncert", screenshots })).rejects.toMatchObject({ status: 400 });
  });
});
