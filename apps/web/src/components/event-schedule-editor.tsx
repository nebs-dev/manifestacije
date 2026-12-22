"use client"

import { useId } from "react"
import { Copy, Plus, Trash2, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { Label } from "@/components/ui/label"
import { RequiredMark } from "@/components/ui/field"
import { fieldA11y, errorIdFor, type FieldErrors } from "@/lib/form-validation"
import { addWeek, clearScheduleRowEnd, emptyScheduleRow, patchScheduleRow, scheduleFieldId, type ScheduleRow } from "@/lib/schedule-editor-model"

export { emptyScheduleRow, scheduleRowsFromEvent, scheduleRowsToApi, validateScheduleRows, resolveFirstScheduleError } from "@/lib/schedule-editor-model"
export type { ScheduleRow } from "@/lib/schedule-editor-model"

export function EventScheduleEditor({
  rows,
  onChange,
  disabled = false,
  idPrefix,
  errors = {},
}: {
  rows: ScheduleRow[]
  onChange: (rows: ScheduleRow[]) => void
  disabled?: boolean
  /** Namespaces the control ids (the editor can appear twice on a screen).
   *  Pass the same prefix to `validateScheduleRows` to get matching errors. */
  idPrefix?: string
  errors?: FieldErrors
}) {
  const update = (key: string, patch: Partial<ScheduleRow>) => onChange(rows.map((row) => row.key === key ? patchScheduleRow(row, patch) : row))
  const clearEnd = (key: string) => onChange(rows.map((row) => row.key === key ? clearScheduleRowEnd(row) : row))
  // Weekly recurring events (e.g. "every Thursday 17-18") are the common case —
  // duplicating a row a week later re-enters the same times with one click
  // instead of retyping them for every occurrence.
  const duplicateRow = (row: ScheduleRow) => {
    const index = rows.findIndex((item) => item.key === row.key)
    const copy: ScheduleRow = {
      ...row,
      key: `new-${Date.now()}-${Math.random()}`,
      id: undefined,
      date: row.date ? addWeek(row.date) : "",
      endDate: row.endDate ? addWeek(row.endDate) : undefined,
    }
    onChange([...rows.slice(0, index + 1), copy, ...rows.slice(index + 1)])
  }
  // Labels have to name a control, and this editor can appear twice on one
  // screen, so the ids are namespaced per instance.
  const generated = useId()
  const uid = idPrefix ?? generated
  const err = (id: string) => errors[id] ? <p id={errorIdFor(id)} role="alert" className="text-xs text-destructive">{errors[id]}</p> : null

  return (
    <div className="flex flex-col gap-3">
      {rows.map((row, index) => (
        <div key={row.key} className="grid gap-3 rounded-xl border border-border p-3 sm:grid-cols-[1.2fr_1fr_1fr_auto]">
          {(["date", "start", "end"] as const).map((field) => {
            const id = scheduleFieldId(uid, row.key, field)
            const text = field === "date" ? "Datum" : field === "start" ? "Početak" : "Završetak"
            const value = field === "date" ? row.date : field === "start" ? row.startTime : row.endTime
            return (
              <div key={field} className="flex flex-col gap-1.5">
                <div className="flex items-center"><Label htmlFor={id}>{text}</Label>{field !== "end" && <RequiredMark />}</div>
                <Input
                  id={id}
                  type={field === "date" ? "date" : "time"}
                  value={value}
                  aria-required={field === "end" ? undefined : true}
                  disabled={disabled || (field !== "date" && row.isAllDay)}
                  {...fieldA11y(id, errors)}
                  onChange={(event) => update(row.key, field === "date" ? { date: event.target.value } : field === "start" ? { startTime: event.target.value } : { endTime: event.target.value })}
                />
                {err(id)}
              </div>
            )
          })}
          <div className="flex items-end gap-2 pb-1">
            <label className="flex items-center gap-2 text-xs">
              <Switch aria-label={rows.length > 1 ? `Cijeli dan, termin ${index + 1}` : "Cijeli dan"} checked={row.isAllDay} disabled={disabled} onCheckedChange={(value) => update(row.key, { isAllDay: value })} />
              Cijeli dan
            </label>
            <Button type="button" variant="ghost" size="icon" disabled={disabled} aria-label={`Dupliciraj termin ${index + 1} tjedan poslije`} onClick={() => duplicateRow(row)}>
              <Copy className="size-4" />
            </Button>
            {rows.length > 1 && (
              <Button type="button" variant="ghost" size="icon" disabled={disabled} aria-label={`Ukloni termin ${index + 1}`} onClick={() => onChange(rows.filter((item) => item.key !== row.key))}>
                <Trash2 className="size-4" />
              </Button>
            )}
          </div>
          <div className="flex flex-col gap-1.5 sm:col-span-2">
            <Label htmlFor={scheduleFieldId(uid, row.key, "endDate")}>Datum završetka <span className="font-normal text-muted-foreground">(za višednevne događaje)</span></Label>
            <Input
              id={scheduleFieldId(uid, row.key, "endDate")}
              type="date"
              {...fieldA11y(scheduleFieldId(uid, row.key, "endDate"), errors)}
              value={row.endDate ?? ""}
              min={row.date || undefined}
              disabled={disabled}
              onChange={(event) => update(row.key, { endDate: event.target.value || undefined })}
            />
            {err(scheduleFieldId(uid, row.key, "endDate"))}
          </div>
          {(row.endDate || row.endTime) && (
            <div className="flex items-end pb-1 sm:col-span-2">
              <Button type="button" variant="ghost" size="sm" disabled={disabled} onClick={() => clearEnd(row.key)}>
                <X className="size-4" /> Ukloni završetak
              </Button>
            </div>
          )}
        </div>
      ))}
      <div>
        <Button type="button" variant="outline" size="sm" disabled={disabled} onClick={() => onChange([...rows, emptyScheduleRow()])}>
          <Plus className="size-4" /> Dodaj datum/vrijeme
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">Završetak raniji od početka računa se kao sljedeći dan.</p>
    </div>
  )
}
