import { safeExternalUrl } from "@/lib/safe-url"

/**
 * Event descriptions (EVT-03) are plain text with a small Markdown subset:
 *   **bold**, *italic*, [text](https://link), bare https:// links,
 *   "- item" / "1. item" lists, blank lines between paragraphs.
 * Legacy plain-text descriptions are valid input unchanged. Nothing here ever
 * produces HTML strings: renderers turn these nodes into React elements, and
 * links are kept only when safeExternalUrl accepts them.
 */
export type Inline =
  | { type: "text"; text: string }
  | { type: "strong"; children: Inline[] }
  | { type: "em"; children: Inline[] }
  | { type: "link"; href: string; children: Inline[] }

export type Block =
  | { type: "p"; lines: Inline[][] }
  | { type: "ul"; items: Inline[][] }
  | { type: "ol"; items: Inline[][] }

const BULLET = /^\s*[-*•]\s+/
const NUMBERED = /^\s*\d{1,3}[.)]\s+/
const BARE_URL = /^https?:\/\/[^\s<>()\[\]]+/i

export function parseRichText(source: string | null | undefined): Block[] {
  if (!source) return []
  return source
    .replace(/\r\n?/g, "\n")
    .split(/\n[ \t]*\n+/)
    .map((block) => block.split("\n").filter((line) => line.trim() !== ""))
    .filter((lines) => lines.length > 0)
    .flatMap((lines): Block[] => {
      // Consecutive list lines form a list even without a blank line before
      // them ("Program:" followed by "- item" lines), as people usually write.
      const blocks: Block[] = []
      for (const line of lines) {
        const kind = BULLET.test(line) ? "ul" : NUMBERED.test(line) ? "ol" : "p"
        const last = blocks.at(-1)
        if (kind === "p") {
          if (last?.type === "p") last.lines.push(parseInline(line))
          else blocks.push({ type: "p", lines: [parseInline(line)] })
        } else {
          const item = parseInline(line.replace(kind === "ul" ? BULLET : NUMBERED, ""))
          if (last?.type === kind) last.items.push(item)
          else blocks.push({ type: kind, items: [item] })
        }
      }
      return blocks
    })
}

export function parseInline(text: string): Inline[] {
  const out: Inline[] = []
  let buffer = ""
  const flush = () => { if (buffer) { out.push({ type: "text", text: buffer }); buffer = "" } }
  let i = 0
  while (i < text.length) {
    const rest = text.slice(i)
    if (rest[0] === "\\" && /[*\[\]\\_]/.test(rest[1] ?? "")) { buffer += rest[1]; i += 2; continue }
    if (rest.startsWith("**")) {
      const end = text.indexOf("**", i + 2)
      if (end > i + 2) { flush(); out.push({ type: "strong", children: parseInline(text.slice(i + 2, end)) }); i = end + 2; continue }
    }
    if (rest[0] === "*" && rest[1] && rest[1] !== " " && rest[1] !== "*") {
      const end = findItalicEnd(text, i + 1)
      if (end > 0) { flush(); out.push({ type: "em", children: parseInline(text.slice(i + 1, end)) }); i = end + 1; continue }
    }
    if (rest[0] === "[") {
      const link = /^\[([^\]\n]+)\]\(([^)\s]+)\)/.exec(rest)
      if (link) {
        flush()
        const href = safeExternalUrl(link[2], { allowContactLinks: true })
        const children = parseInline(link[1])
        if (href) out.push({ type: "link", href, children })
        else out.push(...children)
        i += link[0].length
        continue
      }
    }
    if ((rest[0] === "h" || rest[0] === "H") && (i === 0 || /[\s(]/.test(text[i - 1]))) {
      const url = BARE_URL.exec(rest)
      if (url) {
        const raw = url[0].replace(/[.,;:!?'"]+$/, "")
        const href = safeExternalUrl(raw)
        if (href) { flush(); out.push({ type: "link", href, children: [{ type: "text", text: raw }] }); i += raw.length; continue }
      }
    }
    buffer += rest[0]
    i += 1
  }
  flush()
  return out
}

function findItalicEnd(text: string, from: number): number {
  for (let j = from + 1; j < text.length; j++) {
    if (text[j] === "*" && text[j - 1] !== " " && text[j - 1] !== "\\" && text[j + 1] !== "*") return j
  }
  return -1
}

function inlineToPlain(nodes: Inline[]): string {
  return nodes.map((node) => node.type === "text" ? node.text : inlineToPlain(node.children)).join("")
}

/** Readable plain text for cards, meta descriptions, JSON-LD, calendar files and notifications. */
export function richTextToPlain(source: string | null | undefined): string {
  return parseRichText(source).map((block) => {
    if (block.type === "p") return block.lines.map(inlineToPlain).join("\n")
    return block.items.map((item, index) => `${block.type === "ol" ? `${index + 1}.` : "•"} ${inlineToPlain(item)}`).join("\n")
  }).join("\n\n")
}

const SUMMARY_INPUT_LIMIT = 4000

/**
 * Single-line plain-text summary for cards, rails, meta descriptions and JSON-LD.
 *
 * Event descriptions are plain text with a small Markdown subset, but imported
 * or pasted text also carries markup the renderer never understood: unbalanced
 * `**`, `#` headings, `>` quotes, backticks, `__x__`, images. richTextToPlain
 * only resolves the balanced subset it parses, so leftovers used to reach the
 * card as raw `** 🌟 POZIVNICA …`. This strips them too. Emojis are text and
 * are kept; only the markup around them goes.
 */
export function richTextSummary(source: string | null | undefined, max = 300): string {
  if (!source) return ""
  // A summary needs only the start of the text, and the cleanup regexes below
  // scan per position: bounding the input keeps a pathological description
  // (tens of thousands of stray markers) from costing real CPU on a request.
  const head = source.length > SUMMARY_INPUT_LIMIT ? source.slice(0, SUMMARY_INPUT_LIMIT) : source
  let text = richTextToPlain(
    head
      // images and links (also unsafe or oddly nested URLs) -> their text
      .replace(/!\[([^\]\n]*)\]\((?:[^()\s]|\([^)\s]*\))*\)/g, "$1")
      .replace(/\[([^\]\n]+)\]\((?:[^()\s]|\([^)\s]*\))*\)/g, "$1"),
  )
  text = text
    // line-leading block markup
    .replace(/^[ \t]*#{1,6}[ \t]+/gm, "")
    .replace(/^[ \t]*(?:>[ \t]?)+/gm, "")
    // emphasis markers that are not part of a word: runs of * or ~~, __x__
    .replace(/\*{2,}/g, "")
    .replace(/(^|\s)\*+(?=\s|$)/g, "$1")
    .replace(/(^|[^\w*])\*(?=[^\s*])([^*\n]*?[^\s*])\*(?=$|[^\w*])/g, "$1$2")
    .replace(/~~/g, "")
    .replace(/(^|[^\w])_{1,2}(?=\S)([^_\n]*?\S)_{1,2}(?=$|[^\w])/g, "$1$2")
    .replace(/`+/g, "")
    // invisible characters that survive copy-paste
    .replace(/[\u200B\u200C\u2060\uFEFF]/g, "")

  // list markers produced by richTextToPlain: keep "•" only between items
  text = text.replace(/^[ \t]*(?:•|\d{1,3}\.)[ \t]+/gm, "• ")
  text = text.replace(/\s+/g, " ").trim().replace(/^•\s*/, "")

  const chars = Array.from(text)
  if (chars.length <= max) return text
  return `${chars.slice(0, max - 1).join("").trimEnd()}…`
}
