import { describe, expect, it } from "vitest"
import { plainExcerpt } from "./excerpt"

describe("plainExcerpt", () => {
  it("returns an empty string for empty input", () => {
    expect(plainExcerpt("")).toBe("")
    expect(plainExcerpt(null)).toBe("")
    expect(plainExcerpt(undefined)).toBe("")
    expect(plainExcerpt("  \n \n ")).toBe("")
  })

  it("strips balanced emphasis and keeps link text", () => {
    expect(plainExcerpt("**Veliki** koncert *večeras* na [Tvrđi](https://example.com).")).toBe("Veliki koncert večeras na Tvrđi.")
  })

  it("removes stray unbalanced ** markers but keeps the leading decorative emoji", () => {
    expect(plainExcerpt("** 🌟 POZIVNICA NA ŠKOLSKU BOŽIĆNU PRIREDBU 🌟 **\nDragi roditelji")).toBe("🌟 POZIVNICA NA ŠKOLSKU BOŽIĆNU PRIREDBU 🌟 Dragi roditelji")
    expect(plainExcerpt("** 🌟 POZIVNICA bez zatvaranja")).toBe("🌟 POZIVNICA bez zatvaranja")
  })

  it("keeps meaningful emojis inside the text", () => {
    expect(plainExcerpt("Dođite 🎄 na adventsku svečanost 🎶")).toBe("Dođite 🎄 na adventsku svečanost 🎶")
  })

  it("strips headings, quotes, code ticks, strikethrough and underscores emphasis", () => {
    expect(plainExcerpt("## Program\n> citat\n`kod` ~~staro~~ __važno__ _kosa_")).toBe("Program citat kod staro važno kosa")
  })

  it("turns images into alt text and unsafe links into their text", () => {
    expect(plainExcerpt("![Plakat](https://x.test/a.png) i [klik](javascript:alert(1))")).toBe("Plakat i klik")
  })

  it("flattens lists into bullet-separated text and collapses whitespace", () => {
    expect(plainExcerpt("Program:\n- Otvorenje\n- Koncert\n\n1. Završnica")).toBe("Program: • Otvorenje • Koncert • Završnica")
  })

  it("does not mangle snake_case or mid-word underscores and asterisks in prices", () => {
    expect(plainExcerpt("kod_ulaz 5*2 eura")).toBe("kod_ulaz 5*2 eura")
  })

  it("truncates by code points with an ellipsis and never splits an emoji", () => {
    const out = plainExcerpt("🎶".repeat(30), 10)
    expect(Array.from(out)).toHaveLength(10)
    expect(out.endsWith("…")).toBe(true)
    expect(out).not.toMatch(/\uFFFD|[\uD800-\uDBFF](?![\uDC00-\uDFFF])/)
  })

  it("summarises a very long description from its start only", () => {
    const long = "Uvod u program. " + "*a ".repeat(20000) + "KRAJ"
    const out = plainExcerpt(long)
    expect(out.startsWith("Uvod u program.")).toBe(true)
    expect(out).not.toContain("KRAJ")
    expect(Array.from(out).length).toBeLessThanOrEqual(220)
  })
})
