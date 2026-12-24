"use client"

import { useState } from "react"
import Image from "next/image"
import { Check, Loader2 } from "lucide-react"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import { keepIntakeImage, type IntakeChannel } from "@/lib/ai-intake/api"
import type { IntakeView } from "@/lib/ai-intake/model"
import { useInlineImages } from "./source-preview"

export type IntakeSource = { view: IntakeView; channel: IntakeChannel }

/**
 * Every image the person sent, offered as the event image in the manual form:
 * hosted copies as they are, images kept only with the submission through a
 * hosted copy made once on the server (nothing is uploaded again, and no model
 * call is made). The current choice is marked.
 */
export function SourceImageChoices({ source, current, onChoose }: { source: IntakeSource; current: string; onChoose: (imageUrl: string) => void }) {
  const { view, channel } = source
  const inline = useInlineImages(view, channel)
  const [kept, setKept] = useState<(string | null)[]>(() => view.keptImages ?? [])
  const [busy, setBusy] = useState<number | null>(null)
  const total = view.images.length + view.inlineImages
  if (!total) return null

  async function chooseInline(n: number) {
    const known = kept[n]
    if (known) { onChoose(known); return }
    setBusy(n)
    const outcome = await keepIntakeImage(channel, view.id, n)
    setBusy(null)
    if (!outcome.ok) { toast.error("Slika nije spremljena", { description: outcome.message }); return }
    setKept((list) => { const next = [...list]; next[n] = outcome.imageUrl; return next })
    onChoose(outcome.imageUrl)
  }

  const tile = "relative block overflow-hidden rounded-md border-2"
  return (
    <div className="flex flex-col gap-2" data-testid="source-image-choices">
      <p className="text-sm text-muted-foreground">Poslane slike ({total}): odaberite koja će biti slika događaja.</p>
      <div className="flex flex-wrap gap-2">
        {view.images.map((src, index) => {
          const chosen = current === src
          return (
            <Button key={src} type="button" variant="ghost" className={`${tile} h-auto p-0 ${chosen ? "border-primary" : "border-border"}`} aria-pressed={chosen} onClick={() => onChoose(src)}>
              <Image unoptimized src={src} alt={`Poslana slika ${index + 1}`} width={160} height={96} className="h-24 w-auto object-cover" />
              {chosen && <Check className="absolute right-1 top-1 size-4 rounded-full bg-primary text-primary-foreground" aria-hidden />}
            </Button>
          )
        })}
        {Array.from({ length: view.inlineImages }, (_, n) => {
          const preview = inline[n]
          const chosen = Boolean(kept[n]) && current === kept[n]
          return (
            <Button key={`inline-${n}`} type="button" variant="ghost" className={`${tile} h-auto min-h-24 min-w-20 p-0 ${chosen ? "border-primary" : "border-border"}`} aria-pressed={chosen} disabled={busy !== null} onClick={() => void chooseInline(n)}>
              {preview
                ? <Image unoptimized src={preview} alt={`Poslana slika ${view.images.length + n + 1}`} width={160} height={96} className="h-24 w-auto object-cover" />
                : <span className="px-2 text-xs">Slika {view.images.length + n + 1}</span>}
              {busy === n && <Loader2 className="absolute inset-0 m-auto size-5 animate-spin" aria-hidden />}
              {chosen && <Check className="absolute right-1 top-1 size-4 rounded-full bg-primary text-primary-foreground" aria-hidden />}
            </Button>
          )
        })}
      </div>
    </div>
  )
}
