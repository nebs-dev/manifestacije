import { pricingLabel } from "@/lib/pricing"
import { categoryName } from "@/lib/data"
import { cn } from "@/lib/utils"

export function CategoryBadge({
  category,
  label,
  className,
}: {
  category: string
  label?: string
  className?: string
}) {
  return (
    <span
      className={cn(
        "inline-flex items-center rounded-full border border-border bg-secondary px-2.5 py-1 text-xs font-medium text-secondary-foreground",
        className,
      )}
    >
      <span className="min-w-0 truncate">{label || categoryName(category)}</span>
    </span>
  )
}

/**
 * `clamp` keeps long price text ("40 eura po osobi za ciklus od četiri
 * radionice") on one line with an ellipsis, for cards; the full text stays in
 * the title attribute and on the detail page, which does not clamp.
 */
export function PriceBadge({
  free,
  price,
  className,
  clamp = false,
}: {
  free: boolean | null
  price?: string
  className?: string
  clamp?: boolean
}) {
  if (free) {
    return (
      <span
        className={cn(
          "inline-flex items-center rounded-full bg-accent px-2.5 py-1 text-xs font-semibold text-accent-foreground",
          className,
        )}
      >
        Besplatno
      </span>
    )
  }
  const label = pricingLabel(free, price)
  return (
    <span
      title={clamp ? label : undefined}
      className={cn(
        free === false ? "inline-flex items-center rounded-full bg-primary px-2.5 py-1 text-xs font-semibold text-primary-foreground" : "inline-flex items-center rounded-full bg-muted px-2.5 py-1 text-xs font-medium text-muted-foreground",
        // After the base classes, so `block` replaces `inline-flex`: an
        // ellipsis needs a block box, a flex container never shows one.
        clamp && "block max-w-full truncate",
        className,
      )}
    >
      {label}
    </span>
  )
}

export function MetaTag({
  children,
  className,
}: {
  children: React.ReactNode
  className?: string
}) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 rounded-full bg-muted px-2.5 py-1 text-xs font-medium text-muted-foreground",
        className,
      )}
    >
      {children}
    </span>
  )
}
