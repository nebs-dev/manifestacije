"use client"

import { useRef } from "react"
import { PRICING_OPTIONS, pricingState, pricingValue, type PricingValue } from "@/lib/pricing"

/**
 * Free, paid or not stated. Choosing "Naplata" moves focus to the price field
 * (`priceInputId`), since a paid event needs its price next. Not while the
 * editor arrows through the options of a closed select: some browsers fire a
 * change for every arrow press, and focus must not jump away mid-choice.
 */
export function PricingSelect({ value, onChange, disabled, id, label = "Način naplate", priceInputId }: {
  value: PricingValue; onChange: (value: PricingValue) => void; disabled?: boolean; id?: string; label?: string; priceInputId?: string
}) {
  const arrowing = useRef(false)
  return <select id={id} aria-label={label} value={pricingState(value)} disabled={disabled}
    onKeyDown={event => { arrowing.current = /^Arrow|^Page|^Home$|^End$/.test(event.key) }}
    onBlur={() => { arrowing.current = false }}
    onChange={event => {
      const next = pricingValue(event.target.value)
      onChange(next)
      if (next === false && priceInputId && !arrowing.current) requestAnimationFrame(() => document.getElementById(priceInputId)?.focus())
      arrowing.current = false
    }}
    className="h-9 pointer-coarse:h-11 max-w-full min-w-0 rounded-md border border-input bg-background px-2 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50">
    {PRICING_OPTIONS.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
  </select>
}
