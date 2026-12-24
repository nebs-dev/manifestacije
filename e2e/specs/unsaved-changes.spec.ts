import type { Dialog, Page } from "@playwright/test";
import { expect, test, unique } from "../support/fixtures";
import { createPublishedEvent } from "../support/factory";

/**
 * UX-E1 — typed edits are not lost silently. While a form has unsaved changes
 * the browser's Back button and in-app links ask first; declining keeps the
 * page and what was typed, confirming leaves with a single prompt. After a
 * save nothing asks, and the history holds one entry per page, so Back is
 * never a dead press.
 */

/** Answers the next dialog and returns what it said. */
function answerNext(page: Page, accept: boolean): Promise<Dialog> {
  return new Promise((resolve) => {
    page.once("dialog", async (dialog) => {
      if (accept) await dialog.accept();
      else await dialog.dismiss();
      resolve(dialog);
    });
  });
}

test("@critical an organizer's Back button asks before dropping a typed event, and keeps it when declined", async ({ organizerPage: page }) => {
  await page.goto("/organizer/events");
  await page.getByRole("link", { name: "Dodaj događaj" }).first().click();
  // A new event starts at the AI-first entry; the manual form is one tap on.
  await expect(page).toHaveURL(/\/organizer\/events\/new$/);
  await page.getByRole("link", { name: "Ispuni ručno" }).click();
  await expect(page).toHaveURL(/\/organizer\/events\/new\/rucno$/);
  const title = page.locator("#event-form").getByLabel("Naziv događaja");
  await title.fill("Nespremljeni koncert");

  // Back, declined: same page, same text, still guarded.
  let asked = answerNext(page, false);
  await page.goBack({ waitUntil: "commit" });
  expect((await asked).message()).toContain("nespremljene izmjene");
  await expect(page).toHaveURL(/\/organizer\/events\/new\/rucno$/);
  await expect(title).toHaveValue("Nespremljeni koncert");

  // Back again, confirmed: the page before the form (the AI-first entry), after exactly one prompt.
  let prompts = 0;
  page.on("dialog", () => { prompts++; });
  asked = answerNext(page, true);
  await page.goBack({ waitUntil: "commit" });
  await asked;
  await expect(page).toHaveURL(/\/organizer\/events\/new$/);
  await expect(page.getByRole("button", { name: "Fotografiraj plakat" })).toBeVisible();
  expect(prompts).toBe(1);
});

test("@critical an in-app link asks while dirty; after confirming, Back returns to the form in one step", async ({ organizerPage: page }) => {
  await page.goto("/organizer/events/new/rucno");
  const title = page.locator("#event-form").getByLabel("Naziv događaja");
  await expect(title).toBeVisible();
  await title.fill("Još jedan koncert");

  const nav = page.getByRole("banner").getByRole("link", { name: "Događaji", exact: true });
  let asked = answerNext(page, false);
  await nav.click();
  await asked;
  await expect(page).toHaveURL(/\/organizer\/events\/new\/rucno$/);
  await expect(title).toHaveValue("Još jedan koncert");

  asked = answerNext(page, true);
  await nav.click();
  await asked;
  await expect(page).toHaveURL(/\/organizer\/events$/);

  // One Back press lands on the form; it is a fresh, clean form, so no prompt.
  let prompts = 0;
  page.on("dialog", (dialog) => { prompts++; void dialog.dismiss(); });
  await page.goBack({ waitUntil: "commit" });
  await expect(page).toHaveURL(/\/organizer\/events\/new\/rucno$/);
  await expect(page.locator("#event-form").getByLabel("Naziv događaja")).toBeVisible();
  expect(prompts).toBe(0);
});

test("@critical after an admin saves an edit, Back leaves the page at once and without a prompt", async ({ adminPage: page, adminApi }) => {
  const event = await createPublishedEvent(adminApi, { title: unique("E2E povratak") });
  await page.goto("/admin/events");
  // The list writes its sort and page into the address after it loads; a
  // navigation started before that is interrupted by it (seen on WebKit).
  await expect(page).toHaveURL(/\/admin\/events\?.*sortBy=/);
  await page.goto(`/admin/events/${event.id}`);
  const title = page.getByLabel("Naziv", { exact: false }).first();
  await expect(title).toHaveValue(event.title);
  await title.fill(`${event.title} (uređeno)`);
  await page.getByRole("button", { name: "Spremi", exact: true }).click();
  await expect(page.getByText("Promjene spremljene").first()).toBeVisible();

  let prompts = 0;
  page.on("dialog", (dialog) => { prompts++; void dialog.dismiss(); });
  await page.goBack({ waitUntil: "commit" });
  // The list keeps its sorting and paging in the query.
  await expect(page).toHaveURL(/\/admin\/events(\?|$)/);
  expect(prompts).toBe(0);
});

test("@critical Odustani asks while dirty; declining keeps the text, confirming returns to the list with one Back step left to the form", async ({ organizerPage: page }) => {
  await page.goto("/organizer/events");
  await page.getByRole("link", { name: "Dodaj događaj" }).first().click();
  // A new event starts at the AI-first entry; the manual form is one tap on.
  await expect(page).toHaveURL(/\/organizer\/events\/new$/);
  await page.getByRole("link", { name: "Ispuni ručno" }).click();
  await expect(page).toHaveURL(/\/organizer\/events\/new\/rucno$/);
  const form = page.locator("#event-form");
  const title = form.getByLabel("Naziv događaja");
  await title.fill("Koncert za odustati");

  let asked = answerNext(page, false);
  await form.getByRole("button", { name: "Odustani" }).click();
  expect((await asked).message()).toContain("nespremljene izmjene");
  await expect(page).toHaveURL(/\/organizer\/events\/new\/rucno$/);
  await expect(title).toHaveValue("Koncert za odustati");

  asked = answerNext(page, true);
  await form.getByRole("button", { name: "Odustani" }).click();
  await asked;
  await expect(page).toHaveURL(/\/organizer\/events$/);

  // The guard's entry is gone: one Back press is the (fresh) form, no prompt.
  let prompts = 0;
  page.on("dialog", (dialog) => { prompts++; void dialog.dismiss(); });
  await page.goBack({ waitUntil: "commit" });
  await expect(page).toHaveURL(/\/organizer\/events\/new\/rucno$/);
  await expect(page.locator("#event-form").getByLabel("Naziv događaja")).toHaveValue("");
  expect(prompts).toBe(0);
});

test("@critical closing the tab with unsaved text asks the browser to confirm", async ({ organizerPage: page }) => {
  await page.goto("/organizer/events/new/rucno");
  const title = page.locator("#event-form").getByLabel("Naziv događaja");
  // A real click and keystrokes: browsers only ask on unload after the
  // person has interacted with the page.
  await title.click();
  await title.pressSequentially("Koncert");

  const asked = answerNext(page, false);
  await page.close({ runBeforeUnload: true });
  expect((await asked).type()).toBe("beforeunload");
  // Declined: the page stays open with what was typed.
  expect(page.isClosed()).toBe(false);
  await expect(title).toHaveValue("Koncert");
});
