import type { Page } from "@playwright/test";
import { expect, test, unique } from "../support/fixtures";
import { createPendingOrganizerEvent } from "../support/factory";
import { futureDate } from "../support/dates";

/**
 * UX-020 — touch targets on the admin and organizer screens.
 *
 * On a phone (coarse pointer) every control an editor or organizer taps must be
 * at least 44x44 CSS px (the public screens were done in the previous change).
 * The rule is written as `pointer-coarse:` variants, so a desktop mouse keeps
 * the dense layout; the last test pins that.
 *
 * Measured as the element's own box, the box of the <label> that wraps it
 * (tapping a label activates its control), or an absolutely positioned
 * ::after hit area; that is how checkboxes and switches are made large without
 * changing how they look.
 *
 * Documented exceptions, deliberately short:
 *  - inline links inside running text (display: inline): WCAG 2.5.8 exempts them.
 *  - elements that are not tappable at all: disabled, aria-hidden or zero-sized
 *    (visually hidden inputs behind a styled control, skip links until focused).
 */
const MIN = 44;

type Offender = { tag: string; name: string; w: number; h: number };

async function undersizedControls(page: Page): Promise<Offender[]> {
  return page.evaluate((min) => {
    const roots = Array.from(document.querySelectorAll("main, header, [role=dialog]"));
    const selector = [
      "button",
      "a[href]",
      "input:not([type=hidden])",
      "select",
      "textarea",
      "summary",
      "[role=button]",
      "[role=link]",
      "[role=combobox]",
      "[role=checkbox]",
      "[role=switch]",
      "[role=tab]",
    ].join(",");
    const seen = new Set<Element>();
    const bad: { tag: string; name: string; w: number; h: number }[] = [];
    for (const root of roots) {
      for (const el of Array.from(root.querySelectorAll(selector))) {
        if (seen.has(el)) continue;
        seen.add(el);
        const style = getComputedStyle(el);
        if (style.visibility === "hidden" || style.display === "none") continue;
        if (el.closest("[aria-hidden=true], [hidden], [inert]")) continue;
        if ((el as HTMLButtonElement).disabled) continue;
        if (el.getAttribute("aria-disabled") === "true") continue;
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) continue;
        if (rect.bottom < 0 || rect.right < 0) continue;
        // Exception: inline link inside running text.
        if (el.tagName === "A" && style.display === "inline") continue;
        const label = el.closest("label");
        const box = label ? label.getBoundingClientRect() : rect;
        // An invisible ::after that enlarges the hit area (switches) counts too.
        const after = getComputedStyle(el, "::after");
        const pseudoW = after.position === "absolute" ? parseFloat(after.width) || 0 : 0;
        const pseudoH = after.position === "absolute" ? parseFloat(after.height) || 0 : 0;
        const w = Math.max(rect.width, box.width, pseudoW);
        const h = Math.max(rect.height, box.height, pseudoH);
        if (w + 0.5 < min || h + 0.5 < min) {
          bad.push({
            tag: `${el.tagName.toLowerCase()}${el.getAttribute("role") ? `[${el.getAttribute("role")}]` : ""}`,
            name: (el.getAttribute("aria-label") || el.textContent || el.getAttribute("name") || el.getAttribute("placeholder") || "").trim().slice(0, 40),
            w: Math.round(w),
            h: Math.round(h),
          });
        }
      }
    }
    return bad;
  }, MIN);
}

async function expectTouchSized(page: Page, where: string) {
  const bad = await undersizedControls(page);
  expect(bad, `${where}: controls under ${MIN}x${MIN}px`).toEqual([]);
}

/** With a mouse the same controls keep their compact desktop size. */
async function expectCompact(page: Page, names: (string | RegExp)[]) {
  for (const name of names) {
    const control = page.getByRole("button", { name }).or(page.getByRole("link", { name })).first();
    await expect(control).toBeVisible();
    const box = await control.boundingBox();
    expect(box?.height, `${String(name)} must stay compact with a mouse`).toBeLessThan(MIN);
  }
}

test("@mobile admin screens have touch-sized controls on a touch screen, compact ones with a mouse", async ({ adminPage: page, adminApi, organizerApi, hasTouch }) => {
  if (!hasTouch) {
    await page.goto("/admin/events");
    await expect(page.getByRole("heading", { name: "Događaji", exact: true })).toBeVisible();
    // An icon button, a small outline button and a default button.
    await expectCompact(page, ["Odjava", /Kolone/, "Novi događaj"]);
    return;
  }
  const title = unique("E2E dodir admin");
  await createPendingOrganizerEvent(organizerApi, adminApi, title, futureDate(28));

  await page.goto("/admin/events");
  await expect(page.getByRole("heading", { name: "Događaji", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Otvori izbornik" })).toBeVisible();
  await page.getByPlaceholder(/Pretraži/).first().fill(title);
  await expect(page.getByText(title).first()).toBeVisible();
  await expectTouchSized(page, "/admin/events");

  // A source row, so the sources table has row controls to measure. Plain
  // text without the AI parser: no model call.
  const source = await adminApi.post("/api/admin/event-sources/manual-email", { data: { rawText: `${title} 12.1. u 19 h, Osijek`, useLlm: false } });
  expect(source.ok(), await source.text()).toBeTruthy();

  for (const path of ["/admin/events/pending", "/admin/sources", "/admin/notifications"]) {
    await page.goto(path);
    await expect(page.getByRole("button", { name: "Otvori izbornik" })).toBeVisible();
    await expect(page.locator("main h1").first()).toBeVisible();
    if (path === "/admin/sources") await expect(page.getByRole("checkbox", { name: /^Odaberi izvor / }).first()).toBeVisible();
    await expectTouchSized(page, path);
  }

  // The navigation drawer.
  await page.getByRole("button", { name: "Otvori izbornik" }).click();
  await expect(page.getByRole("dialog", { name: "Administracijski izbornik" })).toBeVisible();
  await expectTouchSized(page, "admin navigation drawer");
  await page.keyboard.press("Escape");

  await page.goto("/admin/events/new");
  await expect(page.getByRole("button", { name: "Otvori izbornik" })).toBeVisible();
  await expect(page.locator("main input").first()).toBeVisible();
  await expectTouchSized(page, "/admin/events/new");
});

test("@mobile organizer screens have touch-sized controls on a touch screen, compact ones with a mouse", async ({ organizerPage: page, organizerApi, adminApi, hasTouch }) => {
  if (!hasTouch) {
    await page.goto("/organizer/events/new/rucno");
    await expectCompact(page, ["Pošalji na pregled", "Odustani"]);
    return;
  }
  const title = unique("E2E dodir organizator");
  await createPendingOrganizerEvent(organizerApi, adminApi, title, futureDate(29));

  await page.goto("/organizer/events");
  await expect(page.getByText(title)).toBeVisible();
  await expectTouchSized(page, "/organizer/events");

  await page.goto("/organizer/events/new/rucno");
  // The poster card comes first (D-4), and its file input is hidden behind
  // a button; the title field shows the form has rendered.
  await expect(page.getByLabel("Naziv događaja")).toBeVisible();
  await expectTouchSized(page, "/organizer/events/new/rucno");

  // The AI-first entry, where a new event starts.
  await page.goto("/organizer/events/new");
  await expect(page.getByRole("button", { name: "Fotografiraj plakat" })).toBeVisible();
  await expectTouchSized(page, "/organizer/events/new");
});
