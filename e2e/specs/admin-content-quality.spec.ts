import { expect, test, unique } from "../support/fixtures";
import { futureDate, localIso } from "../support/dates";
import { API_URL } from "../support/env";

/**
 * Journey — content quality review.
 *
 * One concert entered twice, once as "Koncert – <act>" and once as "<act>",
 * is offered as a probable duplicate with the reasons, both entries side by
 * side and a way into each editor. Deciding they are different events hides
 * the pair; nothing about either event changes.
 */

test("an admin compares a probable duplicate, opens the editor, and marks the pair as different events", async ({ adminPage: page, adminApi }) => {
  const act = unique("E2E Kune");
  const date = futureDate(40);
  const categoryId = ((await (await adminApi.get("/api/public/categories")).json()) as { id: number; slug: string }[]).find((category) => category.slug === "glazba")!.id;
  const create = async (title: string, time: string, description: string) => {
    const response = await adminApi.post("/api/admin/events", {
      data: { title, description, startsAt: localIso(date, time), cityName: "Đakovo", venueName: "Gradski trg", status: "PUBLISHED", categoryId },
    });
    expect(response.ok(), await response.text()).toBe(true);
    return (await response.json()) as { id: number; title: string; status: string };
  };
  const named = await create(act, "20:00", "Sintetički događaj za end-to-end test. Ulaznice 10 € na blagajni.");
  const generic = await create(`Koncert – ${act}`, "20:00", "Sintetički događaj za end-to-end test.");

  await page.goto("/admin/content-quality");
  await expect(page.getByRole("heading", { name: "Kvaliteta sadržaja" })).toBeVisible();
  await page.getByRole("searchbox", { name: "Traži po naslovu, gradu ili broju" }).fill(act);

  const first = page.getByRole("region", { name: `Prvi: ${named.title}` }).or(page.getByRole("region", { name: `Drugi: ${named.title}` }));
  const second = page.getByRole("region", { name: `Prvi: ${generic.title}` }).or(page.getByRole("region", { name: `Drugi: ${generic.title}` }));
  await expect(first).toBeVisible();
  await expect(second).toBeVisible();
  // Either entry may be listed first.
  const pairName = new RegExp(`^Mogući duplikat: #(${named.id} i #${generic.id}|${generic.id} i #${named.id})$`);
  const pair = page.getByRole("article", { name: pairName });
  await expect(pair.filter({ has: first })).toBeVisible();
  await expect(pair).toContainText("Naslov se podudara bez općenitih riječi");
  await expect(pair).toContainText("Podudaranje mjesta");

  // The price is in the description but not in the field: offered as information that exists.
  await page.getByRole("button", { name: "Podatak postoji, nije upisan" }).click();
  // Matched on the exact title: the generic entry's title contains the act's name.
  const namedRow = page.getByRole("listitem", { name: named.title, exact: true });
  await expect(namedRow).toContainText("u opisu");
  await page.getByRole("button", { name: "Podatak postoji, nije upisan" }).click();

  await expect(second.getByRole("link", { name: `Uredi #${generic.id}` })).toHaveAttribute("href", `/admin/events/${generic.id}`);

  await pair.getByRole("button", { name: "Nisu duplikati" }).click();
  await expect(page.getByRole("article", { name: pairName })).toHaveCount(0);

  // Both events are exactly as they were, and the pair stays dismissed after a reload.
  for (const event of [named, generic]) {
    const row = (await (await adminApi.get(`/api/admin/events/${event.id}`)).json()) as { title: string; status: string };
    expect(row).toMatchObject({ title: event.title, status: "PUBLISHED" });
  }
  await page.reload();
  await page.getByRole("searchbox", { name: "Traži po naslovu, gradu ili broju" }).fill(act);
  await expect(page.getByRole("listitem", { name: named.title, exact: true })).toBeVisible();
  await expect(page.getByRole("article", { name: pairName })).toHaveCount(0);
});

test("the content quality report and its decision are closed to organizers and to anonymous callers", async ({ organizerApi, playwright }) => {
  // The guard answers a wrong role with 401, like every admin route (admin-candidate-workbench.spec.ts).
  expect((await organizerApi.get("/api/admin/content-quality")).status()).toBe(401);
  expect((await organizerApi.post("/api/admin/content-quality/duplicates/dismiss", { data: { eventAId: 1, eventBId: 2 } })).status()).toBe(401);
  const anonymous = await playwright.request.newContext({ baseURL: API_URL });
  expect((await anonymous.get("/api/admin/content-quality")).status()).toBe(401);
  await anonymous.dispose();
});
