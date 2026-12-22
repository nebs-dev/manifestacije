import { richTextSummary } from "@/lib/rich-text"

/**
 * Plain-text excerpt for event cards: markup-free, whitespace collapsed,
 * emojis kept. The implementation lives next to the Markdown parser in
 * rich-text.ts so meta descriptions and JSON-LD share it.
 */
export function plainExcerpt(source: string | null | undefined, max = 220): string {
  return richTextSummary(source, max)
}
