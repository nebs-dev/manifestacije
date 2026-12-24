// @vitest-environment jsdom
import React, { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { BatchReview } from "./batch-review"
import { IntakeEntry } from "./intake-entry"
import { OrganizerIntakeReview } from "./intake-review"
import type { IntakeCandidate, IntakeView } from "@/lib/ai-intake/model"

const api = vi.hoisted(() => vi.fn())
vi.mock("@/lib/organizer/api", () => ({ orgFetch: api }))
vi.mock("@/lib/admin/api", () => ({ authedFetch: api }))
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }))
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }))
vi.mock("@/components/ui/location-autocomplete", () => ({ LocationAutocomplete: () => null }))
vi.mock("@/components/admin/event-image-picker", () => ({ EventImagePicker: () => <div data-testid="image-picker" /> }))

const res = (status: number, value: unknown) => ({ ok: status < 400, status, headers: new Headers(), json: async () => value, text: async () => JSON.stringify(value) })
const categories = [{ id: 1, name: "Glazba", slug: "glazba" }]
const origins = { extracted: ["title", "startsAt"], uncertain: [], missing: [], yearAssumed: false, confirmDate: false } as IntakeCandidate["origins"]

function candidate(index: number, over: Partial<IntakeCandidate> = {}): IntakeCandidate {
  return {
    index, status: "pending", title: `Predstava ${index + 1}`, description: "", startsAt: `2027-03-1${index}T18:00:00.000Z`, endsAt: "", isAllDay: false,
    occurrences: [], city: "Osijek", venueName: "", address: "", category: "glazba", isFree: null, priceText: "", ticketUrl: "", imageUrl: "",
    sourceUrl: "", warnings: [], origins, duplicates: [], hiddenDuplicate: false, ...over,
  }
}
function intake(over: Partial<IntakeView> = {}): IntakeView {
  return {
    id: 41, state: "ready", channel: "organizer", inputs: { images: 0, pdf: true, url: false, text: false }, sourceUrl: null, text: null,
    images: [], inlineImages: 0, document: { pageCount: 3, sizeBytes: 1000, readMode: "text" }, createdAt: "2026-12-23T10:00:00Z",
    candidates: [], duplicateChecksSkipped: 0, quota: { limit: 20, used: 1, remaining: 19 }, ...over,
  }
}

let container: HTMLDivElement, root: Root
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  vi.stubGlobal("fetch", vi.fn(async () => res(200, categories)))
  api.mockReset()
  container = document.createElement("div"); document.body.append(container); root = createRoot(container)
})
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals() })

const button = (text: string) => [...container.querySelectorAll("button")].find((b) => b.textContent?.includes(text)) as HTMLButtonElement
const rowCheckbox = (title: string) => container.querySelector<HTMLInputElement>(`input[aria-label="Odaberi: ${title}"]`)!
const sentBodies = () => api.mock.calls.filter(([url]) => String(url).endsWith("/submit")).map(([, init]) => JSON.parse(init.body))
function type(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value)
  input.dispatchEvent(new Event("input", { bubbles: true }))
}

describe("batch review", () => {
  const view = intake({
    candidates: [
      candidate(0), candidate(1),
      candidate(2, { duplicates: [{ id: 5, title: "Predstava 3", startsAt: "2027-03-12T18:00:00.000Z", cityName: "Osijek", venueName: null, href: "/eventi/p3", score: 0.92 }] }),
    ],
  })

  it("leaves a probable duplicate unselected and shows what it matches", async () => {
    await act(async () => root.render(<BatchReview view={view} onUpdated={() => {}} doneHref="/organizer/events" />))
    expect(rowCheckbox("Predstava 1").checked).toBe(true)
    expect(rowCheckbox("Predstava 3").checked).toBe(false)
    expect(container.textContent).toContain("Možda već postoji")
    expect(button("Pošalji odabrane").textContent).toContain("(2)")
  })

  it("applies shared fields to the selected events only, and only on the explicit action", async () => {
    api.mockResolvedValue(res(200, { results: [{ candidateIndex: 0, status: "created", eventId: 1 }], summary: { requested: 1, created: 1, already: 0, failed: 0 } }))
    await act(async () => root.render(<BatchReview view={view} onUpdated={() => {}} doneHref="/organizer/events" />))
    await act(async () => rowCheckbox("Predstava 2").click())
    await act(async () => type(container.querySelector<HTMLInputElement>("#shared-venue")!, "Tvrđa"))
    const row = (n: number) => container.querySelector(`#batch-row-${n}`)!.textContent
    expect(row(0)).not.toContain("Tvrđa")
    await act(async () => button("Primijeni na odabrane").click())
    expect(row(0)).toContain("Tvrđa, Osijek")
    expect(row(1)).not.toContain("Tvrđa")
    await act(async () => button("Pošalji odabrane").click())
    expect(sentBodies()[0].items).toEqual([expect.objectContaining({ candidateIndex: 0, event: expect.objectContaining({ venueName: "Tvrđa" }) })])
  })

  it("after a partial failure keeps the result per row and resends only the failed one", async () => {
    api.mockResolvedValueOnce(res(200, {
      results: [{ candidateIndex: 0, status: "created", eventId: 11 }, { candidateIndex: 1, status: "failed", error: "Lokacija nije prepoznata." }],
      summary: { requested: 2, created: 1, already: 0, failed: 1 },
    }))
    await act(async () => root.render(<BatchReview view={view} onUpdated={() => {}} doneHref="/organizer/events" />))
    await act(async () => button("Pošalji odabrane").click())
    expect(container.textContent).toContain("Nije uspjelo: 1")
    expect(container.textContent).toContain("Lokacija nije prepoznata.")
    api.mockResolvedValueOnce(res(200, { results: [{ candidateIndex: 1, status: "created", eventId: 12 }], summary: { requested: 1, created: 1, already: 0, failed: 0 } }))
    await act(async () => button("Pokušaj ponovno").click())
    const bodies = sentBodies()
    expect(bodies.map((b) => b.items.map((i: { candidateIndex: number }) => i.candidateIndex))).toEqual([[0, 1], [1]])
    expect(container.textContent).toContain("Poslano: 2")
    expect(container.textContent).not.toContain("Nije uspjelo")
  })

  it("holds back a candidate whose uncertain date is not confirmed", async () => {
    const uncertain = intake({ candidates: [candidate(0), candidate(1, { origins: { ...origins, yearAssumed: true, confirmDate: true } })] })
    await act(async () => root.render(<BatchReview view={uncertain} onUpdated={() => {}} doneHref="/organizer/events" />))
    await act(async () => button("Pošalji odabrane").click())
    expect(sentBodies()).toEqual([])
    expect(container.textContent).toContain("Godina nije navedena u izvoru")
    const confirm = [...container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find((c) => c.closest("label")?.textContent?.includes("Potvrđujem datum"))!
    api.mockResolvedValue(res(200, { results: [], summary: { requested: 2, created: 0, already: 0, failed: 0 } }))
    await act(async () => confirm.click())
    await act(async () => button("Pošalji odabrane").click())
    expect(sentBodies()).toHaveLength(1)
  })
})

describe("organizer intake review", () => {
  it("after a failed extraction offers the manual form with what was already sent", async () => {
    const failed = intake({ state: "failed", error: "Model nije dostupan.", text: "Koncert u subotu", sourceUrl: "https://example.hr/k", images: ["https://res.cloudinary.com/x/p.jpg"], document: null })
    api.mockImplementation(async (url: string) => (String(url).endsWith("/manual") ? res(200, { ok: true }) : res(200, failed)))
    await act(async () => root.render(<OrganizerIntakeReview id={41} />))
    expect(container.textContent).toContain("Podatke nismo uspjeli izvući.")
    expect(container.textContent).toContain("Ono što ste poslali je spremljeno.")
    await act(async () => button("Ispuni ručno").click())
    expect(api.mock.calls.some(([url, init]) => String(url).endsWith("/41/manual") && JSON.parse(init.body).reason === "failed")).toBe(true)
    expect((document.getElementById("organizer-description") as HTMLTextAreaElement).value).toBe("Koncert u subotu")
    expect((document.getElementById("organizer-source-url") as HTMLInputElement).value).toBe("https://example.hr/k")
  })

  it("prefills the single-event form, marks the source of each section and requires a date confirmation", async () => {
    const one = intake({ candidates: [candidate(0, { origins: { extracted: ["title"], uncertain: ["startsAt"], missing: ["price"], yearAssumed: true, confirmDate: true } })] })
    api.mockImplementation(async (url: string) => (String(url).includes("/ai-intake/41") ? res(200, one) : res(200, categories)))
    await act(async () => root.render(<OrganizerIntakeReview id={41} />))
    expect((document.getElementById("organizer-title") as HTMLInputElement).value).toBe("Predstava 1")
    expect(container.textContent).toContain("Iz izvora")
    expect(container.textContent).toContain("Provjerite")
    expect(container.textContent).toContain("Izvor ne navodi godinu")
    expect(document.getElementById("organizer-confirm-date")).not.toBeNull()
    expect(button("Pošalji događaj")).toBeTruthy()
  })
})

describe("intake entry", () => {
  it("sends once on a double tap and shows the manual path when the daily limit is reached", async () => {
    let release!: (value: unknown) => void
    api.mockImplementation(async (url: string) => {
      if (String(url).endsWith("/quota")) return res(200, { limit: 20, used: 3, remaining: 17 })
      return new Promise((resolve) => { release = resolve })
    })
    await act(async () => root.render(<IntakeEntry channel="organizer" manualHref="/organizer/events/new/rucno" onStarted={() => {}} />))
    expect(container.textContent).toContain("Danas preostalo AI obrada: 17 od 20")
    await act(async () => type(container.querySelector<HTMLInputElement>("#intake-url")!, "https://example.hr/dogadaj"))
    const send = button("Izvuci podatke")
    await act(async () => { send.click(); send.click() })
    expect(api.mock.calls.filter(([url, init]) => String(url) === "/api/organizer/ai-intake" && init?.method === "POST")).toHaveLength(1)
    await act(async () => release(res(429, { message: "Danas ste iskoristili svih 20 AI obrada.", code: "ai_daily_limit" })))
    expect(container.querySelector('[role="alert"]')!.textContent).toContain("svih 20 AI obrada")
    expect(container.querySelector<HTMLAnchorElement>('a[href="/organizer/events/new/rucno"]')).not.toBeNull()
    expect(button("Izvuci podatke").disabled).toBe(true)
  })

  it("for an admin keeps a forwarded e-mail's subject and sender with the source; an organizer is never asked", async () => {
    api.mockResolvedValue(res(201, intake({ id: 77, channel: "admin", state: "processing" })))
    const started = vi.fn()
    await act(async () => root.render(<IntakeEntry channel="admin" manualHref="/admin/events/new" withEmailDetails onStarted={started} />))
    await act(async () => button("+ Zalijepi tekst").click())
    const textarea = container.querySelector<HTMLTextAreaElement>("#intake-text")!
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, "Ljetni program"); textarea.dispatchEvent(new Event("input", { bubbles: true })) })
    await act(async () => type(container.querySelector<HTMLInputElement>("#intake-email-subject")!, "Program TZ Rovinj"))
    await act(async () => type(container.querySelector<HTMLInputElement>("#intake-email-from")!, "info@tz.example"))
    await act(async () => button("Izvuci podatke").click())
    const [url, init] = api.mock.calls.find(([, i]) => i?.method === "POST")!
    expect(url).toBe("/api/admin/ai-intake")
    const form = init.body as FormData
    expect([form.get("text"), form.get("emailSubject"), form.get("emailFrom")]).toEqual(["Ljetni program", "Program TZ Rovinj", "info@tz.example"])
    expect(started).toHaveBeenCalledWith(77)

    await act(async () => root.render(<IntakeEntry channel="organizer" manualHref="/organizer/events/new/rucno" onStarted={() => {}} />))
    expect(container.querySelector("#intake-email-subject")).toBeNull()
  })

  it("shows the server's Croatian message with its reference number and keeps what was typed (2026-12-15 incident)", async () => {
    api.mockResolvedValue(res(500, { statusCode: 500, message: "Dogodila se neočekivana greška. Pokušajte ponovno. Ako se ponovi, javite referentni broj: mHYPE9b0SnehYE7Y7fhULg." }))
    await act(async () => root.render(<IntakeEntry channel="admin" manualHref="/admin/events/new" withEmailDetails onStarted={() => {}} />))
    await act(async () => button("+ Zalijepi tekst").click())
    const textarea = container.querySelector<HTMLTextAreaElement>("#intake-text")!
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, "Queen & ABBA Pod Svijećama"); textarea.dispatchEvent(new Event("input", { bubbles: true })) })
    await act(async () => button("Izvuci podatke").click())
    const alert = container.querySelector('[role="alert"]')!.textContent
    expect(alert).toContain("mHYPE9b0SnehYE7Y7fhULg")
    expect(alert).not.toContain("statusCode")
    expect(container.querySelector<HTMLTextAreaElement>("#intake-text")!.value).toBe("Queen & ABBA Pod Svijećama")
  })
})
