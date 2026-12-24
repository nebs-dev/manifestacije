"use client"

import Link from "next/link"
import { useEffect, useId, useRef, useState, type ClipboardEvent, type DragEvent } from "react"
import { Camera, FileText, Link2, Loader2, Sparkles, Upload, X } from "lucide-react"
import { Button, ButtonLink } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import { resizeToBase64, type ScreenshotInput } from "@/components/screenshots-picker"
import { organizerQuota, startIntake, type IntakeChannel } from "@/lib/ai-intake/api"
import { trackEvent } from "@/lib/analytics"
import { cn } from "@/lib/utils"

const IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif"]
const MAX_IMAGES = 4
const MAX_IMAGE_BYTES = 15 * 1024 * 1024
const MAX_PDF_BYTES = 10 * 1024 * 1024

/**
 * The first step of AI-first creation: whatever the person has about the
 * event — a photo of the poster, screenshots, a PDF programme, a link or
 * pasted text — in one place, sent with one action. Typing is optional; the
 * manual form stays one tap away.
 */
export function IntakeEntry({ channel, manualHref, onStarted, uploadImage, withEmailDetails = false }: {
  channel: IntakeChannel
  manualHref: string
  onStarted: (id: number) => void
  /** Stores a poster copy, so a retry or the manual form can show it later. */
  uploadImage?: (file: File) => Promise<string | undefined>
  /** Admin: a forwarded e-mail's subject and sender, kept with the source (it becomes an e-mail source). */
  withEmailDetails?: boolean
}) {
  const [images, setImages] = useState<ScreenshotInput[]>([])
  const [pdf, setPdf] = useState<File | null>(null)
  const [url, setUrl] = useState("")
  const [text, setText] = useState("")
  const [showText, setShowText] = useState(false)
  const [emailSubject, setEmailSubject] = useState("")
  const [emailFrom, setEmailFrom] = useState("")
  const [busy, setBusy] = useState(0)
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [limitReached, setLimitReached] = useState(false)
  const [quota, setQuota] = useState<{ limit: number; remaining: number } | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)
  const cameraRef = useRef<HTMLInputElement>(null)
  const imagesRef = useRef(images)
  imagesRef.current = images
  const sendingRef = useRef(false)
  const [dragging, setDragging] = useState(false)
  const errorId = useId()

  useEffect(() => {
    if (channel !== "organizer") return
    void organizerQuota().then((q) => { if (q) { setQuota(q); setLimitReached(q.remaining <= 0) } })
  }, [channel])
  useEffect(() => () => { imagesRef.current.forEach((shot) => URL.revokeObjectURL(shot.previewUrl)) }, [])

  async function addFiles(files: File[]) {
    setError(null)
    for (const file of files) {
      if (file.type === "application/pdf" || /\.pdf$/i.test(file.name)) {
        if (file.size > MAX_PDF_BYTES) { setError("PDF je prevelik (najviše 10 MB)."); continue }
        setPdf(file)
        continue
      }
      if (!IMAGE_TYPES.includes(file.type)) { setError("Podržane su slike (JPEG, PNG, WebP, GIF) i PDF."); continue }
      if (file.size > MAX_IMAGE_BYTES) { setError("Slika je prevelika (najviše 15 MB)."); continue }
      if (imagesRef.current.length >= MAX_IMAGES) { setError(`Najviše ${MAX_IMAGES} slike u jednom unosu.`); break }
      setBusy((n) => n + 1)
      try {
        const [{ base64, mediaType }, imageUrl] = await Promise.all([resizeToBase64(file), uploadImage ? uploadImage(file).catch(() => undefined) : Promise.resolve(undefined)])
        if (imagesRef.current.some((shot) => shot.base64 === base64)) { setError("Ista slika je već dodana."); continue }
        const shot = { id: `${Date.now()}-${Math.random().toString(36).slice(2)}`, name: file.name || "slika", base64, mediaType, previewUrl: URL.createObjectURL(file), imageUrl }
        imagesRef.current = [...imagesRef.current, shot]
        setImages(imagesRef.current)
      } catch {
        setError("Sliku nije bilo moguće učitati.")
      } finally {
        setBusy((n) => n - 1)
      }
    }
  }

  function onPaste(event: ClipboardEvent<HTMLDivElement>) {
    const files = Array.from(event.clipboardData.files)
    if (files.length) { event.preventDefault(); void addFiles(files); return }
    const pasted = event.clipboardData.getData("text")
    const target = event.target as HTMLElement
    if (pasted && !["INPUT", "TEXTAREA"].includes(target.tagName)) {
      event.preventDefault()
      if (/^https?:\/\/\S+$/.test(pasted.trim())) setUrl(pasted.trim())
      else { setShowText(true); setText((t) => (t ? `${t}\n${pasted}` : pasted)) }
    }
  }

  function onDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault()
    setDragging(false)
    void addFiles(Array.from(event.dataTransfer.files))
  }

  function removeImage(id: string) {
    const shot = images.find((s) => s.id === id)
    if (shot) URL.revokeObjectURL(shot.previewUrl)
    imagesRef.current = images.filter((s) => s.id !== id)
    setImages(imagesRef.current)
  }

  const hasInput = images.length > 0 || Boolean(pdf) || url.trim().length > 0 || text.trim().length > 0
  async function send() {
    if (sendingRef.current || !hasInput || busy > 0) return
    sendingRef.current = true
    setSending(true)
    setError(null)
    try {
      const outcome = await startIntake(channel, {
        sourceUrl: url, text,
        screenshots: images.map(({ base64, mediaType, imageUrl }) => ({ base64, mediaType, ...(imageUrl ? { imageUrl } : {}) })),
        document: pdf,
        ...(withEmailDetails ? { emailSubject, emailFrom } : {}),
      })
      if (!outcome.ok) {
        setError(outcome.message)
        if (outcome.status === 429) setLimitReached(true)
        return
      }
      // The server records the request with its inputs (ai_intake_started); GA gets the funnel step.
      if (channel === "organizer") trackEvent({ name: "submit_event_started", params: { method: "ai" } })
      onStarted(outcome.view.id)
    } catch {
      setError("Veza sa serverom nije uspjela. Pokušajte ponovno.")
    } finally {
      sendingRef.current = false
      setSending(false)
    }
  }

  return (
    <div className="flex flex-col gap-4" onPaste={onPaste}>
      <div
        onDragOver={(event) => { event.preventDefault(); setDragging(true) }}
        onDragLeave={() => setDragging(false)}
        onDrop={onDrop}
        className={cn("flex flex-col gap-3 rounded-xl border border-dashed p-4 transition-colors", dragging ? "border-primary bg-primary/5" : "border-border bg-muted/30")}
      >
        <div className="flex items-start gap-3">
          <Sparkles className="mt-0.5 size-5 shrink-0 text-primary" aria-hidden />
          <div>
            <p className="font-medium">Pošaljite plakat, program ili poveznicu, a podatke ispunjavamo umjesto vas.</p>
            <p className="text-sm text-muted-foreground">Prije slanja sve pregledate i ispravite. Više događaja iz jednog programa pregledate zajedno.</p>
          </div>
        </div>
        <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap">
          <Button type="button" size="lg" className="pointer-coarse:min-h-12" onClick={() => cameraRef.current?.click()} disabled={sending}>
            <Camera className="size-4" aria-hidden /> Fotografiraj plakat
          </Button>
          <Button type="button" size="lg" variant="outline" className="pointer-coarse:min-h-12" onClick={() => fileRef.current?.click()} disabled={sending}>
            <Upload className="size-4" aria-hidden /> Slike ili PDF
          </Button>
        </div>
        <input ref={cameraRef} type="file" accept="image/*" capture="environment" className="hidden" aria-label="Fotografiraj plakat"
          onChange={(event) => { void addFiles(Array.from(event.target.files ?? [])); event.currentTarget.value = "" }} />
        <input ref={fileRef} type="file" accept={[...IMAGE_TYPES, "application/pdf"].join(",")} multiple className="hidden" aria-label="Odaberi slike ili PDF"
          onChange={(event) => { void addFiles(Array.from(event.target.files ?? [])); event.currentTarget.value = "" }} />
        <p className="text-xs text-muted-foreground">Možete i povući datoteke ovamo ili zalijepiti snimku zaslona (Ctrl+V). Do {MAX_IMAGES} slike i jedan PDF do 10 MB.</p>

        {(images.length > 0 || pdf || busy > 0) && (
          <ul aria-label="Dodano za obradu" className="grid grid-cols-3 gap-2 sm:grid-cols-5">
            {images.map((shot, index) => (
              <li key={shot.id} className="relative overflow-hidden rounded-lg border border-border bg-background">
                {/* eslint-disable-next-line @next/next/no-img-element -- local object URL preview */}
                <img src={shot.previewUrl} alt={`Slika ${index + 1}`} className="aspect-[3/4] w-full object-cover" />
                <button type="button" onClick={() => removeImage(shot.id)} aria-label={`Ukloni sliku ${index + 1}`} disabled={sending}
                  className="absolute right-1 top-1 inline-flex size-8 items-center justify-center rounded-full bg-background/90 shadow">
                  <X className="size-4" aria-hidden />
                </button>
              </li>
            ))}
            {pdf && (
              <li className="relative flex aspect-[3/4] flex-col items-center justify-center gap-1 rounded-lg border border-border bg-background p-2 text-center">
                <FileText className="size-6 text-muted-foreground" aria-hidden />
                <span className="line-clamp-2 text-xs break-all">{pdf.name}</span>
                <span className="text-[11px] text-muted-foreground">{(pdf.size / 1024 / 1024).toFixed(1)} MB</span>
                <button type="button" onClick={() => setPdf(null)} aria-label="Ukloni PDF" disabled={sending}
                  className="absolute right-1 top-1 inline-flex size-8 items-center justify-center rounded-full bg-background/90 shadow">
                  <X className="size-4" aria-hidden />
                </button>
              </li>
            )}
            {busy > 0 && (
              <li className="flex aspect-[3/4] items-center justify-center rounded-lg border border-border bg-background">
                <Loader2 className="size-5 animate-spin text-muted-foreground" aria-label="Učitavanje slike" />
              </li>
            )}
          </ul>
        )}
      </div>

      <div className="flex flex-col gap-1.5">
        <Label htmlFor="intake-url" className="flex items-center gap-1.5"><Link2 className="size-4" aria-hidden /> Poveznica (neobavezno)</Label>
        <Input id="intake-url" type="text" inputMode="url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://… stranica događaja ili programa" disabled={sending} autoComplete="off" />
      </div>

      {showText ? (
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="intake-text">Tekst objave ili programa</Label>
          <Textarea id="intake-text" rows={6} value={text} onChange={(e) => setText(e.target.value)} placeholder="Zalijepite tekst s Facebooka, e-pošte ili programa…" disabled={sending} />
        </div>
      ) : (
        <Button type="button" variant="link" className="self-start px-0" onClick={() => setShowText(true)}>+ Zalijepi tekst</Button>
      )}

      {withEmailDetails && (
        <details className="rounded-lg border border-border/60 bg-muted/20 p-3 text-sm">
          <summary className="cursor-pointer text-muted-foreground pointer-coarse:py-3">Podaci o e-mailu (neobavezno)</summary>
          <div className="mt-2 grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="intake-email-subject">Predmet</Label>
              <Input id="intake-email-subject" value={emailSubject} onChange={(e) => setEmailSubject(e.target.value)} placeholder="npr. Ljetni program – TZ Rovinj" disabled={sending} maxLength={300} />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="intake-email-from">Pošiljatelj</Label>
              <Input id="intake-email-from" value={emailFrom} onChange={(e) => setEmailFrom(e.target.value)} placeholder="ime@organizator.hr" disabled={sending} maxLength={320} autoComplete="off" />
            </div>
          </div>
        </details>
      )}

      {error && <p id={errorId} role="alert" className="text-sm text-destructive">{error}</p>}
      {limitReached && <p className="text-sm"><Link href={manualHref} className="font-medium text-primary underline">Unesite događaj ručno</Link></p>}

      <div role="group" aria-label="Radnje" className="sticky bottom-0 z-10 -mx-1 flex flex-wrap items-center gap-3 border-t border-border bg-background/95 px-1 py-3 backdrop-blur">
        <Button type="button" size="lg" onClick={send} disabled={!hasInput || sending || busy > 0 || limitReached} aria-describedby={error ? errorId : undefined}>
          {sending ? <><Loader2 className="size-4 animate-spin" aria-hidden /> Šaljem…</> : <><Sparkles className="size-4" aria-hidden /> Izvuci podatke</>}
        </Button>
        <ButtonLink href={manualHref} variant="outline" size="lg">Ispuni ručno</ButtonLink>
        {quota && <span className="text-xs text-muted-foreground">Danas preostalo AI obrada: {quota.remaining} od {quota.limit}</span>}
      </div>
    </div>
  )
}
