// @vitest-environment jsdom
import React, { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { EventCreatorReport } from "./event-creator-report"
import type { EventFilters } from "@/lib/admin/event-filters"

const api = vi.hoisted(() => vi.fn())
vi.mock("@/lib/admin/api", () => ({ authedFetch: api }))

const report = { total: 1, unknownCount: 0, adminCount: 1, organizerCount: 0, organizer: null, creators: [{ id: 1, name: "Vanesa", email: "v@example.test", role: "ADMIN", count: 1, organizer: null }] }
let container: HTMLDivElement, root: Root
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  api.mockReset().mockResolvedValue({ ok: true, json: async () => report })
  container = document.createElement("div"); document.body.append(container); root = createRoot(container)
})
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals() })

const base: EventFilters = { search: "", fieldFilters: [] }
const render = async (filters: EventFilters = base) => act(async () => root.render(<EventCreatorReport filters={filters} onChange={() => {}} />))
const toggle = () => container.querySelector<HTMLButtonElement>("button[aria-controls]")!
const panel = () => document.getElementById(toggle().getAttribute("aria-controls")!)!

describe("mobile filter disclosure (UX-006)", () => {
  it("starts collapsed on phones: the panel is hidden below 640px and shown from sm up", async () => {
    await render()
    expect(toggle().textContent).toContain("Filtri")
    expect(toggle().getAttribute("aria-expanded")).toBe("false")
    expect(panel().className).toContain("hidden")
    expect(panel().className).toContain("sm:block")
    expect(toggle().className).toContain("sm:hidden")
  })

  it("opens and closes with aria-expanded kept in sync, and the panel holds the filter fields", async () => {
    await render()
    await act(async () => toggle().click())
    expect(toggle().getAttribute("aria-expanded")).toBe("true")
    expect(panel().className).not.toMatch(/(^|\s)hidden(\s|$)/)
    expect(panel().querySelector('select[aria-label="Dodao"]')).not.toBeNull()
    expect(panel().querySelector('input[aria-label="Uneseno od"]')).not.toBeNull()
    await act(async () => toggle().click())
    expect(toggle().getAttribute("aria-expanded")).toBe("false")
  })

  it("tells the user how many filters are active while collapsed", async () => {
    await render({ ...base, createdFrom: "2026-12-01", createdByUserId: "1" })
    expect(toggle().textContent).toContain("aktivno: 2")
  })
})
