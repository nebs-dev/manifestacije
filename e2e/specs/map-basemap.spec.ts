import { expect, test } from "../support/fixtures";

/**
 * The map's background tiles come from CARTO with a browser key that is baked
 * in at build time. The E2E build has no key on purpose (a test never calls an
 * outside provider), so this is also the case "no background map": the map
 * has to say so, in words, and keep showing the events on it.
 */
test("@smoke /mapa says plainly when the background map is not available, and still shows the events", async ({ page }) => {
  await page.goto("/mapa");
  await expect(page.locator(".leaflet-container")).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: "Podloga karte trenutno nije dostupna. Događaji su i dalje prikazani." })).toBeVisible();
  await expect(page.locator(".leaflet-tile-loaded")).toHaveCount(0);
});
