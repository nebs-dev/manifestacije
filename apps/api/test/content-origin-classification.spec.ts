import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

/**
 * Which model calls may ever carry free text to Langfuse is decided by the
 * `contentOrigin` each call site declares (see `capturesContentFor`).
 * TypeScript makes every call declare one, but not the right one. This pins
 * each operation's classification, so a call that starts reading stored or
 * automated text, or someone else's, as "request_input" (the only capturable
 * origin), or a new
 * model call nobody classified, fails here, in the default suite CI runs.
 */
const EXPECTED: Record<string, string> = {
  // What an organizer account typed or uploaded itself; a URL means a page
  // someone else wrote was fetched and read with it.
  "organizer.submission": 'sourceUrl ? "third_party" : "request_input"',
  // What an admin account typed, pasted or uploaded itself in this request
  // (text, screenshots, a poster; bulk posters use the same call). Nothing
  // is fetched, so it is the operator's own submission, as an organizer's is.
  "admin.manual_source": '"request_input"',
  // Someone else's words: a page fetched from a URL.
  "admin.parse_url": '"third_party"',
  // Text read back from the database: may be anyone's.
  "admin.source_reparse": '"stored_source"',
  "admin.event_supplement": '"stored_source"',
  // Automated ingestion and scripts, whoever starts them ("Run now" included).
  "monitored_source.listing": '"automated"',
  "monitored_source.subpages": '"automated"',
  "monitored_source.event_page": '"automated"',
  "monitored_source.enrich": '"automated"',
  "eval.extraction": '"automated"',
};

const SRC = join(__dirname, "..", "src");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return path.endsWith(".ts") && !path.endsWith(".spec.ts") ? [path] : [];
  });
}

/** Every `telemetry: { ... }` object literal in the API source, brace-matched. */
function telemetryLiterals(): { file: string; text: string }[] {
  const found: { file: string; text: string }[] = [];
  for (const file of sourceFiles(SRC)) {
    const code = readFileSync(file, "utf8");
    let from = 0;
    for (;;) {
      const start = code.indexOf("telemetry: {", from);
      if (start < 0) break;
      let depth = 0;
      let end = start + "telemetry: ".length;
      for (; end < code.length; end++) {
        if (code[end] === "{") depth++;
        else if (code[end] === "}" && --depth === 0) break;
      }
      found.push({ file: relative(SRC, file), text: code.slice(start, end + 1) });
      from = end;
    }
  }
  return found;
}

describe("content origin of every model call", () => {
  const literals = telemetryLiterals();

  it("finds the model calls it pins", () => {
    expect(literals.length).toBeGreaterThanOrEqual(Object.keys(EXPECTED).length);
  });

  it("classifies each operation exactly as approved, and leaves none unclassified", () => {
    const actual: Record<string, string> = {};
    for (const { file, text } of literals) {
      const operation = /operation: "([^"]+)"/.exec(text)?.[1];
      // The origin expression as written: a literal, or a condition on the request.
      const origin = /contentOrigin: ([^,}]+?)\s*[,}]/.exec(text)?.[1];
      // A model call without an operation name could not be pinned here.
      expect({ file, text, hasOperation: operation !== undefined }).toEqual({ file, text, hasOperation: true });
      expect({ operation, origin: origin ?? "missing" }).toEqual({ operation, origin: EXPECTED[operation!] ?? "unclassified: add it to EXPECTED after deciding" });
      actual[operation!] = origin!;
    }
    expect(actual).toEqual(EXPECTED);
  });
});
