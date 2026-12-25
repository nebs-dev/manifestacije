import type { MonitoredSource, MonitoredSourceRun, MonitoredSourceStats } from "@/lib/admin/types"

export const NO_STATS: MonitoredSourceStats = { checks: 0, failed: 0, found: 0, matched: 0, duplicates: 0, costUsd: 0, postponed: 0, last: null, accepted: 0, rejected: 0, waiting: 0 }

/** Model cost of a source; cents matter here, so small amounts are not rounded away. */
export function formatCost(usd: number): string {
  if (!usd) return "0 $"
  return usd < 0.01 ? "< 0,01 $" : `${usd.toLocaleString("hr-HR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} $`
}

/**
 * How useful a source is, by what editors did with what it brought: the
 * share of its decided candidates that became events. Too few decisions say
 * nothing yet.
 */
export function usefulness(source: Pick<MonitoredSource, "stats" | "lastCheckedAt">): { label: string; low: boolean } {
  const { accepted, rejected, waiting, checks, found, matched } = source.stats
  const decided = accepted + rejected
  if (decided >= 3) {
    const share = Math.round((accepted / decided) * 100)
    return { label: `${share} % prihvaćeno (${accepted}/${decided})`, low: share < 30 }
  }
  if (waiting > 0) return { label: `${waiting} čeka pregled`, low: false }
  if (checks >= 5 && found + matched === 0) return { label: "Ništa u 30 dana", low: true }
  return { label: source.lastCheckedAt ? "Premalo podataka" : "Još nije provjereno", low: false }
}

const part = (count: number | undefined, text: string) => (count ? `${count} ${text}` : "")

/** What a check could not finish, and what happens with it. */
export function leftUndone(result?: Pick<NonNullable<MonitoredSourceRun["result"]>, "outcome" | "partial" | "toRetry" | "ai"> | null): string[] {
  if (!result) return []
  return [
    result.partial ? "Dio popisa nije pročitan; provjerite izvor." : "",
    result.outcome === "postponed" ? (result.ai?.postponed ? "Iznos za AI čitanje danas je iskorišten; ostatak se čita u sljedećim provjerama." : "Ostatak se čita u sljedećim provjerama.") : "",
    result.ai?.resting ? "AI čitanje ovog izvora miruje jer zadnje tri provjere nisu donijele ništa; ponovno se pokušava za najviše tjedan dana." : "",
    result.toRetry ? "Neke stranice nisu odgovorile; pokušat će se ponovno." : "",
  ].filter(Boolean)
}

/** One line on what a check did, in the words an editor uses. */
export function runSummary(run: MonitoredSourceRun): string {
  if (run.status === "FAILED") return run.error ?? "Nepoznata greška"
  const result = run.result
  if (!result) return "—"
  if (result.outcome === "not-modified" || result.outcome === "unchanged") return "Bez promjena"
  if (result.outcome !== "changed" && result.outcome !== "postponed") return "—"
  const counts = result.counts
  const found = counts
    ? [part(counts.new, "za pregled"), part(counts.existing, "već objavljeno ili uneseno"), part(counts.updated, "s dopunom"), part(counts.duplicates, "iz drugog izvora"),
        part(counts.known, "već poznato"), part(counts.expired, "prošlo"), part(counts.irrelevant, "izvan teme"), part(result.leftOutCount, "nije događaj ili nema datum"), part(counts.failures, "nepročitano")].filter(Boolean).join(", ") || "Nema događaja"
    : `${result.itemsFound ?? 0} stavki, ${result.itemsNew ?? 0} novih, ${result.candidatesCreated ?? 0} kandidata kreirano`
  const notes = leftUndone(result)
  return [`${found}${notes.length ? "." : ""}`, ...notes].join(" ")
}
