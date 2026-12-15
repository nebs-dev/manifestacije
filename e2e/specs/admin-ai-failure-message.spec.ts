import { expect, test, unique } from "../support/fixtures";
import { futureDate, localIso } from "../support/dates";

/**
 * The 2026-12-15 incident, through the real admin UI and the real API build:
 * an editor pasted an event's text, the model answered with JSON whose
 * description closed a Croatian „ with an unescaped ASCII quote, and the
 * editor saw {"statusCode":500,"message":"Internal server error"}.
 *
 * Only the model is stubbed (support/anthropic-stub.mjs).
 */

async function pasteAndSubmit(page: import("@playwright/test").Page, text: string) {
  await page.goto("/admin/sources");
  // The page has two source forms; this is the screenshot/text one.
  const form = page.locator("#admin-source-screenshot-form");
  await form.getByLabel(/^Tekst/).fill(text);
  await form.getByLabel("AI parser (Claude)").check();
  await form.getByRole("button", { name: "Kreiraj izvor" }).click();
}

test("@critical a model reply that closes „ with a bare quote still creates the source", async ({ adminPage: page, ai }) => {
  const title = unique("E2E Queen i ABBA");
  const date = futureDate(30);
  await ai.willReturnText([
    "```json",
    "{",
    `  "title": "${title}",`,
    '  "description": "Uz svijeće zvuče „Bohemian Rhapsody", „Dancing Queen" i „Mamma Mia".",',
    `  "startsAt": "${localIso(date, "19:00")}",`,
    `  "dateText": "${date.croatian}",`,
    '  "timeText": "19:00",',
    '  "city": "Osijek",',
    '  "category": "glazba",',
    '  "confidence": 0.9,',
    '  "missingFields": [],',
    '  "warnings": []',
    "}",
    "```",
  ].join("\n"));

  await pasteAndSubmit(page, `${title}, Osijek, ${date.croatian} u 19:00`);

  await expect(page.getByText("Izvor kreiran")).toBeVisible();
});

test("@critical an unreadable model reply shows a Croatian message with a reference ID and keeps the pasted text", async ({ adminPage: page, ai }) => {
  const text = `${unique("E2E nečitljivo")} — program za vikend`;
  await ai.willReturnProse();

  const response = page.waitForResponse((res) => res.url().endsWith("/api/admin/event-sources/manual-email"));
  await pasteAndSubmit(page, text);
  const failed = await response;
  const requestId = failed.headers()["x-request-id"];

  expect(failed.status()).toBe(502);
  expect(requestId).toMatch(/^[A-Za-z0-9._:-]{6,128}$/);
  await expect(page.getByText("Kreiranje neuspješno")).toBeVisible();
  await expect(page.getByText(`Referentni broj: ${requestId}`)).toBeVisible();
  await expect(page.getByText("AI nije vratio čitljiv rezultat", { exact: false })).toBeVisible();
  await expect(page.getByText("statusCode")).toHaveCount(0);
  await expect(page.locator("#admin-source-screenshot-form").getByLabel(/^Tekst/)).toHaveValue(text);
});
