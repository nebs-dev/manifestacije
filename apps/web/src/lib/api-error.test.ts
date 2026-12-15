import { describe, expect, it } from "vitest"
import { apiErrorText, readApiError } from "./api-error"

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } })

describe("reading API errors for editors", () => {
  it("replaces the raw 500 JSON editors used to see with a Croatian message and the reference ID", async () => {
    // What the editor was shown on 2026-12-15: {"statusCode":500,"message":"Internal server error"}
    const text = await apiErrorText(json(500, { statusCode: 500, message: "Internal server error" }, { "x-request-id": "mHYPE9b0SnehYE7Y7fhULg" }))
    expect(text).not.toContain("statusCode")
    expect(text).not.toContain("Internal server error")
    expect(text).toContain("neočekivana greška")
    expect(text).toContain("Referentni broj: mHYPE9b0SnehYE7Y7fhULg")
  })

  it("keeps a handled 5xx message from the API and adds the reference ID to it", async () => {
    const text = await apiErrorText(json(502, { statusCode: 502, message: "AI nije vratio čitljiv rezultat. Pokušajte ponovno ili unesite događaj ručno.", requestId: "req-123456" }))
    expect(text).toBe("AI nije vratio čitljiv rezultat. Pokušajte ponovno ili unesite događaj ručno. Referentni broj: req-123456")
  })

  it("does not repeat a reference ID the API message already carries", async () => {
    const text = await apiErrorText(json(500, { statusCode: 500, message: "Dogodila se neočekivana greška. Javite referentni broj: req-123456.", requestId: "req-123456" }))
    expect(text.match(/req-123456/g)).toHaveLength(1)
  })

  it("shows a 4xx validation message as is, without a reference ID", async () => {
    const error = await readApiError(json(400, { statusCode: 400, message: ["Naslov je obavezan.", "Grad je obavezan."], requestId: "req-123456" }))
    expect(error).toMatchObject({ status: 400, unexpected: false, requestId: "req-123456" })
    expect(error.message).toBe("Naslov je obavezan. Grad je obavezan.")
    expect(await apiErrorText(json(409, { statusCode: 409, message: "Događaj već postoji." }))).toBe("Događaj već postoji.")
  })

  it("names the status of a refused request that carries no message, without calling it unexpected", async () => {
    const error = await readApiError(new Response("", { status: 413 }))
    expect(error).toMatchObject({ status: 413, unexpected: false, message: "Zahtjev nije uspio (HTTP 413)." })
    expect(await apiErrorText(new Response("<html>413 Request Entity Too Large</html>", { status: 413 }))).toBe("Zahtjev nije uspio (HTTP 413).")
  })

  it("handles a plain-text body and a body that cannot be read", async () => {
    expect(await apiErrorText(new Response("Previše zahtjeva.", { status: 429 }))).toBe("Previše zahtjeva.")
    expect(await apiErrorText(new Response("<html>Bad gateway</html>", { status: 502 }))).toContain("neočekivana greška")
    const broken = { ok: false, status: 500, headers: new Headers(), text: async () => { throw new Error("stream") } } as unknown as Response
    expect(await apiErrorText(broken)).toContain("neočekivana greška")
  })
})
