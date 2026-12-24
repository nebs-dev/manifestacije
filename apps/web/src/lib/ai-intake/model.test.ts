import { describe, expect, it } from "vitest"
import { placeMessage, applySharedFields, editBody, editProblems, failedIndexes, initialEdit, initialSelection, type CandidateEdit, type IntakeCandidate } from "./model"
import { formHints } from "./hints"

const origins = { extracted: ["title", "startsAt"], uncertain: [], missing: ["price"], yearAssumed: false, confirmDate: false } as IntakeCandidate["origins"]

function candidate(over: Partial<IntakeCandidate> = {}): IntakeCandidate {
  return {
    index: 0, status: "pending", title: "Koncert", description: "", startsAt: "2027-03-14T19:00:00.000Z", endsAt: "", isAllDay: false,
    occurrences: [], city: "Osijek", venueName: "HNK", address: "", category: "glazba", isFree: null, priceText: "", ticketUrl: "",
    imageUrl: "", sourceUrl: "", warnings: [], origins, duplicates: [], hiddenDuplicate: false, ...over,
  }
}
const view = { images: ["https://res.cloudinary.com/x/poster.jpg"], sourceUrl: "https://example.hr/program" }
const categories = [{ id: 7, name: "Glazba", slug: "glazba" }]

describe("initialEdit", () => {
  it("keeps an unknown price unknown, never free or paid", () => {
    expect(initialEdit(candidate({ isFree: null }), view, categories).isFree).toBeNull()
  })
  it("takes the organizer's own poster and link only when the model found none", () => {
    const edit = initialEdit(candidate(), view, categories)
    expect(edit.imageUrl).toBe(view.images[0])
    expect(edit.sourceUrl).toBe(view.sourceUrl)
    expect(initialEdit(candidate({ imageUrl: "https://e.hr/a.jpg" }), view, categories).imageUrl).toBe("https://e.hr/a.jpg")
  })
  it("starts the date unconfirmed when the extraction was not sure of it", () => {
    expect(initialEdit(candidate(), view, categories).dateConfirmed).toBe(true)
    expect(initialEdit(candidate({ origins: { ...origins, confirmDate: true } }), view, categories).dateConfirmed).toBe(false)
  })
  it("maps the category slug to the taxonomy id, and an unknown slug to none", () => {
    expect(initialEdit(candidate(), view, categories).categoryId).toBe(7)
    expect(initialEdit(candidate({ category: "ostalo" }), view, categories).categoryId).toBeNull()
  })
  it("shows the start in Zagreb time (a winter evening stays 20:00)", () => {
    const row = initialEdit(candidate(), view, categories).scheduleRows[0]
    expect([row.date, row.startTime]).toEqual(["2027-03-14", "20:00"])
  })
})

describe("applySharedFields", () => {
  const a = initialEdit(candidate({ index: 0, venueName: "", lat: 45.5, lng: 18.7 }), view, categories)
  const b = initialEdit(candidate({ index: 1, city: "Vukovar", venueName: "Dom" }), view, categories)
  it("changes the selected candidates only, and drops coordinates of a place it changed", () => {
    const { edits, conflicts } = applySharedFields({ 0: a, 1: b }, new Set([0]), { venueName: "Tvrđa", isFree: true })
    expect(edits[0].venueName).toBe("Tvrđa")
    expect(edits[0].isFree).toBe(true)
    expect(edits[0].lat).toBeUndefined()
    expect(edits[1]).toBe(b)
    expect(conflicts).toEqual([])
  })
  it("never clears a value with an empty shared field", () => {
    const { edits } = applySharedFields({ 0: a, 1: b }, new Set([0, 1]), { cityName: "", venueName: undefined, priceText: "5 EUR" })
    expect(edits[1].cityName).toBe("Vukovar")
    expect(edits[1].venueName).toBe("Dom")
    expect(edits[1].priceText).toBe("5 EUR")
  })
  it("keeps a candidate's own different value and reports it, until the person asks to replace it", () => {
    const kept = applySharedFields({ 0: a, 1: b }, new Set([0, 1]), { venueName: "Tvrđa", cityName: "vukovar" })
    expect(kept.edits[1].venueName).toBe("Dom")
    expect(kept.edits[0].venueName).toBe("Tvrđa")
    expect(kept.conflicts).toEqual([{ index: 0, fields: ["cityName"] }, { index: 1, fields: ["venueName"] }])
    const replaced = applySharedFields(kept.edits, new Set([1]), { venueName: "Tvrđa" }, true)
    expect(replaced.edits[1].venueName).toBe("Tvrđa")
    expect(replaced.conflicts).toEqual([])
  })
  it("treats price not stated (null) as a value: it fills an unknown price and conflicts with a known one", () => {
    const paid: CandidateEdit = { ...a, isFree: false }
    expect(applySharedFields({ 0: paid }, new Set([0]), { isFree: null }).conflicts).toEqual([{ index: 0, fields: ["isFree"] }])
    expect(applySharedFields({ 0: paid }, new Set([0]), { isFree: null }, true).edits[0].isFree).toBeNull()
  })
})

describe("initialSelection", () => {
  it("leaves probable duplicates and decided candidates out until the person opts in", () => {
    const list = [
      candidate({ index: 0 }),
      candidate({ index: 1, duplicates: [{ id: 9, title: "Koncert", startsAt: "", cityName: null, venueName: null, href: "/eventi/x", score: 0.9 }] }),
      candidate({ index: 2, hiddenDuplicate: true }),
      candidate({ index: 3, status: "created" }),
    ]
    expect([...initialSelection(list)]).toEqual([0])
  })
})

describe("editProblems and editBody", () => {
  it("asks for a title and a date confirmation before sending", () => {
    const edit = { ...initialEdit(candidate({ origins: { ...origins, confirmDate: true } }), view, categories), title: " " }
    expect(editProblems(edit)).toEqual(["Nedostaje naziv.", "Potvrdite datum i vrijeme."])
  })
  it("sends the same body shape as the manual form, with the price state untouched", () => {
    const body = editBody(initialEdit(candidate(), view, categories))
    expect(body).toMatchObject({ title: "Koncert", startsAt: "2027-03-14T19:00:00.000Z", isFree: null, cityName: "Osijek", venueName: "HNK", categoryIds: [7], sourceUrl: view.sourceUrl })
    expect(body.occurrences).toBeUndefined()
  })
})

describe("failedIndexes", () => {
  it("retries only what failed", () => {
    expect(failedIndexes({ results: [{ candidateIndex: 0, status: "created" }, { candidateIndex: 2, status: "failed", error: "x" }, { candidateIndex: 3, status: "already" }], summary: { requested: 3, created: 1, already: 1, failed: 1 } })).toEqual([2])
    expect(failedIndexes(null)).toEqual([])
  })
})

describe("formHints", () => {
  it("marks a form section uncertain before extracted, and missing when nothing in it was found", () => {
    const hints = formHints({ extracted: ["title", "startsAt", "city"], uncertain: ["address"], missing: ["price", "ticketUrl"], yearAssumed: false, confirmDate: false })
    expect(hints).toMatchObject({ title: "extracted", schedule: "extracted", location: "uncertain", price: "missing", ticketUrl: "missing" })
  })
})

describe("placeMessage", () => {
  const read = candidate({ index: 0, city: "Osijek", venueName: "Dvorana", locationNote: "Više mjesta odgovara ovom nazivu." })
  const edit = initialEdit(read, view, categories)
  it("gives the reason while the place is as it was read, and nothing without a place", () => {
    expect(placeMessage(read, edit)).toBe("Više mjesta odgovara ovom nazivu.")
    expect(placeMessage(read, { ...edit, address: "Županijska 9" })).toBe("Mjesto na karti odredit ćemo nakon spremanja.")
    expect(placeMessage(read, { ...edit, lat: 45.5, lng: 18.6 })).toBe("Mjesto je pronađeno na karti.")
    expect(placeMessage(read, { ...edit, venueName: "" })).toBeNull()
  })
})
