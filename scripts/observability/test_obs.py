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


class GoogleClient(unittest.TestCase):
    """Offline: signing, the assertion's shape and the endpoint allowlist. No Google call."""

    @classmethod
    def setUpClass(cls):
        import subprocess
        # A throwaway RSA key made for this test only; it is not a Google credential.
        cls.pem = subprocess.run(["openssl", "genrsa", "2048"], capture_output=True, text=True, check=True).stdout
        cls.pub = subprocess.run(["openssl", "rsa", "-pubout"], input=cls.pem, capture_output=True, text=True, check=True).stdout

    def test_service_account_assertion_is_a_valid_rs256_jwt_with_readonly_scopes(self):
        import base64, json, subprocess, tempfile
        jwt = obs.service_account_assertion({"client_email": "sa@p.iam.gserviceaccount.com", "private_key": self.pem}, now=1_000_000)
        head, claims, sig = jwt.split(".")
        pad = lambda t: t + "=" * (-len(t) % 4)
        self.assertEqual(json.loads(base64.urlsafe_b64decode(pad(head))), {"alg": "RS256", "typ": "JWT"})
        c = json.loads(base64.urlsafe_b64decode(pad(claims)))
        self.assertEqual((c["iss"], c["aud"], c["iat"], c["exp"]), ("sa@p.iam.gserviceaccount.com", obs.GOOGLE_TOKEN_URL, 1_000_000, 1_003_000))
        self.assertEqual(set(c["scope"].split()), {"https://www.googleapis.com/auth/analytics.readonly", "https://www.googleapis.com/auth/webmasters.readonly"})
        with tempfile.NamedTemporaryFile("w", suffix=".pem") as pub, tempfile.NamedTemporaryFile("wb") as sg:
            pub.write(self.pub); pub.flush(); sg.write(base64.urlsafe_b64decode(pad(sig))); sg.flush()
            r = subprocess.run(["openssl", "dgst", "-sha256", "-verify", pub.name, "-signature", sg.name], input=f"{head}.{claims}".encode(), capture_output=True)
        self.assertIn(b"Verified OK", r.stdout)

    def test_endpoints_accept_only_well_formed_ids(self):
        self.assertTrue(obs.ga4_url("123456789").endswith("/properties/123456789:runReport"))
        self.assertIn("sites/sc-domain%3Amanifestacije.hr/searchAnalytics/query", obs.gsc_url("sc-domain:manifestacije.hr"))
        for bad in ("G-ABC123", "123/../x", "123?x=1"):
            with self.assertRaises(SystemExit): obs.ga4_url(bad)
        for bad in ("manifestacije.hr", "https://a.hr/../x", "sc-domain:a.hr/x"):
            with self.assertRaises(SystemExit): obs.gsc_url(bad)

    def test_refuses_a_credential_of_another_kind(self):
        import base64, json
        real = obs.key
        obs.key = lambda name: base64.urlsafe_b64encode(json.dumps({"type": "authorized_user_wrong"}).encode()).decode()
        try:
            with self.assertRaises(SystemExit): obs.google_credential()
        finally:
            obs.key = real


if __name__ == "__main__":
    unittest.main()
