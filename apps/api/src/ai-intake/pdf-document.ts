import { createHash } from "crypto";
import { spawn } from "child_process";
import { BadRequestException } from "@nestjs/common";

/**
 * Limits of a PDF programme handed to AI-first creation. Each is a refusal,
 * never a silent cut: a programme read in part and presented as complete
 * would lose events nobody knows are missing.
 */
export const PDF_LIMITS = {
  /** Bytes of the uploaded file. */
  maxBytes: 10 * 1024 * 1024,
  /** Pages of any PDF accepted at all. */
  maxPages: 40,
  /** Pages sent to the model as a document (a scan): every page costs image tokens. */
  maxVisualPages: 12,
  /** Characters of extracted text read in one model call. */
  windowChars: 20_000,
  /** Model calls one PDF may cost when read as text. */
  maxWindows: 4,
  /** Below this many characters per page the text layer is not trusted (a scan, or text drawn as curves). */
  minCharsPerPage: 120,
} as const;

export type PdfReading = {
  pageCount: number;
  sizeBytes: number;
  sha256: string;
  /** "text": the text layer is read and sent in windows; "document": the PDF itself goes to the model. */
  readMode: "text" | "document";
  /** One entry per model call when `readMode` is "text". */
  windows: string[];
  textChars: number;
};

/**
 * The reader runs in its own short-lived Node process: the file is untrusted,
 * and a malformed PDF that makes pdf.js spin or swell must cost that process,
 * not the API. It gets the bytes on stdin, no environment (no secrets), a
 * memory cap and a deadline, and answers with page texts or an error code.
 */
const READER_SOURCE = `
const chunks = [];
process.stdin.on("data", (c) => chunks.push(c));
process.stdin.on("end", async () => {
  const out = (value) => process.stdout.write(JSON.stringify(value));
  try {
    const { PDFParse } = require(process.argv[1]);
    const parser = new PDFParse({ data: new Uint8Array(Buffer.concat(chunks)) });
    const info = await parser.getInfo();
    if (info.total > Number(process.argv[2])) { out({ pageCount: info.total }); return; }
    const text = await parser.getText();
    out({ pageCount: info.total, pages: text.pages.map((page) => page.text || "") });
    await parser.destroy();
  } catch (error) {
    out({ error: /password/i.test(String(error && error.message)) ? "password" : "unreadable" });
  }
});`;
const READER_TIMEOUT_MS = 30_000;

type ReaderAnswer = { pageCount?: number; pages?: string[]; error?: "password" | "unreadable" | "timeout" };

function runReader(bytes: Buffer): Promise<ReaderAnswer> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--max-old-space-size=256", "-e", READER_SOURCE, require.resolve("pdf-parse"), String(PDF_LIMITS.maxPages)], {
      env: {}, stdio: ["pipe", "pipe", "ignore"], timeout: READER_TIMEOUT_MS,
    });
    const out: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.on("error", () => resolve({ error: "unreadable" }));
    child.on("close", (_code, signal) => {
      if (signal) return resolve({ error: "timeout" });
      try { resolve(JSON.parse(Buffer.concat(out).toString("utf8")) as ReaderAnswer); } catch { resolve({ error: "unreadable" }); }
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(bytes);
  });
}

/** A readable reason, for the person who uploaded the file. */
export class PdfRejected extends BadRequestException {}

/** Splits page texts into windows no longer than `limit`, never mid-page unless one page is longer. */
export function textWindows(pages: string[], limit: number = PDF_LIMITS.windowChars): string[] {
  const windows: string[] = [];
  let current = "";
  for (const [index, raw] of pages.entries()) {
    const page = `[Stranica ${index + 1}]\n${raw.trim()}`;
    if (page.length > limit) {
      if (current) { windows.push(current); current = ""; }
      for (let at = 0; at < page.length; at += limit) windows.push(page.slice(at, at + limit));
      continue;
    }
    if (current && current.length + page.length + 2 > limit) { windows.push(current); current = ""; }
    current = current ? `${current}\n\n${page}` : page;
  }
  if (current) windows.push(current);
  return windows;
}

/**
 * Long pasted text (or a listing's event pages) in windows, split at blank
 * lines where possible, so nothing past the model's input limit is dropped.
 */
export function textChunks(text: string, limit: number = PDF_LIMITS.windowChars): string[] {
  const chunks: string[] = [];
  let current = "";
  for (const block of text.split(/\n\s*\n/)) {
    const piece = block.trim();
    if (!piece) continue;
    if (piece.length > limit) {
      if (current) { chunks.push(current); current = ""; }
      for (let at = 0; at < piece.length; at += limit) chunks.push(piece.slice(at, at + limit));
      continue;
    }
    if (current && current.length + piece.length + 2 > limit) { chunks.push(current); current = ""; }
    current = current ? `${current}\n\n${piece}` : piece;
  }
  if (current) chunks.push(current);
  return chunks;
}

/**
 * Reads a PDF the way the extraction needs it. The file is untrusted: it is
 * checked by signature, parsed in a separate process (see READER_SOURCE), and
 * every limit is enforced before any model call. Its text is only ever data
 * in the model's prompt.
 */
export async function readPdf(bytes: Buffer): Promise<PdfReading> {
  if (bytes.length === 0) throw new PdfRejected("PDF je prazan.");
  if (bytes.length > PDF_LIMITS.maxBytes) throw new PdfRejected(`PDF je prevelik (najviše ${PDF_LIMITS.maxBytes / 1024 / 1024} MB).`);
  if (bytes.subarray(0, 1024).indexOf("%PDF-") === -1) throw new PdfRejected("Datoteka nije PDF.");

  const answer = await runReader(bytes);
  if (answer.error === "password") throw new PdfRejected("PDF je zaštićen lozinkom. Pošaljite PDF bez zaštite ili zalijepite tekst programa.");
  if (answer.error === "timeout") throw new PdfRejected("Čitanje PDF-a trajalo je predugo. Pošaljite manji PDF, sliku plakata ili zalijepite tekst programa.");
  if (answer.error || typeof answer.pageCount !== "number") throw new PdfRejected("PDF nije moguće pročitati. Pošaljite drugu datoteku, sliku plakata ili zalijepite tekst programa.");
  const pageCount = answer.pageCount;
  if (pageCount > PDF_LIMITS.maxPages) {
    throw new PdfRejected(`PDF ima ${pageCount} stranica; najviše je ${PDF_LIMITS.maxPages}. Pošaljite samo stranice s programom.`);
  }
  if (pageCount === 0) throw new PdfRejected("PDF nema nijednu stranicu.");
  const pages = answer.pages ?? [];

  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const textChars = pages.reduce((sum, page) => sum + page.replace(/\s+/g, "").length, 0);
  const reliableText = pageCount > 0 && textChars / pageCount >= PDF_LIMITS.minCharsPerPage;
  if (reliableText) {
    const windows = textWindows(pages);
    if (windows.length > PDF_LIMITS.maxWindows) {
      throw new PdfRejected(`Program je predug za jednu obradu (${pageCount} stranica teksta). Podijelite PDF na manje dijelove; ništa se ne skraćuje automatski.`);
    }
    return { pageCount, sizeBytes: bytes.length, sha256, readMode: "text", windows, textChars };
  }
  if (pageCount > PDF_LIMITS.maxVisualPages) {
    throw new PdfRejected(`Ovaj PDF je sken (${pageCount} stranica). Skenirani PDF može imati najviše ${PDF_LIMITS.maxVisualPages} stranica; pošaljite manje stranica ili fotografije plakata.`);
  }
  return { pageCount, sizeBytes: bytes.length, sha256, readMode: "document", windows: [], textChars };
}
