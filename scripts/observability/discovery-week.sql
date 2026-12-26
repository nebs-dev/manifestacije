-- What discovery did and what it cost, per source and in all.
-- Read-only. How to run it, and what each column means:
-- docs/agents/observability.md, "Discovery week by week".
BEGIN READ ONLY;
WITH checks AS (
  SELECT (payload->>'monitoredSourceId')::int AS source, status, result, result->'ai' AS ai, result->'counts' AS counts
  FROM "IngestionJob" WHERE type = 'SOURCE_CHECK' AND "createdAt" >= now() - interval '7 days'
), sums AS (
  SELECT source, count(*) AS checks,
    count(*) FILTER (WHERE status = 'FAILED') AS failed,
    count(*) FILTER (WHERE result->>'outcome' = 'unchanged') AS unchanged,
    count(*) FILTER (WHERE result->>'outcome' = 'postponed') AS postponed,
    sum(coalesce((result->>'toRetry')::int, 0)) AS to_retry,
    sum(coalesce((ai->>'calls')::int, 0)) AS ai_calls,
    sum(coalesce((ai->>'failed')::int, 0)) AS ai_failed,
    sum(coalesce((ai->>'cached')::int, 0)) AS ai_cached,
    sum(coalesce((ai->>'inputTokens')::int, 0)) AS tokens_in,
    sum(coalesce((ai->>'outputTokens')::int, 0)) AS tokens_out,
    sum(coalesce((ai->>'costUsd')::numeric, 0) + coalesce((ai->>'reservedUsd')::numeric, 0)) AS usd,
    sum(coalesce((counts->>'new')::int, 0)) AS new,
    sum(coalesce((counts->>'existing')::int, 0) + coalesce((counts->>'updated')::int, 0)) AS matched,
    sum(coalesce((counts->>'duplicates')::int, 0)) AS duplicates,
    sum(coalesce((counts->>'expired')::int, 0)) AS expired,
    sum(coalesce((counts->>'irrelevant')::int, 0) + coalesce((result->>'leftOutCount')::int, 0)) AS irrelevant,
    sum(coalesce((result->'listing'->>'structured')::int, 0) + coalesce((result->'listing'->>'entries')::int, 0)) AS by_rule
  FROM checks GROUP BY source
), cards AS (
  -- Cards queued in these days, and what became of them. One set aside by the
  -- backlog tool was not turned down by anybody.
  SELECT s."monitoredSourceId" AS source, count(*) AS queued,
    count(*) FILTER (WHERE card->>'_status' = 'created') AS accepted,
    count(*) FILTER (WHERE card->>'_status' = 'ignored' AND card->'_setAside' IS NULL) AS rejected
  FROM "EventSource" s CROSS JOIN LATERAL jsonb_array_elements(CASE jsonb_typeof(s."parsedJson"->'candidates') WHEN 'array' THEN s."parsedJson"->'candidates' ELSE '[]' END) card
  WHERE s.type = 'SCRAPE_DISCOVERY' AND s."createdAt" >= now() - interval '7 days' GROUP BY 1
), rows AS (
  SELECT s.source, m.name, s.checks, s.failed, s.unchanged, s.postponed, s.to_retry, s.ai_calls, s.ai_failed, s.ai_cached, s.tokens_in, s.tokens_out,
    round(s.usd, 5) AS usd, s.by_rule, s.new, coalesce(c.queued, 0) AS queued, coalesce(c.accepted, 0) AS accepted, coalesce(c.rejected, 0) AS rejected, s.matched, s.duplicates, s.expired, s.irrelevant
  FROM sums s LEFT JOIN "MonitoredSource" m ON m.id = s.source LEFT JOIN cards c ON c.source = s.source
)
SELECT *, round(usd / nullif(queued - rejected, 0), 5) AS usd_per_useful FROM rows
UNION ALL
SELECT NULL, 'ALL', sum(checks), sum(failed), sum(unchanged), sum(postponed), sum(to_retry), sum(ai_calls), sum(ai_failed), sum(ai_cached), sum(tokens_in), sum(tokens_out),
  sum(usd), sum(by_rule), sum(new), sum(queued), sum(accepted), sum(rejected), sum(matched), sum(duplicates), sum(expired), sum(irrelevant), round(sum(usd) / nullif(sum(queued - rejected), 0), 5) FROM rows
ORDER BY 1 NULLS LAST;

-- Places looked up or looked up again in these days, whoever asked, and how often
-- each was looked up since it is known: a check only reads our own records,
-- so what stands here comes from editors saving events.
SELECT coalesce(provider, 'none') AS provider, status, count(*) AS places, sum(attempts) AS lookups_ever
FROM "LocationResolution" WHERE "updatedAt" >= now() - interval '7 days' GROUP BY 1, 2 ORDER BY 1, 2;
ROLLBACK;
