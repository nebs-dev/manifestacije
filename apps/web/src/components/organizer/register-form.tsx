"use client"

import { FormEvent, useState } from "react"
import Link from "next/link"
import { AuthHelp } from "@/components/auth/auth-help"
import { useRouter } from "next/navigation"
import { Eye, EyeOff } from "lucide-react"
import { API_URL } from "@/lib/api"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card"
import { storeOrganizerSession } from "@/lib/organizer/auth"
import { trackEvent } from "@/lib/analytics"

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
        className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground transition-colors hover:text-foreground"
        aria-label={show ? "Sakrij lozinku" : "Prikaži lozinku"}
        aria-pressed={show}
      >
        {show ? <EyeOff className="h-4 w-4" aria-hidden /> : <Eye className="h-4 w-4" aria-hidden />}
      </button>
    </div>
  )
}

export function RegisterForm({ initialEmail = "" }: { initialEmail?: string }) {
  const router = useRouter()
  const [error, setError] = useState("")
  const [loading, setLoading] = useState(false)

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    setError("")
    setLoading(true)
    const form = new FormData(e.currentTarget)
    const password = form.get("password") as string
    const email = String(form.get("email") || "").trim().toLowerCase()
    if (password.length < 8) { setError("Lozinka mora imati najmanje 8 znakova"); setLoading(false); return }
    try {
      const res = await fetch(`${API_URL}/api/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: form.get("name"),
          organizerName: form.get("organizerName"),
          email,
          password,
        }),
      })
      const data = await res.json()
      if (!res.ok) { setError(res.status === 400 ? "Provjerite unesene podatke. Ako već imate račun, prijavite se ili zatražite promjenu lozinke." : res.status === 429 ? "Previše zahtjeva. Pričekajte minutu pa pokušajte ponovno." : "Registracija trenutačno nije dostupna. Pokušajte ponovno za nekoliko minuta."); return }
      if (data.user?.role !== "ORGANIZER" || data.user?.email?.toLowerCase() !== email) {
        setError("Registracija je uspjela, ali sesija nije organizatorska")
        return
      }
      storeOrganizerSession(data.token, data.user)
      trackEvent({ name: "organizer_registered", params: {} })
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
        <CardTitle><h1>Registracija<span className="sr-only"> organizatora</span></h1></CardTitle>
        <CardDescription>Kreirajte organizatorski račun i dodajte svoje događaje besplatno.</CardDescription>
      </CardHeader>
      <CardContent>
        <form id="organizer-register-form" onSubmit={submit} className="flex flex-col gap-3">
          <Input name="name" placeholder="Vaše ime i prezime" aria-label="Vaše ime i prezime" required />
          <Input name="organizerName" placeholder="Naziv organizatora / udruge" aria-label="Naziv organizatora / udruge" required />
          <Input name="email" type="email" placeholder="Email" aria-label="Email" required autoComplete="email" defaultValue={initialEmail} />
          <PasswordInput name="password" placeholder="Lozinka (min 8 znakova)" required autoComplete="new-password" />
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          <Button type="submit" disabled={loading}>{loading ? "Registracija…" : "Registriraj se"}</Button>
          <p className="text-center text-sm text-muted-foreground">
            Već imate račun?{" "}
            <Link href="/organizer/login" className="text-primary underline">Prijavite se</Link>
          </p>
          <Link href="/forgot-password" className="text-center text-sm text-primary hover:underline">Zaboravili ste lozinku?</Link>
          <p className="text-xs leading-relaxed text-muted-foreground">
            Registracijom na manifestacije.hr stvarate korisnički račun koji vam omogućuje unos, uređivanje i upravljanje događajima na platformi. Podatke koje unesete koristimo isključivo za rad platforme, komunikaciju vezanu uz vaše događaje, moderaciju sadržaja, sigurnost korisničkog računa i poboljšanje usluge. Vaše podatke ne prodajemo trećim stranama. Marketinške obavijesti i newsletter šaljemo samo ako za to date posebnu privolu, koju u svakom trenutku možete povući.
          </p>
        </form>
        <AuthHelp />
      </CardContent>
    </Card>
  )
}
