import { expect, test } from "../support/fixtures";

/**
 * D-10 — one search on /eventi.
 *
 * The header's desktop search and the filter sidebar's search sat a few
 * hundred pixels apart on /eventi and behaved differently: the header one
 * dropped the active filters. On /eventi only the sidebar's search is left,
 * and it keeps the filters in the URL. Every other page keeps the header
 * search, and a phone keeps search in the menu and in the filter drawer.
 */

const headerSearch = "#site-header-search-form-desktop";

test("on a desktop /eventi has the sidebar's search only, and searching keeps the active filters", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/eventi?kada=ovaj-mjesec");
  await expect(page.getByRole("heading", { name: "Sva događanja" })).toBeVisible();
  await expect(page.locator(headerSearch)).toHaveCount(0);

  const search = page.getByRole("searchbox", { name: "Pretraži naziv, grad ili lokaciju" });
  await expect(search).toBeVisible();
  await search.fill("jazz");
  await search.press("Enter");
  await expect(page).toHaveURL(/[?&]q=jazz/);
  await expect(page).toHaveURL(/[?&]kada=ovaj-mjesec/);
});

test("the header search stays on the other public pages", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  for (const path of ["/", "/kalendar"]) {
    await page.goto(path);
    await expect(page.locator(headerSearch), path).toBeVisible();
  }
});

test("@mobile on a phone /eventi keeps search in the menu and in the filter drawer", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/eventi");
  await expect(page.getByRole("heading", { name: "Sva događanja" })).toBeVisible();

  await page.getByRole("button", { name: "Izbornik" }).click();
  await expect(page.getByRole("textbox", { name: "Pretraži događaje" })).toBeVisible();
  await page.getByRole("button", { name: "Izbornik" }).click();

  await page.getByRole("button", { name: "Filtri" }).click();
  await expect(page.getByRole("searchbox", { name: "Pretraži naziv, grad ili lokaciju" })).toBeVisible();
});
