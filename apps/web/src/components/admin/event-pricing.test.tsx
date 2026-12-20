// @vitest-environment jsdom
import React, { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { beforeEach, afterEach, describe, it, expect, vi } from "vitest"
import { EventsTable, InlinePricingCell } from "./events-table"
import { EventEditForm } from "./event-edit-form"
import { EventCreateForm } from "./event-create-form"
import { PriceBadge } from "../public/badges"
import { adaptEvent } from "@/lib/admin/adapters"
import { parseEventFilters } from "@/lib/admin/event-filters"

const api = vi.hoisted(() => vi.fn())
const toastError = vi.hoisted(() => vi.fn())
vi.mock("@/lib/admin/api", () => ({ authedFetch: api }))
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: toastError } }))
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }))
vi.mock("@/components/ui/location-autocomplete", () => ({ LocationAutocomplete: () => null }))
vi.mock("@/components/admin/event-image-picker", () => ({ EventImagePicker: () => null }))
let container: HTMLDivElement, root: Root
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  api.mockReset().mockResolvedValue({ ok: true, json: async () => [], text: async () => "" })
  toastError.mockReset(); localStorage.clear()
  container = document.createElement("div"); document.body.append(container); root = createRoot(container)
})
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals() })
const render = async (node: React.ReactNode) => { await act(async () => root.render(node)) }
const select = async (value: string) => { await act(async () => {
  const field = container.querySelector("select")!; field.value = value; field.dispatchEvent(new Event("change", { bubbles: true }))
}) }
const event = () => adaptEvent({ id: 1, title: "Koncert", slug: "koncert", description: "Opis", isFree: null,
  startsAt: "2099-10-12T18:00:00Z", priceText: "15 EUR", ticketUrl: "https://tickets.example.test", status: "PENDING_REVIEW", categoryId: 1 })

describe("admin pricing workflow", () => {
  it.each([["FREE", true], ["PAID", false], ["UNKNOWN", null]] as const)("updates only isFree from the list: %s", async (state, value) => {
    const row = { ...event(), isFree: state === "UNKNOWN" ? true : null }
    await render(<EventsTable events={[row]} filters={parseEventFilters()} onFiltersChange={vi.fn()} dateSort="asc" onDateSortChange={vi.fn()}
      sortBy="startsAt" onSortByChange={vi.fn()} pagination={{ page: 1, pageSize: 25, total: 1 }} onPageChange={vi.fn()} onPageSizeChange={vi.fn()} />)
    expect(container.querySelector('select[aria-label="Način naplate: Koncert"]')).not.toBeNull()
    await select(state)
    const update = api.mock.calls.find(([, init]) => init?.method === "PUT")!
    expect(update[0]).toBe("/api/admin/events/1")
    expect(JSON.parse(update[1].body)).toEqual({ isFree: value })
  })
  it.each([true, false, null])("full admin editor preserves %s and optional values on save", async isFree => {
    await render(<EventEditForm event={{ ...event(), isFree }} />)
    const save = [...container.querySelectorAll("button")].find(button => button.textContent?.includes("Spremi"))!
    await act(async () => save.click())
    const update = api.mock.calls.find(([, init]) => init?.method === "PUT")!
    expect(JSON.parse(update[1].body)).toMatchObject({ isFree, priceText: "15 EUR", ticketUrl: "https://tickets.example.test" })
  })
  it("disables repeated inline actions while saving and recovers after network failure", async () => {
    let reject!: (error: Error) => void
    const save = vi.fn(() => new Promise<void>((_, fail) => { reject = fail }))
    await render(<InlinePricingCell value={null} title="Koncert" onSave={save} />)
    await select("PAID")
    expect(container.querySelector("select")!.disabled).toBe(true)
    expect(save).toHaveBeenCalledTimes(1)
    await act(async () => reject(new Error("network")))
    expect(container.querySelector("select")!.disabled).toBe(false)
    expect(container.querySelector("select")!.value).toBe("UNKNOWN")
    expect(toastError).toHaveBeenCalledWith("Greška pri spremanju načina naplate")
  })
  it.each([[true, "Besplatno"], [false, "Naplata"], [null, "Cijena nije navedena"]] as const)("public badge labels %s correctly", async (free, label) => {
    await render(<PriceBadge free={free} />)
    expect(container.textContent).toBe(label)
  })
})

describe("admin event editor while saving", () => {
  it("locks every field and status action until the save is answered", async () => {
    // A save took 12.7 s in production; an edit made meanwhile was overwritten
    // when the saved event reloaded, and Odobri/Objavi could race the save.
    let answer!: (response: unknown) => void
    api.mockImplementation((_path: string, init?: RequestInit) => init?.method === "PUT"
      ? new Promise((resolve) => { answer = resolve })
      : Promise.resolve({ ok: true, json: async () => [], text: async () => "" }))
    await render(<EventEditForm event={event()} />)
    const controls = () => [...container.querySelectorAll("input, select, textarea, button")] as HTMLElement[]
    const approve = () => [...container.querySelectorAll("button")].find((button) => button.textContent?.includes("Odobri"))!
    expect(approve().matches(":disabled")).toBe(false)

    await act(async () => { container.querySelector("form")!.requestSubmit() })
    expect(controls().every((control) => control.matches(":disabled"))).toBe(true)

    await act(async () => { answer({ ok: true, json: async () => ({}), text: async () => "" }) })
    expect(approve().matches(":disabled")).toBe(false)
    expect((container.querySelector("input") as HTMLInputElement).matches(":disabled")).toBe(false)
  })

  it("locks the create form from submit until the server answers", async () => {
    let answer!: (response: unknown) => void
    api.mockImplementation((path: string, init?: RequestInit) => path === "/api/admin/events" && init?.method === "POST"
      ? new Promise((resolve) => { answer = resolve })
      : Promise.resolve({ ok: true, json: async () => (path.includes("duplicates") ? { matches: [] } : []), text: async () => "" }))
    await render(<EventCreateForm />)
    const title = () => container.querySelector("input") as HTMLInputElement
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!
      setter.call(title(), "Koncert u Waldingeru"); title().dispatchEvent(new Event("input", { bubbles: true }))
      const date = container.querySelector('input[type="date"]') as HTMLInputElement
      setter.call(date, "2099-10-12"); date.dispatchEvent(new Event("input", { bubbles: true }))
    })
    await act(async () => { container.querySelector("form")!.requestSubmit() })
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    expect(toastError.mock.calls).toEqual([])
    expect(answer).toBeTypeOf("function")
    expect(title().matches(":disabled")).toBe(true)
    await act(async () => { answer({ ok: false, status: 500, text: async () => "Greška" }) })
    expect(title().matches(":disabled")).toBe(false)
    expect(title().value).toBe("Koncert u Waldingeru")
  })
})

