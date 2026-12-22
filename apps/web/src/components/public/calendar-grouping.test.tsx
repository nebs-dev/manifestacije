// @vitest-environment jsdom
import React, { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { CalendarExplorer } from "./calendar-explorer"
import { events } from "@/lib/data"

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => "/kalendar",
  useSearchParams: () => new URLSearchParams("datum=2099-07-04&pogled=tjedan"),
}))
vi.mock("@/lib/analytics", () => ({ trackEvent: vi.fn(), trackDiscoveryNavigation: vi.fn() }))
vi.mock("@/lib/route-progress", () => ({ startProgress: vi.fn() }))
vi.mock("./event-poster", () => ({ EventPoster: () => null }))
vi.mock("next/image", () => ({ default: () => null }))

const make = (slug: string, extra: Record<string, unknown> = {}) => ({
  ...events[0], slug, title: `Događaj ${slug}`, date: "2099-07-04", endDate: undefined, time: "10:00", startsAtISO: undefined, occurrences: [], ...extra,
})
const exhibition = make("izlozba", { date: "2099-06-20", endDate: "2099-07-30", startsAtISO: "2099-06-20T10:00:00+02:00" })

let container: HTMLDivElement, root: Root
beforeEach(() => {
  vi.stubGlobal("React", React)
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  window.matchMedia = vi.fn().mockReturnValue({ matches: false })
  Element.prototype.scrollIntoView = vi.fn()
  window.sessionStorage.clear()
  container = document.createElement("div"); document.body.append(container); root = createRoot(container)
})
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals() })

const mount = (list: unknown[]) => act(async () => root.render(<CalendarExplorer events={list as typeof events} initialYear={2099} initialMonth={6} initialDate="2099-07-04" />))
const toggle = () => container.querySelector<HTMLButtonElement>("button[aria-controls^='long-running-2099-07-04']")!
const panel = () => container.querySelector<HTMLElement>("#long-running-2099-07-04")!

it("collapses the long-running section on a busy day but keeps the count and every event reachable", async () => {
  const daily = Array.from({ length: 6 }, (_, i) => make(`dnevni-${i}`))
  await mount([...daily, exhibition])
  expect(toggle().textContent).toContain("Izložbe i višednevni događaji (1)")
  expect(toggle().getAttribute("aria-expanded")).toBe("false")
  expect(panel().hidden).toBe(true)
  await act(async () => toggle().click())
  expect(toggle().getAttribute("aria-expanded")).toBe("true")
  expect(panel().hidden).toBe(false)
  expect(panel().textContent).toContain("Događaj izlozba")
  expect(container.querySelectorAll("#day-2099-07-04 a[href*='/eventi/']").length).toBe(7)
})

it("stays expanded on a quiet day and when there are no daily events", async () => {
  await mount([make("jedan"), exhibition])
  expect(toggle().getAttribute("aria-expanded")).toBe("true")
  await mount([exhibition])
  expect(toggle().getAttribute("aria-expanded")).toBe("true")
  expect(panel().textContent).toContain("Događaj izlozba")
})
