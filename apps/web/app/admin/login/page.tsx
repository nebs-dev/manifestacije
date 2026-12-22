"use client"

import { useState, type FormEvent } from "react"
import { useRouter } from "next/navigation"
import Link from "next/link"
import { AuthHelp } from "@/components/auth/auth-help"
import { Eye, EyeOff } from "lucide-react"
import { loginErrorMessage } from "@/lib/session-check"

const API_URL = process.env.NEXT_PUBLIC_API_URL || "http://localhost:3001"
const TOKEN_KEY = "adminToken"

function PasswordInput({ id, value, onChange, disabled, autoComplete }: { id: string; value: string; onChange: (value: string) => void; disabled?: boolean; autoComplete?: string }) {
  const [show, setShow] = useState(false)
  return (
    <div className="relative">
      <input
        id={id}
        type={show ? "text" : "password"}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        disabled={disabled}
        autoComplete={autoComplete}
        required
        className="w-full rounded-lg border border-input bg-card px-3 py-2 pr-10 text-sm outline-none ring-ring/40 focus:ring-2 disabled:opacity-60"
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

export default function AdminLoginPage() {
  const router = useRouter()
  const [form, setForm] = useState({ email: "", password: "" })
  const [error, setError] = useState("")
  const [loading, setLoading] = useState(false)

  async function handleSubmit(e: FormEvent) {
    e.preventDefault()
    setError("")
    setLoading(true)
    try {
      const res = await fetch(`${API_URL}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: form.email, password: form.password }),
      })
      if (!res.ok) {
        const body = await res.json().catch(() => null)
        setError(loginErrorMessage(res.status, body))
        return
      }
      const data = (await res.json()) as { token: string; user: { role: string } }
      if (data.user?.role !== "ADMIN") {
        setError("Nemate administratorske privilegije.")
        return
      }
      localStorage.setItem(TOKEN_KEY, data.token)
      router.push("/admin")
    } catch {
      setError("Greška pri prijavi. Pokušajte ponovo.")
    } finally {
      setLoading(false)
    }
  }

  return (
    <main className="flex min-h-screen items-center justify-center bg-background px-4">
      <div className="w-full max-w-sm">
        <div className="mb-8 text-center">
          <div className="mb-3 flex justify-center">
            <div className="flex size-10 items-center justify-center rounded-xl bg-primary text-primary-foreground">
              <span className="text-lg font-bold">K</span>
            </div>
          </div>
          <h1 className="font-heading text-2xl font-semibold">Administracija Manifestacija</h1>
          <p className="mt-1 text-sm text-muted-foreground">Prijavite se kao administrator.</p>
        </div>

        <form id="admin-login-form" onSubmit={handleSubmit} className="flex flex-col gap-4">
          {error && (
            <div className="rounded-lg bg-destructive/10 px-4 py-3 text-sm text-destructive">
              {error}
            </div>
          )}

          <div className="flex flex-col gap-1.5">
            <label htmlFor="email" className="text-sm font-medium">
              Email
            </label>
            <input
              id="email"
              type="email"
              autoComplete="email"
              required
              value={form.email}
              onChange={(e) => setForm((p) => ({ ...p, email: e.target.value }))}
              className="rounded-lg border border-input bg-card px-3 py-2 text-sm outline-none ring-ring/40 focus:ring-2 disabled:opacity-60"
              disabled={loading}
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <label htmlFor="password" className="text-sm font-medium">
              Lozinka
            </label>
            <PasswordInput
              id="password"
              value={form.password}
              onChange={(value) => setForm((p) => ({ ...p, password: value }))}
              disabled={loading}
              autoComplete="current-password"
            />
          </div>

          <button
            type="submit"
            disabled={loading}
            className="rounded-lg bg-primary px-4 py-2.5 text-sm font-semibold text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-60"
          >
            {loading ? "Prijava…" : "Prijavi se"}
          </button>

          <Link href="/forgot-password" className="text-center text-sm text-muted-foreground hover:text-foreground hover:underline">
            Zaboravili ste lozinku?
          </Link>
        </form>
        <AuthHelp />
      </div>
    </main>
  )
}
