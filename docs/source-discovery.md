# Discovering events from public sources

A monitored source is a public page, feed or file that is read on a schedule.
What it brings waits in the existing review queue (`/admin/sources`). Nothing
is published, merged or archived by a check.

```text
MonitoredSourcesService.runDueChecks (every 5 minutes, due sources only)
  politeFetch            robots.txt, one request per host at a time, SSRF guard, conditional headers
  formatOf               page, RSS/Atom, iCalendar, events API of The Events Calendar, PDF, picture
  collectHtml            further pages of a list (at most 3); past that the check says "partial"
  contentFingerprint     same content as last time -> stop here, no model call
  read                   structured data first; the model only for what is stated nowhere else
  settle                 known, over, permanent and out-of-region events set aside
                         thin ones completed from their own page
  settleMatches          an event we have   -> what the source adds is offered to it (ContentFinding)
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
| Windows of one listing read by the model | 6 | `MAX_LISTING_WINDOWS` |
| Programmes (PDF) and posters per check | 3 each | `MAX_PROGRAMME_PDFS`, `MAX_POSTERS` |

`DISCOVERY_AI_DAILY_USD=0` switches the model off; structured sources keep
working. The amounts are estimates at list price. A check without room in the
budget ends as `postponed`, is not marked as read and comes back within 6
hours. A failed check backs off as before; three checks in a row without an
upcoming event stretch the interval, up to a week.

## Adding a source

Prefer the address of a feed: `/wp-json/tribe/events/v1/events?per_page=50` on
sites with The Events Calendar, or an `.ics` link. They cost no model call.
Fill in the town and the hall when the programme does not name them, as a
theatre's does not. One address can be registered once.
