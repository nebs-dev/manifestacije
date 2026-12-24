import { classify, cleanupMode, hostedEvidence, scrubbedJson, type CleanupCandidate } from "../src/source-cleanup/source-cleanup.rules";

const now = new Date("2027-06-30T10:00:00Z");
const daysAgo = (n: number) => new Date(now.getTime() - n * 24 * 60 * 60 * 1000);
const intake = (channel: "organizer" | "admin", extra: Record<string, unknown> = {}) => ({ intake: { channel }, ...extra });
function source(over: Partial<CleanupCandidate> = {}): CleanupCandidate {
  return { parsedJson: intake("organizer"), eventId: null, createdAt: daysAgo(40), updatedAt: daysAgo(40), latestRunStatus: "failed", latestRunAt: daysAgo(40), linkedEventStatuses: [], sourceStatus: "NEEDS_REVIEW", ...over };
}

describe("source cleanup: which sources, and why not", () => {
  it("is off unless the environment says dry_run or apply", () => {
    expect(cleanupMode({})).toBe("off");
    expect(cleanupMode({ SOURCE_CLEANUP_MODE: "APPLY" })).toBe("apply");
    expect(cleanupMode({ SOURCE_CLEANUP_MODE: "dry_run" })).toBe("dry_run");
    expect(cleanupMode({ SOURCE_CLEANUP_MODE: "yes" })).toBe("off");
  });

  it("an unfinished submission is abandoned after 30 days without activity, not before", () => {
    expect(classify(source(), now)).toEqual({ eligible: true, rule: "abandoned" });
    expect(classify(source({ updatedAt: daysAgo(29) }), now)).toEqual({ eligible: false, reason: "recent_activity" });
    // A retry counts as activity even if the row itself was not touched.
    expect(classify(source({ latestRunAt: daysAgo(3) }), now)).toEqual({ eligible: false, reason: "recent_activity" });
  });

  it("an editor's source whose processing failed stays in the editors' queue until an editor handles it", () => {
    expect(classify(source({ parsedJson: intake("admin") }), now)).toEqual({ eligible: false, reason: "admin_review_pending" });
    expect(classify(source({ parsedJson: intake("admin"), sourceStatus: "REJECTED" }), now)).toEqual({ eligible: true, rule: "abandoned" });
    // An organizer's failed submission is theirs to finish; it is not an editor's queue.
    expect(classify(source(), now)).toEqual({ eligible: true, rule: "abandoned" });
  });

  it("never touches a source being processed, an editor's undecided queue, another kind of source, or one already cleaned", () => {
    expect(classify(source({ latestRunStatus: "running" }), now)).toEqual({ eligible: false, reason: "processing" });
    expect(classify(source({ parsedJson: intake("admin", { candidates: [{ title: "x" }] }) }), now)).toEqual({ eligible: false, reason: "admin_review_pending" });
    expect(classify(source({ parsedJson: { candidates: [] } }), now)).toEqual({ eligible: false, reason: "not_intake" });
    expect(classify(source({ parsedJson: intake("organizer", { cleanup: { at: "x" } }) }), now)).toEqual({ eligible: false, reason: "already_cleaned" });
  });

  it("a finished submission keeps what was sent for 12 months, and while an event from it waits for review", () => {
    const done = intake("organizer", { candidates: [{ _status: "created", _eventId: 5 }] });
    expect(classify(source({ parsedJson: done, createdAt: daysAgo(300) }), now)).toEqual({ eligible: false, reason: "not_old_enough" });
    expect(classify(source({ parsedJson: done, createdAt: daysAgo(400) }), now)).toEqual({ eligible: true, rule: "completed" });
    expect(classify(source({ parsedJson: done, createdAt: daysAgo(400), linkedEventStatuses: ["PENDING_REVIEW"] }), now)).toEqual({ eligible: false, reason: "linked_event_in_review" });
  });
});

describe("source cleanup: what is removed", () => {
  const json = intake("organizer", {
    submissionKey: "k", contextHint: "Ljetni program", sourceImageUrls: ["https://res.cloudinary.com/c/image/upload/v1/manifestacije/events/a.jpg"], keptImages: { h: "https://res.cloudinary.com/c/image/upload/v1/manifestacije/events/b.jpg" },
    pendingScreenshots: [{ base64: "AAAA", mediaType: "image/png" }], candidates: [{ title: "Koncert", _status: "created", _eventId: 9, imageUrl: "https://x/a.jpg" }],
    supplements: [{ id: "s1", at: "2026-01-01", text: "dopuna", inlineImages: [{ base64: "BB" }] }],
  });

  it("lists every hosted copy the source holds", () => {
    expect(hostedEvidence(json)).toEqual(["https://res.cloudinary.com/c/image/upload/v1/manifestacije/events/a.jpg", "https://res.cloudinary.com/c/image/upload/v1/manifestacije/events/b.jpg"]);
  });

  it("drops evidence and leaves a marker; a finished source keeps its candidates and metadata, an abandoned one only their count", () => {
    const completed = scrubbedJson(json, "completed", now, []);
    expect(completed).toMatchObject({ intake: { channel: "organizer" }, submissionKey: "k", sourceImageUrls: [], cleanup: { rule: "completed" } });
    expect(completed).not.toHaveProperty("pendingScreenshots");
    expect(completed).not.toHaveProperty("keptImages");
    expect(completed).not.toHaveProperty("contextHint");
    expect(completed.candidates).toHaveLength(1);
    expect(completed.supplements).toEqual([{ id: "s1", at: "2026-01-01", imageCount: 0 }]);
    const abandoned = scrubbedJson(json, "abandoned", now, ["https://kept"]);
    expect(abandoned).toMatchObject({ candidates: [], sourceImageUrls: ["https://kept"], cleanup: { rule: "abandoned", candidates: 1 } });
  });
});
