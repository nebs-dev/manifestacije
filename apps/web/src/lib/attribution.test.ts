import { afterEach, describe, expect, it } from "vitest"
import {
  attributionFromUrl,
  gaCampaignFields,
  landingAttribution,
  pendingAttribution,
  queueGoogleCampaign,
  rememberLandingAttribution,
  resetLandingAttributionForTests,
  withLandingAttribution,
} from "./attribution"

const AD = "https://manifestacije.hr/eventi/advent?utm_source=facebook&utm_medium=paid_social&utm_campaign=bozic-2026&utm_content=video-a&fbclid=IwAR123"

describe("campaign attribution held in memory until consent", () => {
  afterEach(() => resetLandingAttributionForTests())

  it("keeps only the five utm_ keys, never click ids or other parameters", () => {
    expect(attributionFromUrl(`${AD}&q=moje+ime`)).toEqual({
      utm_source: "facebook",
      utm_medium: "paid_social",
      utm_campaign: "bozic-2026",
      utm_content: "video-a",
    })
  })

  it("returns null when the URL carries no campaign, and ignores empty or oversized values", () => {
    expect(attributionFromUrl("https://manifestacije.hr/eventi?q=jazz")).toBeNull()
    expect(attributionFromUrl("https://manifestacije.hr/?utm_source=")).toBeNull()
    expect(attributionFromUrl(`https://manifestacije.hr/?utm_source=${"x".repeat(200)}`)).toBeNull()
    expect(attributionFromUrl("not a url")).toBeNull()
  })

  it("remembers the landing page's campaign once; later pages do not replace it", () => {
    rememberLandingAttribution(AD)
    rememberLandingAttribution("https://manifestacije.hr/eventi/drugi?utm_source=newsletter")
    expect(landingAttribution()?.utm_source).toBe("facebook")
  })

  it("remembers a landing page without a campaign as none, so an internal link cannot invent one", () => {
    rememberLandingAttribution("https://manifestacije.hr/")
    rememberLandingAttribution(AD)
    expect(landingAttribution()).toBeNull()
  })

  it("is pending only when the visitor consents on a later page that lost the campaign", () => {
    rememberLandingAttribution(AD)
    expect(pendingAttribution("https://manifestacije.hr/eventi/drugi")).toEqual(landingAttribution())
    expect(pendingAttribution(AD)).toBeNull()
  })

  it("maps to the Google tag's campaign fields", () => {
    expect(gaCampaignFields({ utm_source: "facebook", utm_medium: "paid_social", utm_campaign: "bozic-2026", utm_term: "advent" })).toEqual({
      campaign_source: "facebook",
      campaign_medium: "paid_social",
      campaign_name: "bozic-2026",
      campaign_term: "advent",
    })
  })

  it("adds the landing campaign to a PostHog event that has none, and never overrides one it has", () => {
    rememberLandingAttribution(AD)
    const added = withLandingAttribution({ event: "$pageview", properties: { $current_url: "https://manifestacije.hr/eventi/drugi" } } as never)
    expect(added?.properties).toMatchObject({ utm_source: "facebook", utm_campaign: "bozic-2026" })

    const own = withLandingAttribution({ event: "$pageview", properties: { utm_source: "newsletter" } } as never)
    expect(own?.properties).toEqual({ utm_source: "newsletter" })

    // Replay snapshots skip the string redaction (posthog/privacy.ts); a campaign
    // value that holds an e-mail address must not ride along on one.
    const snapshot = { event: "$snapshot", properties: { $snapshot_data: [] } } as never
    expect(withLandingAttribution(snapshot)).toBe(snapshot)

    resetLandingAttributionForTests()
    const none = { event: "$pageview", properties: { a: 1 } } as never
    expect(withLandingAttribution(none)).toBe(none)
    expect(withLandingAttribution(null)).toBeNull()
  })
  it("queues the campaign for the Google tag as a gtag command, only when the URL lost it", () => {
    rememberLandingAttribution(AD)
    const host: { dataLayer?: unknown[] } = {}
    expect(queueGoogleCampaign(host, "https://manifestacije.hr/eventi/drugi")).toBe(true)
    const command = host.dataLayer?.[0]
    // gtag() pushes its `arguments`; a plain array would be read as a data-model push.
    expect(Object.prototype.toString.call(command)).toBe("[object Arguments]")
    expect(Array.from(command as ArrayLike<unknown>)).toEqual(["set", { campaign_source: "facebook", campaign_medium: "paid_social", campaign_name: "bozic-2026", campaign_content: "video-a" }])

    const untouched: { dataLayer?: unknown[] } = {}
    expect(queueGoogleCampaign(untouched, AD)).toBe(false)
    expect(untouched.dataLayer).toBeUndefined()
  })
})
