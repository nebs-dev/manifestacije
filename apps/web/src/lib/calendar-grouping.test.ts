import { describe, expect, it } from "vitest"
import { events, eventEntriesOn, type CroEvent } from "./data"
import { defaultLongRunningOpen, isLongRunningEntry, splitDayEntries } from "./calendar-grouping"

const base: CroEvent = { ...events[0], occurrences: undefined, startsAtISO: undefined, endsAtISO: undefined, allDay: false, time: "10:00", endDate: undefined, startDate: undefined }
const exhibition: CroEvent = { ...base, slug: "izlozba", date: "2026-12-01", endDate: "2026-12-20", startsAtISO: "2026-12-01T10:00:00+01:00" }
const entry = (event: CroEvent, day: string) => eventEntriesOn(event, day)[0]

describe("isLongRunningEntry", () => {
  it("groups the middle days of a multi-week exhibition", () => {
    expect(isLongRunningEntry(entry(exhibition, "2026-12-02"))).toBe(true)
    expect(isLongRunningEntry(entry(exhibition, "2026-12-19"))).toBe(true)
  })
  it("keeps the opening and closing day among daily events", () => {
    expect(isLongRunningEntry(entry(exhibition, "2026-12-01"))).toBe(false)
    expect(isLongRunningEntry(entry(exhibition, "2026-12-20"))).toBe(false)
  })
  it("uses the raw start when the display date was advanced to today", () => {
    const advanced = { ...exhibition, date: "2026-12-10" }
    expect(isLongRunningEntry(entry(advanced, "2026-12-10"))).toBe(true)
  })
  it("never groups a 3-day continuous event", () => {
    const three = { ...base, date: "2026-12-01", endDate: "2026-12-03" }
    expect(isLongRunningEntry(entry(three, "2026-12-02"))).toBe(false)
  })
  it("groups from 4 days up", () => {
    const four = { ...base, date: "2026-12-01", endDate: "2026-12-04" }
    expect(isLongRunningEntry(entry(four, "2026-12-02"))).toBe(true)
  })
  it("never groups festivals or recurring events with several occurrences", () => {
    const festival = {
      ...base, date: "2026-12-01", endDate: "2026-12-10",
      occurrences: [1, 2, 3, 4, 5].map((n) => ({ id: String(n), date: `2026-12-0${n}`, endDate: `2026-12-0${n}`, time: "20:00", startsAtISO: `2026-12-0${n}T20:00:00+01:00`, allDay: false })),
    }
    for (const day of ["2026-12-02", "2026-12-03", "2026-12-04"]) expect(isLongRunningEntry(entry(festival, day))).toBe(false)
    const weekly = { ...festival, occurrences: ["2026-12-01", "2026-12-08", "2026-12-15", "2026-12-22"].map((d, i) => ({ id: `w${i}`, date: d, endDate: d, time: "18:00", startsAtISO: `${d}T18:00:00+01:00`, allDay: false })) }
    expect(isLongRunningEntry(entry(weekly, "2026-12-08"))).toBe(false)
  })
  it("treats a single multi-day occurrence as one continuous span", () => {
    const one = { ...base, occurrences: [{ id: "o1", date: "2026-12-01", endDate: "2026-12-12", time: "09:00", startsAtISO: "2026-12-01T09:00:00+01:00", allDay: true }] }
    expect(isLongRunningEntry(entry(one, "2026-12-05"))).toBe(true)
    expect(isLongRunningEntry(entry(one, "2026-12-01"))).toBe(false)
  })
  it("never groups overnight or single-day events", () => {
    const overnight = { ...base, date: "2026-12-05", endDate: "2026-12-06", time: "22:00" }
    expect(isLongRunningEntry(entry(overnight, "2026-12-05"))).toBe(false)
    expect(isLongRunningEntry(entry(overnight, "2026-12-06"))).toBe(false)
    const allDay = { ...base, date: "2026-12-05", allDay: true }
    expect(isLongRunningEntry(entry(allDay, "2026-12-05"))).toBe(false)
  })
})

describe("splitDayEntries and default expansion", () => {
  it("keeps every entry exactly once", () => {
    const list = [entry(exhibition, "2026-12-02"), entry({ ...base, slug: "koncert" }, base.date)]
    const { daily, longRunning } = splitDayEntries(list)
    expect(daily.map((e) => e.slug)).toEqual(["koncert"])
    expect(longRunning.map((e) => e.slug)).toEqual(["izlozba"])
  })
  it("expands for up to 5 daily events or none, collapses beyond", () => {
    expect(defaultLongRunningOpen(0)).toBe(true)
    expect(defaultLongRunningOpen(5)).toBe(true)
    expect(defaultLongRunningOpen(6)).toBe(false)
  })
})
