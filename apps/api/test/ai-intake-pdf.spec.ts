import { PDF_LIMITS, readPdf, textWindows } from "../src/ai-intake/pdf-document";
import { makePdf } from "./fixtures/make-pdf";

const programmeLine = (n: number) => `Koncert broj ${n}, subota 20. prosinca 2099. u 19:30, Gradska dvorana, ulaz slobodan`;

describe("reading a PDF programme", () => {
  it("reads every page of a text PDF and keeps every line, in windows that never cut a page", async () => {
    const pages = [[1, 2, 3, 4].map(programmeLine), [5, 6, 7, 8].map(programmeLine), [9, 10, 11, 12].map(programmeLine)];
    const reading = await readPdf(makePdf(pages));
    expect(reading).toMatchObject({ pageCount: 3, readMode: "text" });
    const all = reading.windows.join("\n");
    for (let n = 1; n <= 12; n++) expect(all).toContain(`Koncert broj ${n},`);
    expect(all).toContain("[Stranica 3]");
    expect(reading.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("sends a PDF without a usable text layer (a scan) to the model as a document", async () => {
    const reading = await readPdf(makePdf([[""], ["."]]));
    expect(reading).toMatchObject({ pageCount: 2, readMode: "document", windows: [] });
  });

  it("refuses a file that is not a PDF, an empty one, and a broken one, each with its reason", async () => {
    await expect(readPdf(Buffer.from("hello"))).rejects.toThrow("nije PDF");
    await expect(readPdf(Buffer.alloc(0))).rejects.toThrow("prazan");
    await expect(readPdf(Buffer.from("%PDF-1.4\nthis is not really a pdf"))).rejects.toThrow("nije moguće pročitati");
  });

  it("refuses a PDF over the page limit instead of reading part of it", async () => {
    const pages = Array.from({ length: PDF_LIMITS.maxPages + 1 }, (_, i) => [programmeLine(i)]);
    await expect(readPdf(makePdf(pages))).rejects.toThrow(`najviše je ${PDF_LIMITS.maxPages}`);
  });

  it("refuses a file over the size limit before reading it", async () => {
    const big = Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(PDF_LIMITS.maxBytes)]);
    await expect(readPdf(big)).rejects.toThrow("prevelik");
  });

  it("refuses a text programme longer than the windows one submission may use, rather than cutting it", async () => {
    const longPage = Array.from({ length: 60 }, (_, i) => programmeLine(i)).concat(Array(60).fill("x".repeat(90)));
    const pages = Array.from({ length: 30 }, () => longPage);
    await expect(readPdf(makePdf(pages))).rejects.toThrow("ništa se ne skraćuje");
  });
});

describe("text windows", () => {
  it("packs pages into windows under the limit and splits only a page longer than a window", () => {
    // Letters that do not occur in the "[Stranica n]" page headers.
    const windows = textWindows(["q".repeat(30), "w".repeat(30), "z".repeat(120)], 100);
    expect(windows.every((w) => w.length <= 100)).toBe(true);
    const joined = windows.join("");
    expect(joined.match(/q/g)).toHaveLength(30);
    expect(joined.match(/w/g)).toHaveLength(30);
    expect(joined.match(/z/g)).toHaveLength(120);
    // The two short pages share a window; the long one is split.
    expect(windows[0]).toContain("q");
    expect(windows[0]).toContain("w");
  });
});

describe("long pasted text", () => {
  it("is split at blank lines into windows under the limit, keeping every paragraph", () => {
    const { textChunks } = jest.requireActual("../src/ai-intake/pdf-document");
    const paragraphs = Array.from({ length: 50 }, (_, i) => `Događaj ${i + 1}: ${"opis ".repeat(30)}`);
    const chunks: string[] = textChunks(paragraphs.join("\n\n"), 1000);
    expect(chunks.every((c) => c.length <= 1000)).toBe(true);
    for (let i = 1; i <= 50; i++) expect(chunks.join("\n")).toContain(`Događaj ${i}:`);
  });
});
