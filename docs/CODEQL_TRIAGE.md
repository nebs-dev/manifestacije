# CodeQL triage — first scan, 12 November 2026

24 alerts: 2 critical, 22 high. Each was read in the code, and where the claim
was about behaviour it was measured rather than argued. Five were real and are
fixed. The rest are recorded here with what makes them unreachable, so nobody
has to re-derive it.

Nothing was dismissed in the GitHub UI by this triage. The alerts stay open
until someone with the Security tab decides, and this file is the evidence for
that decision.

---

## Re-triage, 18 December 2026 (pull request #19)

The gate on #19 re-raised #1, #24 and #25. Each was read again from its data
flow and measured. Two verdicts below were wrong and are corrected in place;
the third found a real gap next to the alert rather than at it.

- **#1 was real.** The first triage measured the wrong shape. Fixed below.
- **#24 was real in effect.** The loop itself is linear, but the claim that a
  5 MB fetch cap bounds it was wrong for pasted and submitted text. Fixed below.
- **#25 (`ssrf.ts:360`) is #5 again**, re-raised because lines moved. The sink
  is still the guard. But `politeFetch` — every monitored-source check, and
  every URL those checks find inside fetched pages — validated the URL and
  then called a plain `fetch`, which resolved the name again: the rebinding
  gap that `SECURITY_SSRF_FOLLOWUP.md` records as closed was still open on
  that path. CodeQL's data flow did not reach `politeFetch`'s call sites; it
  was found by reading every outbound fetch. Fixed in the same change, with
  the classifier's missing reserved ranges and a `safeFetch` timeout that
  stopped at the headers and let a slow body run on.

---

## Fixed

### #1 — `js/polynomial-redos`, `safe-url.ts` (API and web) · **real** (corrected 18 December 2026)

`/^mailto:[^…@/]+@[^…@/]+\.[^…@/]+$/i`: the two domain runs both accept `.`,
so on a domain that alternates character and dot and then fails at the end,
the engine tries every split. A run of dots alone (what the first triage
measured) does not trigger it; `"mailto:!@!." + "!.".repeat(n) + "@"` does.
Measured on Node:

| characters | before | after |
| ---: | ---: | ---: |
| 4 012 | 9 ms | — |
| 16 012 | 135 ms | — |
| 32 012 | 545 ms | — |
| 100 012 | 5.3 s | **1 ms** |

Reachable: a ticket link accepts `mailto:`, and `ticketUrl` comes from
self-registered organizers (`OrganizerEventDto`, no `MaxLength`, 10 MB JSON
body), from admins, and from parsed or AI-extracted candidates. The web copy
runs on every render of an event page with a stored ticket link.

Replaced in both copies by a split on the single `@` and one anchored
character-class test per part, which is linear. A test compares the new check
with the old pattern on every string up to five characters over a hostile
alphabet, in three prefix casings, so the accepted set is unchanged.

### #24 — `js/loop-bound-injection`, `ai-event-parser.service.ts` · **real in effect** (corrected 18 December 2026)

The flagged loop walks a real array of match positions, so the textbook form
(a forged `length`) does not apply, and the loop is linear. What the text
controls is how much follows: one candidate per date, each parsed, matched
against existing events, stored in `parsedJson` and rendered as a review card.
`rawText` from an admin's manual entry and from an organizer's submission has
no `MaxLength`, only the 10 MB body limit, so a submission could produce on
the order of 170 000 candidates.

The block splitter is now one pass over the date matches with no array of
positions, so nothing the text controls is held or looped over afterwards. It
keeps at most `MAX_RULE_CANDIDATES` (100) blocks dated today or later and at
most 100 already past, in source order, and only counts the rest. Separate
allowances because the organizer and parse-URL paths drop past events after
parsing: with one shared ceiling, a programme listing past events first filled
it, and the editor received nothing at all (reproduced: 0 candidates). The
month-heading listing format had parsed every line first, 3.2 s for 80 000
lines. It now dates every line with the same rule that decides what an event
line is, so the count and the parse cannot disagree, and builds a candidate
(title, city, category) for at most 100 upcoming and 100 past lines, with the
same separate allowances: 80 000 lines take about 0.25 s. (The first version
of this fix stopped at the first 100 lines and counted the rest with a
second, looser pattern: a listing with 100 past events first lost every
upcoming one, and a line without the final dot was left out unannounced.
CodeRabbit found both on PR #19; both have regression tests.)

Every kept candidate carries a Croatian warning saying how many upcoming and
how many past events were left unread, and that they must be entered
separately — upcoming and past apart, because most paths drop past events
after parsing, and a count of everything read would include cards the editor
never sees. It is on every card, as fetch and sub-page warnings already are, so
filtering cannot remove it. The AI path was already bounded by its output
budget and asks for at most 50 per call. Decisions on a source reparsed under
the cap survive: `retainCandidateDecisions` keeps every earlier candidate.

JSON-LD extraction is not capped, on purpose: its HTML only ever comes from a
fetch, capped at 5 MB, never from a request body; and monitored sources read
it unattended before past events are filtered, where a cut would drop upcoming
events without an editor seeing the warning.

### #2, #3 — `js/polynomial-redos`, `croatia-geo.ts` · **real**

`/\s+County$/i` in `normalizeCountyName` is quadratic on a run of spaces.
Measured:

| trailing spaces | before | after |
| ---: | ---: | ---: |
| 20 000 | 245 ms | — |
| 80 000 | 4.0 s | — |
| 200 000 | 25 s | — |
| 500 000 | — | **3 ms** |

Reachable: `countyName` is `@IsOptional() @IsString()` in `admin.dto.ts` with
no `MaxLength`, and `city-resolver.ts` also passes a geocoding provider's
response through the same function. Neither source bounds the length.

Fixed with `endsWith` plus `trimEnd`. Regression test asserts a time budget at
50k, 200k and 500k, and that the suffix stripping still behaves.

### #4 — `js/request-forgery`, `admin.service.ts` · **partly real**

Not the host spoof CodeQL implies: `parsed.hostname !== "res.cloudinary.com"`
is an exact comparison on a parsed hostname, which defeats
`https://res.cloudinary.com@evil.example/`,
`https://res.cloudinary.com.evil.example/` and punycode lookalikes alike.

But it used a bare `fetch`, which follows redirects wherever they point — the
check covered the first request only. Now routed through `safeFetch`, so each
hop is re-checked, the connection is pinned to a validated address and the body
is capped.

### #20, #22, #23 — `js/incomplete-url-substring-sanitization` · **real, low impact**

`url.includes("res.cloudinary.com")` treats
`https://evil.example/res.cloudinary.com/x` as one of ours.

- `admin.service.ts` used it to decide an image was already hosted by us, so an
  attacker-controlled URL was stored as the event image instead of being
  re-hosted. The value still passes `safeHttpUrlOrUndefined`, so it is http(s)
  and lands in an `img src` — hotlinking and a tracking pixel, not script.
- `event-image-variants.ts` used it to decide whether to rewrite the path as a
  Cloudinary transform, which produced a broken image for a foreign URL.

Both now compare the parsed hostname. Regression tests cover three impostor
shapes.

### #21 — `js/incomplete-url-substring-sanitization`, `source-forms.tsx` · **real, cosmetic**

`hostname.replace("www.", "")` replaces the first occurrence anywhere rather
than a prefix, so `www.facebook.com.evil.example` becomes
`facebook.com.evil.example` and passes `startsWith("facebook.com")`. It only
selects a warning in the admin form, so the impact is cosmetic, but the check
was wrong. Replaced with an anchored prefix strip and an exact host match.

---

## Not reachable — with the reason

### #5 — `js/request-forgery`, `ssrf.ts` · **the guard itself**

This is the chokepoint. Every iteration of `safeFetch` begins with
`assertPublicHttpUrl(current)` and throws unless it passes; `current` is only
reassigned at the end of the loop body, from a redirect's `Location`, and the
next iteration validates that too. So no value reaches `fetch` without having
been validated immediately before, and since the pinning change the socket can
only reach an address that passed.

CodeQL cannot model a guard expressed as control flow. Covered by
`ssrf.spec.ts` and `ssrf-pinning.spec.ts`, including a hostile resolver that
answers public once and loopback after. Re-raised as **#25** on 18 December
2026 when lines moved again; same sink, same reason.

This one cannot be "fixed" — it is the fix. It wants a dismissal, not a patch.

### #6, #17 — `js/insufficient-password-hash` / `js/weak-cryptographic-algorithm`, `uploads.service.ts`

`createHash("sha1").update(payload + secret)` is Cloudinary's documented
request signature, not a password hash. The secret is appended rather than
prepended, which is the order that is not vulnerable to length extension.
CodeQL labels the API secret a password. Cloudinary does support SHA-256 via
`signature_algorithm`; switching is an improvement, not a fix, and belongs in
its own change.

### #7 — `js/insufficient-password-hash`, `auth.spec.ts`

A test file.

### #8, #9, #14, #15 — `htmlToText` in `ai-event-parser.service.ts`

Regex HTML stripping, which CodeQL always flags. The output is not rendered: it
becomes the text of a prompt sent to the model, and the model's reply is
validated field by field against quoted evidence before anything is stored.
Markup surviving the strip is a parsing-quality question, not a security
boundary.

### #10–#13 — `sanitizeDescriptionInput` in `rich-text.ts`

Same class, and the mitigation is stronger: descriptions are stored as plain
text and rendered by the web app as React elements, never as HTML.

Checked rather than taken from the comment, and the first version of this note
was wrong. `dangerouslySetInnerHTML` *does* appear in `apps/web` — in the
JSON-LD `<script type="application/ld+json">` tags on the category and city
pages. That path is not the description renderer, and it is escaped: every
value goes through `safeJsonLdString`, which is
`JSON.stringify(value).replace(/</g, "\\u003c")`, so a description
containing `</script>` cannot close the tag. The description renderer itself
builds React nodes and uses no `innerHTML` at all.

### #16 — `calendar.ts` `stripHtml`

Feeds an `.ics` file, which is `text/calendar`. No HTML context.

### #18 — `js/xss-through-dom`, `source-review.tsx`

`<a href={safeExternalUrl(sourceUrl)}>`. `safeExternalUrl` allows only
`http:`/`https:` and returns undefined for `javascript:`, `data:`, relative
paths and junk — with its own tests in `apps/web/src/lib/safe-url.test.ts`.
CodeQL does not recognise it as a sanitizer.

### #19 — `js/xss-through-dom`, `screenshots-picker.tsx`

`<img src={shot.previewUrl}>` where `previewUrl` comes from
`URL.createObjectURL` on a file the user themselves just picked. A `blob:` URL
in `img src` cannot execute script.

---

## Should CodeQL be a required check?

**Not yet — and this was tested on a real pull request rather than predicted.**

Default setup produces **two** checks, which matters for a ruleset:

| Check name | What it is | On pull request #3 |
| --- | --- | --- |
| `Analyze (javascript-typescript)` | the scan job; passes if analysis completes | **pass** |
| `CodeQL` | the alert gate | **fail** |

The gate's own words on #3: *"1 new alert including 1 critical severity
security vulnerability — New alerts in code changed by this pull request."*

So the behaviour is the one wanted: it reports alerts **introduced by that pull
request**, and the 24 pre-existing ones on `main` do not block unrelated work.

But the failure on #3 shows the catch. The new alert was `js/request-forgery`
at `ssrf.ts:360` — the same chokepoint as #5, re-raised at a new line number
because the pinning change added code above it. The fetch there is now *more*
protected than before, and CodeQL counted it as new because the line moved.

That is the whole problem with requiring it today: a known false positive
re-raises itself every time the surrounding code shifts, and a required check
would block the change that improved it.

Sequence that gets there without surprises:

1. These five fixes land, so the real ones are gone from `main`.
2. `#5` is dismissed in the Security tab as a false positive, with the reason
   from this file. Once dismissed, CodeQL keeps it dismissed as the code moves,
   and the gate stops re-raising it. That is a decision for whoever owns the
   repository; this triage is the evidence, not the authority.
3. The remaining non-reachable alerts are dismissed the same way.
4. Re-run the scan and confirm `main` is clean.
5. Only then add **`CodeQL`** — that exact name, not `Analyze
   (javascript-typescript)` — to the required checks in the `main` ruleset.

Adding it before step 2 means a red check nobody can clear without doing step 2
anyway.
