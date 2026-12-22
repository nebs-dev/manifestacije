// @vitest-environment jsdom
import React, { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { EventCreateForm } from "@/components/admin/event-create-form"
import { EventEditForm } from "@/components/admin/event-edit-form"
import { OrganizerEventForm } from "@/components/organizer/event-form"
import { ParsedCandidateCard } from "@/components/admin/parsed-candidate-card"
import { adaptEvent } from "@/lib/admin/adapters"
import type { ParsedCandidate } from "@/lib/admin/types"
import { scheduleRowsToApi, validateScheduleRows, type ScheduleRow } from "@/lib/schedule-editor-model"
import { serverFieldError } from "@/lib/form-validation"

const api = vi.hoisted(() => vi.fn())
const toastError = vi.hoisted(() => vi.fn())
const toastSuccess = vi.hoisted(() => vi.fn())
vi.mock("@/lib/admin/api", () => ({ authedFetch: api }))
vi.mock("@/lib/organizer/api", () => ({ orgFetch: api }))
vi.mock("sonner", () => ({ toast: { success: toastSuccess, error: toastError, warning: vi.fn() } }))
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }))
vi.mock("@/components/ui/location-autocomplete", () => ({ LocationAutocomplete: () => null }))
vi.mock("@/components/admin/event-image-picker", () => ({ EventImagePicker: () => null }))

const ok = (value: unknown) => ({ ok: true, status: 200, headers: new Headers(), json: async () => value, text: async () => "" })
const failed = (status: number, message: string) => ({ ok: false, status, headers: new Headers(), json: async () => ({ message }), text: async () => JSON.stringify({ message }) })
const lists = (path: string) => path.includes("categories") ? [{ id: 1, name: "Glazba", slug: "glazba" }] : []

let container: HTMLDivElement, root: Root
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  vi.stubGlobal("fetch", vi.fn(async () => ok([{ id: 1, name: "Glazba", slug: "glazba" }])))
  api.mockReset().mockImplementation(async (path: string) => ok(path.endsWith("/check") ? { hiddenMatch: false, matches: [] } : lists(path)))
  toastError.mockReset()
  toastSuccess.mockReset()
  container = document.createElement("div"); document.body.append(container); root = createRoot(container)
})
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals() })

const render = async (node: React.ReactNode) => { await act(async () => root.render(node)) }
const submit = async () => { await act(async () => { container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })) }) }
const type = async (element: HTMLInputElement | HTMLTextAreaElement, value: string) => {
  await act(async () => {
    const proto = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(element, value)
    element.dispatchEvent(new Event("input", { bubbles: true }))
    element.dispatchEvent(new Event("change", { bubbles: true }))
  })
}
const byId = (id: string) => document.getElementById(id) as HTMLInputElement
const saves = () => api.mock.calls.filter(([path, init]) => init?.method === "POST" && !String(path).endsWith("/check"))
/** The visible error text a control points at through aria-describedby. */
const errorOf = (id: string) => (byId(id).getAttribute("aria-describedby") ?? "").split(" ").map((ref) => document.getElementById(ref)).find((el) => el?.getAttribute("role") === "alert")?.textContent

describe("admin create form validation (UX-001)", () => {
  it("marks the title and date inline, focuses the first, and neither toasts nor calls the API", async () => {
    await render(<EventCreateForm />)
    await submit()
    expect(byId("event-title").getAttribute("aria-invalid")).toBe("true")
    expect(errorOf("event-title")).toBe("Unesite naziv događaja.")
    const date = container.querySelector<HTMLInputElement>('input[type="date"]')!
    expect(date.getAttribute("aria-invalid")).toBe("true")
    expect(document.getElementById(date.getAttribute("aria-describedby")!)?.textContent).toBe("Svaki termin mora imati datum.")
    expect(document.activeElement).toBe(byId("event-title"))
    expect(container.querySelector('[data-slot="form-error-summary"]')?.textContent).toContain("Ispravite označena polja")
    expect(toastError).not.toHaveBeenCalled()
    expect(saves()).toHaveLength(0)
  })

  it("clears a field's error as soon as it is edited", async () => {
    await render(<EventCreateForm />)
    await submit()
    await type(byId("event-title"), "Koncert")
    expect(byId("event-title").getAttribute("aria-invalid")).toBeNull()
    expect(container.querySelector("#event-title-error")).toBeNull()
  })

  it("marks required fields visibly (asterisk) and for assistive technology (aria-required), leaving the label name intact", async () => {
    await render(<EventCreateForm />)
    const label = container.querySelector('label[for="event-title"]')!
    expect(label.textContent).toContain("*")
    expect(byId("event-title").getAttribute("aria-required")).toBe("true")
    expect(label.textContent?.replaceAll("*", "")).toBe("Naziv")
  })

  it("keeps everything typed after a server 400 and shows a schedule error inline", async () => {
    api.mockImplementation(async (path: string, init?: RequestInit) => init?.method === "POST" && !path.endsWith("/check") ? failed(400, "Neispravan datum termina.") : ok(path.endsWith("/check") ? { hiddenMatch: false, matches: [] } : lists(path)))
    await render(<EventCreateForm />)
    await type(byId("event-title"), "Koncert u parku")
    await type(byId("event-venue"), "Park Kralja Tomislava")
    await type(container.querySelector<HTMLInputElement>('input[type="date"]')!, "2099-07-09")
    await submit()
    expect(saves()).toHaveLength(1)
    expect(byId("event-title").value).toBe("Koncert u parku")
    expect(byId("event-venue").value).toBe("Park Kralja Tomislava")
    expect(container.querySelector<HTMLInputElement>('input[type="date"]')!.value).toBe("2099-07-09")
    expect(container.querySelector('input[type="date"]')!.getAttribute("aria-invalid")).toBe("true")
    expect(toastError).not.toHaveBeenCalled()
  })

  it("keeps data and uses a toast (with reference) for a server fault", async () => {
    api.mockImplementation(async (path: string, init?: RequestInit) => init?.method === "POST" && !path.endsWith("/check") ? failed(500, "Interna greška.") : ok(path.endsWith("/check") ? { hiddenMatch: false, matches: [] } : lists(path)))
    await render(<EventCreateForm />)
    await type(byId("event-title"), "Koncert u parku")
    await type(container.querySelector<HTMLInputElement>('input[type="date"]')!, "2099-07-09")
    await submit()
    expect(toastError).toHaveBeenCalledTimes(1)
    expect(byId("event-title").value).toBe("Koncert u parku")
    expect(byId("event-title").getAttribute("aria-invalid")).toBeNull()
  })

  it("shows the API's title refusal on the title field", async () => {
    api.mockImplementation(async (path: string, init?: RequestInit) => init?.method === "POST" && !path.endsWith("/check") ? failed(400, "Unesite naziv događaja.") : ok(path.endsWith("/check") ? { hiddenMatch: false, matches: [] } : lists(path)))
    await render(<EventCreateForm />)
    await type(byId("event-title"), "Koncert u parku")
    await type(container.querySelector<HTMLInputElement>('input[type="date"]')!, "2099-07-09")
    await submit()
    expect(errorOf("event-title")).toBe("Unesite naziv događaja.")
    expect(toastError).not.toHaveBeenCalled()
  })

  it("sends one request when submitted twice before the save state renders", async () => {
    await render(<EventCreateForm />)
    await type(byId("event-title"), "Koncert u parku")
    await type(container.querySelector<HTMLInputElement>('input[type="date"]')!, "2099-07-09")
    await act(async () => {
      const form = container.querySelector("form")!
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }))
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }))
    })
    expect(saves()).toHaveLength(1)
  })

  it("asks before the success toast's Otvori drops edits typed after the create", async () => {
    api.mockImplementation(async (path: string, init?: RequestInit) => init?.method === "POST" && !path.endsWith("/check") ? ok({ id: 9 }) : ok(path.endsWith("/check") ? { hiddenMatch: false, matches: [] } : lists(path)))
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false)
    await render(<EventCreateForm />)
    await type(byId("event-title"), "Koncert u parku")
    await type(container.querySelector<HTMLInputElement>('input[type="date"]')!, "2099-07-09")
    await submit()
    const open = (toastSuccess.mock.calls.at(-1)?.[1] as { action: { onClick: () => void } }).action
    await act(async () => open.onClick())
    expect(confirm).not.toHaveBeenCalled()
    await type(byId("event-title"), "Drugi koncert")
    await act(async () => open.onClick())
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(byId("event-title").value).toBe("Drugi koncert")
    confirm.mockRestore()
  })

  it("keeps a change made while the create was in flight unsaved (a pasted image, for one)", async () => {
    let respond!: (value: unknown) => void
    api.mockImplementation(async (path: string, init?: RequestInit) => init?.method === "POST" && !path.endsWith("/check")
      ? new Promise((done) => { respond = done })
      : ok(path.endsWith("/check") ? { hiddenMatch: false, matches: [] } : lists(path)))
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false)
    await render(<EventCreateForm />)
    await type(byId("event-title"), "Koncert u parku")
    await type(container.querySelector<HTMLInputElement>('input[type="date"]')!, "2099-07-09")
    await submit()
    // The paste listener ignores the save lock; a typed change stands in for it here.
    await type(byId("event-title"), "Koncert u parku 2")
    await act(async () => respond(ok({ id: 9 })))
    const open = (toastSuccess.mock.calls.at(-1)?.[1] as { action: { onClick: () => void } }).action
    await act(async () => open.onClick())
    expect(confirm).toHaveBeenCalledTimes(1)
    confirm.mockRestore()
  })

  it("requires an end date for a weekly repeat", async () => {
    await render(<EventCreateForm />)
    await type(byId("event-title"), "Koncert")
    await type(container.querySelector<HTMLInputElement>('input[type="date"]')!, "2099-07-09")
    await act(async () => byId("repeat-weekly").click())
    await submit()
    expect(errorOf("event-repeat-until")).toBe("Odaberite do kojeg datuma se događaj ponavlja.")
    expect(document.activeElement).toBe(byId("event-repeat-until"))
  })

  it("accepts the start day itself as the last day of a weekly repeat, and refuses an earlier day", async () => {
    await render(<EventCreateForm />)
    await type(byId("event-title"), "Koncert")
    await type(container.querySelector<HTMLInputElement>('input[type="date"]')!, "2099-07-09")
    await act(async () => byId("repeat-weekly").click())
    await type(byId("event-repeat-until"), "2099-07-08")
    await submit()
    expect(errorOf("event-repeat-until")).toBe("Datum ponavljanja ne smije biti prije početka.")
    await type(byId("event-repeat-until"), "2099-07-09")
    await submit()
    expect(byId("event-repeat-until").getAttribute("aria-invalid")).toBeNull()
  })
})

describe("admin edit form validation", () => {
  const event = () => adaptEvent({ id: 1, title: "Koncert", slug: "koncert", description: "Opis", isFree: null, startsAt: "2099-10-12T18:00:00Z", status: "PENDING_REVIEW", categoryId: 1 })
  it("flags an emptied title inline and keeps the other edits", async () => {
    await render(<EventEditForm event={event()} />)
    await type(byId("priceText"), "10 EUR")
    await type(byId("title"), "")
    await submit()
    expect(errorOf("title")).toBe("Unesite naziv događaja.")
    expect(document.activeElement).toBe(byId("title"))
    expect(byId("priceText").value).toBe("10 EUR")
    expect(api.mock.calls.some(([, init]) => init?.method === "PUT")).toBe(false)
  })
  it.each(["Odobri", "Objavi", "Arhiviraj", "Odbij"])("leaves the form clean after %s is saved, so leaving asks nothing", async (label) => {
    await render(<EventEditForm event={event()} />)
    const button = [...container.querySelectorAll("button")].find((b) => b.textContent?.trim() === label)!
    await act(async () => button.click())
    expect(api.mock.calls.some(([, init]) => init?.method === "PUT")).toBe(true)
    const unload = new Event("beforeunload", { cancelable: true })
    window.dispatchEvent(unload)
    expect(unload.defaultPrevented).toBe(false)
  })
  it("maps a slug conflict from the API to the slug field", async () => {
    api.mockImplementation(async (path: string, init?: RequestInit) => init?.method === "PUT" ? failed(400, "Taj slug je već zauzet.") : ok(lists(path)))
    await render(<EventEditForm event={event()} />)
    await submit()
    expect(errorOf("slug")).toBe("Taj slug je već zauzet.")
    expect(document.activeElement).toBe(byId("slug"))
    expect(byId("title").value).toBe("Koncert")
  })
})

describe("organizer form validation (UX-001)", () => {
  it("marks title and schedule inline and focuses the title; description and category only for published edits", async () => {
    await render(<OrganizerEventForm />)
    await submit()
    expect(errorOf("organizer-title")).toBe("Unesite naziv događaja.")
    expect(byId("organizer-description").getAttribute("aria-invalid")).toBeNull()
    // A new submission without a category is accepted by the API ("Ostalo").
    expect(document.querySelector("#organizer-category-first-error")).toBeNull()
    expect(container.querySelector('input[type="date"]')!.getAttribute("aria-invalid")).toBe("true")
    expect(document.activeElement).toBe(byId("organizer-title"))
    expect(toastError).not.toHaveBeenCalled()
    expect(saves()).toHaveLength(0)
  })
  it("requires a description when editing a published event (the API's revision rule)", async () => {
    await render(<OrganizerEventForm eventId={5} published initial={{ title: "Jazz", description: "", startsAt: "2099-07-09T20:00:00Z", categoryId: 1 }} />)
    await submit()
    expect(errorOf("organizer-description")).toBe("Unesite opis događaja.")
    expect(document.activeElement).toBe(byId("organizer-description"))
  })
  it("requires a category when editing a published event (the API's revision rule)", async () => {
    await render(<OrganizerEventForm eventId={5} published initial={{ title: "Jazz", description: "Opis", startsAt: "2099-07-09T20:00:00Z" }} />)
    await submit()
    expect(document.querySelector("#organizer-category-first-error")?.textContent).toBe("Odaberite barem jednu kategoriju.")
    expect(saves()).toHaveLength(0)
  })
  it("keeps the entered data when the server rejects the save", async () => {
    api.mockImplementation(async (path: string, init?: RequestInit) => init?.method === "POST" && !path.endsWith("/check") ? failed(400, "Odaberite barem jednu kategoriju.") : ok({ hiddenMatch: false, matches: [] }))
    await render(<OrganizerEventForm initial={{ title: "Jazz", description: "Opis", startsAt: "2099-07-09T20:00:00Z", categoryId: 1 }} />)
    await submit()
    expect(byId("organizer-title").value).toBe("Jazz")
    expect(byId("organizer-category-first").getAttribute("aria-invalid")).toBe("true")
    expect(document.querySelector("#organizer-category-first-error")?.textContent).toBe("Odaberite barem jednu kategoriju.")
    expect(toastError).not.toHaveBeenCalled()
  })
  it("marks Kategorije as required only where a category is required (published edits)", async () => {
    await render(<OrganizerEventForm />)
    expect(document.getElementById("organizer-categories-label")!.textContent).toBe("Kategorije")
    await act(async () => root.unmount()); root = createRoot(container)
    await render(<OrganizerEventForm eventId={5} published initial={{ title: "Jazz", description: "Opis", startsAt: "2099-07-09T20:00:00Z", categoryId: 1 }} />)
    expect(document.getElementById("organizer-categories-label")!.textContent).toContain("*")
  })
  it("cancel asks before dropping edits and not when pristine", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false)
    await render(<OrganizerEventForm />)
    const cancel = () => [...container.querySelectorAll("button")].find((b) => b.textContent === "Odustani")!
    await act(async () => cancel().click())
    expect(confirm).not.toHaveBeenCalled()
    await type(byId("organizer-title"), "Nešto")
    await act(async () => cancel().click())
    expect(confirm).toHaveBeenCalledTimes(1)
    confirm.mockRestore()
  })
})

describe("candidate card: Nedostaje badges (UX-E3)", () => {
  const candidate: ParsedCandidate = { id: "5:0", sourceId: "5", candidateIndex: 0, title: "Koncert", startsAt: "2099-07-09T20:00:00Z", endsAt: null, isAllDay: false, city: "", _status: "pending", warnings: [], missingFields: [],
    confidence: 0.9, category: "", description: "", venueName: null, address: null, county: null, region: null, isFree: true, priceText: null, ticketUrl: null, organizerName: null, imageUrl: null, sourceUrl: "" } as unknown as ParsedCandidate
  const badge = (name: string) => [...container.querySelectorAll("button")].find((b) => b.textContent === name)!

  it("moves focus to the field a badge names", async () => {
    await render(<ParsedCandidateCard candidate={candidate} alwaysOpen />)
    await act(async () => badge("Grad").click())
    expect(document.activeElement?.id).toBe("cand-5:0-city")
  })
  it("does nothing, and does not throw, when the named field is not rendered", async () => {
    api.mockImplementation(async () => ok([]))
    await render(<ParsedCandidateCard candidate={candidate} alwaysOpen />)
    const before = document.activeElement
    await act(async () => badge("Kategorija").click())
    expect(document.activeElement).toBe(before)
  })
  it("shows an inline title error instead of a toast when creating without a title", async () => {
    await render(<ParsedCandidateCard candidate={{ ...candidate, title: "" }} alwaysOpen />)
    await act(async () => [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("Kreiraj i sljedeći"))!.click())
    expect(document.activeElement?.id).toBe("cand-5:0-title")
    expect(toastError).not.toHaveBeenCalled()
    expect(saves()).toHaveLength(0)
  })
})

describe("validateScheduleRows mirrors scheduleRowsToApi", () => {
  const row = (patch: Partial<ScheduleRow>): ScheduleRow => ({ key: "r", date: "2099-07-09", startTime: "18:00", endTime: "", isAllDay: false, ...patch })
  it.each([
    row({}), row({ date: "" }), row({ startTime: "" }), row({ isAllDay: true, startTime: "" }), row({ endTime: "18:00" }), row({ endTime: "02:00" }),
    row({ endDate: "2099-07-08" }), row({ endDate: "2099-07-10" }), row({ endDate: "2099-07-10", endTime: "10:00" }), row({ isAllDay: true, endDate: "2099-07-08" }),
  ])("agrees on %j", (value) => {
    const valid = (() => { try { scheduleRowsToApi([value]); return true } catch { return false } })()
    expect(Object.keys(validateScheduleRows([value], "p")).length === 0).toBe(valid)
  })
})

describe("serverFieldError", () => {
  it("maps only messages that name a field", () => {
    const rules = [[/Lokacija nije mapirana/, "city"]] as const
    expect(serverFieldError("Lokacija nije mapirana na grad/regiju.", rules)).toEqual({ city: "Lokacija nije mapirana na grad/regiju." })
    expect(serverFieldError("Nešto drugo", rules)).toBeNull()
  })
})
