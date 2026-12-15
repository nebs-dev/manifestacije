"use client"

import * as Sentry from "@sentry/nextjs"
import { useEffect } from "react"

/** Last-resort boundary for errors in the root layout itself. */
export default function RootLayoutError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  useEffect(() => { Sentry.captureException(error) }, [error])
  return (
    <html lang="hr">
      <body style={{ fontFamily: "system-ui, sans-serif", textAlign: "center", padding: "6rem 1rem" }}>
        <h1>Nešto je pošlo po zlu</h1>
        <p>Došlo je do neočekivane greške pri učitavanju stranice.{error.digest ? ` Referentni broj: ${error.digest}` : ""}</p>
        <button onClick={reset}>Pokušaj ponovno</button>
      </body>
    </html>
  )
}
