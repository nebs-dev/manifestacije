// @vitest-environment jsdom
import React, { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { EventEditForm } from "@/components/admin/event-edit-form"
import { ParsedCandidateCard } from "@/components/admin/parsed-candidate-card"
import { OrganizerEventForm } from "@/components/organizer/event-form"
import { adaptEvent, adaptEventSourceCandidates } from "@/lib/admin/adapters"

/**
 * What each form sends about an event's place. The API finds the point, so a
 * form must pass on the address it has, and never an old point with a new one.
 */
const admin = vi.hoisted(() => vi.fn())
const organizer = vi.hoisted(() => vi.fn())
vi.mock("@/lib/admin/api", () => ({ authedFetch: admin }))
vi.mock("@/lib/organizer/api", () => ({ orgFetch: organizer }))
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }))
vi.mock("@/components/admin/event-image-picker", () => ({ EventImagePicker: () => null }))

let container: HTMLDivElement, root: Root
const response = (value: unknown) => ({ ok: true, json: async () => value, text: async () => "" })
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response([])))
  localStorage.clear()
  admin.mockReset().mockImplementation(async (path: string) => response(path.endsWith("/check") ? { hiddenMatch: false, matches: [] } : path.includes("create-event") ? { event: { id: 77 } } : []))
  organizer.mockReset().mockResolvedValue(response([]))
  container = document.createElement("div"); document.body.append(container); root = createRoot(container)
})
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals() })
const render = async (node: React.ReactNode) => { await act(async () => root.render(node)) }
const input = (id: string) => container.querySelector<HTMLInputElement>(`#${CSS.escape(id)}`)!
const type = async (element: HTMLInputElement, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(element, value)
  element.dispatchEvent(new Event("input", { bubbles: true }))
})
const press = async (text: string) => act(async () => { [...container.querySelectorAll("button")].find((b) => b.textContent?.trim() === text)!.click() })

describe("admin edit", () => {
  const event = (over: object = {}) => adaptEvent({ id: 1, title: "Koncert", slug: "koncert", description: "Opis", startsAt: "2099-10-12T18:00:00Z", status: "PENDING_REVIEW", categoryId: 1,
    cityId: 1, city: { name: "Osijek" }, address: "Kapucinska 41", lat: null, lng: null, ...over })
  const sent = () => JSON.parse(admin.mock.calls.find(([, init]) => init?.method === "PUT")![1].body)

  it("shows and keeps a known address that is not on the map yet", async () => {
    await render(<EventEditForm event={event()} />)
    expect(input("event-location").value).toBe("Kapucinska 41")
    await press("Spremi")
    expect(sent()).toMatchObject({ address: "Kapucinska 41", cityName: "Osijek" })
  })
  it("sends a typed address without the old point", async () => {
    await render(<EventEditForm event={event({ lat: 45.5, lng: 18.6 })} />)
    await type(input("event-location"), "Županijska 9")
    await press("Spremi")
    expect(sent()).toMatchObject({ address: "Županijska 9", lat: null, lng: null, cityName: "Osijek" })
  })
  it("sends the unchanged point with an unrelated edit", async () => {
    await render(<EventEditForm event={event({ lat: 45.5, lng: 18.6 })} />)
    await press("Spremi")
    expect(sent()).toMatchObject({ address: "Kapucinska 41", lat: 45.5, lng: 18.6 })
  })
})

describe("organizer form", () => {
  it("sends an address that was typed and not chosen from the list", async () => {
    await render(<OrganizerEventForm eventId={1} initial={{ title: "Koncert", description: "Opis", startsAt: "2099-09-05T16:00:00.000Z", categoryId: 1, address: "Kapucinska 41", lat: 45.5, lng: 18.6 }} />)
    expect(container.textContent).toContain("Kapucinska 41")
    await type(input("organizer-location"), "Županijska 9")
    await act(async () => container.querySelector("form")!.requestSubmit())
    const body = JSON.parse(organizer.mock.calls.find(([, init]) => init?.method === "PUT")![1].body)
    expect(body.address).toBe("Županijska 9")
    expect("lat" in body).toBe(false)
  })
})

describe("candidate review", () => {
  const card = (over: object = {}) => <ParsedCandidateCard candidate={adaptEventSourceCandidates({ id: 19, parsedJson: { candidates: [
    { title: "Večer", description: "Opis", startsAt: "2099-11-12T17:00:00Z", city: "Osijek", venueName: "Oxygene", address: "Kapucinska 41", category: "glazba", confidence: 0.9, lat: 45.55, lng: 18.69, ...over }] } })[0]} />
  const sent = () => JSON.parse(admin.mock.calls.find(([path]) => String(path).includes("create-event"))![1].body).candidate
  const open = () => act(async () => [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("Večer"))!.click())

  it("shows the place found, and creates the event with it without another step", async () => {
    await render(card())
    await open()
    expect(container.textContent).toContain("Pronađeno automatski")
    await press("Kreiraj događaj")
    expect(sent()).toMatchObject({ address: "Kapucinska 41", lat: 45.55, lng: 18.69 })
  })
  it("drops the place found when the address is corrected", async () => {
    await render(card())
    await open()
    await type(input("address-19-0"), "Županijska 9")
    expect(container.textContent).not.toContain("Pronađeno automatski")
    await press("Kreiraj događaj")
    expect(sent()).toMatchObject({ address: "Županijska 9", lat: null, lng: null })
  })
  it("drops the place found when a suggested city is accepted", async () => {
    await render(card({ _proposal: { city: "Đakovo" } }))
    if (!container.textContent!.includes("Kreiraj događaj")) await open()
    expect(container.textContent).toContain("Pronađeno automatski")
    await act(async () => [...container.querySelectorAll("button")].find((b) => /Primijeni/.test(b.textContent ?? ""))!.click())
    expect(container.textContent).not.toContain("Pronađeno automatski")
    await press("Kreiraj događaj")
    expect(sent()).toMatchObject({ city: "Đakovo", lat: null, lng: null })
  })
  it("drops the place found when a venue without a point is chosen", async () => {
    admin.mockImplementation(async (path: string) => response(path.includes("/venues/search") ? [{ id: 4, name: "Exit", address: "Županijska 9", cityName: "Osijek", cityId: 1, lat: null, lng: null, label: "Exit" }] : path.endsWith("/check") ? { hiddenMatch: false, matches: [] } : []))
    await render(card())
    await open()
    const venue = container.querySelector<HTMLInputElement>('[role="combobox"]')!
    await type(venue, "Exi")
    await vi.waitFor(() => expect(container.querySelector('[role="option"]')).not.toBeNull())
    await act(async () => container.querySelector<HTMLElement>('[role="option"]')!.click())
    expect(container.textContent).not.toContain("Pronađeno automatski")
  })
  it("says why a place was not found, until the place is corrected", async () => {
    await render(card({ lat: undefined, lng: undefined, locationNote: "Više mjesta odgovara ovom nazivu." }))
    await open()
    expect(container.textContent).toContain("Više mjesta odgovara ovom nazivu.")
    await type(input("address-19-0"), "Županijska 9")
    expect(container.textContent).not.toContain("Više mjesta odgovara ovom nazivu.")
  })
  it("does not send the venue's name as an address", async () => {
    await render(card({ address: "" }))
    await open()
    await press("Kreiraj događaj")
    expect(sent().address).toBeUndefined()
  })
})
