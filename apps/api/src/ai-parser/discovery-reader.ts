import Anthropic from "@anthropic-ai/sdk";
import { BadGatewayException, BadRequestException, Injectable, Logger, ServiceUnavailableException } from "@nestjs/common";
import type { DocumentBlockParam, ImageBlockParam, TextBlockParam } from "@anthropic-ai/sdk/resources/messages/messages";
import { MODEL_PRICING_USD_PER_MTOK, startExtractionTrace, type AiTelemetry } from "../observability/ai-trace";
import { zagrebDateKey } from "../common/zagreb-time";
import { createHash } from "node:crypto";

/**
 * What automated discovery asks a model, and nothing more: when and where an
 * announcement takes place that the page's own structure did not say.
 *
 * Apart from the editors' extraction (`parseBatchWithLlm`) on purpose. That
 * one reads anything an editor brings and writes the whole card; here the
 * title, text, link and picture are already known, so the model gets short
 * fragments and answers with quotes. Every quote is checked against the
 * fragment by the caller, so nothing it makes up can become a date or a price.
 */
export const DISCOVERY_MODELS = ["claude-haiku-4-5", "claude-haiku-5-5"] as const;
/** Discovery's own setting; the editors' model is not touched by it. An unknown name is ignored: no typing error may buy a dearer model. */
export const discoveryModel = (): (typeof DISCOVERY_MODELS)[number] => DISCOVERY_MODELS.find((name) => name === process.env.DISCOVERY_AI_MODEL) ?? DISCOVERY_MODELS[0];

/** `another`: what the text dates is not what its title names, so the event goes by the name the text gives it. Not part of the question. */
export type Fragment = {
  title?: string; text: string; published?: string; another?: boolean;
  /** The title stands for what a house has on: each event goes by its own name. Not part of the question either. */
  several?: boolean;
  /** The passage the text was taken from, where evenings that have been were left out of it: its answer is kept under this, so that it holds tomorrow too. Never sent. */
  passage?: string;
};
export type FragmentEvent = { title: string; date: string; time: string; until: string; place: string; price: string; free: string };
/** Per fragment: the events in it, none, or null when the reply did not get that far. */
export type FragmentReading = FragmentEvent[] | null;
/** Whether a 400 is about the file itself. Anything else (credit, a spending limit, the request) says nothing about it, and it is asked again. */
const isAboutAccount = (error: unknown) => /credit|billing|balance|quota|limit|spend/i.test(error instanceof Error ? error.message : "");
const isAboutFile = (error: unknown) => /image|pdf|document|media|base64|too large|page/i.test(error instanceof Error ? error.message : "");
/** Which call an answer came from, so an editor's later decision can be told about it. */
export type AiCall = { traceId: string; observationId?: string; model: string };

/** More than this in one text, or one file, are asked for no further; the check then says that it read a part. */
const MAX_EVENTS = 12;
const MAX_FILE_EVENTS = 28;
const PROMPT = `Dobivaš numerirane odlomke hrvatskih najava. Za svaki odlomak reci najavljuje li događaj koji javnost može posjetiti i kada je.
Pravila:
- Navodi prepiši doslovno iz odlomka, najkraće što može. Čega nema, ostavi "".
- date: dan održavanja ("27. prosinca"), ne dan objave, rok prijave ni početak prodaje. time: sat početka. until: zadnji dan, samo za raspon.
- place: dvorana, trg ili ustanova. price: cijena ulaznice. free: riječi da je ulaz slobodan. Cijena i ulaz moraju se odnositi baš na taj događaj, ne na drugi iz istog odlomka.
- title: naziv događaja bez datuma i mjesta.
- Više događaja ili termina u odlomku: zaseban zapis za svaki. Najviše ${MAX_EVENTS} po odlomku, prvo najskoriji.
- Natječaji, odluke, obavijesti, čestitke, izvještaji o održanom i pregledi drugih događanja nisu događaji: upiši n u none.`;

const text = { type: "string" } as const;
const SCHEMA = {
  type: "object", additionalProperties: false, required: ["events", "none"],
  properties: {
    events: { type: "array", items: { type: "object", additionalProperties: false, required: ["n", "title", "date", "time", "until", "place", "price", "free"], properties: { n: { type: "integer" }, title: text, date: text, time: text, until: text, place: text, price: text, free: text } } },
    none: { type: "array", items: { type: "integer" } },
  },
};
export const DISCOVERY_PROMPT_VERSION = createHash("sha256").update(PROMPT).update(JSON.stringify(SCHEMA)).digest("hex").slice(0, 12);

export const MAX_FRAGMENTS = 8;
export const FRAGMENT_CHARS = 2_400;
const TOKENS_PER_EVENT = 130;
/** A poster, or a programme that was scanned. */
export type VisualFile = { base64: string; mediaType: string; pages?: number };
const pagesOf = (file: VisualFile) => Math.max(1, file.pages ?? 1);
/** Room for one fragment to name all it may, and the others a couple of events each. A picture may be a whole month's programme. */
const outputLimit = (fragments: number, file?: VisualFile) => 200 + TOKENS_PER_EVENT * (file ? MAX_FILE_EVENTS : MAX_EVENTS + (fragments - 1) * 2);
/** Croatian runs at about 2.6 characters a token on these models; 2 is on the safe side of that. */
const CHARS_PER_TOKEN = 2;
/** The dearest an image can be, by the providers' limit per picture. */
const IMAGE_TOKENS = { "claude-haiku-4-5": 1_600, "claude-haiku-5-5": 4_800 } as const;
/** A page of a PDF is sent as its picture and its text. */
const PDF_PAGE_TEXT_TOKENS = 3_000;

const promptFor = (fragments: Fragment[]) => fragments.map((item, index) => `[${index + 1}]${item.published ? ` (objavljeno ${item.published})` : ""}${item.title ? ` ${item.title}` : ""}\n${item.text.slice(0, FRAGMENT_CHARS)}`).join("\n\n");

/** The most one request can cost at list price: all of its input, and every token it may answer with. */
export function requestCeilingUsd(fragments: Fragment[], file?: VisualFile): number {
  const model = discoveryModel(), price = MODEL_PRICING_USD_PER_MTOK[model];
  const input = (PROMPT.length + JSON.stringify(SCHEMA).length + promptFor(fragments).length + 200) / CHARS_PER_TOKEN + (file ? pagesOf(file) * (IMAGE_TOKENS[model] + (file.mediaType === "application/pdf" ? PDF_PAGE_TEXT_TOKENS : 0)) : 0);
  return (input * price.input + outputLimit(fragments.length, file) * price.output) / 1e6;
}

/** The provider said no before doing the work. Anything else may have been billed. */
export class NotBilledError extends ServiceUnavailableException {}

@Injectable()
export class DiscoveryReader {
  private readonly logger = new Logger(DiscoveryReader.name);

  async read(fragments: Fragment[], { file, telemetry, sourceUrl = "", now = new Date() }: { file?: VisualFile; telemetry?: AiTelemetry; sourceUrl?: string; now?: Date } = {}): Promise<{ readings: FragmentReading[]; partial: boolean[]; ai?: AiCall }> {
    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) throw new NotBilledError("AI parsiranje nije konfigurirano. Obratite se administratoru.");
    const model = discoveryModel(), maxTokens = outputLimit(fragments.length, file);
    const prompt = `Danas je ${zagrebDateKey(now)}.\n\n${promptFor(fragments)}`;
    const content: (DocumentBlockParam | ImageBlockParam | TextBlockParam)[] = [
      ...(!file ? [] : file.mediaType === "application/pdf" ? [{ type: "document" as const, source: { type: "base64" as const, media_type: "application/pdf" as const, data: file.base64 } }]
        : [{ type: "image" as const, source: { type: "base64" as const, media_type: file.mediaType as "image/jpeg", data: file.base64 } }]),
      { type: "text", text: file ? `${prompt}\n\nPrilog je plakat ili program uz odlomak 1; navode prepiši iz njega. Iz priloga navedi do ${MAX_FILE_EVENTS} događaja.` : prompt },
    ];
    const trace = startExtractionTrace({ telemetry, inputKind: !file ? "text" : file.mediaType === "application/pdf" ? "document" : "screenshot", model, promptVersion: DISCOVERY_PROMPT_VERSION, modelParameters: { max_tokens: maxTokens, sdk_max_retries: 0, timeout_ms: 60_000 }, promptText: prompt, images: file && file.mediaType !== "application/pdf" ? [file] : [], sourceUrl });
    // No retry of its own: a second attempt would be a second bill nobody reserved.
    const response = await new Anthropic({ apiKey, timeout: 60_000, maxRetries: 0 }).messages.create({
      model, max_tokens: maxTokens, system: PROMPT, messages: [{ role: "user", content }],
      // Only the answer is wanted; the older model has no such thinking to turn off.
      ...(model === "claude-haiku-5-5" ? { thinking: { type: "disabled" as const } } : {}),
      output_config: { format: { type: "json_schema" as const, schema: SCHEMA } },
    }).catch((error: unknown) => {
      const status = error && typeof error === "object" && "status" in error && typeof error.status === "number" ? error.status : undefined;
      this.logger.error(`AI provider request failed (HTTP ${status ?? "unavailable"})`);
      trace.failed(`AI provider request failed (HTTP ${status ?? "unavailable"})`, { providerStatus: status });
      // A file can be broken or too big, and stays so. A text may be refused for what it says; the caller finds out by asking for the others alone.
      if (file ? status === 413 || (status === 400 && isAboutFile(error)) : status === 400 && !isAboutAccount(error)) throw new BadRequestException("AI nije mogao obraditi sadržaj.");
      if (status && status < 500) throw new NotBilledError("AI parsiranje trenutačno nije dostupno.");
      throw new ServiceUnavailableException("AI parsiranje trenutačno nije dostupno. Pokušajte ponovno kasnije.");
    });
    const reply = response.content.find((block) => block.type === "text");
    const parsed = reply && "text" in reply ? parseReply(reply.text) : null;
    if (!parsed || response.stop_reason === "refusal") {
      trace.failed(response.stop_reason === "refusal" ? "refusal" : "unreadable model JSON", { usage: response.usage });
      throw new BadGatewayException("AI nije vratio čitljiv rezultat.");
    }
    trace.succeeded({ rawOutput: reply && "text" in reply ? reply.text : "", stopReason: response.stop_reason, structuredOutputFallback: false, usage: response.usage, parseMode: parsed.whole ? "strict" : "salvaged", candidates: parsed.events.map((event) => ({ title: event.title, venueName: event.place, dateText: event.date, timeText: event.time })) });
    const answered = new Set([...parsed.none, ...parsed.events.map((event) => event.n)]);
    // Cut off in the middle: the last fragment may have had more to say, and the ones after it nothing at all.
    const cut = parsed.whole ? 0 : parsed.events[parsed.events.length - 1].n;
    // When that leaves nothing, asking again would end the same way: what it finished is kept, as a part.
    if (answered.size > 1) answered.delete(cut);
    // A text the answer passes over was not read. Asked alone the next time, silence is an answer.
    const readings = fragments.map((_fragment, index) => (answered.has(index + 1) || (parsed.whole && fragments.length === 1) ? parsed.events.filter((event) => event.n === index + 1).map(({ n: _n, ...event }) => event) : null));
    const partial = readings.map((events, index) => (events?.length ?? 0) >= (file ? MAX_FILE_EVENTS : MAX_EVENTS) || (events !== null && index + 1 === cut));
    return { readings, partial, ...(trace.traceId ? { ai: { traceId: trace.traceId, observationId: trace.observationId, model } } : {}) };
  }
}

type Reply = { events: (FragmentEvent & { n: number })[]; none: number[]; whole: boolean };
/** The reply, or the events it finished before it was cut off. */
export function parseReply(raw: string): Reply | null {
  try { const { events, none } = JSON.parse(raw) as Reply; return { events: events ?? [], none: none ?? [], whole: true }; } catch { /* cut off */ }
  const events = [...raw.matchAll(/\{[^{}]*"n"\s*:\s*\d+[^{}]*\}/g)].flatMap(([item]) => { try { return [JSON.parse(item) as Reply["events"][number]]; } catch { return []; } });
  return events.length ? { events, none: [], whole: false } : null;
}
