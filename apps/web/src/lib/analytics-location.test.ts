import { describe, expect, it } from "vitest"
import { analyticsPageLocation, analyticsReferrer } from "./analytics-location"

describe("the page address Google Analytics may receive", () => {
  it("drops the search text and keeps listing filters", () => {
    expect(analyticsPageLocation("https://manifestacije.hr/eventi?q=Ivana%20Horvat%20091&grad=osijek&kategorija=glazba#x"))
      .toBe("https://manifestacije.hr/eventi?grad=osijek&kategorija=glazba")
  })

  it.each(["q", "search", "city", "token", "preview", "returnTo", "email", "anything_new"])("drops %s", (param) => {
    expect(analyticsPageLocation(`https://manifestacije.hr/mapa?${param}=secret`)).toBe("https://manifestacije.hr/mapa")
  })

  it("keeps campaign tags, which attribution needs", () => {
    expect(analyticsPageLocation("https://manifestacije.hr/?utm_source=fb&utm_medium=paid&utm_campaign=advent"))
      .toBe("https://manifestacije.hr/?utm_source=fb&utm_medium=paid&utm_campaign=advent")
  })

  it("drops an allowlisted parameter whose value is too long to be a choice from a list", () => {
    expect(analyticsPageLocation(`https://manifestacije.hr/eventi?grad=${"x".repeat(80)}`)).toBe("https://manifestacije.hr/eventi")
  })

  it("keeps only origin and path of another site's address, and cleans our own", () => {
    const origin = "https://manifestacije.hr"
    expect(analyticsReferrer("https://www.google.com/search?q=ivana+horvat", origin)).toBe("https://www.google.com/search")
    expect(analyticsReferrer("https://manifestacije.hr/eventi?q=ivana&grad=osijek", origin)).toBe("https://manifestacije.hr/eventi?grad=osijek")
    expect(analyticsReferrer("", origin)).toBe("")
  })
})
