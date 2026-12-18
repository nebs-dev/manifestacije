"use client"

import type { ReactNode } from "react"
import { openConsentPreferences } from "@/lib/consent"

/** Reopens the privacy choices, so consent can be changed or withdrawn from any page. */
export function ConsentPreferencesButton({ className, children = "Postavke kolačića" }: { className?: string; children?: ReactNode }) {
  return (
    <button type="button" className={className} onClick={openConsentPreferences}>
      {children}
    </button>
  )
}
