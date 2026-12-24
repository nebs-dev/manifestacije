import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { configureGoogleTag, resetGoogleTagForTests, sendGooglePageView } from "./google-tag"

type Host = { dataLayer: IArguments[] }
const commands = (host: Host) => host.dataLayer.map((args) => Array.from(args))

describe("the Google tag's configuration and page views", () => {
  let host: Host
  beforeEach(() => {
    host = { dataLayer: [] }
    vi.stubGlobal("window", host)
    resetGoogleTagForTests()
  })
  afterEach(() => vi.unstubAllGlobals())

  it("turns the automatic page view off and sets a cleaned address before the configuration", () => {
    configureGoogleTag("G-TEST", "https://manifestacije.hr/eventi?q=Ivana", "https://www.google.com/search?q=x", "https://manifestacije.hr")
    const sent = commands(host)
    const set = sent.findIndex((command) => command[0] === "set")
    const config = sent.findIndex((command) => command[0] === "config")
    expect(sent[set]).toEqual(["set", { page_location: "https://manifestacije.hr/eventi", page_referrer: "https://www.google.com/search" }])
    // An address in config would outrank every later `set`, so the tag's own
    // events after a client navigation would still report the entry page.
    expect(sent[config]).toEqual(["config", "G-TEST", { send_page_view: false }])
    expect(set).toBeLessThan(config)
  })

  it("sends one page view per cleaned address, with the previous page as referrer, never the search text", () => {
    const origin = "https://manifestacije.hr"
    expect(sendGooglePageView(`${origin}/eventi?q=jazz`, origin, "")).toBe(true)
    // Typing another search on the same listing is the same page to analytics.
    expect(sendGooglePageView(`${origin}/eventi?q=jazz%20u%20parku`, origin, "")).toBe(false)
    expect(sendGooglePageView(`${origin}/eventi/koncert`, origin, "")).toBe(true)
    const views = commands(host).filter((command) => command[0] === "event" && command[1] === "page_view")
    expect(views).toEqual([
      ["event", "page_view", { page_location: `${origin}/eventi`, page_referrer: "" }],
      ["event", "page_view", { page_location: `${origin}/eventi/koncert`, page_referrer: `${origin}/eventi` }],
    ])
    expect(JSON.stringify(commands(host))).not.toMatch(/jazz/)
  })
})
