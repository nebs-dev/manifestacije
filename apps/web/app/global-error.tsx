"use client"

import * as Sentry from "@sentry/nextjs"
import { useEffect, useState } from "react"

/** Last-resort boundary for errors in the root layout itself. */
export default function RootLayoutError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  const [reference, setReference] = useState<string | undefined>(error.digest)
  useEffect(() => { if (!error.digest) setReference(Sentry.captureException(error)) }, [error])
  return (
    <html lang="hr">
      <body style={{ fontFamily: "system-ui, sans-serif", textAlign: "center", padding: "6rem 1rem" }}>
        <h1>Nešto je pošlo po zlu</h1>
        <p>Došlo je do neočekivane greške pri učitavanju stranice.{reference ? ` Referentni broj: ${reference}` : ""}</p>
        <button onClick={reset}>Pokušaj ponovno</button>
      </body>
    </html>
  )
}
