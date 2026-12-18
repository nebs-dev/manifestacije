import type { WorkflowRequest } from "./workflow-events";

/**
 * What @TrackWorkflow handlers record about their input and result: shapes,
 * counts and flags, never the text, URL or image itself. safeProperties
 * still filters whatever these return.
 */

export const adminChannel = () => ({ channel: "admin" });
export const organizerChannel = () => ({ channel: "organizer" });

/** The file's size and type, from multer; not its name, which can be anything. */
export function imageUpload(req: WorkflowRequest) {
  return {
    file_bytes: typeof req.file?.size === "number" ? req.file.size : undefined,
    file_type: typeof req.file?.mimetype === "string" && /^image\/[a-z0-9.+-]{1,30}$/.test(req.file.mimetype) ? req.file.mimetype : undefined,
  };
}

const filled = (value: unknown) => typeof value === "string" && value.trim().length > 0;

/** Which kinds of input a source to be parsed came with. */
export function sourceInput(req: WorkflowRequest) {
  const body = req.body ?? {};
  const images = Array.isArray(body.screenshots) ? body.screenshots.length : filled(body.screenshotBase64) ? 1 : 0;
  return {
    image_count: images,
    has_text: filled(body.rawText) || filled(body.text),
    has_url: filled(body.sourceUrl),
    has_context_hint: filled(body.contextHint),
    use_llm: typeof body.useLlm === "boolean" ? body.useLlm : undefined,
  };
}

/** How many event candidates the parser produced. */
export function sourceResult(result: any) {
  const candidates = result?.parsedJson?.candidates ?? result?.candidates;
  return {
    candidates_found: Array.isArray(candidates) ? candidates.length : undefined,
    confidence: typeof result?.confidence === "number" ? Math.round(result.confidence * 100) / 100 : undefined,
  };
}
