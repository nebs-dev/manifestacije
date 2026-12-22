// @vitest-environment jsdom
import React, { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { OrganizerEventForm } from "@/components/organizer/event-form"

// D-4: poster first, compact category chips, a sticky primary action.
const api = vi.hoisted(() => vi.fn())
vi.mock("@/lib/organizer/api", () => ({ orgFetch: api }))
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }))
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }))
vi.mock("@/components/ui/location-autocomplete", () => ({ LocationAutocomplete: () => null }))
vi.mock("@/components/admin/event-image-picker", () => ({ EventImagePicker: () => <div data-testid="image-picker" /> }))

const ok = (value: unknown) => ({ ok: true, status: 200, headers: new Headers(), json: async () => value, text: async () => "" })
const categories = ["Glazba", "Kazalište", "Izložba", "Film", "Sport"].map((name, i) => ({ id: i + 1, name, slug: name.toLowerCase() }))
let container: HTMLDivElement, root: Root
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  vi.stubGlobal("fetch", vi.fn(async () => ok(categories)))
  api.mockReset().mockImplementation(async () => ok(categories))
  container = document.createElement("div"); document.body.append(container); root = createRoot(container)
})
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals() })
const render = async () => { await act(async () => root.render(<OrganizerEventForm />)) }
const checkbox = (name: string) => [...container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find((c) => c.closest("label")?.textContent?.includes(name))!

describe("organizer form layout (D-4)", () => {
  it("puts the poster before the title", async () => {
    await render()
    const picker = container.querySelector('[data-testid="image-picker"]')!
    const title = document.getElementById("organizer-title")!
    expect(picker.compareDocumentPosition(title) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })
  it("offers categories as labelled checkbox chips with no limit, the latest chosen marked primary as before", async () => {
    await render()
    const group = container.querySelector('[role="group"][aria-labelledby="organizer-categories-label"]')!
    expect(group.querySelectorAll('input[type="checkbox"]')).toHaveLength(5)
    for (const name of ["Kazalište", "Glazba", "Film", "Sport", "Izložba"]) await act(async () => checkbox(name).click())
    expect(group.querySelectorAll('input[type="checkbox"]:checked')).toHaveLength(5)
    expect(checkbox("Izložba").closest("label")!.textContent).toContain("(primarna)")
    expect(checkbox("Kazalište").closest("label")!.textContent).not.toContain("(primarna)")
  })
  it("keeps submit and cancel together in a sticky action group at the end of the form", async () => {
    await render()
    const bar = container.querySelector('[role="group"][aria-label="Radnje obrasca"]')!
    expect(bar.className).toContain("sticky")
    expect([...bar.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Pošalji na pregled", "Odustani"])
    expect((bar.querySelector("button") as HTMLButtonElement).type).toBe("submit")
  })
})
