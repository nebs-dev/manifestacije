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
  read                   structured data first; the model only for what is stated nowhere else
                         a long text window by window, each stored and paid for once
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
| Model spending per check | 0.25 USD | `DISCOVERY_AI_CHECK_USD` |
| Pause between two requests to one host | 1 s, or its `Crawl-delay` up to 10 s | `POLITE_FETCH_GAP_MS` |
| Windows of one listing read by the model | 24, over as many checks as the budget needs | `MAX_LISTING_WINDOWS` |
| Programmes (PDF) and posters per check | 3 each | `MAX_PROGRAMME_PDFS`, `MAX_POSTERS` |
| Event pages read per check | 20 to complete events, 10 for a bare list of links | `MAX_ENRICH_FETCHES`, `MAX_SUBPAGES` |

`DISCOVERY_AI_DAILY_USD=0` switches the model off; structured sources keep
working. The amounts are estimates at list price, looked at before every call;
checks running side by side can pass the daily limit by one call each. What
does not fit a check (the budget, or one of the limits above) is `unread`: the
check ends as `postponed`, is not marked as read and goes on within 6 hours
where it stopped. A page or programme that did not answer (`toRetry`) is asked
again at the next ordinary check. `partial` is what no later check will read. A failed check backs off as before; three checks in a row without an
upcoming event stretch the interval, up to a week.

## When two entries are one event

A check settles a match without an editor only when all of these hold; short
of that the editor gets a card, with a hint where another source is involved:

- the matcher finds title, town and start alike
- the place is known on both sides and agrees: the same hall, the same address
  or the same page. "Doček Nove godine" without a hall may be any of the town's
- one title only says more than the other. A word that matters on each side
  ("Snježna kraljica", "Snježna družina") or one more number ("Shrek 2")
  makes them two events
- the hours agree, and on one site the hall too

For the hint alone, titles are also compared without the hall they repeat
("Dvorana Gradski vrt: Koncert …"). A town given as the hall counts as the
town. A card that took in another source's entry stands for both: one decision
settles both, and what either source changes later is written on it.

A cancelled entry is left out only when nothing of ours may be about it. A part
the model refuses or answers unreadably is not asked again; the check goes on
and says `partial`.

## Adding a source

Prefer the address of a feed: `/wp-json/tribe/events/v1/events?per_page=50` on
sites with The Events Calendar, or an `.ics` link. They cost no model call.
Fill in the town and the hall when the programme does not name them, as a
theatre's does not. One address can be registered once.
