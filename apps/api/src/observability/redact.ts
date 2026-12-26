/**
 * Redaction applied to everything that leaves the process for a monitoring
 * service. It is a second line of defence: the first is
 * never attaching request bodies, headers or screenshots at all.
 */

const MAX_STRING = 4000;

const PATTERNS: [RegExp, string][] = [
  // data: URIs and long base64 runs: screenshots, posters, file uploads.
  [/data:[a-z]+\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=\s]+/gi, "[base64 removed]"],
  [/[A-Za-z0-9+/]{200,}={0,2}/g, "[base64 removed]"],
  // Credentials.
  [/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [Filtered]"],
  [/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\b/g, "[jwt]"],
  [/\b(sk-ant-[A-Za-z0-9_-]+|sk-lf-[A-Za-z0-9-]+|pk-lf-[A-Za-z0-9-]+|re_[A-Za-z0-9_]{16,}|sk-[A-Za-z0-9]{20,})\b/g, "[key]"],
  [/((?:api[_-]?key|secret|password|token|signature)["']?\s*[:=]\s*["']?)[^"'\s&,}]+/gi, "$1[Filtered]"],
  // Personal data.
  // A contact line names a person ("Kontakt: Ivana Horvat, 091 …"). Names
  // cannot be told from performers' names in general; contact lines can.
  [/(^|[\n.;]\s*)(kontakt(?:\s+osoba)?|kontakt\s+za\s+medije|informacije|info|prijave|rezervacije|contact)\s*[:\-–][^\n]*/gim, "$1[kontakt uklonjen]"],
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[email]"],
  // Not a request ID (a UUID) that happens to start with 0 and seven more digits.
  [/(?!0\d{7}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}\b)(?:\+385|00385|\b0)\s?\(?\d{1,2}\)?[\s/-]?\d{3}[\s/-]?\d{3,4}\b/g, "[phone]"],
];

export function redactString(value: string, maxLength = MAX_STRING): string {
  let out = value;
  for (const [pattern, replacement] of PATTERNS) out = out.replace(pattern, replacement);
  return out.length > maxLength ? `${out.slice(0, maxLength)}…[truncated ${out.length - maxLength} chars]` : out;
}

/** Deep copy with every string redacted. Cycles and depth are bounded. */
export function redactDeep<T>(value: T, depth = 0, seen = new WeakSet<object>(), maxLength = MAX_STRING): T {
  if (typeof value === "string") return redactString(value, maxLength) as T;
  if (value === null || typeof value !== "object") return value;
  if (depth > 8 || seen.has(value as object)) return "[…]" as T;
  seen.add(value as object);
  if (Array.isArray(value)) return value.slice(0, 200).map((v) => redactDeep(v, depth + 1, seen, maxLength)) as T;
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
    out[key] = /authorization|cookie|password|secret|token|api[_-]?key|base64|screenshot/i.test(key)
      ? "[Filtered]"
      : redactDeep(v, depth + 1, seen, maxLength);
  }
  return out as T;
}
