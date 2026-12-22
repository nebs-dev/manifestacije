// @vitest-environment jsdom
import React, { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { FiltersPanel } from "./filters-panel"

// /eventi on a phone: the search is a visible input above the results, usable
// without opening the filter drawer; the drawer holds the other filters only.
const nav = vi.hoisted(() => ({ query: "", pathname: "/eventi", push: vi.fn(), replace: vi.fn() }))
const analytics = vi.hoisted(() => vi.fn())
// useSearchParams is stable between navigations, as in Next: a fresh object per
// render would reset the typed text on every keystroke.
const searchParams = vi.hoisted(() => { const cache = { query: "\u0000", value: new URLSearchParams() }; return (query: string) => { if (cache.query !== query) { cache.query = query; cache.value = new URLSearchParams(query) } return cache.value } })
vi.mock("next/navigation", () => ({ useRouter: () => nav, usePathname: () => nav.pathname, useSearchParams: () => searchParams(nav.query) }))
vi.mock("@/lib/analytics", () => ({ trackEvent: analytics, trackDiscoveryNavigation: vi.fn() }))
vi.mock("@/lib/route-progress", () => ({ startProgress: vi.fn() }))

let container: HTMLDivElement, root: Root
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  nav.query = ""; nav.pathname = "/eventi"
  vi.clearAllMocks()
  container = document.createElement("div"); document.body.append(container); root = createRoot(container)
})
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals() })
const render = async () => { await act(async () => root.render(<FiltersPanel />)) }
const mobile = () => container.querySelector<HTMLElement>('[data-testid="events-mobile-search"]')
const type = async (input: HTMLInputElement, value: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value)
    input.dispatchEvent(new Event("input", { bubbles: true }))
  })
}
const searchBoxes = () => [...container.querySelectorAll<HTMLInputElement>('input[type="search"]')]

it("shows the search on a phone without opening the filter drawer, shown on phones only", async () => {
  await render()
  const block = mobile()!
  expect(block).not.toBeNull()
  expect(block.className).toMatch(/\bmd:hidden\b/)
  const input = block.querySelector<HTMLInputElement>('input[type="search"]')!
  expect(input.getAttribute("aria-label")).toBe("Pretraži naziv, grad ili lokaciju")
  expect(block.querySelector("button")?.textContent).toContain("Filtri")
})

it("searches with the active filters kept and reports the same analytics event as the sidebar search", async () => {
  nav.query = "kategorija=glazba&besplatno=1&kada=ovaj-vikend"
  await render()
  const form = mobile()!.querySelector("form")!
  await type(form.querySelector("input")!, "jazz")
  await act(async () => form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })))
  const pushed = new URL(nav.push.mock.calls.at(-1)![0], "https://example.test")
  expect(pushed.pathname).toBe("/eventi")
  expect(pushed.searchParams.get("q")).toBe("jazz")
  expect(pushed.searchParams.get("kategorija")).toBe("glazba")
  expect(pushed.searchParams.get("besplatno")).toBe("1")
  expect(pushed.searchParams.get("kada")).toBe("ovaj-vikend")
  expect(nav.push.mock.calls.at(-1)![1]).toEqual({ scroll: false })
  expect(analytics).toHaveBeenCalledWith({ name: "filter_change", params: { source_page: "/eventi", filter: "q", action: "apply" } })
})

it("starts from the q already in the URL and clears it with an empty search", async () => {
  nav.query = "q=koncert&grad=osijek"
  await render()
  const form = mobile()!.querySelector("form")!
  expect(form.querySelector<HTMLInputElement>("input")!.value).toBe("koncert")
  await type(form.querySelector("input")!, "")
  await act(async () => form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })))
  const pushed = new URL(nav.push.mock.calls.at(-1)![0], "https://example.test")
  expect(pushed.searchParams.has("q")).toBe(false)
  expect(pushed.searchParams.get("grad")).toBe("osijek")
})

it("keeps a single search input in the drawer's place: the drawer opens with the other filters only", async () => {
  await render()
  const before = searchBoxes().length // the desktop sidebar's (CSS-hidden on phones) and the phone's
  await act(async () => (container.querySelector("button.md\\:hidden, [data-testid=\"events-mobile-search\"] button") as HTMLButtonElement).click())
  const drawer = container.querySelector(".fixed.inset-0")!
  expect(drawer).not.toBeNull()
  expect(drawer.querySelector('input[type="search"]')).toBeNull()
  expect(drawer.textContent).toMatch(/Kada/)
  expect(searchBoxes().length).toBe(before)
})
