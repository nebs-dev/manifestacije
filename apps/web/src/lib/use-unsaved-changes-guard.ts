"use client"

import { useCallback, useEffect, useRef, useState } from "react"

export const UNSAVED_CHANGES_MESSAGE = "Imate nespremljene izmjene. Napustiti stranicu i izgubiti ih?"

/**
 * Warns before unsaved edits are lost: on reload/close/leaving the site (the
 * browser's own prompt) and on following an in-app link (a Croatian confirm).
 * Pass `false` when the form is pristine or has just been saved.
 *
 * In-app links are caught in the capture phase so the router never sees a
 * declined click. Navigation the form itself performs after a successful save
 * is not a click and is not blocked.
 */
export function useUnsavedChangesGuard(dirty: boolean, message = UNSAVED_CHANGES_MESSAGE) {
  useEffect(() => {
    if (!dirty) return
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = "" }
    const onClick = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
      const anchor = (event.target as Element | null)?.closest?.("a[href]") as HTMLAnchorElement | null
      if (!anchor || (anchor.target && anchor.target !== "_self") || anchor.hasAttribute("download")) return
      let url: URL
      try { url = new URL(anchor.href, window.location.href) } catch { return }
      // Other origins leave through beforeunload; same-page anchors keep the form.
      if (url.origin !== window.location.origin) return
      if (url.pathname === window.location.pathname && url.search === window.location.search) return
      if (!window.confirm(message)) { event.preventDefault(); event.stopPropagation() }
    }
    window.addEventListener("beforeunload", warn)
    document.addEventListener("click", onClick, true)
    return () => {
      window.removeEventListener("beforeunload", warn)
      document.removeEventListener("click", onClick, true)
    }
  }, [dirty, message])
}

/** Row keys are regenerated randomly and carry no user input. */
const withoutKeys = (_key: string, value: unknown) => (_key === "key" ? undefined : value)

/**
 * Dirty tracking by snapshot: the form is dirty while its state differs from
 * what it held when it mounted or was last saved. `markClean` re-baselines to
 * the state of the latest render, so call it once a save has succeeded.
 */
export function useDirtyTracker(state: unknown) {
  const serialized = JSON.stringify(state, withoutKeys)
  const [baseline, setBaseline] = useState(serialized)
  const latest = useRef(serialized)
  latest.current = serialized
  const markClean = useCallback(() => setBaseline(latest.current), [])
  return { dirty: serialized !== baseline, markClean }
}
