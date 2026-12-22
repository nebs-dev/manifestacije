// @vitest-environment jsdom
import React, { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { EventCreateForm } from "@/components/admin/event-create-form"
import { EventEditForm } from "@/components/admin/event-edit-form"
import { OrganizerEventForm } from "@/components/organizer/event-form"
import { PricingSelect } from "@/components/pricing-select"
import { adaptEvent } from "@/lib/admin/adapters"

// D-1: a manual entry starts as "Cijena nije navedena" (isFree null), never as free.
const api = vi.hoisted(() => vi.fn())
vi.mock("@/lib/admin/api", () => ({ authedFetch: api }))
vi.mock("@/lib/organizer/api", () => ({ orgFetch: api }))
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }))
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }))
vi.mock("@/components/ui/location-autocomplete", () => ({ LocationAutocomplete: () => null }))
vi.mock("@/components/admin/event-image-picker", () => ({ EventImagePicker: () => null }))

const ok = (value: unknown) => ({ ok: true, status: 200, headers: new Headers(), json: async () => value, text: async () => "" })
let container: HTMLDivElement, root: Root
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  vi.stubGlobal("fetch", vi.fn(async () => ok([])))
  api.mockReset().mockImplementation(async (path: string, init?: RequestInit) => ok(path.endsWith("/check") ? { hiddenMatch: false, matches: [] } : init?.method === "POST" ? { id: 1 } : []))
  container = document.createElement("div"); document.body.append(container); root = createRoot(container)
})
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals() })
const render = async (node: React.ReactNode) => { await act(async () => root.render(node)) }
const select = (id: string) => document.getElementById(id) as HTMLSelectElement
const type = async (element: HTMLInputElement, value: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(element, value)
    element.dispatchEvent(new Event("input", { bubbles: true })); element.dispatchEvent(new Event("change", { bubbles: true }))
  })
}
const choose = async (element: HTMLSelectElement, value: string) => {
  await act(async () => { element.value = value; element.dispatchEvent(new Event("change", { bubbles: true })) })
}
const sentBody = () => JSON.parse(String(api.mock.calls.find(([path, init]) => init?.method === "POST" && !String(path).endsWith("/check"))?.[1]?.body))

describe("price default on manual entry (D-1)", () => {
  it("admin create starts as unknown and sends isFree null", async () => {
    await render(<EventCreateForm />)
    expect(select("isFree").value).toBe("UNKNOWN")
    await type(document.getElementById("event-title") as HTMLInputElement, "Koncert")
    await type(container.querySelector('input[type="date"]') as HTMLInputElement, "2099-07-09")
    await act(async () => { container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })) })
    expect(sentBody().isFree).toBeNull()
  })
  it("organizer create starts as unknown", async () => {
    await render(<OrganizerEventForm />)
    expect(select("organizer-pricing").value).toBe("UNKNOWN")
  })
  it("keeps an existing event's free and paid choices when editing", async () => {
    await render(<OrganizerEventForm eventId={5} initial={{ title: "Jazz", isFree: true, startsAt: "2099-07-09T20:00:00Z" }} />)
    expect(select("organizer-pricing").value).toBe("FREE")
    await act(async () => root.render(<OrganizerEventForm key="paid" eventId={6} initial={{ title: "Jazz", isFree: false, priceText: "10 EUR", startsAt: "2099-07-09T20:00:00Z" }} />))
    expect(select("organizer-pricing").value).toBe("PAID")
  })
  it("keeps the admin edit form's stored price state", async () => {
    const event = adaptEvent({ id: 1, slug: "k", title: "Koncert", description: "", startsAt: "2099-07-09T18:00:00.000Z", endsAt: null, isAllDay: false, isFree: false, priceText: "12 EUR", status: "DRAFT", categories: [], occurrences: [] } as never)
    await render(<EventEditForm event={event} />)
    expect(select("isFree").value).toBe("PAID")
  })
  it("still lets the editor choose free and paid explicitly", async () => {
    await render(<EventCreateForm />)
    await choose(select("isFree"), "FREE")
    expect(select("isFree").value).toBe("FREE")
  })
})

describe("PricingSelect focuses the price field on choosing Naplata (D-1)", () => {
  const Harness = ({ initial = null as boolean | null }) => {
    const [value, setValue] = React.useState<boolean | null>(initial)
    return <><PricingSelect id="p" value={value} onChange={setValue} priceInputId="price" /><input id="price" /></>
  }
  it("moves focus to the price input after a pointer choice of Naplata", async () => {
    await render(<Harness />)
    await choose(select("p"), "PAID")
    await act(async () => { await new Promise((r) => requestAnimationFrame(() => r(null))) })
    expect(document.activeElement?.id).toBe("price")
  })
  it("does not pull focus away while the editor arrows through the options", async () => {
    await render(<Harness />)
    const s = select("p")
    s.focus()
    await act(async () => { s.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })) })
    await choose(s, "PAID")
    await act(async () => { await new Promise((r) => requestAnimationFrame(() => r(null))) })
    expect(document.activeElement?.id).toBe("p")
  })
})
