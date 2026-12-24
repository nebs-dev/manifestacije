"use client"

import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { PRICING_OPTIONS, pricingState, pricingValue } from "@/lib/pricing"
import type { Category, SharedFields } from "@/lib/ai-intake/model"

/** The shared values a batch can set at once; `sourceUrl` only where the review keeps one per candidate (admin). */
export type SharedFormValue = SharedFields & { sourceUrl?: string }

export const SHARED_FIELD_LABELS: Record<string, string> = {
  cityName: "grad", city: "grad", venueName: "mjesto", address: "adresa", categoryId: "kategorija", category: "kategorija",
  isFree: "način naplate", priceText: "cijena", ticketUrl: "ulaznice", sourceUrl: "izvor",
}

const selectClass = "h-9 pointer-coarse:h-11 w-full rounded-md border border-input bg-background px-2 text-sm"

/**
 * The fields of "Zajednički podaci", shared by the organizer's batch review
 * and the admin's source review. Blank means "no change"; the caller applies
 * them to the selected candidates by an explicit action.
 */
export function SharedFieldsForm({ value, onChange, categories, idPrefix, compact = false, withSourceUrl = false, allowUnknownPrice = true }: {
  value: SharedFormValue
  onChange: (next: SharedFormValue) => void
  categories: Category[]
  idPrefix: string
  /** One column, for the admin's narrow candidate rail. */
  compact?: boolean
  withSourceUrl?: boolean
  /** "Cijena nije navedena" as a value to set; the admin's stored candidates take free or paid only. */
  allowUnknownPrice?: boolean
}) {
  const id = (name: string) => `${idPrefix}-${name}`
  const set = (patch: Partial<SharedFormValue>) => onChange({ ...value, ...patch })
  const wide = compact ? "" : "sm:col-span-2"
  return (
    <div className={`grid grid-cols-1 gap-3 ${compact ? "" : "sm:grid-cols-2"}`}>
      <div className="flex flex-col gap-1"><Label htmlFor={id("city")}>Grad</Label><Input id={id("city")} value={value.cityName ?? ""} onChange={(e) => set({ cityName: e.target.value })} /></div>
      <div className="flex flex-col gap-1"><Label htmlFor={id("venue")}>Mjesto / dvorana</Label><Input id={id("venue")} value={value.venueName ?? ""} onChange={(e) => set({ venueName: e.target.value })} /></div>
      <div className="flex flex-col gap-1"><Label htmlFor={id("address")}>Adresa</Label><Input id={id("address")} value={value.address ?? ""} onChange={(e) => set({ address: e.target.value })} /></div>
      <div className="flex flex-col gap-1">
        <Label htmlFor={id("category")}>Kategorija</Label>
        <select id={id("category")} className={selectClass} value={value.categoryId ?? ""} onChange={(e) => set({ categoryId: e.target.value ? Number(e.target.value) : undefined })}>
          <option value="">Bez promjene</option>
          {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select>
      </div>
      <div className="flex flex-col gap-1">
        <Label htmlFor={id("pricing")}>Način naplate</Label>
        <select id={id("pricing")} className={selectClass} value={value.isFree === undefined ? "" : pricingState(value.isFree)}
          onChange={(e) => set({ isFree: e.target.value === "" ? undefined : pricingValue(e.target.value) })}>
          <option value="">Bez promjene</option>
          {PRICING_OPTIONS.filter((option) => allowUnknownPrice || option.isFree !== null).map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
        </select>
      </div>
      <div className="flex flex-col gap-1"><Label htmlFor={id("price")}>Cijena</Label><Input id={id("price")} value={value.priceText ?? ""} onChange={(e) => set({ priceText: e.target.value })} placeholder="npr. 10 EUR" /></div>
      <div className={`flex flex-col gap-1 ${wide}`}><Label htmlFor={id("ticket")}>Link za ulaznice</Label><Input id={id("ticket")} inputMode="url" value={value.ticketUrl ?? ""} onChange={(e) => set({ ticketUrl: e.target.value })} placeholder="https://…" /></div>
      {withSourceUrl && (
        <div className={`flex flex-col gap-1 ${wide}`}><Label htmlFor={id("source")}>Službeni izvor (poveznica)</Label><Input id={id("source")} inputMode="url" value={value.sourceUrl ?? ""} onChange={(e) => set({ sourceUrl: e.target.value })} placeholder="https://…" /></div>
      )}
    </div>
  )
}

/** "mjesto, cijena" for a conflict list. */
export function fieldList(fields: string[]): string {
  return fields.map((field) => SHARED_FIELD_LABELS[field] ?? field).join(", ")
}
