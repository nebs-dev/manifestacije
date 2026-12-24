"use client"

import { useEffect, useState } from "react"
import { PageHeader } from "@/components/admin/page-header"
import { ErrorState, TableLoadingState } from "@/components/admin/states"
import { authedFetch } from "@/lib/admin/api"
import { formatDateTime } from "@/lib/admin/format"

type Removed = { pdfs: number; inlineImages: number; texts: number; candidates: number; hostedImagesDeleted: number; hostedImagesKept: number; hostedReferencesDropped?: number }
type Preview = {
  mode: "off" | "dry_run" | "apply"
  limits: { abandonedDays: number; completedMonths: number }
  report: { scanned: number; eligible: number; byRule: { abandoned: number; completed: number }; skipped: Record<string, number>; removed: Removed; truncated: boolean }
}
type Run = { id: number; mode: string; startedAt: string; scanned: number; eligible: number; cleaned: number; errors: number }

const MODE: Record<Preview["mode"], string> = { off: "isključeno", dry_run: "samo izvještaj (ništa se ne briše)", apply: "uključeno (briše)" }
const REASON: Record<string, string> = {
  processing: "u obradi", recent_activity: "nedavna aktivnost", admin_review_pending: "čeka urednika", linked_event_in_review: "događaj čeka pregled",
  not_old_enough: "mlađe od 12 mjeseci", already_cleaned: "već očišćeno", not_intake: "nije AI unos",
}

/**
 * Read-only: what the source cleanup would remove now, and its recorded
 * passes. Whether it runs, and whether it deletes, is set on the server
 * (SOURCE_CLEANUP_MODE); nothing on this page changes data.
 */
export default function SourceCleanupPage() {
  const [preview, setPreview] = useState<Preview | null>(null)
  const [runs, setRuns] = useState<Run[]>([])
  const [error, setError] = useState("")

  useEffect(() => {
    Promise.all([authedFetch("/api/admin/source-cleanup/preview"), authedFetch("/api/admin/source-cleanup/runs")])
      .then(async ([p, r]) => {
        if (!p.ok || !r.ok) throw new Error()
        setPreview(await p.json())
        setRuns(((await r.json()) as { runs: Run[] }).runs)
      })
      .catch(() => setError("Pregled čišćenja nije dostupan."))
  }, [])

  const r = preview?.report
  return (
    <>
      <PageHeader
        title="Čišćenje izvora"
        description="Što bi se obrisalo iz AI unosa po rokovima čuvanja. Ova stranica ništa ne mijenja."
        breadcrumbs={[{ label: "Administracija", href: "/admin" }, { label: "Izvori", href: "/admin/sources" }, { label: "Čišćenje" }]}
      />
      {error ? <ErrorState description={error} /> : !preview || !r ? <TableLoadingState /> : (
        <div className="flex flex-col gap-6 text-sm">
          <section className="rounded-xl border border-border p-4">
            <p>Način rada: <strong>{MODE[preview.mode]}</strong></p>
            <p className="text-muted-foreground">Nedovršeni unosi: {preview.limits.abandonedDays} dana od zadnje aktivnosti. Dovršeni unosi: {preview.limits.completedMonths} mjeseci od slanja.</p>
          </section>
          <section className="rounded-xl border border-border p-4" aria-labelledby="cleanup-now">
            <h2 id="cleanup-now" className="mb-2 font-medium">Da se pokrene sada</h2>
            <ul className="grid gap-1 sm:grid-cols-2">
              <li>Pregledano izvora: {r.scanned}</li>
              <li>Za čišćenje: {r.eligible} (nedovršeni {r.byRule.abandoned}, dovršeni {r.byRule.completed})</li>
              <li>PDF-ova: {r.removed.pdfs}</li>
              <li>Slika spremljenih uz izvor: {r.removed.inlineImages}</li>
              <li>Tekstova: {r.removed.texts}</li>
              <li>Nedovršenih prijedloga: {r.removed.candidates}</li>
              <li>Slika na Cloudinaryju za brisanje: {r.removed.hostedImagesDeleted}</li>
              <li>Slika koje ostaju (koriste se drugdje): {r.removed.hostedImagesKept}</li>
              <li>Poveznica na tuđe slike (uklanja se samo poveznica): {r.removed.hostedReferencesDropped ?? 0}</li>
            </ul>
            {Object.keys(r.skipped).length > 0 && (
              <p className="mt-2 text-muted-foreground">Preskočeno: {Object.entries(r.skipped).map(([k, v]) => `${REASON[k] ?? k} ${v}`).join(", ")}</p>
            )}
            {r.truncated && <p className="mt-2 text-warning">Prolaz je stao na ograničenju; ostatak dolazi u sljedećem.</p>}
          </section>
          <section aria-labelledby="cleanup-runs">
            <h2 id="cleanup-runs" className="mb-2 font-medium">Zabilježeni prolazi</h2>
            {runs.length === 0 ? <p className="text-muted-foreground">Još nijedan.</p> : (
              <table className="w-full text-left">
                <thead><tr><th>Vrijeme</th><th>Način</th><th>Pregledano</th><th>Za čišćenje</th><th>Očišćeno</th><th>Greške</th></tr></thead>
                <tbody>{runs.map((run) => <tr key={run.id}><td>{formatDateTime(run.startedAt)}</td><td>{run.mode}</td><td>{run.scanned}</td><td>{run.eligible}</td><td>{run.cleaned}</td><td>{run.errors}</td></tr>)}</tbody>
              </table>
            )}
          </section>
        </div>
      )}
    </>
  )
}
