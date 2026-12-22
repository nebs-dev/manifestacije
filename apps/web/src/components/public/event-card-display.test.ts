import { describe, expect, it } from "vitest"
import { eventCardDateDisplay } from "./event-card-display"

describe("eventCardDateDisplay", () => {
  it("uses the section display date for multi-day weekend cards", () => {
    expect(eventCardDateDisplay("2026-07-23", "2026-07-24")).toEqual({
      date: "2026-07-24",
      weekday: "Petak",
    })
  })

  it("falls back to the event start date outside contextual sections", () => {
    expect(eventCardDateDisplay("2026-07-23")).toEqual({
      date: "2026-07-23",
      weekday: "Četvrtak",
    })
  })
})

import { dateBadgeLabels } from "./event-card-display"

describe("dateBadgeLabels", () => {
  it("gives a readable month with a dot and a full accessible date", () => {
    expect(dateBadgeLabels("2026-12-20")).toEqual({ day: 20, month: "pro.", full: "20. prosinca 2026." })
    expect(dateBadgeLabels("2026-01-05")).toMatchObject({ month: "sij.", full: "5. siječnja 2026." })
  })
  it("covers every month with a distinct abbreviation", () => {
    const months = Array.from({ length: 12 }, (_, i) => dateBadgeLabels(`2026-${String(i + 1).padStart(2, "0")}-10`).month)
    expect(new Set(months).size).toBe(12)
    months.forEach((m) => expect(m).toMatch(/^[a-zž]{3,4}\.$/))
  })
})
