"use client"

import { FormEvent, useEffect, useState } from "react"
import Link from "next/link"
import { AuthHelp } from "@/components/auth/auth-help"
import { useRouter } from "next/navigation"
import { Eye, EyeOff } from "lucide-react"
import { API_URL } from "@/lib/api"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { storeOrganizerSession } from "@/lib/organizer/auth"
import { loginErrorMessage, SESSION_EXPIRED_MESSAGE } from "@/lib/session-check"

function PasswordInput({ name, placeholder, required, autoComplete }: { name: string; placeholder?: string; required?: boolean; autoComplete?: string }) {
  const [show, setShow] = useState(false)
  return (
    <div className="relative">
      <Input
        name={name}
        type={show ? "text" : "password"}
        placeholder={placeholder}
        aria-label={placeholder}
        required={required}
        autoComplete={autoComplete}
        className="pr-10"
      />
      <button
        type="button"
        onClick={() => setShow(!show)}
        className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground transition-colors"
        aria-label={show ? "Sakrij lozinku" : "Prikaži lozinku"}
        aria-pressed={show}
      >
        {show ? <EyeOff className="h-4 w-4" aria-hidden /> : <Eye className="h-4 w-4" aria-hidden />}
      </button>
    </div>
  )
}

export default function LoginPage() {
  const router = useRouter()
  const [error, setError] = useState("")
  const [claimSlug, setClaimSlug] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [notice, setNotice] = useState("")

  // Read on the client so the page stays statically renderable.
  useEffect(() => {
    if (new URLSearchParams(window.location.search).get("sesija") === "istekla") setNotice(SESSION_EXPIRED_MESSAGE)
  }, [])

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    setError("")
    setClaimSlug(null)
    setLoading(true)
    const form = new FormData(e.currentTarget)
    const email = String(form.get("email") || "").trim().toLowerCase()
    try {
      const res = await fetch(`${API_URL}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password: form.get("password") }),
      })
      const data = await res.json().catch(() => null)
      if (!res.ok) {
        if (data?.code === "CLAIM_REQUIRED" && data.organizerSlug) {
          setClaimSlug(data.organizerSlug)
          setError(data.message || "Ovaj organizator još nema postavljenu lozinku.")
          return
        }
        setError(loginErrorMessage(res.status, data))
        return
      }
      setNotice("")
      if (data.user?.role !== "ORGANIZER" || data.user?.email?.toLowerCase() !== email) {
        setError("Ovaj email je admin račun. Za organizatora koristite drugi email.")
        return
      }
      storeOrganizerSession(data.token, data.user)
      router.push("/organizer/events")
    } catch {
      setError("Greška pri spajanju na server")
    } finally {
      setLoading(false)
    }
  }

  return (
    <Card className="w-full max-w-sm">
      <CardHeader>
        <CardTitle><h1>Prijava<span className="sr-only"> organizatora</span></h1></CardTitle>
      </CardHeader>
      <CardContent>
        <form id="organizer-login-form" onSubmit={submit} className="flex flex-col gap-3">
          <Input name="email" type="email" placeholder="Email" aria-label="Email" required autoComplete="email" />
          <PasswordInput name="password" placeholder="Lozinka" required autoComplete="current-password" />
          {notice && !error && <p role="status" className="text-sm text-muted-foreground">{notice}</p>}
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          {claimSlug && (
            <Link
              href={`/organizatori/${claimSlug}/preuzmi`}
              className="rounded-lg bg-primary px-4 py-2.5 text-center text-sm font-semibold text-primary-foreground transition-opacity hover:opacity-90"
            >
              Preuzmi svoj profil
            </Link>
          )}
          <Button type="submit" disabled={loading}>{loading ? "Prijava…" : "Prijava"}</Button>
          <Link href="/forgot-password" className="text-center text-sm text-muted-foreground hover:text-foreground hover:underline">
            Zaboravili ste lozinku?
          </Link>
          <p className="text-center text-sm text-muted-foreground">
            Nemate račun?{" "}
            <Link href="/organizer/register" className="text-primary underline">Registrirajte se</Link>
          </p>
        </form>
        <AuthHelp />
      </CardContent>
    </Card>
  )
}
