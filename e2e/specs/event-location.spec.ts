import { expect, test, unique } from "../support/fixtures";
import { createPublishedEvent } from "../support/factory";
import { API_URL } from "../support/env";

/**
 * Journey — an address is all an editor has to enter. The API finds the place
 * after the save, and the event appears there on the public map without a pick
 * from the list. Google Places is the local stub (support/anthropic-stub.mjs).
 */
test("an admin types a new address, and the event moves there on the public map by itself", async ({ adminPage: page, adminApi }) => {
  const title = unique("E2E mjesto");
  const event = await createPublishedEvent(adminApi, { title });
  await page.route("**/api/geocode**", (route) => route.fulfill({ status: 200, contentType: "application/json", body: "[]" }));

  await page.goto(`/admin/events/${event.id}`);
  const address = page.getByRole("combobox", { name: /Precizna lokacija/ });
  // Stored, though nobody knows where it is: still shown.
  await expect(address).toHaveValue("Trg Ante Starčevića 1");
  await address.fill("Ulica E2E karte 12");
  await page.getByRole("button", { name: "Spremi", exact: true }).click();
  await expect(page.getByText("Promjene spremljene")).toBeVisible();

  await expect.poll(async () => {
    const events = (await (await adminApi.get(`${API_URL}/api/public/map/events`)).json()) as { title: string; lat: number | null; lng: number | null }[];
    const found = events.find((row) => row.title === title);
    return found && [found.lat, found.lng];
  }, { timeout: 15_000 }).toEqual([45.56, 18.612]);

  await page.reload();
  await expect(address).toHaveValue("Ulica E2E karte 12");
});

test("a place nobody could find is listed for a person, with the reason", async ({ adminPage: page, adminApi }) => {
  const title = unique("E2E nepoznato mjesto");
  await createPublishedEvent(adminApi, { title });
  await expect(async () => {
    await page.goto("/admin/content-quality");
    await page.getByRole("searchbox", { name: "Traži po naslovu, gradu ili broju" }).fill(title);
    await expect(page.getByRole("listitem", { name: title, exact: true })).toContainText("Mjesto nije pronađeno. Upišite ulicu i kućni broj", { timeout: 2_000 });
  }).toPass({ timeout: 20_000 });
});
