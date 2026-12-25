// @vitest-environment jsdom
import React, { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { ContentQualityView } from "./content-quality-view"
import { filterDuplicates, filterEvents, zagrebWhen, DEFAULT_FILTER, type ContentQualityReport, type QualityEventRow } from "@/lib/admin/content-quality"

const api = vi.hoisted(() => vi.fn())
vi.mock("@/lib/admin/api", () => ({ authedFetch: api }))
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

const summary = (id: number, title: string, over: Partial<QualityEventRow> = {}): QualityEventRow => ({
  id, title, slug: `e-${id}`, status: "PUBLISHED", startsAt: "2026-12-30T18:30:00.000Z", endsAt: null, isAllDay: false,
  city: "Đakovo", venue: "Gradski park", address: null, organizer: null, isFree: null, priceText: null, ticketUrl: null,
  sourceUrl: null, sourceType: "MANUAL", hasImage: true, createdAt: "2026-12-10T10:00:00.000Z", publishedAt: null,
  href: `/admin/events/${id}`, issues: [], ...over,
})

const report: ContentQualityReport = {
  generatedAt: "2026-12-22T12:00:00.000Z", since: "2026-12-21T12:00:00.000Z", total: 3, truncated: false,
  counts: { duplicate: 1, date_month_mismatch: 1, missing_price: 2 },
  events: [
    summary(1743, "Đakovački bušari", { issues: [{ code: "date_month_mismatch", severity: "important", group: "date", message: "Upisan je 30.12.2026., a tekst navodi 30.01.2027.. Provjerite mjesec." }] }),
    summary(1500, "Koncert u parku", { issues: [{ code: "missing_price", severity: "suggested", group: "info", message: "Cijena nije upisana, a opis je spominje.", evidence: "in_text" }] }),
    summary(1501, "Radionica", { city: "Osijek", issues: [{ code: "missing_price", severity: "suggested", group: "info", message: "Nije navedeno." }] }),
  ],
  duplicates: [{ score: 1, reasons: ["Naslov se podudara bez općenitih riječi (npr. „koncert”)", "Podudaranje mjesta"], a: summary(1791, "Koncert – Kune"), b: summary(1338, "Kune") }],
}

describe("content quality filters", () => {
  it("narrows to one kind of finding, keeps only the matching findings, and puts serious ones first", () => {
    expect(filterEvents(report.events, DEFAULT_FILTER).map((event) => event.id)).toEqual([1743, 1500, 1501])
    expect(filterEvents(report.events, { ...DEFAULT_FILTER, view: "code:missing_price" }).map((event) => event.id)).toEqual([1500, 1501])
    expect(filterEvents(report.events, { ...DEFAULT_FILTER, importantOnly: true }).map((event) => event.id)).toEqual([1743])
    const offered = [{ ...report.events[0], issues: [], suggestions: [{ id: 1 }] }] as unknown as typeof report.events
    expect(filterEvents(offered, DEFAULT_FILTER)).toHaveLength(1)
    expect(filterEvents(offered, { ...DEFAULT_FILTER, importantOnly: true })).toEqual([])
    expect(filterEvents(report.events, { ...DEFAULT_FILTER, enteredElsewhere: true }).map((event) => event.id)).toEqual([1500])
    expect(filterEvents(report.events, { ...DEFAULT_FILTER, query: "osijek" }).map((event) => event.id)).toEqual([1501])
    expect(filterEvents(report.events, { ...DEFAULT_FILTER, query: "1743" }).map((event) => event.id)).toEqual([1743])
  })

  it("shows duplicates under 'all' and 'duplicates', and finds them by either event, diacritics folded", () => {
    expect(filterDuplicates(report.duplicates, { ...DEFAULT_FILTER, view: "date" })).toEqual([])
    expect(filterDuplicates(report.duplicates, { ...DEFAULT_FILTER, view: "duplicates", query: "dakovo" })).toHaveLength(1)
    expect(filterEvents(report.events, { ...DEFAULT_FILTER, view: "duplicates" })).toEqual([])
  })

  it("writes dates in Zagreb time whatever the machine's zone", () => {
    expect(zagrebWhen("2026-12-30T18:30:00.000Z")).toBe("30. 12. 2026. 19:30")
    expect(zagrebWhen("2026-08-15T22:00:00.000Z", true)).toBe("16. 08. 2026.")
  })
})

let container: HTMLDivElement, root: Root
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  container = document.createElement("div"); document.body.append(container); root = createRoot(container)
  api.mockReset()
})
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals() })

const button = (name: RegExp) => [...container.querySelectorAll("button")].find((b) => name.test(b.textContent ?? ""))!

describe("content quality view", () => {
  it("compares a probable duplicate side by side, links both to the editor, and says why it was flagged", async () => {
    await act(async () => root.render(<ContentQualityView report={report} />))
    const pair = container.querySelector('article[aria-label^="Mogući duplikat"]')!
    expect(pair.textContent).toContain("Naslov se podudara bez općenitih riječi")
    expect([...pair.querySelectorAll("a")].map((a) => a.getAttribute("href"))).toEqual(["/admin/events/1791", "/admin/events/1338"])
    expect([...container.querySelectorAll('li[aria-labelledby] a')].map((a) => a.getAttribute("href"))).toEqual(["/admin/events/1743", "/admin/events/1500", "/admin/events/1501"])
  })

  it("records 'not duplicates' for exactly that pair and hides it, without touching either event", async () => {
    api.mockResolvedValue({ ok: true, status: 200, json: async () => ({}) })
    await act(async () => root.render(<ContentQualityView report={report} />))
    await act(async () => button(/^Nisu duplikati$/).click())
    expect(api).toHaveBeenCalledTimes(1)
    expect(api.mock.calls[0][0]).toBe("/api/admin/content-quality/duplicates/dismiss")
    expect(JSON.parse(api.mock.calls[0][1].body)).toEqual({ eventAId: 1791, eventBId: 1338 })
    expect(container.querySelector('article[aria-label^="Mogući duplikat"]')).toBeNull()
  })

  it("archives the chosen surplus event of a pair only after confirmation, keeping the other", async () => {
    api.mockResolvedValue({ ok: true, status: 200, json: async () => ({}) })
    const confirm = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true)
    vi.stubGlobal("confirm", confirm)
    await act(async () => root.render(<ContentQualityView report={report} />))
    await act(async () => button(/Arhiviraj #1791 kao višak/).click())
    expect(api).not.toHaveBeenCalled()
    await act(async () => button(/Arhiviraj #1791 kao višak/).click())
    expect(api.mock.calls[0][0]).toBe("/api/admin/content-quality/duplicates/archive")
    expect(JSON.parse(api.mock.calls[0][1].body)).toEqual({ keepId: 1338, archiveId: 1791 })
    expect(container.querySelector('article[aria-label^="Mogući duplikat"]')).toBeNull()
  })

  it("archiving an event hides every comparison that contains it; a dismissal hides only its own pair", async () => {
    api.mockResolvedValue({ ok: true, status: 200, json: async () => ({}) })
    vi.stubGlobal("confirm", vi.fn().mockReturnValue(true))
    const chain = { ...report, duplicates: [
      { score: 1, reasons: ["Podudaranje mjesta"], a: summary(1791, "Koncert – Kune"), b: summary(1338, "Kune") },
      { score: 0.9, reasons: ["Podudaranje mjesta"], a: summary(1338, "Kune"), b: summary(1200, "Kune uživo") },
      { score: 0.8, reasons: ["Podudaranje mjesta"], a: summary(1791, "Koncert – Kune"), b: summary(1100, "Kune u parku") },
    ] }
    const cards = () => [...container.querySelectorAll('article[aria-label^="Mogući duplikat"]')].map((card) => card.getAttribute("aria-label"))
    await act(async () => root.render(<ContentQualityView report={chain} />))
    // Keep #1791, archive #1338: the (#1338, #1200) card would offer to keep an archived event.
    await act(async () => button(/Arhiviraj #1338 kao višak/).click())
    expect(cards()).toEqual(["Mogući duplikat: #1791 i #1100"])
    await act(async () => button(/^Nisu duplikati$/).click())
    expect(cards()).toEqual([])
  })

  it("an archived event also leaves the notes list and every count, as a fresh report would", async () => {
    api.mockResolvedValue({ ok: true, status: 200, json: async () => ({}) })
    vi.stubGlobal("confirm", vi.fn().mockReturnValue(true))
    const noted = { ...report, counts: { ...report.counts, missing_price: 3 }, events: [...report.events, summary(1791, "Koncert – Kune", { issues: [{ code: "missing_price", severity: "suggested", group: "info", message: "Nije navedeno." }] })] }
    const notes = () => [...container.querySelectorAll('li[aria-labelledby] a')].map((a) => a.getAttribute("href"))
    const chip = (name: RegExp) => [...container.querySelectorAll("button")].find((b) => name.test(b.textContent ?? ""))?.textContent
    await act(async () => root.render(<ContentQualityView report={noted} />))
    expect(notes()).toContain("/admin/events/1791")
    expect(chip(/^Nema cijene/)).toMatch(/\D3\D*$/)
    await act(async () => button(/Arhiviraj #1791 kao višak/).click())
    expect(notes()).toEqual(["/admin/events/1743", "/admin/events/1500", "/admin/events/1501"])
    expect(container.textContent).toContain("3 čeka vašu odluku")
    expect(chip(/^Nema cijene/)).toMatch(/\D2\D*$/)
  })

  const withDecisions: ContentQualityReport = { ...report, duplicates: [], events: [
    summary(1837, "Izložba božićnica", { slug: "novi-dogadaj-3", issues: [
      { code: "placeholder_slug", severity: "important", group: "identity", message: "Adresa ne odgovara.", state: "review", fingerprint: "f1", fix: "slug" },
      { code: "missing_image", severity: "suggested", group: "info", message: "Nema slike.", state: "unavailable", fingerprint: "f2" },
    ], suggestions: [{ id: 7, code: "field", field: "priceText", proposal: { value: "5 €" }, evidence: "Ulaznica 5 €", source: "https://tz.hr" }] }),
    summary(1900, "Koncert", { issues: [{ code: "missing_image", severity: "suggested", group: "info", message: "Nema slike.", state: "unavailable", fingerprint: "f3" }] }),
  ], corrected: [{ id: 1, eventId: 1500, title: "Koncert u parku", code: "field", field: "isFree", value: { value: true }, previous: { value: null }, evidence: "Ulaz je slobodan.", at: "2026-12-22T10:00:00Z" }] }

  it("shows what waits for a decision; what nobody can answer is one click away", async () => {
    await act(async () => root.render(<ContentQualityView report={withDecisions} />))
    const rows = () => [...container.querySelectorAll('li[aria-labelledby]')].map((row) => row.textContent)
    expect(rows()).toHaveLength(1)
    expect(rows()[0]).not.toContain("Nema slike")
    expect(container.textContent).toContain("Koncert u parku — vrsta ulaza: ulaz slobodan („Ulaz je slobodan.”)")
    await act(async () => button(/Samo što traži odluku/).click())
    expect(rows()).toHaveLength(2)
    expect(rows()[1]).toContain("Podatak nije dostupan")
  })

  it("accepts a suggestion, repairs an address after a confirmation, and drops what is settled", async () => {
    api.mockResolvedValue({ ok: true, status: 200, json: async () => ({}) })
    const confirm = vi.fn().mockReturnValueOnce(false).mockReturnValue(true)
    vi.stubGlobal("confirm", confirm)
    await act(async () => root.render(<ContentQualityView report={withDecisions} />))
    await act(async () => button(/^Upiši$/).click())
    expect(api).toHaveBeenLastCalledWith("/api/admin/content-quality/suggestions/7/accept", { method: "POST" })
    await act(async () => button(/Napravi adresu od naslova/).click())
    expect(api).toHaveBeenCalledTimes(1)
    await act(async () => button(/Napravi adresu od naslova/).click())
    expect(JSON.parse(api.mock.calls[1][1].body)).toEqual({ eventId: 1837, code: "placeholder_slug" })
    expect(container.querySelectorAll('li[aria-labelledby]')).toHaveLength(0)
  })

  it("remembers that a finding is fine as it is", async () => {
    api.mockResolvedValue({ ok: true, status: 200, json: async () => ({}) })
    await act(async () => root.render(<ContentQualityView report={withDecisions} />))
    await act(async () => button(/^U redu je ovako$/).click())
    expect(JSON.parse(api.mock.calls[0][1].body)).toEqual({ eventId: 1837, code: "placeholder_slug", fingerprint: "f1" })
  })

  it("filters to findings whose information is already in the description", async () => {
    await act(async () => root.render(<ContentQualityView report={report} />))
    await act(async () => button(/Podatak postoji, nije upisan/).click())
    expect([...container.querySelectorAll('li[aria-labelledby]')].map((row) => row.textContent)).toEqual([expect.stringContaining("Koncert u parku")])
    expect(container.querySelector('article[aria-label^="Mogući duplikat"]')).toBeNull()
  })
})
