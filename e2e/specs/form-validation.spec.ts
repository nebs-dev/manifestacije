import { expect, test } from "../support/fixtures";

/**
 * UX-001 — an empty submit must say what is missing, next to the field, and
 * leave the editor on the first problem. The toast used to be the only
 * feedback, and on a phone it sat on top of the submit button.
 */

test("@mobile an admin's empty submit marks the missing fields and focuses the first", async ({ adminPage: page }) => {
  await page.goto("/admin/events/new");
  const form = page.locator("#admin-event-create-form");
  await expect(form).toBeVisible();

  await form.getByRole("button", { name: "Kreiraj događaj" }).click();

  const title = form.getByLabel("Naziv", { exact: false }).first();
  await expect(title).toBeFocused();
  await expect(title).toHaveAttribute("aria-invalid", "true");
  await expect(form.getByRole("alert").filter({ hasText: "Unesite naziv događaja." })).toBeVisible();
  await expect(form.getByRole("alert").filter({ hasText: "Svaki termin mora imati datum." })).toBeVisible();
  await expect(page.locator('[data-slot="form-error-summary"]')).toContainText("Ispravite označena polja");

  // Typing into a flagged field clears its own message and nothing else.
  await title.fill("E2E provjera obrasca");
  await expect(form.getByRole("alert").filter({ hasText: "Unesite naziv događaja." })).toHaveCount(0);
  await expect(form.getByRole("alert").filter({ hasText: "Svaki termin mora imati datum." })).toBeVisible();
});

test("@critical @mobile an organizer's empty submit marks the missing fields inline", async ({ organizerPage: page }) => {
  await page.goto("/organizer/events/new/rucno");
  const form = page.locator("#event-form");
  await expect(page.getByRole("heading", { name: "Novi događaj" })).toBeVisible();
  // The categories arrive asynchronously; wait so a category error could show.
  await expect(form.getByRole("checkbox").first()).toBeVisible();

  await form.getByRole("button", { name: "Pošalji na pregled" }).click();

  const title = form.getByLabel("Naziv događaja");
  await expect(title).toBeFocused();
  await expect(title).toHaveAttribute("aria-invalid", "true");
  await expect(form.getByRole("alert").filter({ hasText: "Unesite naziv događaja." })).toBeVisible();
  await expect(form.getByRole("alert").filter({ hasText: "Svaki termin mora imati datum." })).toBeVisible();
  // A new submission needs no category: the API files it under "Ostalo".
  await expect(form.getByRole("alert").filter({ hasText: "Odaberite barem jednu kategoriju." })).toHaveCount(0);

  // Nothing was sent: still on the form, no redirect to the list.
  await expect(page).toHaveURL(/\/organizer\/events\/new\/rucno$/);
});
