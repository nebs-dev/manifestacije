"use client"

import { useCallback, useEffect, useState } from "react"

import { ContentQualityView } from "@/components/admin/content-quality-view"
import { PageHeader } from "@/components/admin/page-header"
import { ButtonLink } from "@/components/ui/button"
import { ErrorState, TableLoadingState } from "@/components/admin/states"
import { authedFetch } from "@/lib/admin/api"
import type { ContentQualityReport } from "@/lib/admin/content-quality"

export default function ContentQualityPage() {
  const [report, setReport] = useState<ContentQualityReport | null>(null)
  const [error, setError] = useState("")

  const load = useCallback(async () => {
    setError("")
    try {
      const res = await authedFetch("/api/admin/content-quality")
      if (!res.ok) {
        setError("Pregled kvalitete nije učitan.")
        return
      }
      setReport((await res.json()) as ContentQualityReport)
    } catch {
      setError("Pregled kvalitete nije učitan.")
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  return (
    <>
      <PageHeader
        title="Kvaliteta sadržaja"
        description="Mogući duplikati, sumnjivi datumi i podaci koji nedostaju u nadolazećim događajima."
        breadcrumbs={[{ label: "Administracija", href: "/admin" }, { label: "Kvaliteta sadržaja" }]}
        actions={<ButtonLink href="/admin/duplicates" variant="outline" size="sm">Prijedlozi duplikata iz unosa</ButtonLink>}
      />
      {error ? (
        <ErrorState description={error} onRetry={load} />
      ) : report ? (
        <ContentQualityView report={report} />
      ) : (
        <TableLoadingState />
      )}
    </>
  )
}
