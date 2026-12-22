"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { readApiError } from "@/lib/api-error"

/** Validation messages keyed by the DOM id of the control they belong to, so
 *  one id is enough to focus the field, link its error and mark it invalid. */
export type FieldErrors = Record<string, string>

export const errorIdFor = (fieldId: string) => `${fieldId}-error`

/** `aria-invalid` + `aria-describedby` for a control, keeping any description
 *  (hint text) it already points at. */
export function fieldA11y(fieldId: string, errors: FieldErrors, describedBy?: string) {
  const error = errors[fieldId]
  const ids = [describedBy, error ? errorIdFor(fieldId) : undefined].filter(Boolean).join(" ")
  return {
    ...(error ? { "aria-invalid": true as const } : {}),
    ...(ids ? { "aria-describedby": ids } : {}),
  }
}

/** Focuses (and scrolls to) the first control, in document order, that has an
 *  error. Returns false when none of the ids is rendered. */
export function focusFirstInvalid(errors: FieldErrors): boolean {
  const elements = Object.keys(errors)
    .map((id) => document.getElementById(id))
    .filter((element): element is HTMLElement => element !== null)
    .sort((a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1))
  const first = elements[0]
  if (!first) return false
  first.focus({ preventScroll: true })
  first.scrollIntoView({ block: "center", behavior: "auto" })
  return true
}

/** The first rule whose pattern matches a server message, as an inline error. */
export function serverFieldError(message: string, rules: ReadonlyArray<readonly [RegExp, string]>): FieldErrors | null {
  for (const [pattern, fieldId] of rules) if (pattern.test(message)) return { [fieldId]: message }
  return null
}

/**
 * Field errors for a form. `show` replaces them and moves focus to the first
 * invalid control once the DOM has the new markup (also after a save that
 * re-enabled a disabled fieldset); `clear` drops one field's error as soon as
 * the user edits it.
 */
export function useFieldErrors() {
  const [errors, setErrors] = useState<FieldErrors>({})
  const [tick, setTick] = useState(0)
  const latest = useRef<FieldErrors>({})

  const show = useCallback((next: FieldErrors) => {
    latest.current = next
    setErrors(next)
    if (Object.keys(next).length > 0) setTick((value) => value + 1)
  }, [])
  const clear = useCallback((...ids: string[]) => {
    setErrors((current) => {
      if (!ids.some((id) => id in current)) return current
      const next = { ...current }
      for (const id of ids) delete next[id]
      latest.current = next
      return next
    })
  }, [])
  const reset = useCallback(() => { latest.current = {}; setErrors({}) }, [])

  useEffect(() => {
    if (tick > 0) focusFirstInvalid(latest.current)
  }, [tick])

  return { errors, show, clear, reset }
}

/**
 * What to show for a failed save. A 4xx the API sent on purpose whose message
 * names a field becomes an inline error; everything else (5xx, unknown
 * wording) stays a toast, with the request id the API attached to faults.
 */
export async function saveFailure(res: Response, rules: ReadonlyArray<readonly [RegExp, string]>): Promise<{ text: string; inline: FieldErrors | null }> {
  const error = await readApiError(res)
  const text = error.unexpected && error.requestId && !error.message.includes(error.requestId)
    ? `${error.message} Referentni broj: ${error.requestId}`
    : error.message
  return { text, inline: error.unexpected ? null : serverFieldError(error.message, rules) }
}
