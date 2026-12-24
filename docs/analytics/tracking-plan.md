# Product analytics: tracking plan

What the public site and the organizer tools report to Google Analytics 4 and
PostHog, why, and how to read it. Code: `apps/web/src/lib/analytics.ts`
(`trackEvent`, the only way a component reports an event), `lib/attribution.ts`
(campaigns), `lib/posthog/` (PostHog policy). Server-side editor events
(`@TrackWorkflow`, `event_submitted`, `source_parsed` …) are described in
`docs/agents/observability.md`.

## Rules

1. **Consent first.** Neither tool loads until the visitor accepts analytics
   (`lib/consent.ts`). `trackEvent` is a no-op before that. An event tracked on
   a page that loaded with consent already stored is held in memory for the
   moment it takes the tools to start, then sent; a refusal drops it.
2. **No typed text, no personal data.** Search text is reduced to a length
   bucket and a result count. Outbound links lose their query and fragment.
   Event titles and slugs are public data and may be sent. PostHog strips
   query strings from every URL it stores (`lib/posthog/privacy.ts`).
3. **One event, one place.** Components never call `sendGAEvent` or
   `posthog.capture` directly; `trackEvent` sends the same name and
   parameters to both tools. The one exception is `submit_event_completed`,
   sent to GA4 only, because PostHog already counts every submission on the
   server as `event_submitted` (all organizers, whatever their consent).
4. **No double counting.** Searches are reported once per distinct search per
   visit; `view_event_detail` once per event page; share only when the share
   sheet completes (closing it reports nothing).

## Event catalogue

| Event | When | Parameters | Where it fires |
| --- | --- | --- | --- |
| `view_event_detail` | An event page is shown | `event_slug`, `event_title`, `event_city`, `event_region`, `event_category`, `discovery_context` | `event-detail-tracking.tsx` |
| `search_results` | `/eventi` shows a search or a filtered list (once per distinct search per visit) | `source_page`, `has_text`, `query_length` (`0`, `1-2`, `3-5`, `6-10`, `11+`), `result_count`, `zero_results`, `filter_count` | `search-results-tracking.tsx` |
| `home_search` | The home search form is submitted | `has_text`, `has_city` | `home-hero.tsx` |
| `map_city_search` | The map's place search settles | `result_count` | `discovery-explorer.tsx` |
| `filter_change`, `filter_reset` | A filter is applied, removed or cleared | `source_page`, `filter`, `action` | `event-filters.tsx`, `active-filters.tsx`, `calendar-explorer.tsx` |
| `calendar_date_select` | The calendar view changes | `view` | `calendar-explorer.tsx` |
| `related_event_click` | An event in an event page's discovery block is opened | `event_slug` (the one opened), `section` (`same_town`, `same_day`, `nearby`, `fallback`), `position` (1-based) | `prefetch-event-link.tsx` |
| `related_listing_click` | A "see all" link of that block is opened | `event_slug` (the page's), `section`, `destination` (path only) | `related-listing-link.tsx` |
| `click_ticket_or_source` | The ticket button or the "Izvor" link is opened | `event_slug`, `event_title`, `link_type` (`ticket`, `source`), `url` (no query) | `tracked-links.tsx` |
| `click_map_or_directions` | "Otvori kartu" on an event page | `event_slug`, `event_title` | `tracked-links.tsx` |
| `share_event` | The share sheet completes, or the link is copied | `event_slug`, `event_title`, `method` | `share-button.tsx` |
| `calendar_clicked`, `calendar_provider_selected` | "Dodaj u kalendar" opened; Google or .ics chosen | `event_slug`, `event_title`, `provider` | `add-to-calendar-button.tsx` |
| `calendar_click`, `map_click`, `weekend_click` | Home and navigation links to the calendar, map and weekend page | `source_page`, `source_component`, `destination` | `tracked-discovery-link.tsx` |
| `organizer_registered` | An organizer account is created | — | `organizer/register-form.tsx` |
| `submit_event_completed` (GA4 only) | An organizer submits a new event, or a link/poster for review | `method` (`manual`, `url`, `ai`), `event_count` (AI batch) | `organizer/event-form.tsx`, `organizer/submit-link/page.tsx`, `ai-intake/batch-review.tsx` |
| `submit_event_started` | An organizer starts an AI-first submission (poster, PDF, link or text) | `method` (`ai`) | `ai-intake/intake-entry.tsx` |

Declared but not sent today: `newsletter_signup`.

AI-first creation is measured on the server, where nothing depends on consent:
`ai_intake_started`, `ai_intake_processed` (outcome, duration, model calls,
cost, candidate count, missing/uncertain/year-assumed counts, already-imported
count), `ai_intake_submitted` (created/already/failed, corrected fields),
`ai_intake_manual_fallback` (abandonment of the AI path), `ai_intake_retried`,
`ai_intake_candidates_removed`, `ai_intake_limit_reached`. None carries what
the person sent or what the model read; per-run duration, cost and outcome are
also kept in the `AiIntakeRun` table.

The Google tag is not mounted on `/organizer*` and `/admin*`. It stays loaded
after a visitor moves there from a public page in the same visit, so the two
organizer events reach GA4 only when the visit began on a public page
(typically `/dodaj-event`); an organizer who opens an organizer page directly
is not counted in GA4 (the event is dropped, never held for a later public
page). `organizer_registered` always reaches PostHog with consent, and every
submission is counted on the server as `event_submitted`, so **PostHog is the
reliable organizer funnel**; GA4 shows only the share that came from the public
site, which is the share a campaign can influence.

`view_event_detail` overlaps PostHog's own `$pageview` on `/eventi/*`; it is
kept because it carries the event's slug and title, which `$pageview` (query
stripped, slug only in the path) does not give as a property.

## Campaigns (UTM) and the consent banner

GA4 and PostHog read `utm_*` from the page's URL when they start. A visitor
from an ad who opens another page before answering the banner consents on a
URL without them, and the visit would count as direct. `lib/attribution.ts`
keeps the landing page's five `utm_*` values in memory (never in storage, and
never `fbclid`/`gclid` or anything else from the URL) and, once consent is
given:

- GA4: `gtag('set', {campaign_source, campaign_medium, campaign_name,
  campaign_content, campaign_term})` is queued before the tag's own `config`,
  only when the current URL has lost the campaign.
- PostHog: events without `utm_*` get the landing values, so the session's
  entry campaign is right.

Internal links never carry `utm_*`; shared links are the event's own address
(`share-button.tsx`), so a shared ad link does not credit friends to the ad.
A full page reload before consent loses the campaign (memory only, by design).

**Tag every ad URL**: `utm_source=facebook` (or `instagram`),
`utm_medium=paid_social`, `utm_campaign=<campaign>`, `utm_content=<ad>`.

## Engagement: what counts as a good visit

About half of all visits start on an event page from Google. A visitor who
reads the date and place and leaves has been served; a single page is not a
failure. Measure these instead of bounce rate:

| Metric | Definition | Why |
| --- | --- | --- |
| **Engaged visit** | A session with ≥ 2 pageviews, **or** any intent event (`click_ticket_or_source`, `click_map_or_directions`, `calendar_provider_selected`, `share_event`), **or** a GA4 engaged session (≥ 10 s) | Counts the visitor who found the answer on one page |
| **Intent rate** | Sessions with an intent event ÷ sessions with `view_event_detail` | The closest thing to "will attend" the site can see |
| **Discovery continuation** | Sessions that entered on an event page and then fired `related_event_click` or `related_listing_click` ÷ sessions that entered on an event page | Whether the discovery block works; split by `section` |
| **Search success** | `search_results` with `zero_results = false` followed by `view_event_detail` in the session ÷ all `search_results` | Whether search finds things |
| **Zero-result rate** | `search_results` with `zero_results = true` ÷ all `search_results`, by `query_length` and `filter_count` | Content gaps and search defects |
| **Organizer funnel** | `/dodaj-event` view → `organizer_registered` → first `event_submitted` (server) | Supply side |

## Recommended GA4 configuration (owner, GA4 Admin; not changed from code)

1. **Key events**: `click_ticket_or_source`, `click_map_or_directions`,
   `calendar_provider_selected`, `share_event`, and, for campaign attribution
   of the organizer funnel only, `organizer_registered` and
   `submit_event_completed` (see the note on organizer pages above). All are
   already sent; GA4 only needs them marked.
2. **Custom dimensions (event scope)**: `link_type`, `section`, `method`,
   `query_length`, `zero_results`, `event_slug`, `event_city`, `event_region`,
   `event_category`, `discovery_context`. Metric: `result_count`.
   The four event dimensions are added to `view_event_detail` and to every
   action on the same event page (ticket/source, map, share, calendar);
   `discovery_context` is the page type the event was clicked on (home,
   search, listing, calendar, map, city, region, category, related,
   event_page, organizer_page, other_page) or, when the visit began on the
   event page, `external` / `direct`. All are slugs or fixed values.
3. **Search text.** The site no longer gives GA4 the typed search: the Google
   tag is loaded by `components/auth/public-analytics.tsx` with
   `send_page_view: false`, the cleaned `page_location` set before the
   configuration so later pages replace it
   (`lib/analytics-location.ts` keeps only listing filters chosen from fixed
   lists, each only in the shape its options produce, the page number,
   `utm_*` and Ads click IDs; `grad` is dropped
   because the home page's "Gdje?" box is free text), and the site sends one
   `page_view` per page itself (`lib/google-tag.ts`): a new path or a changed
   kept filter is a new page view, another search typed on the same listing
   is not. Every event also carries the cleaned `page_location`. What the
   site's code sends is therefore clean. Two GA4 Admin settings decide what
   Google's tag collects on its own, both the owner's decision because they
   change production analytics, and **until both are off the guarantee is
   incomplete**:
   - **Turn off** enhanced measurement → "Page changes based on browser history
     events". It sends its own page view on every client-side navigation,
     outside the site's code: each navigation is counted twice, and that
     page view may carry the previous cleaned address or the browser's own.
   - **Turn off** enhanced measurement → "Site search". It reads `q` from the
     address into `view_search_results`; `search_results` replaces it.
   - **Then check, and keep as a second line,** Data streams → Redact data →
     query parameters: `q`, `search`, `grad`, `city`, `token`. Whether it is
     enabled today has not been verified (no GA4 Admin access from this repo).
4. Link GA4 to Search Console (backlog SEO-2).

## Recommended PostHog insights

All on consenting visitors only; filter out `distinct_id` starting with
`user:` for public behaviour.

1. **Trend** `search_results` count, broken down by `zero_results`; second
   series broken down by `query_length`.
2. **Funnel** `search_results` (`zero_results = false`) → `view_event_detail`
   within the session.
3. **Trend** `related_event_click` by `section`, and `related_listing_click`
   by `destination`.
4. **Funnel** `$pageview` (path `/eventi/*`, first in session) →
   `related_event_click` or `related_listing_click`.
5. **Trend** intent events by `utm_source` / `utm_campaign` (campaign
   quality), and engaged-visit share by `utm_source`.
6. **Funnel** `$pageview /dodaj-event` → `organizer_registered` →
   `event_submitted` (server event, same `distinct_id = user:<id>` after
   sign-in).

## Limits

- Consenting visitors only; the consent rate is unknown.
- Meta's in-app browser often drops the referrer, so untagged ad clicks look
  direct.
- Until enhanced-measurement history page views are turned off (see 3 above), client-side navigations are counted twice in GA4, and those extra page views are built by Google's tag, not by the site (they may carry the raw address).
- `event_city`, `event_region`, `event_category` and `discovery_context` are added to the event-page events listed above (view and the actions taken on that page). Listing and related-event clicks keep their own parameters (`event_slug`, `source_page`, `section`); their dimensions are read from the `view_event_detail` that follows.
