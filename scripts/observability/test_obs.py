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


if __name__ == "__main__":
    unittest.main()
