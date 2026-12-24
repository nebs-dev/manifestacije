import AxeBuilder from "@axe-core/playwright";
import type { APIRequestContext, Page } from "@playwright/test";
import { expect, test, unique } from "../support/fixtures";
import { createPendingOrganizerEvent, createPublishedEvent } from "../support/factory";
import { futureDate } from "../support/dates";

/**
 * Automated accessibility guard (UX-007, UX-019 and the rest of the UX audit's
 * A11Y findings): axe-core with the WCAG 2.0/2.1 A and AA rule sets on every
 * public page, both login/registration pages and each admin and organizer
 * screen. Any violation fails the test and is printed as rule · impact ·
 * target so a failure can be read without opening the report.
 *
 * There are no exclusions and no disabled rules. axe only sees what is in the
 * DOM at the moment it runs, so every test waits for the page's own heading
 * and for the network to go quiet first.
 *
 * The public tests are tagged @mobile so the phone profiles run them as well.
 */

const WCAG = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"];

async function expectNoViolations(page: Page) {
  const results = await new AxeBuilder({ page }).withTags(WCAG).analyze();
  const summary = results.violations
    .map((violation) => {
      const targets = violation.nodes.slice(0, 6).map((node) => `      - ${node.target.join(" ")}`).join("\n");
      const more = violation.nodes.length > 6 ? `\n      … and ${violation.nodes.length - 6} more` : "";
      return `  [${violation.impact ?? "n/a"}] ${violation.id} (${violation.nodes.length}): ${violation.help}\n${targets}${more}`;
    })
    .join("\n");
  expect(results.violations.length, `axe found ${results.violations.length} violation(s) on ${page.url()}:\n${summary}`).toBe(0);
}

/**
 * Pages look different with content than empty (cards, map markers, table
 * rows), so every run starts from the same arranged data: published events
 * (one paid, one free), and an organizer submission waiting for review.
 * Arranged once per worker through the real API.
 */
let seeded: { eventSlug: string; eventId: number } | null = null;
async function seed(adminApi: APIRequestContext, organizerApi: APIRequestContext) {
  if (seeded) return seeded;
  const paid = await createPublishedEvent(adminApi, { title: unique("E2E pristupačnost plaćeni"), date: futureDate(12), isFree: false, priceText: "10 EUR" });
  await createPublishedEvent(adminApi, { title: unique("E2E pristupačnost besplatni"), date: futureDate(13), isFree: true });
  await createPendingOrganizerEvent(organizerApi, adminApi, unique("E2E čeka pregled"));
  seeded = { eventSlug: paid.slug, eventId: paid.id };
  return seeded;
}

async function settle(page: Page) {
  await expect(page.locator("h1").first()).toBeVisible();
  await page.waitForLoadState("networkidle");
}

test.beforeEach(async ({ adminApi, organizerApi }) => {
  await seed(adminApi, organizerApi);
});

test.describe("public pages", () => {
  const pages: [string, string][] = [
    ["home", "/"],
    ["event list", "/eventi"],
    ["calendar", "/kalendar"],
    ["map", "/mapa"],
    ["today", "/danas"],
    ["past events", "/prosli-dogadaji"],
    ["not found", "/ova-stranica-ne-postoji"],
  ];

  for (const [name, path] of pages) {
    test(`@mobile ${name} has no axe violations`, async ({ page }) => {
      await page.goto(path);
      await expect(page.locator("h1").first()).toBeVisible();
      await page.waitForLoadState("networkidle");
      await expectNoViolations(page);
    });
  }

  test("@mobile event detail has no axe violations", async ({ page }) => {
    await page.goto(`/eventi/${seeded!.eventSlug}`);
    await settle(page);
    await expectNoViolations(page);
  });
});

test.describe("first visit with the consent banner", () => {
  test.use({ privacyConsent: "undecided" });

  test("@mobile home with the banner open has no axe violations", async ({ page }) => {
    await page.goto("/");
    await expect(page.getByRole("dialog")).toBeVisible();
    await page.waitForLoadState("networkidle");
    await expectNoViolations(page);
  });
});

test.describe("sign-in and registration", () => {
  for (const [name, path] of [
    ["admin login", "/admin/login"],
    ["organizer login", "/organizer/login"],
    ["organizer registration", "/organizer/register"],
  ] as const) {
    test(`${name} has no axe violations`, async ({ page }) => {
      await page.goto(path);
      await expect(page.locator("form").first()).toBeVisible();
      await page.waitForLoadState("networkidle");
      await expectNoViolations(page);
    });
  }
});

test.describe("admin screens", () => {
  const pages: [string, () => string][] = [
    ["dashboard", () => "/admin"],
    ["events", () => "/admin/events"],
    ["new event", () => "/admin/events/new"],
    ["event edit", () => `/admin/events/${seeded!.eventId}`],
    ["pending events", () => "/admin/events/pending"],
    ["organizers", () => "/admin/organizers"],
    ["categories", () => "/admin/categories"],
    ["sources", () => "/admin/sources"],
    ["monitored sources", () => "/admin/monitored-sources"],
    ["bulk posters", () => "/admin/bulk-posters"],
    ["venues", () => "/admin/venues"],
    ["entry statistics", () => "/admin/entry-statistics"],
    ["notifications", () => "/admin/notifications"],
  ];

  for (const [name, path] of pages) {
    test(`${name} has no axe violations`, async ({ adminPage: page }) => {
      await page.goto(path());
      await settle(page);
      await expectNoViolations(page);
    });
  }
});

test.describe("organizer screens", () => {
  for (const [name, path] of [
    ["event list", "/organizer/events"],
    ["new event", "/organizer/events/new"],
    ["new event by hand", "/organizer/events/new/rucno"],
  ] as const) {
    test(`organizer ${name} has no axe violations`, async ({ organizerPage: page, organizerApi, adminApi, organizer }) => {
      // One pending and one published event of the leased organizer, so the list
      // shows both status pills.
      await createPendingOrganizerEvent(organizerApi, adminApi, unique("E2E organizator čeka"));
      await createPublishedEvent(adminApi, { title: unique("E2E organizator objavljen"), organizerId: organizer.organizerId });
      await page.goto(path);
      await settle(page);
      await expectNoViolations(page);
    });
  }
});

test("@mobile the admin event list keeps its filters behind a Filtri disclosure on a phone (UX-006)", async ({ adminPage: page }) => {
  await page.goto("/admin/events");
  await settle(page);
  const toggle = page.getByRole("button", { name: /^Filtri/ });
  const phone = (page.viewportSize()?.width ?? 1280) <= 640;
  if (!phone) {
    // Desktop: the author and date filters are always shown, there is no toggle.
    await expect(toggle).toBeHidden();
    await expect(page.getByLabel("Dodao")).toBeVisible();
    return;
  }
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(page.getByLabel("Dodao")).toBeHidden();
  // Acceptance: the first event row is on the first screen, not two screens down.
  const firstRow = page.locator("table").last().locator("tbody tr").first();
  await expect(firstRow).toBeVisible();
  expect((await firstRow.boundingBox())!.y).toBeLessThan(800);
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(page.getByLabel("Dodao")).toBeVisible();
});
