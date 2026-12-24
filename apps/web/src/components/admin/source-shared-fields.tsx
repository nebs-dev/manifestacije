"use client"

import { useEffect, useState } from "react"
import { Loader2 } from "lucide-react"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import { fieldList, SharedFieldsForm, type SharedFormValue } from "@/components/ai-intake/shared-fields-form"
import { API_URL } from "@/lib/api"
import { applySourceSharedFields, type SharedFieldsOutcome } from "@/lib/ai-intake/api"
import type { Category } from "@/lib/ai-intake/model"

/** The form's values in the stored candidate's names; blanks are left out. */
export function sharedBody(value: SharedFormValue, categories: Category[]): Record<string, unknown> {
  const body: Record<string, unknown> = {
    city: value.cityName, venueName: value.venueName, address: value.address, priceText: value.priceText,
    ticketUrl: value.ticketUrl, sourceUrl: value.sourceUrl,
    category: value.categoryId ? categories.find((c) => c.id === value.categoryId)?.slug : undefined,
    isFree: typeof value.isFree === "boolean" ? value.isFree : undefined,
  }
  return Object.fromEntries(Object.entries(body).filter(([, v]) => v !== undefined && v !== ""))
}

/**
 * "Zajednički podaci" for the admin's review of a large programme: the same
 * fields as the organizer's batch, written to the selected candidates on the
 * server. A candidate with its own different value keeps it and is listed; the
 * editor replaces those with a second, explicit action.
 */
export function SourceSharedFields({ sourceId, selected, beforeApply, onApplied }: {
  sourceId: string
  selected: number[]
  /** Asked first, so unsaved edits on the open candidate are not lost by the reload. */
  beforeApply: () => boolean
  onApplied: () => void
}) {
  const [value, setValue] = useState<SharedFormValue>({})
  const [categories, setCategories] = useState<Category[]>([])
  const [busy, setBusy] = useState(false)
  const [outcome, setOutcome] = useState<SharedFieldsOutcome | null>(null)

  useEffect(() => {
    fetch(`${API_URL}/api/public/categories`).then((r) => r.json()).then(setCategories).catch(() => {})
  }, [])

  const body = sharedBody(value, categories)
  const empty = Object.keys(body).length === 0

  async function apply(indexes: number[], overwrite: boolean) {
    if (busy || !indexes.length || empty || !beforeApply()) return
    setBusy(true)
    try {
      const result = await applySourceSharedFields(Number(sourceId), { ...body, candidateIndexes: indexes, overwrite })
      if (!result.ok) { toast.error("Zajednički podaci nisu spremljeni", { description: result.message }); return }
      setOutcome(result.result)
      const n = result.result.updated.length
      toast.success(`Spremljeno za ${n} kandidata${result.result.conflicts.length ? ` · ${result.result.conflicts.length} s drugačijim vrijednostima` : ""}`)
      onApplied()
    } finally {
      setBusy(false)
    }
  }

  return (
    <details className="rounded-lg border border-border bg-muted/40 p-2 text-xs" data-testid="shared-fields">
      <summary className="cursor-pointer font-medium pointer-coarse:py-3">Zajednički podaci za odabrane ({selected.length})</summary>
      <p className="mt-1 text-muted-foreground">Prazna polja ništa ne mijenjaju. Postojeće drugačije vrijednosti se ne mijenjaju bez potvrde.</p>
      <div className="mt-2">
        <SharedFieldsForm idPrefix={`source-shared-${sourceId}`} value={value} onChange={setValue} categories={categories} compact withSourceUrl allowUnknownPrice={false} />
      </div>
      <Button size="sm" variant="secondary" className="mt-2 w-full" disabled={busy || empty || !selected.length} onClick={() => void apply(selected, false)}>
        {busy && <Loader2 data-icon="inline-start" className="animate-spin" />}
        Primijeni na odabrane ({selected.length})
      </Button>
      {outcome && outcome.conflicts.length > 0 && (
        <div role="status" className="mt-2 flex flex-col gap-1 rounded-md bg-amber-50 p-2 text-amber-900 dark:bg-amber-950 dark:text-amber-200">
          <span>Nije promijenjeno jer već imaju drugačiju vrijednost:</span>
          <ul className="list-disc pl-4">
            {outcome.conflicts.map((c) => <li key={c.candidateIndex}>{c.title || `#${c.candidateIndex + 1}`}: {fieldList(c.fields)}</li>)}
          </ul>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => void apply(outcome.conflicts.map((c) => c.candidateIndex), true)}>
            Zamijeni i kod njih ({outcome.conflicts.length})
          </Button>
        </div>
      )}
      {outcome && outcome.skipped.length > 0 && <p className="mt-1 text-muted-foreground">Preskočeno (već obrađeno): {outcome.skipped.length}</p>}
    </details>
  )
}
