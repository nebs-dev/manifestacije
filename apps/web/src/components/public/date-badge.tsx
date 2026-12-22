import { dateBadgeLabels } from "./event-card-display"
import { cn } from "@/lib/utils"

interface DateBadgeProps {
  date: string
  size?: "sm" | "md" | "lg"
  className?: string
}

export function DateBadge({ date, size = "md", className }: DateBadgeProps) {
  const { day, month, full } = dateBadgeLabels(date)

  const sizes = {
    sm: "h-11 w-11 rounded-xl",
    md: "h-14 w-14 rounded-2xl",
    lg: "h-20 w-20 rounded-2xl",
  }
  const dayText = {
    sm: "text-base",
    md: "text-xl",
    lg: "text-3xl",
  }

  return (
    <time
      dateTime={date}
      className={cn(
        "flex flex-col items-center justify-center bg-card text-card-foreground shadow-poster",
        sizes[size],
        className,
      )}
    >
      <span className="sr-only">{full}</span>
      <span aria-hidden className={cn("font-heading font-bold leading-none", dayText[size])}>
        {day}
      </span>
      <span aria-hidden className="mt-0.5 text-[0.7rem] font-semibold tracking-wide text-accent-foreground/80">
        {month}
      </span>
    </time>
  )
}
