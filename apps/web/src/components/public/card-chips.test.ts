import { describe, expect, it } from "vitest"
import { visibleCardCategories } from "./card-chips"

const c = (n: number) => Array.from({ length: n }, (_, i) => ({ slug: `c${i}`, name: `Cat ${i}` }))

describe("visibleCardCategories", () => {
  it("shows everything up to the limit", () => {
    expect(visibleCardCategories(c(2))).toEqual({ shown: c(2), hidden: 0, hiddenLabel: "" })
  })
  it("collapses the rest into a +n counter with an accessible label", () => {
    const r = visibleCardCategories(c(4))
    expect(r.shown).toEqual(c(2))
    expect(r.hidden).toBe(2)
    expect(r.hiddenLabel).toBe("još 2 kategorije")
  })
  it("uses Croatian plural forms", () => {
    expect(visibleCardCategories(c(3)).hiddenLabel).toBe("još 1 kategorija")
    expect(visibleCardCategories(c(7)).hiddenLabel).toBe("još 5 kategorija")
  })
  it("handles empty input", () => {
    expect(visibleCardCategories([])).toEqual({ shown: [], hidden: 0, hiddenLabel: "" })
  })
})
