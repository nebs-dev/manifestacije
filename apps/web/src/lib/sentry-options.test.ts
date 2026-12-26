import { describe, expect, it } from "vitest"
import type { ErrorEvent } from "@sentry/nextjs"
import { redactString, scrubEvent, sentryOptions } from "./sentry-options"

const event = (over: Partial<ErrorEvent>): ErrorEvent => ({ type: undefined, ...over }) as ErrorEvent

describe("what the web app sends to Sentry", () => {
  it("is off without a DSN", () => {
    expect(sentryOptions(undefined).enabled).toBe(false)
    expect(sentryOptions("https://k@o1.ingest.sentry.io/1").enabled).toBe(true)
  })

  it("collects no bodies, headers, cookies, query strings or local variables", () => {
    expect(sentryOptions("x").dataCollection).toMatchObject({
      userInfo: false, cookies: false, httpHeaders: false, httpBodies: [], urlQueryParams: false, stackFrameVariables: false,
    })
  })

  it("drops an error that is an expected 4xx answer", () => {
    expect(scrubEvent(event({ message: "x" }), { originalException: Object.assign(new Error("Bad"), { status: 400 }) })).toBeNull()
    expect(scrubEvent(event({ message: "x" }), { originalException: Object.assign(new Error("Down"), { status: 503 }) })).not.toBeNull()
  })

  it("keeps a request ID that starts like a phone number, and still removes phones", () => {
    const id = "02098719-6cd7-44f5-a89b-738dcc063eda"
    expect(redactString(`${id}, 091 234 5678`)).toBe(`${id}, [phone]`)
    expect(redactString("Nazovite 02098719")).toBe("Nazovite [phone]")
  })

  it("strips request data and redacts tokens, keys, emails, phones and base64 from what is left", () => {
    const scrubbed = scrubEvent(event({
      request: { method: "POST", url: "https://manifestacije.hr/admin?token=abc", headers: { Authorization: "Bearer x" }, data: "rawText", cookies: { s: "1" } },
      user: { id: "5", email: "urednica@example.com", ip_address: "1.2.3.4" },
      message: "Failed for urednica@example.com with Bearer eyJhbGciOiJIUzI1NiJ9.abcdefgh.ijklmnop and 091 234 5678",
      exception: { values: [{ type: "Error", value: `upload data:image/png;base64,${"A".repeat(300)} key sk-ant-api03-secret`, stacktrace: { frames: [{ vars: { rawText: "Privatno" } }] } }] },
      extra: { screenshot: "AAAA", note: "token=abc123" },
    }), {})!

    expect(scrubbed.request).toEqual({ method: "POST", url: "https://manifestacije.hr/admin" })
    expect(scrubbed.user).toEqual({ id: "5" })
    const raw = JSON.stringify(scrubbed)
    for (const leaked of ["urednica@example.com", "eyJhbGciOiJIUzI1NiJ9", "091 234 5678", "AAAAAAAAAA", "sk-ant-api03-secret", "Privatno", "abc123"]) {
      expect(raw).not.toContain(leaked)
    }
  })

  it("drops a cancelled request: an aborted fetch is something the page chose to do, not a failure", () => {
    // MANIFESTACIJE-WEB-2: navigating away from /admin/sources/:id cancelled an
    // in-flight router fetch, which surfaced as an unhandled rejection.
    const abort = new DOMException("signal is aborted without reason", "AbortError")
    expect(scrubEvent(event({ exception: { values: [{ type: "AbortError", value: "signal is aborted without reason" }] } }), { originalException: abort })).toBeNull()
    expect(scrubEvent(event({ exception: { values: [{ type: "AbortError", value: "signal is aborted without reason" }] } }), {})).toBeNull()
    // A timeout is a real failure the editor saw, and so is anything else.
    const timeout = new DOMException("signal timed out", "TimeoutError")
    expect(scrubEvent(event({ exception: { values: [{ type: "TimeoutError", value: "signal timed out" }] } }), { originalException: timeout })).not.toBeNull()
    expect(scrubEvent(event({ exception: { values: [{ type: "TypeError", value: "Failed to fetch" }] } }), { originalException: new TypeError("Failed to fetch") })).not.toBeNull()
  })
})
