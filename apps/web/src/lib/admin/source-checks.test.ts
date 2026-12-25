import { describe, expect, it } from "vitest"
import { formatCost, leftUndone, NO_STATS, runSummary, usefulness } from "./source-checks"
import type { MonitoredSourceRun } from "./types"

const run = (result: MonitoredSourceRun["result"], over: Partial<MonitoredSourceRun> = {}): MonitoredSourceRun => ({ id: "1", status: "DONE", createdAt: "2026-12-25T10:00:00Z", error: null, result, ...over })

describe("what a check of a source did", () => {
  it("tells new events apart from what we already have", () => {
    expect(runSummary(run({ outcome: "changed", counts: { new: 4, existing: 2, updated: 0, duplicates: 1, known: 0, expired: 9, irrelevant: 0, failures: 0 } })))
      .toBe("4 za pregled, 2 već objavljeno ili uneseno, 1 iz drugog izvora, 9 prošlo")
  })
  it("says what was not read, and what happens with it", () => {
    expect(runSummary(run({ outcome: "postponed", partial: true, counts: { new: 1 } }))).toBe("1 za pregled. Dio popisa nije pročitan; provjerite izvor. Ostatak se čita u sljedećim provjerama.")
    expect(leftUndone({ outcome: "changed", toRetry: 2 })).toEqual(["Neke stranice nisu odgovorile; pokušat će se ponovno."])
    expect(leftUndone(null)).toEqual([])
    expect(leftUndone({ outcome: "postponed", ai: { calls: 1, costUsd: 0.2, postponed: 3 } })).toEqual(["Iznos za AI čitanje danas je iskorišten; ostatak se čita u sljedećim provjerama."])
    expect(leftUndone({ outcome: "changed", ai: { calls: 0, costUsd: 0, postponed: 0, resting: 1 } })[0]).toContain("miruje")
  })
  it("says how much was taken for no event", () => {
    expect(runSummary(run({ outcome: "changed", leftOutCount: 12, counts: { new: 1, expired: 859 } }))).toBe("1 za pregled, 859 prošlo, 12 nije događaj ili nema datum")
  })
  it("still reads checks from before the counts existed", () => {
    expect(runSummary(run({ outcome: "changed", itemsFound: 5, itemsNew: 2, candidatesCreated: 1 }))).toBe("5 stavki, 2 novih, 1 kandidata kreirano")
    expect(runSummary(run({ outcome: "unchanged" }))).toBe("Bez promjena")
    expect(runSummary(run(null, { status: "FAILED", error: "HTTP 503" }))).toBe("HTTP 503")
  })
})

describe("how useful a source is", () => {
  const source = (stats: Partial<typeof NO_STATS>) => usefulness({ stats: { ...NO_STATS, ...stats }, lastCheckedAt: "2026-12-25T10:00:00Z" })
  it("goes by what editors decided", () => {
    expect(source({ accepted: 8, rejected: 2 })).toEqual({ label: "80 % prihvaćeno (8/10)", low: false })
    expect(source({ accepted: 0, rejected: 5 }).low).toBe(true)
  })
  it("passes no judgement on two decisions", () => {
    expect(source({ rejected: 2 })).toEqual({ label: "Premalo podataka", low: false })
    expect(source({ waiting: 6 }).label).toBe("6 čeka pregled")
    expect(source({ checks: 6 })).toEqual({ label: "Ništa u 30 dana", low: true })
  })
})

it("does not hide small costs", () => {
  expect([0, 0.004, 0.126].map(formatCost)).toEqual(["0 $", "< 0,01 $", "0,13 $"])
})
