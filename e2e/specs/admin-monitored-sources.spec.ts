import { expect, test, unique } from "../support/fixtures";
import { wellFormedCandidate } from "../support/ai-stub";
import { futureDate } from "../support/dates";
import { AI_STUB_URL } from "../support/env";

/**
 * Journey — watching a public source.
 *
 * An admin registers a page once, reads it, sees what it brought and what it
 * cost, and can pause it. What it brings waits for an editor: nothing the
 * check finds is public.
 */
test("a watched source brings an event to review, says what it did, and is registered only once", async ({ adminPage: page, adminApi, ai, request }) => {
  const label = unique("E2E izvor");
  const title = `${label} koncert tamburaša`;
  const { candidate, sourceText } = wellFormedCandidate({ title, date: futureDate(25), address: "", imageUrl: "" });
  const url = `${AI_STUB_URL}/fixture/source-page?text=${encodeURIComponent(sourceText)}`;
  await ai.willReturn([candidate]);

  await page.goto("/admin/monitored-sources");
  const add = async () => {
    await page.getByLabel("Naziv").fill(label);
    await page.getByLabel("URL").fill(url);
    await page.getByLabel("Grad (ako ga stranica ne navodi)").fill("Našice");
    await page.getByRole("button", { name: "Dodaj izvor" }).click();
  };
  await add();
  const row = page.getByRole("row").filter({ hasText: label });
  await expect(row).toContainText("Još nije provjereno");
  await add();
  await expect(page.getByText("Ta se stranica već prati")).toBeVisible();

  await row.getByRole("button", { name: `Provjeri sada: ${label}` }).click();
  await expect(row).toContainText("1 čeka pregled");
  await row.getByRole("link", { name: label }).click();
  await expect(page.getByText("1 za pregled", { exact: true })).toBeVisible();
  await page.getByRole("link", { name: "Pregled" }).click();
  await expect(page).toHaveURL(/\/admin\/sources\/\d+/);

  // Waiting for a person, and nowhere in public.
  const slugs = await (await request.get("/sitemap.xml")).text();
  expect(slugs).not.toContain(label.toLowerCase().replace(/\s+/g, "-"));
  const listed = await (await adminApi.get(`/api/admin/events?search=${encodeURIComponent(label)}`)).text();
  expect(listed).not.toContain(label);

  await page.goto("/admin/monitored-sources");
  await row.getByRole("button", { name: `Pauziraj: ${label}` }).click();
  await expect(row).toContainText("pauzirano");
  const sources = (await (await adminApi.get("/api/admin/monitored-sources")).json()) as { name: string; isActive: boolean; stats: { found: number } }[];
  expect(sources.find((source) => source.name === label)).toMatchObject({ isActive: false, stats: { found: 1 } });
});
