import type { Page } from "@playwright/test";
import { expect, test, unique } from "../support/fixtures";
import { futureDate, localIso } from "../support/dates";

/**
 * The 2026-12-15 incident, through the real admin UI and the real API build:
 * an editor pasted an event's text, the model answered with JSON whose
 * description closed a Croatian „ with an unescaped ASCII quote, and the
 * editor saw {"statusCode":500,"message":"Internal server error"}.
 *
 * The admin's hand-added sources now go through AI-first intake: the source
 * is stored before the model runs, and a failure is shown on its progress
 * page with the way on (retry, or the manual form started from what was sent).
 *
 * Only the model is stubbed (support/anthropic-stub.mjs).
 */

async function pasteAndSend(page: Page, text: string) {
  await page.goto("/admin/sources");
  await page.getByRole("button", { name: "+ Zalijepi tekst" }).click();
  await page.getByLabel("Tekst objave ili programa").fill(text);
  await page.getByRole("button", { name: "Izvuci podatke" }).click();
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

  await pasteAndSend(page, `${title}, Osijek, ${date.croatian} u 19:00`);

  await expect(page).toHaveURL(/\/admin\/sources\/\d+$/);
  await expect(page.getByLabel("Naslov")).toHaveValue(title);
});

test("@critical an unreadable model reply keeps the source, says so in Croatian, and the manual form starts from the pasted text", async ({ adminPage: page, ai }) => {
  const text = `${unique("E2E nečitljivo")} — program za vikend`;
  await ai.willReturnProse();

  await pasteAndSend(page, text);

  await expect(page).toHaveURL(/\/admin\/events\/new\/ai\/\d+$/);
  await expect(page.getByRole("alert").filter({ hasText: "Izvor je spremljen" })).toBeVisible();
  await expect(page.getByText("statusCode")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Pokušaj ponovno" })).toBeVisible();

  await page.getByRole("link", { name: "Unesi ručno" }).click();
  await expect(page).toHaveURL(/\/admin\/events\/new\?izvor=\d+$/);
  await expect(page.getByRole("region", { name: "Izvor" })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Opis" })).toHaveValue(text);
});
