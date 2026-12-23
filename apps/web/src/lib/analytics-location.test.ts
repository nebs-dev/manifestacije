import { describe, expect, it } from "vitest"
import { analyticsPageLocation, analyticsReferrer } from "./analytics-location"

describe("the page address Google Analytics may receive", () => {
  it("drops the search text and keeps listing filters", () => {
    expect(analyticsPageLocation("https://manifestacije.hr/eventi?q=Ivana%20Horvat%20091&regija=slavonija&kategorija=glazba#x"))
      .toBe("https://manifestacije.hr/eventi?regija=slavonija&kategorija=glazba")
  })

  it("drops grad: the home page's place box is free text, slugified, not a choice from a list", () => {
    expect(analyticsPageLocation("https://manifestacije.hr/eventi?grad=ivana-horvat-091&kategorija=glazba"))
      .toBe("https://manifestacije.hr/eventi?kategorija=glazba")
  })

  it.each(["q", "search", "grad", "city", "token", "preview", "returnTo", "email", "anything_new"])("drops %s", (param) => {
    expect(analyticsPageLocation(`https://manifestacije.hr/mapa?${param}=secret`)).toBe("https://manifestacije.hr/mapa")
  })

  it("keeps campaign tags, which attribution needs", () => {
    expect(analyticsPageLocation("https://manifestacije.hr/?utm_source=fb&utm_medium=paid&utm_campaign=advent"))
      .toBe("https://manifestacije.hr/?utm_source=fb&utm_medium=paid&utm_campaign=advent")
  })

  it.each([
    ["kategorija", "ana%40example.com"],
    ["regija", "Ivana Horvat"],
    ["kada", "sutra-kod-ane"],
    ["besplatno", "091234567"],
    ["pogled", "godina"],
    ["datum", "ivana-horvat"],
    ["page", "abc"],
  ])("drops %s=%s: not a value its filter offers", (key, value) => {
    expect(analyticsPageLocation(`https://manifestacije.hr/eventi?${key}=${value}`)).toBe("https://manifestacije.hr/eventi")
  })

  it("keeps the values the listing filters offer", () => {
    const query = "kategorija=djeca-i-obitelj&regija=slavonija&kada=ovaj-vikend&besplatno=1&djeca=1&vani=1&pogled=mjesec&datum=2026-12-24&page=3"
    expect(analyticsPageLocation(`https://manifestacije.hr/kalendar?${query}`)).toBe(`https://manifestacije.hr/kalendar?${query}`)
  })

  it("drops a filter value too long to be a choice from a list", () => {
    expect(analyticsPageLocation(`https://manifestacije.hr/eventi?kategorija=${"x".repeat(80)}`)).toBe("https://manifestacije.hr/eventi")
  })

  it("keeps a campaign value attribution keeps (up to 100 characters) and a long Ads click id", () => {
    const campaign = "c".repeat(90)
    const gclid = "g".repeat(180)
    expect(analyticsPageLocation(`https://manifestacije.hr/?utm_campaign=${campaign}&gclid=${gclid}`))
      .toBe(`https://manifestacije.hr/?utm_campaign=${campaign}&gclid=${gclid}`)
    expect(analyticsPageLocation(`https://manifestacije.hr/?utm_campaign=${"c".repeat(101)}`)).toBe("https://manifestacije.hr/")
  })

  it("keeps only origin and path of another site's address, and cleans our own", () => {
    const origin = "https://manifestacije.hr"
    expect(analyticsReferrer("https://www.google.com/search?q=ivana+horvat", origin)).toBe("https://www.google.com/search")
    expect(analyticsReferrer("https://manifestacije.hr/eventi?q=ivana&kategorija=glazba", origin)).toBe("https://manifestacije.hr/eventi?kategorija=glazba")
    expect(analyticsReferrer("", origin)).toBe("")
  })
})
