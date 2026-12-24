/**
 * Small interactions that several specs have to get past but none of them is
 * about.
 */
import type { Locator, Page } from "@playwright/test";

/**
 * Confirms the duplicate warning if it appears.
 *
 * Duplicate detection does not key on the title alone — two events on the same
 * date, in the same city, at the same venue look alike enough to be flagged
 * even with different names. The suite shares one database, so a spec can trip
 * the warning on rows an earlier spec created; which rows exist depends on what
 * ran before, and that made the admin publish test fail only in the browser
 * that happened to run second. Duplicate detection has its own coverage; here
 * it is noise, so it is acknowledged and dismissed.
 */
export async function confirmDuplicateIfOffered(page: Page, timeout = 4000): Promise<boolean> {
  const confirm = page.getByRole("button", { name: /Svejedno kreiraj|Svejedno spremi/ });
  // Waits rather than polling once: the check is a round trip, so the dialog
  // appears a moment after the click and an immediate isVisible() misses it.
  try {
    await confirm.waitFor({ state: "visible", timeout });
  } catch {
    return false;
  }
  await confirm.click();
  return true;
}

/**
 * Types into the location combobox and picks a suggestion.
 *
 * The input is scrolled into view first, deliberately: the suggestion list is
 * positioned from the input's rectangle and is not rendered at all when the
 * input lies outside the visual viewport. WebKit lays these forms out taller
 * than Chromium, so the same field sits below the fold there and the list never
 * appeared — identical behaviour in both engines once the field is on screen.
 */
export async function pickLocation(page: Page, query: string, option: RegExp): Promise<void> {
  const box: Locator = page.getByRole("combobox", { name: /Pretraži adresu|Pretraži|Precizna lokacija/ }).first();
  await box.scrollIntoViewIfNeeded();
  await box.fill(query);
  // `.last()`: the admin form also offers venues already saved in the
  // database, and it lists those remembered ones first. A venue an earlier
  // spec created can therefore match the same text, so the geocoder's own
  // result — always last — is the one to click.
  await page.getByRole("option", { name: option }).last().click();
}

/**
 * Intercepts the geocoder. /api/geocode is a Next route whose only job is to
 * forward to Google Places or, with no key, to OpenStreetMap Nominatim — so
 * this stubs an external provider at the one seam it can be reached from, not
 * one of our own application APIs. Hitting the live service from a test suite
 * would be slow, rate-limited and, for Nominatim, against its usage policy.
 */
export async function stubGeocoder(page: Page) {
  await page.route("**/api/geocode**", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      // Nominatim's shape, which is what the route returns for either provider.
      body: JSON.stringify([
        {
          place_id: "e2e-1",
          lat: "45.5607",
          lon: "18.6758",
          display_name: "Trg Ante Starčevića 1, Osijek, Osječko-baranjska, Hrvatska",
          address: {
            road: "Trg Ante Starčevića",
            house_number: "1",
            city: "Osijek",
            county: "Osječko-baranjska",
            state: "Osječko-baranjska",
            regionSlug: "slavonija-i-baranja",
          },
        },
      ]),
    });
  });
}
