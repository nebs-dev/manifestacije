import { describe, expect, it } from "vitest"
import { dayButtonLabel } from "@/components/public/calendar-explorer"

describe("dayButtonLabel", () => {
  it("starts with the visible text so voice control and 2.5.3 hold", () => {
    // The button shows "PON" above "14".
    const label = dayButtonLabel(new Date(2026, 11, 14), 0)
    expect(label.startsWith("Pon 14")).toBe(true)
    expect(label).toBe("Pon 14, ponedjeljak 14. prosinca")
  })

  it("mentions the number of entries with correct singular and plural", () => {
    expect(dayButtonLabel(new Date(2026, 11, 15), 1)).toBe("Uto 15, utorak 15. prosinca, 1 termin")
    expect(dayButtonLabel(new Date(2026, 11, 15), 3)).toBe("Uto 15, utorak 15. prosinca, 3 termina")
  })
})
