"use client"

import { useCallback, useEffect, useRef, useState } from "react"

export const UNSAVED_CHANGES_MESSAGE = "Imate nespremljene izmjene. Napustiti stranicu i izgubiti ih?"

const GUARD_KEY = "__unsavedGuard"

/** Whether a history state is the extra entry this guard pushed. */
const isGuardEntry = (state: unknown) => Boolean(state && typeof state === "object" && GUARD_KEY in state)

/** The current history state plus the guard's marker. Next.js keeps its own
 *  keys in history.state; copying them lets its router treat the entry as one
 *  of its own (same URL, same tree), so popping it is a no-op for the page. */
const guardState = () => ({ ...(window.history.state ?? {}), [GUARD_KEY]: true })

/**
 * Warns before unsaved edits are lost:
 * - reload, close or leaving the site: the browser's own prompt (beforeunload);
 * - an in-app link: a Croatian confirm;
 * - the browser's Back button: while the form is dirty an extra history entry
 *   for the same URL sits on top, so Back first lands on the form's own entry
 *   (a popstate the page can see), where the same confirm runs. Declining puts
 *   the entry back; confirming continues to the previous page, with no second
 *   prompt from beforeunload.
 * Pass `false` when the form is pristine or has just been saved.
 *
 * The extra entry goes away by itself when the form turns clean. A form that
 * navigates after a save awaits `release()` first, so its own navigation is
 * not the entry a later history.back() removes; the history then keeps one
 * entry per page visited.
 *
 * Limits (browser rules, not worked around): Forward has nothing to guard,
 * because adding the entry clears the forward history, as any navigation does;
 * a jump of several entries at once from the Back button's history menu
 * cannot be stopped, the page only learns of it afterwards.
 */
export function useUnsavedChangesGuard(dirty: boolean, message = UNSAVED_CHANGES_MESSAGE) {
  const dirtyRef = useRef(dirty)
  dirtyRef.current = dirty
  const messageRef = useRef(message)
  messageRef.current = message
  /** The editor chose to leave: no more prompts from this form. */
  const leaving = useRef(false)
  /** Our own history.back(), in flight: settles on its popstate. */
  const popping = useRef<{ promise: Promise<void>; resolve: () => void } | null>(null)
  /** The URL of the form's own entry and of the guard's. */
  const guardedUrl = useRef("")
  /** The form turned dirty again while release() was still in flight. */
  const rearm = useRef(false)

  const release = useCallback((): Promise<void> => {
    if (popping.current) return popping.current.promise
    if (!isGuardEntry(window.history.state)) return Promise.resolve()
    let resolve!: () => void
    const promise = new Promise<void>((done) => { resolve = done })
    popping.current = { promise, resolve }
    window.history.back()
    return promise
  }, [])

  useEffect(() => {
    const onPop = () => {
      if (popping.current) {
        const { resolve } = popping.current
        popping.current = null
        // Edited again while the entry was being removed: put it back.
        if (rearm.current && dirtyRef.current && !leaving.current) window.history.pushState(guardState(), "", window.location.href)
        rearm.current = false
        resolve()
        return
      }
      if (!dirtyRef.current || leaving.current || isGuardEntry(window.history.state)) return
      // Only a pop onto the form's own entry, right below the guard's, is
      // the Back button. A pop to another page (a jump of several entries
      // from the Back button's menu) has already happened and cannot be
      // stopped; a pop between anchors of this page is not leaving it.
      // Neither is asked, and the guard stays armed for both.
      if (window.location.href !== guardedUrl.current) return
      if (window.confirm(messageRef.current)) {
        // The form is the tab's first page (opened in a new tab or from a
        // pasted link): the guard's entry is the only one above it, so there
        // is no earlier page to go to. Stay armed rather than disarm a page
        // that is still open with its edits.
        if (window.history.length <= 2) {
          window.history.pushState(guardState(), "", window.location.href)
          return
        }
        leaving.current = true
        window.history.back()
      } else {
        window.history.pushState(guardState(), "", window.location.href)
      }
    }
    window.addEventListener("popstate", onPop)
    return () => window.removeEventListener("popstate", onPop)
  }, [])

  useEffect(() => {
    // Clean again (saved, edits undone, or a reload that left the entry
    // behind): the extra entry would only make Back land on this same page
    // once more.
    if (!dirty) { void release(); return }
    leaving.current = false
    guardedUrl.current = window.location.href
    if (popping.current) rearm.current = true
    else if (!isGuardEntry(window.history.state)) window.history.pushState(guardState(), "", window.location.href)
    const warn = (event: BeforeUnloadEvent) => {
      if (leaving.current) return
      event.preventDefault(); event.returnValue = ""
    }
    const onClick = (event: MouseEvent) => {
      if (leaving.current) return
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
      const anchor = (event.target as Element | null)?.closest?.("a[href]") as HTMLAnchorElement | null
      if (!anchor || (anchor.target && anchor.target !== "_self") || anchor.hasAttribute("download")) return
      let url: URL
      try { url = new URL(anchor.href, window.location.href) } catch { return }
      // Other origins leave through beforeunload; same-page anchors keep the form.
      if (url.origin !== window.location.origin) return
      if (url.pathname === window.location.pathname && url.search === window.location.search) return
      event.preventDefault()
      event.stopPropagation()
      if (!window.confirm(messageRef.current)) return
      // Take the guard's entry away first, then follow the link for real, so
      // the history holds one entry for the form and Back from the next page
      // returns to it in one step.
      leaving.current = true
      void release().then(() => anchor.click())
    }
    window.addEventListener("beforeunload", warn)
    document.addEventListener("click", onClick, true)
    return () => {
      window.removeEventListener("beforeunload", warn)
      document.removeEventListener("click", onClick, true)
    }
  }, [dirty, release])

  return { release }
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
  // `next` is the state the form is about to have, for a save that also
  // changes it (a status action): the baseline must match what was saved.
  const markClean = useCallback((next?: unknown) => setBaseline(next === undefined ? latest.current : JSON.stringify(next, withoutKeys)), [])
  return { dirty: serialized !== baseline, markClean }
}
