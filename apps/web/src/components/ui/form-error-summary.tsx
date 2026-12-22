"use client"

import { TriangleAlert } from "lucide-react"
import type { FieldErrors } from "@/lib/form-validation"
import { focusFirstInvalid } from "@/lib/form-validation"

/**
 * Short list of what blocks saving, at the top of a form. Each entry moves
 * focus to its field. It is a polite live region, not an alert, so the field
 * that receives focus is what a screen reader announces first.
 */
export function FormErrorSummary({ errors, className }: { errors: FieldErrors; className?: string }) {
  const entries = Object.entries(errors)
  if (entries.length === 0) return <div aria-live="polite" />
  return (
    <div aria-live="polite" className={className}>
      <div data-slot="form-error-summary" className="flex flex-col gap-1.5 rounded-lg border border-destructive/40 bg-destructive/5 px-3 py-2.5 text-sm text-destructive">
        <p className="flex items-center gap-2 font-medium">
          <TriangleAlert className="size-4 shrink-0" aria-hidden />
          {entries.length === 1 ? "Ispravite označeno polje prije spremanja." : `Ispravite označena polja prije spremanja (${entries.length}).`}
        </p>
        <ul className="ml-6 list-disc">
          {entries.map(([id, message]) => (
            <li key={id}>
              <a
                href={`#${id}`}
                className="underline underline-offset-2"
                onClick={(event) => { event.preventDefault(); focusFirstInvalid({ [id]: message }) }}
              >
                {message}
              </a>
            </li>
          ))}
        </ul>
      </div>
    </div>
  )
}
