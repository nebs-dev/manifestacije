// @vitest-environment jsdom
import React, { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { SourceReview } from "./source-review"
import type { EventSource, ParsedCandidate } from "@/lib/admin/types"

const api = vi.hoisted(() => vi.fn())
vi.mock("@/lib/admin/api", () => ({ authedFetch: api }))
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }))
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock("@/components/ui/location-autocomplete", () => ({ LocationAutocomplete: () => null }))
vi.mock("@/components/admin/event-image-picker", () => ({ EventImagePicker: () => null }))

const response = (value: unknown, ok = true, status = 200) => ({
  ok, status, headers: new Headers(), json: async () => value, text: async () => JSON.stringify(value),
})
const make = (index: number, title: string): ParsedCandidate => ({
  id: `9:${index}`, sourceId: "9", candidateIndex: index, _status: "pending", title,
  startsAt: "2099-11-12T17:00:00Z", endsAt: null, city: "Osijek", description: "Opis",
  venueName: null, address: null, county: null, region: null, isFree: true, priceText: null,
  ticketUrl: null, organizerName: null, imageUrl: null, sourceUrl: "", category: "koncerti",
  confidence: 0.9, warnings: [], missingFields: [],
} as unknown as ParsedCandidate)
const source = { id: "9", type: "manual", status: "needs_review", confidence: 0.9, subject: "Izvor", sourceUrl: "", createdAt: new Date().toISOString(), updatedAt: "x" } as unknown as EventSource

let container: HTMLDivElement, root: Root
let duplicateBody: Record<string, unknown>
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response([])))
  duplicateBody = { hiddenMatch: false, matches: [] }
  api.mockReset().mockImplementation(async (path: string) =>
    response(path.endsWith("/check") ? duplicateBody : path.includes("create-event") ? { event: { id: 77 } } : path.includes("categories") ? [{ id: 1, name: "Koncerti", slug: "koncerti" }] : []))
  container = document.createElement("div"); document.body.append(container); root = createRoot(container)
})
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals() })

const render = async (candidates: ParsedCandidate[], onReparse = vi.fn()) => {
  await act(async () => root.render(<SourceReview source={source} candidates={candidates} onReparse={onReparse} />))
  return onReparse
}
const bar = () => container.querySelector<HTMLElement>('[role="group"][aria-label="Radnje za kandidata"]')!
const barButton = (label: string) => [...bar().querySelectorAll("button")].find((b) => b.textContent?.trim() === label)!
const click = async (el: Element) => { await act(async () => (el as HTMLElement).click()) }
const titleValue = () => (container.querySelector('input[id$="-title"]') as HTMLInputElement).value
const flush = async (ms = 800) => { await act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)) }) }
const creates = () => api.mock.calls.filter(([p]) => String(p).includes("create-event"))

describe("source review sticky action bar (D-6)", () => {
  it("renders the three actions in a labelled group and is sticky inside the column", async () => {
    await render([make(0, "Prvi"), make(1, "Drugi")])
    expect(bar()).toBeTruthy()
    expect(bar().className).toContain("sticky")
    expect(barButton("Kreiraj i sljedeći")).toBeTruthy()
    expect(barButton("Preskoči")).toBeTruthy()
    expect(barButton("Ignoriraj")).toBeTruthy()
  })

  it("disables the primary button and marks it busy while the create request is in flight", async () => {
    let release!: (value: unknown) => void
    api.mockImplementation(async (path: string) => {
      if (path.endsWith("/check")) return response(duplicateBody)
      if (path.includes("create-event")) return new Promise((resolve) => { release = resolve })
      return response([])
    })
    await render([make(0, "Prvi"), make(1, "Drugi")])
    await click(barButton("Kreiraj i sljedeći"))
    await act(async () => { await Promise.resolve() })
    const primary = barButton("Kreiraj i sljedeći") as HTMLButtonElement
    expect(primary.disabled).toBe(true)
    expect(primary.getAttribute("aria-busy")).toBe("true")
    await click(primary)
    await act(async () => release(response({ event: { id: 77 } })))
    expect(creates()).toHaveLength(1)
  })

  it("advances to the next candidate only after a successful create", async () => {
    // The parent reloads the source after a create; emulate it by marking the first one created.
    const first = make(0, "Prvi"), second = make(1, "Drugi")
    const onReparse = await render([first, second])
    expect(titleValue()).toBe("Prvi")
    await click(barButton("Kreiraj i sljedeći"))
    await act(async () => { await Promise.resolve() })
    expect(creates()).toHaveLength(1)
    expect(onReparse).toHaveBeenCalled()
    await render([{ ...first, _status: "created" } as ParsedCandidate, second], onReparse)
    expect(titleValue()).toBe("Drugi")
  })

  it("does not advance and keeps the entered data when the create fails", async () => {
    api.mockImplementation(async (path: string) =>
      path.endsWith("/check") ? response(duplicateBody)
        : path.includes("create-event") ? response({ message: "Greška" }, false, 500)
        : response([]))
    const onReparse = await render([make(0, "Prvi"), make(1, "Drugi")])
    const input = container.querySelector('input[id$="-title"]') as HTMLInputElement
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Prvi izmijenjen")
      input.dispatchEvent(new Event("input", { bubbles: true }))
      input.dispatchEvent(new Event("change", { bubbles: true }))
    })
    await click(barButton("Kreiraj i sljedeći"))
    await act(async () => { await Promise.resolve() })
    expect(creates()).toHaveLength(1)
    expect(onReparse).not.toHaveBeenCalled()
    expect(titleValue()).toBe("Prvi izmijenjen")
    expect((barButton("Kreiraj i sljedeći") as HTMLButtonElement).disabled).toBe(false)
  })

  it("skips to the next candidate without creating anything, and asks first when the form is dirty", async () => {
    await render([make(0, "Prvi"), make(1, "Drugi")])
    await click(barButton("Preskoči"))
    expect(titleValue()).toBe("Drugi")
    expect(creates()).toHaveLength(0)
  })

  it("keeps the editor on a dirty candidate when the skip confirmation is declined", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false)
    await render([make(0, "Prvi"), make(1, "Drugi")])
    const input = container.querySelector('input[id$="-title"]') as HTMLInputElement
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Prvi!")
      input.dispatchEvent(new Event("input", { bubbles: true }))
      input.dispatchEvent(new Event("change", { bubbles: true }))
    })
    await click(barButton("Preskoči"))
    expect(confirm).toHaveBeenCalled()
    expect(titleValue()).toBe("Prvi!")
    confirm.mockRestore()
  })

  it("on the last candidate disables skip and says so, instead of advancing into nothing", async () => {
    await render([make(0, "Jedini")])
    expect((barButton("Preskoči") as HTMLButtonElement).disabled).toBe(true)
    expect(bar().textContent).toContain("Posljednji kandidat na popisu")
  })

  it("shows the duplicate verdict and the validation state next to the primary button", async () => {
    duplicateBody = { hiddenMatch: false, matches: [{ id: 1, title: "Isti", startsAt: "2099-11-12T17:00:00Z", endsAt: "2099-11-12T17:00:00Z", isAllDay: false, cityName: "Osijek", venueName: null, address: null, reasons: ["isti naslov"], href: "/admin/events/1" }] }
    await render([make(0, "Prvi")])
    await flush()
    expect(bar().textContent).toContain("Mogući duplikat")
    expect(bar().textContent).toContain("Obvezna polja su ispunjena")
  })

  it("reports missing fields in the bar", async () => {
    await render([{ ...make(0, "Prvi"), city: "", category: "" } as ParsedCandidate, make(1, "Drugi")])
    expect(bar().textContent).toContain("Nedostaje: grad, kategorija")
  })
})
