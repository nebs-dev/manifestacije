import type { Page } from "@playwright/test";
import { expect, test, unique } from "../support/fixtures";
import { wellFormedCandidate } from "../support/ai-stub";
import { futureDate } from "../support/dates";
import { confirmDuplicateIfOffered } from "../support/flows";

/**
 * A reply that parses but is not whole must reach the editor as a warning on
 * the candidate, on the screen where the event is confirmed, before
 * "Kreiraj događaj" is pressed. Pasted text through the real admin form, the
 * real API build and the real review screen; only the model is stubbed.
 */

async function pasteAndOpenSource(page: Page, text: string) {
  await page.goto("/admin/sources");
  const form = page.locator("#admin-source-screenshot-form");
  const textField = form.getByLabel(/^Tekst/);
  await textField.fill(text);
  await form.getByLabel("AI parser (Claude)").check();
  // What the form holds when it is sent. A WebKit run once timed out waiting
  // for this request with no request in the API log; checking both here
  // makes a repeat name the step that lost the input.
  await expect(textField).toHaveValue(text);
  await expect(form.getByLabel("AI parser (Claude)")).toBeChecked();
  const response = page.waitForResponse((res) => res.url().endsWith("/api/admin/event-sources/manual-email"));
  await form.getByRole("button", { name: "Kreiraj izvor" }).click();
  const created = await response;
  expect(created.status()).toBe(201);
  const { id } = (await created.json()) as { id: number };
  await page.goto(`/admin/sources/${id}`);
}

test("@critical a title cut at an unescaped quote is flagged on the candidate before it is confirmed", async ({ adminPage: page, ai }) => {
  const prefix = unique("E2E Koncert");
  // What structured outputs leave behind when the model closes „ with a bare
  // quote: valid JSON, the title cut at that point.
  const { candidate, sourceText } = wellFormedCandidate({ title: `${prefix} „Tamburaši` });
  await ai.willReturnText(JSON.stringify({ candidates: [candidate] }));

  await pasteAndOpenSource(page, sourceText);

  await expect(page.getByLabel("Naslov")).toHaveValue(`${prefix} „Tamburaši`);
  await expect(page.getByText("Navodnik u polju naslov nije zatvoren", { exact: false })).toBeVisible();
  await expect(page.getByRole("button", { name: "Kreiraj i sljedeći", exact: true })).toBeEnabled();
});

test("@critical a reply cut off at the output limit is flagged on every candidate before it is confirmed", async ({ adminPage: page, ai }) => {
  const label = unique("E2E Program");
  const first = wellFormedCandidate({ title: `${label} 1` });
  const second = wellFormedCandidate({ title: `${label} 2` });
  // The provider stopped at max_tokens; what arrived happens to be readable.
  await ai.willReturnText(JSON.stringify({ candidates: [first.candidate, second.candidate] }), "max_tokens");

  await pasteAndOpenSource(page, `${first.sourceText}\n\n${second.sourceText}`);

  await expect(page.getByLabel("Naslov")).toHaveValue(`${label} 1`);
  await expect(page.getByText("AI odgovor je prekinut prije kraja", { exact: false })).toBeVisible();
  await expect(page.getByRole("button", { name: "Kreiraj i sljedeći", exact: true })).toBeEnabled();
});

test("@critical a year the source contradicts is flagged on the candidate, and the event can still be created", async ({ adminPage: page, adminApi, ai }) => {
  const title = unique("E2E Sajam");
  // The poster's own year is the previous one; the quote the model gives has no year at all.
  const { candidate, sourceText, date } = wellFormedCandidate({ title, dateText: `${futureDate(30).day}.${futureDate(30).month}.` });
  await ai.willReturn([candidate]);

  await pasteAndOpenSource(page, `${sourceText}\n\nPlakat iz prošle godine: ${date.day}.${date.month}.${date.year - 1}.`);

  await expect(page.getByLabel("Naslov")).toHaveValue(title);
  await expect(page.getByText("nije potvrđena izvorom", { exact: false })).toBeVisible();
  await expect(page.getByText(`izvor navodi ${date.year - 1}`, { exact: false })).toBeVisible();
  // Advisory only: the editor can still confirm it.
  await page.getByRole("button", { name: "Kreiraj i objavi" }).click();
  await confirmDuplicateIfOffered(page);
  await expect(page.getByText("Događaj kreiran i objavljen")).toBeVisible();
  const events = (await (await adminApi.get(`/api/admin/events?search=${encodeURIComponent(title)}`)).json()) as { items: { title: string }[] };
  expect(events.items.some((event) => event.title === title)).toBe(true);
});
