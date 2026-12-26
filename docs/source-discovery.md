# Discovering events from public sources

A monitored source is a public page, feed or file that is read on a schedule.
What it brings waits in the existing review queue (`/admin/sources`). Nothing
is published, merged or archived by a check.

```text
MonitoredSourcesService.runDueChecks (every 5 minutes, due sources only)
  politeFetch            robots.txt, one request per host at a time, SSRF guard, conditional headers
  formatOf               page, RSS/Atom, iCalendar, events API of The Events Calendar, PDF, picture
  collectHtml            further pages of a list (at most 3); past that the check says "partial"
                         ("not modified" is asked only where the first page is the whole list)
  contentFingerprint     same content as last time -> stop here, no model call
  readListing            structured data and the page's own entries (date, title, link, hall, price); no model
                         what is over, a tender, a membership or an overview is dropped here
  PaidReading            the model, only for text that names a day ahead and that no rule could read
  stampCandidates        identity from the page alone; the source's town and hall are filled in after it
  settle                 known, over, permanent and out-of-region events set aside
                         thin ones completed from their own page; an undated one is identified by the date there
  settleMatches          an event we have   -> what the source adds is offered to it (ContentFinding)
                         ... and disagrees  -> a card that names the difference (date, price, cancelled)
                         waiting elsewhere  -> that card is completed, no second one
                         uncertain          -> a card with a hint; an editor decides
  EventSource (SCRAPE_DISCOVERY)            -> review by an editor
```

Each check leaves an `IngestionJob` (`SOURCE_CHECK`) whose `result` holds
`counts`, `ai` (calls, tokens, estimated cost), `pages`, `partial` and
`outcome`. The source list in the admin sums these over 30 days.

## Limits

| What | Value | Where |
| --- | --- | --- |
| Model spending per day, all sources | 0.50 USD | `DISCOVERY_AI_DAILY_USD` |
| Model spending per source and day | 0.25 USD | `DISCOVERY_AI_CHECK_USD` |
| Pause between two requests to one host | 1 s, or its `Crawl-delay` up to 10 s | `POLITE_FETCH_GAP_MS` |
| Text sent to the model in one request | 8 fragments, bounded in length | `MAX_FRAGMENTS`, `FRAGMENT_CHARS` |
| New fragments of one listing per check; of one page in all | 12; 60 | `MAX_NEW_BLOCKS`, `MAX_BLOCKS` |
| Programmes (PDF) and posters per check | 3 each | `MAX_PROGRAMME_PDFS`, `MAX_POSTERS` |
| Event pages read per check | 20 to complete events, 10 for a bare list of links | `MAX_ENRICH_FETCHES`, `MAX_SUBPAGES` |

`DISCOVERY_AI_DAILY_USD=0` switches the model off; structured sources keep
working. The amounts are estimates at list price; the invoice is the authority.
Before a request is sent, the most it can cost is reserved in the database under
one lock, so checks running side by side cannot pass a limit together. The
reservation is replaced by the cost afterwards; a check that dies leaves it
standing, and a request that failed without saying what it used is counted at its
ceiling. A source whose last three paid checks brought nothing is read by the model
once a week at most (`resting`); its free part goes on. What
does not fit a check (the budget, or one of the limits above) is `unread`: the
check ends as `postponed`, is not marked as read and goes on within 6 hours
where it stopped. A page or programme that did not answer (`toRetry`) is asked
again at the next ordinary check. `partial` is what no later check will read. A failed check backs off as before; three checks in a row without an
upcoming event stretch the interval, up to a week.

## The model

Only text that a person would also have to read reaches it: an announcement in
prose, a poster, a scanned programme. The rules are in `listing-reader.ts`,
`page-entries.ts`, `detail-page.ts`, `programme-schedule.ts` and
`not-an-event.ts`; the request is in `ai-parser/discovery-reader.ts`.

- The model quotes the text (title, day, hour, place, price); dates and prices are
  worked out from the quotes by the same rules as everywhere else. A quote that is
  not in the text is not used, and a title whose words the text does not hold drops
  the event.
- An answer is stored per text, under a hash of the text, the question and the
  model. A page that moves or reorders its entries is not paid for again.
- `DISCOVERY_AI_MODEL` sets the model for discovery alone: `claude-haiku-4-5`
  (default) or `claude-haiku-5-5`. Anything else means the default. The editors'
  AI entry has its own setting and is not affected.
- Places are looked up only in our own records. The map provider is asked when an
  editor turns the card into an event.

## When two entries are one event

A check settles a match without an editor only when all of these hold; short
of that the editor gets a card, with a hint where another source is involved:

- the matcher finds title, town and start alike
- the place agrees: the same hall, the same address or the same page. "Doček Nove
  godine" without a hall may be any of the town's; the one exception, a telling
  name, is described below
- one title only says more than the other. A word that matters on each side
  ("Snježna kraljica", "Snježna družina") or one more number ("Shrek 2")
  makes them two events
- the hours agree, and on one site the hall too
- neither is an activity about the other ("Radionica: Snježna kraljica") or for
  children alone, unless both name the same hour or the same run of days, and
  they are not two sizes of one thing ("maraton", "polumaraton")

For the hint alone, titles are also compared without the hall they repeat
("Dvorana Gradski vrt: Koncert …"). A town given as the hall counts as the
town. A card that took in another source's entry stands for both: one decision
settles both, and what either source changes later is written on it.

A cancelled entry is left out only when nothing of ours may be about it. "Je
otkazan" or "odgađa se" in the text of an event's own page puts a warning on its
card, and counts as a difference from an event we have. Texts
the model refuses together are asked once each on their own. One that is still
refused or answered unreadably is not asked again; the check goes on and says
`partial`, as it does when an answer was cut off.

A title that says more than a common word ("Kandžija", "44. Novogodišnja utrka")
at the same time in the same town is one event even where one side names no hall.
The hour or the hall differing always leaves the decision to an editor, with the
difference named.

A film is one card with all its screenings in one cinema.

Two announcements on one page that are likely, but not certainly, one event both
stay, and the later one carries a warning that names the other. Only a certain
repeat is dropped.

## Clearing the backlog

`node dist/scripts/discovery-backlog.js` says which waiting cards need no editor:
over, already published, repeated, no event, or old and without a date. It writes
nothing. `--json` prints the plan, `--apply plan.json` carries out exactly that
plan, `--undo plan.json` takes it back. Cards are ignored with the reason written
on them, never deleted; events are not touched. A card that gives another day,
hour or price than the event it matches, or says it is cancelled, stays. So does
one that changed in any way after the plan was made. An event whose card was set
aside comes back when its source announces it again, extended for instance. A repeated
card hands its identity to the one that is kept, so one decision settles both; it
stays where it is if the kept card has been decided or changed in the meantime.

## Adding a source

Prefer the address of a feed: `/wp-json/tribe/events/v1/events?per_page=50` on
sites with The Events Calendar, or an `.ics` link. They cost no model call.
Fill in the town and the hall when the programme does not name them, as a
theatre's does not. One address can be registered once.
