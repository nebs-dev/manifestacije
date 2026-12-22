export const MAX_CARD_CATEGORIES = 2

export function hiddenCategoriesLabel(n: number): string {
  if (n <= 0) return ""
  const mod10 = n % 10
  const mod100 = n % 100
  if (mod10 === 1 && mod100 !== 11) return `još ${n} kategorija`
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return `još ${n} kategorije`
  return `još ${n} kategorija`
}

/** At most two chips on a card; the rest collapse into "+n". */
export function visibleCardCategories<T>(categories: T[], max = MAX_CARD_CATEGORIES) {
  const shown = categories.slice(0, max)
  const hidden = Math.max(0, categories.length - shown.length)
  return { shown, hidden, hiddenLabel: hiddenCategoriesLabel(hidden) }
}
