"""Offline checks of obs.py's parser metrics: no network, no credentials.

    python3 -I scripts/observability/test_obs.py
"""
import importlib.util
import pathlib
import sys
import unittest

sys.dont_write_bytecode = True  # no __pycache__ beside the scripts
from datetime import datetime, timezone

spec = importlib.util.spec_from_file_location("obs", pathlib.Path(__file__).with_name("obs.py"))
obs = importlib.util.module_from_spec(spec)
spec.loader.exec_module(obs)

NOW = datetime(2026, 12, 20, 12, 0, tzinfo=timezone.utc)


def gen(trace, op, start, candidates=1, **md):
    return {"traceId": trace, "startTime": start, "endTime": start.replace(":00.000Z", ":06.000Z"), "version": "extract-a",
            "level": "DEFAULT", "costDetails": {"total": 0.01}, "usageDetails": {"input": 1000, "output": 200},
            "metadata": {"operation": op, "validation.candidates": candidates, **md}}


def score(trace, cand, name, value):
    return {"id": f"{trace}-c{cand}-{name.replace('field_', '') if name.startswith('field_') else 'decision'}", "name": name, "stringValue": value}


class ParserSummary(unittest.TestCase):
    def test_counts_an_editorial_change_as_no_error_and_a_missing_value_as_one(self):
        out = obs.summarize_parser([gen("a" * 32, "admin.manual_source", "2026-12-19T10:00:00.000Z")], [
            score("a" * 32, 0, "editor_decision", "approved_with_edits"),
            score("a" * 32, 0, "field_venue", "editorial"),
            score("a" * 32, 0, "field_city", "correct"),
            score("a" * 32, 0, "field_date", "missing"),
            score("a" * 32, 0, "field_startTime", "correct"),
        ], NOW)
        self.assertEqual(out["field_groups"]["location"]["confirmed_error_rate"], 0.0)
        self.assertEqual(out["field_groups"]["location"]["editorial_rate"], 0.5)
        self.assertEqual(out["field_groups"]["date_time"]["confirmed_error_rate"], 0.5)
        self.assertEqual(out["editor_decisions"], {"approved_with_edits": 1})

    def test_counts_undecided_candidates_only_for_operator_decided_work_past_the_wait(self):
        gens = [
            gen("b" * 32, "admin.manual_source", "2026-12-15T10:00:00.000Z", candidates=2),  # old, one decided
            gen("c" * 32, "admin.manual_source", "2026-12-20T10:00:00.000Z", candidates=3),  # too recent
            gen("d" * 32, "monitored_source.listing", "2026-12-10T10:00:00.000Z", candidates=9),  # not decided one by one
        ]
        out = obs.summarize_parser(gens, [score("b" * 32, 0, "editor_decision", "rejected")], NOW)
        self.assertEqual(out["undecided_candidates"]["candidates"], 2)
        self.assertEqual(out["undecided_candidates"]["undecided"], 1)

    def test_reports_rejected_starts_only_where_traces_recorded_them(self):
        old = gen("e" * 32, "monitored_source.enrich", "2026-12-18T10:00:00.000Z")
        out = obs.summarize_parser([old], [], NOW)
        self.assertIsNone(out["operations"]["monitored_source.enrich"]["starts_rejected_by_evidence_check"])
        new = gen("f" * 32, "monitored_source.enrich", "2026-12-19T10:00:00.000Z", **{"validation.startsRejected": 2})
        out = obs.summarize_parser([old, new], [], NOW)
        self.assertEqual(out["operations"]["monitored_source.enrich"]["starts_rejected_by_evidence_check"], 2)

    def test_counts_a_source_parsed_twice_as_a_reparse(self):
        gens = [gen("g" * 32, "admin.manual_source", "2026-12-18T10:00:00.000Z", event_source_id="7"),
                gen("h" * 32, "admin.source_reparse", "2026-12-18T11:00:00.000Z", event_source_id="7")]
        out = obs.summarize_parser(gens, [], NOW)
        self.assertEqual(out["reparses"], {"calls": 1, "sources_parsed_more_than_once": 1})

    def test_counts_a_reopened_candidate_as_undecided(self):
        # Reopening overwrites the decision score with "reopened": back to pending.
        gens = [gen("k" * 32, "admin.manual_source", "2026-12-15T10:00:00.000Z", candidates=1)]
        out = obs.summarize_parser(gens, [score("k" * 32, 0, "editor_decision", "reopened")], NOW)
        self.assertEqual(out["undecided_candidates"]["undecided"], 1)
        self.assertEqual(out["editor_decisions"], {"reopened": 1})


class Paging(unittest.TestCase):
    def setUp(self):
        self.real_call = obs.call

    def tearDown(self):
        obs.call = self.real_call

    def serve(self, pages):
        calls = []
        def call(svc, path):
            calls.append(path)
            return 200, pages[len(calls) - 1]
        obs.call = call
        return calls

    def test_follows_a_cursor_past_an_empty_page(self):
        # Langfuse may return an empty page that still has a continuation cursor.
        self.serve([{"data": [{"id": 1}], "meta": {"cursor": "a"}}, {"data": [], "meta": {"cursor": "b"}}, {"data": [{"id": 2}], "meta": {}}])
        self.assertEqual([i["id"] for i in obs.paged("v2/observations?limit=1")], [1, 2])

    def test_refuses_to_return_a_partial_list_when_the_page_limit_is_hit(self):
        self.serve([{"data": [{"id": n}], "meta": {"cursor": str(n)}} for n in range(3)])
        with self.assertRaises(SystemExit) as stop:
            obs.paged("v2/observations?limit=1", max_pages=2)
        self.assertIn("truncated", str(stop.exception.code))


class Check(unittest.TestCase):
    def test_reports_every_service_even_when_one_credential_is_missing(self):
        real_call, out = obs.call, []
        real_print = obs.print if hasattr(obs, "print") else print
        def call(svc, path, body=None):
            if svc == "posthog": sys.exit("no posthog credential in the Keychain")
            return 200, ({"data": []} if svc == "langfuse" else [])
        obs.call = call
        obs.print = lambda *a, **k: out.append(a[0])
        try:
            with self.assertRaises(SystemExit):
                obs.check()
        finally:
            obs.call = real_call
            del obs.print
        report = __import__("json").loads(out[0])
        self.assertIn("no posthog credential", report["posthog_events_7d"])
        self.assertTrue(report["sentry_unresolved_14d"].startswith("HTTP 200"))
        self.assertTrue(report["langfuse_project"].startswith("HTTP 200"))


if __name__ == "__main__":
    unittest.main()
