import { expect, test, unique } from "../support/fixtures";
import { categoryId } from "../support/factory";
import { futureDate, localIso } from "../support/dates";

/**
 * Public navigation and the event card. The parent URLs of the category and
 * organizer pages used to 404 (BUG-3); the cards used to leak raw markdown,
 * let a long price cover the date badge and show every category chip
 * (UX-017/018/020/022).
 */

test("@smoke /kategorije and /organizatori redirect (307) to the event listing", async ({ page }) => {
  for (const path of ["/kategorije", "/organizatori"]) {
    const first = await page.request.get(path, { maxRedirects: 0 });
    expect(first.status(), `${path} should be a temporary redirect`).toBe(307);
    expect(new URL(first.headers()["location"] ?? "", "http://x").pathname).toBe("/eventi");

    const landed = await page.goto(path);
    expect(landed?.status()).toBe(200);
    await expect(page).toHaveURL(/\/eventi$/);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  }
});

test("@smoke the sitemap does not list the redirecting parents", async ({ request }) => {
  const sitemap = await request.get("/sitemap.xml");
  expect(sitemap.ok()).toBe(true);
  const xml = await sitemap.text();
  expect(xml).not.toMatch(/<loc>[^<]*\/kategorije<\/loc>/);
  expect(xml).not.toMatch(/<loc>[^<]*\/organizatori<\/loc>/);
});

const LONG_PRICE = "40 eura po osobi za ciklus od četiri radionice";
const VIEWPORTS = [
  { name: "mobile", width: 390, height: 844 },
  { name: "tablet", width: 820, height: 1180 },
  { name: "desktop", width: 1440, height: 900 },
];

test("@mobile event cards: plain excerpt, two chips + counter, price clear of the date badge, no overflow", async ({ page, adminApi }) => {
  const title = unique("E2E kartica");
  const date = futureDate(20);
  const slugs = ["glazba", "festivali", "radionice", "djeca-i-obitelj"];
  const created = await adminApi.post("/api/admin/events", {
    data: {
      title,
      // Bold markers on their own lines: the Markdown subset cannot pair them.
      description: "**\n🌟 POZIVNICA NA ŠKOLSKU BOŽIĆNU PRIREDBU 🌟\n**\n\n## Program\nDragi roditelji, **pridružite nam se** u [dvorani](https://example.com) 🎄.",
      startsAt: localIso(date, "19:00"),
      endsAt: localIso(date, "21:00"),
      cityName: "Osijek",
      categoryIds: await Promise.all(slugs.map((slug) => categoryId(adminApi, slug))),
      venueName: "Gradski park",
      address: "Trg Ante Starčevića 1",
      isFree: false,
      priceText: LONG_PRICE,
      status: "PUBLISHED",
    },
  });
  expect(created.ok(), await created.text()).toBe(true);

  for (const viewport of VIEWPORTS) {
    await test.step(`${viewport.name} ${viewport.width}px`, async () => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await page.goto(`/eventi?q=${encodeURIComponent(title)}`);
      const card = page.getByRole("link", { name: new RegExp(title) }).first();
      await expect(card).toBeVisible();

      // Excerpt: plain text, emoji kept, no markup.
      const text = (await card.innerText()).replace(/\s+/g, " ");
      expect(text).not.toContain("**");
      expect(text).not.toContain("##");
      expect(text).not.toContain("](");
      expect(text).toContain("🌟 POZIVNICA NA ŠKOLSKU BOŽIĆNU PRIREDBU 🌟");

      // Date badge: readable month and an accessible full date.
      const badge = card.locator("time");
      await expect(badge).toHaveAttribute("datetime", date.iso);
      await expect(badge).toContainText(date.croatian);

      // Chips: two plus a counter with an accessible label.
      await expect(card.getByText("+2", { exact: true })).toBeVisible();
      await expect(card.getByText("još 2 kategorije")).toHaveCount(1);
      await expect(card.getByText("Radionice", { exact: true })).toHaveCount(0);

      // Price: clamped, full text in title, never over the date badge.
      const price = card.getByTitle(LONG_PRICE);
      await expect(price).toBeVisible();
      const [badgeBox, priceBox, cardBox] = await Promise.all([badge.boundingBox(), price.boundingBox(), card.boundingBox()]);
      expect(badgeBox && priceBox && cardBox).toBeTruthy();
      const overlap = !(
        priceBox!.x + priceBox!.width <= badgeBox!.x ||
        badgeBox!.x + badgeBox!.width <= priceBox!.x ||
        priceBox!.y + priceBox!.height <= badgeBox!.y ||
        badgeBox!.y + badgeBox!.height <= priceBox!.y
      );
      expect(overlap, "the price pill covers the date badge").toBe(false);
      expect(priceBox!.x + priceBox!.width).toBeLessThanOrEqual(cardBox!.x + cardBox!.width + 1);
      // The long text is cut with an ellipsis, not wrapped or spilling out.
      const priceStyle = await price.evaluate((el) => ({ cut: el.scrollWidth > el.clientWidth, ellipsis: getComputedStyle(el).textOverflow }));
      expect(priceStyle).toEqual({ cut: true, ellipsis: "ellipsis" });

      // Nothing scrolls sideways and the card stays inside the viewport.
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      expect(overflow, "the page scrolls horizontally").toBeLessThanOrEqual(1);
      expect(cardBox!.x + cardBox!.width).toBeLessThanOrEqual(viewport.width + 1);
    });
  }

  // Touch targets: only enforced where the device really is touch-first.
  const coarse = await page.evaluate(() => matchMedia("(pointer: coarse)").matches);
  if (coarse) {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/eventi");
    const targets = [
      page.getByRole("button", { name: "Filtri" }),
      page.getByRole("contentinfo").getByRole("link", { name: "Danas" }),
      page.getByRole("contentinfo").getByRole("link", { name: "Privatnost" }),
      page.getByRole("contentinfo").getByRole("button", { name: "Postavke kolačića" }),
    ];
    for (const target of targets) {
      await target.scrollIntoViewIfNeeded();
      const box = await target.boundingBox();
      expect(box, "target not rendered").toBeTruthy();
      expect(box!.height, "touch target is shorter than 44px").toBeGreaterThanOrEqual(43.5);
    }
  }
});
