#!/usr/bin/env python3
"""Read-only access to Manifestacije's production observability.

  obs.py check                       verify each service answers with the stored credentials
  obs.py posthog sql "<HogQL>"       HogQL query (SELECT / WITH only)
  obs.py posthog query '<json>'      Trends/Funnels/Retention/Paths/Stickiness/Lifecycle query
  obs.py posthog get <path>          GET https://eu.posthog.com/api/projects/@current/<path>
  obs.py sentry get <path>           GET https://de.sentry.io/api/0/<path>
  obs.py langfuse get <path>         GET https://cloud.langfuse.com/api/public/<path>
  obs.py ga4 <propertyId> '<json>'   GA4 Data API runReport (read-only; needs the google credential)
  obs.py gsc <siteUrl> '<json>'      Search Console searchAnalytics.query (read-only; needs the google credential)
  obs.py parser-quality <days>       AI parser quality over the last <days> days (Langfuse; JSON)
  obs.py parser-trace <traceId>      one model call: its candidates, scores and linked IDs (JSON)

Output is JSON on stdout: {"status": <http status>, "body": <response>}.

Only GET is ever sent, except PostHog's query endpoint, which accepts only the
read query kinds above. Hosts are fixed. Credentials come from the macOS
Keychain (service names manifestacije-obs-*, stored by store-key.sh) and are
never printed. See docs/agents/observability.md.
"""
import base64, collections, json, os, re, statistics, subprocess, sys, time, urllib.error, urllib.parse, urllib.request
from datetime import datetime, timedelta, timezone

HOSTS = {
    "posthog": "https://eu.posthog.com/api/projects/@current/",  # the key is scoped to the one project
    "sentry": "https://de.sentry.io/api/0/",
    "langfuse": "https://cloud.langfuse.com/api/public/",
}
SENTRY_ORG = "loadiq-w0"  # shared with another product: always filter by the project ids below
SENTRY_PROJECTS = {"manifestacije-api": 4512612461903952, "manifestacije-web": 4512612456202320}
READ_QUERY_KINDS = {"HogQLQuery", "TrendsQuery", "FunnelsQuery", "RetentionQuery", "PathsQuery", "StickinessQuery", "LifecycleQuery"}


def key(name):
    r = subprocess.run(["security", "find-generic-password", "-s", f"manifestacije-obs-{name}", "-w"],
                       capture_output=True, text=True)
    return r.stdout.strip() if r.returncode == 0 else ""


def auth(svc):
    if svc == "langfuse":
        pk, sk = key("langfuse-public"), key("langfuse-secret")
        if not (pk and sk): sys.exit("no Langfuse keys in the Keychain: run scripts/observability/store-key.sh langfuse")
        return "Basic " + base64.b64encode(f"{pk}:{sk}".encode()).decode()
    k = key(svc)
    if not k: sys.exit(f"no {svc} credential in the Keychain: run scripts/observability/store-key.sh {svc}")
    return f"Bearer {k}"


def call(svc, path, body=None):
    if path.startswith(("http:", "https:", "//", "/")) or ".." in path.split("?")[0].split("/"):
        sys.exit("path must be relative to the service's API base")
    headers = {"Accept": "application/json", "User-Agent": "manifestacije-obs/1", "Authorization": auth(svc)}
    data = None
    if body is not None:
        data, headers["Content-Type"] = json.dumps(body).encode(), "application/json"
    req = urllib.request.Request(HOSTS[svc] + path, data=data, headers=headers, method="POST" if body is not None else "GET")
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            return r.status, json.loads(r.read() or b"null")
    except urllib.error.HTTPError as e:
        try: return e.code, json.loads(e.read())
        except ValueError: return e.code, None


def query(body):
    if not isinstance(body, dict) or body.get("kind") not in READ_QUERY_KINDS:
        sys.exit(f"query kind must be one of {sorted(READ_QUERY_KINDS)}")
    if body["kind"] == "HogQLQuery" and not str(body.get("query", "")).lstrip().lower().startswith(("select", "with")):
        sys.exit("only SELECT / WITH HogQL queries")
    return call("posthog", "query/", {"query": body})


# --- Google (GA4 Data API, Search Console) -----------------------------------------------------
# One Keychain item, manifestacije-obs-google-credentials, holds base64url(JSON) of EITHER a
# service-account key ("type": "service_account") OR an OAuth user credential
# ("type": "authorized_user": client_id, client_secret, refresh_token). Both are minted into a
# short-lived read-only access token; nothing is cached or printed. Only the two read-only
# POST endpoints below are ever called; every scope is a *.readonly one.
GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token"
GOOGLE_SCOPES = "https://www.googleapis.com/auth/analytics.readonly https://www.googleapis.com/auth/webmasters.readonly"


def _b64u(b):
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode()


def sign_rs256(private_key_pem, data):
    """RS256 signature via the system openssl. The key goes through a pipe, never a file."""
    r, w = os.pipe()
    try:
        os.write(w, private_key_pem.encode())
        os.close(w)
        p = subprocess.run(["openssl", "dgst", "-sha256", "-sign", f"/dev/fd/{r}"], input=data, capture_output=True, pass_fds=(r,))
    finally:
        os.close(r)
    if p.returncode != 0: sys.exit("openssl could not sign the Google assertion: " + p.stderr.decode()[:120])
    return p.stdout


def service_account_assertion(cred, now=None):
    now = int(now if now is not None else time.time())
    header = _b64u(json.dumps({"alg": "RS256", "typ": "JWT"}).encode())
    claims = _b64u(json.dumps({"iss": cred["client_email"], "scope": GOOGLE_SCOPES, "aud": GOOGLE_TOKEN_URL, "iat": now, "exp": now + 3000}).encode())
    signing_input = f"{header}.{claims}".encode()
    return f"{header}.{claims}.{_b64u(sign_rs256(cred['private_key'], signing_input))}"


def google_credential():
    raw = key("google-credentials")
    if not raw: sys.exit("no Google credential in the Keychain: run scripts/observability/store-key.sh google")
    try:
        cred = json.loads(base64.urlsafe_b64decode(raw + "=" * (-len(raw) % 4)))
    except ValueError:
        sys.exit("the stored Google credential is not base64url JSON: store it again with store-key.sh google")
    if cred.get("type") not in ("service_account", "authorized_user"): sys.exit("the Google credential must be a service-account key or an authorized_user JSON")
    return cred


def google_token():
    cred = google_credential()
    if cred["type"] == "service_account":
        form = {"grant_type": "urn:ietf:params:oauth:grant-type:jwt-bearer", "assertion": service_account_assertion(cred)}
    else:
        form = {"grant_type": "refresh_token", "client_id": cred["client_id"], "client_secret": cred["client_secret"], "refresh_token": cred["refresh_token"]}
    req = urllib.request.Request(GOOGLE_TOKEN_URL, data=urllib.parse.urlencode(form).encode(), method="POST",
                                 headers={"Content-Type": "application/x-www-form-urlencoded", "User-Agent": "manifestacije-obs/1"})
    try:
        with urllib.request.urlopen(req, timeout=60) as r: return json.loads(r.read())["access_token"]
    except urllib.error.HTTPError as e:
        # Google's error body names the cause (invalid_grant, ...) and carries no secret.
        sys.exit(f"Google token request refused: HTTP {e.code} {e.read().decode()[:200]}")


def google_post(url, body):
    req = urllib.request.Request(url, data=json.dumps(body).encode(), method="POST", headers={
        "Authorization": "Bearer " + google_token(), "Content-Type": "application/json", "Accept": "application/json", "User-Agent": "manifestacije-obs/1"})
    try:
        with urllib.request.urlopen(req, timeout=60) as r: return r.status, json.loads(r.read() or b"null")
    except urllib.error.HTTPError as e:
        try: return e.code, json.loads(e.read())
        except ValueError: return e.code, None


def ga4_url(property_id):
    if not re.fullmatch(r"\d{1,15}", property_id): sys.exit("GA4 property id: the number only (Admin > Property details), not G-XXXX")
    return f"https://analyticsdata.googleapis.com/v1beta/properties/{property_id}:runReport"


def gsc_url(site):
    # sc-domain:example.com or https://example.com/ (a URL-prefix property)
    if not re.fullmatch(r"(sc-domain:[A-Za-z0-9.-]+|https://[A-Za-z0-9.-]+/)", site): sys.exit("Search Console site: sc-domain:host or https://host/")
    return f"https://www.googleapis.com/webmasters/v3/sites/{urllib.parse.quote(site, safe='')}/searchAnalytics/query"


def sentry_projects():
    return "".join(f"&project={i}" for i in SENTRY_PROJECTS.values())


def check():
    """One line per probe. A missing credential or a network error fails that
    probe only, so the report still says which sources are usable."""
    out = {}

    def probe(key, run, describe=lambda d: ""):
        try:
            s, d = run()
            out[key] = f"HTTP {s}" + (describe(d) if s == 200 else f" {str(d)[:160]}")
        except SystemExit as e:
            out[key] = f"unavailable: {e.code}"
        except Exception as e:  # transport errors: report, keep checking the others
            out[key] = f"unavailable: {type(e).__name__}: {str(e)[:120]}"

    probe("posthog_events_7d", lambda: query({"kind": "HogQLQuery", "query": "SELECT count() FROM events WHERE timestamp > now() - INTERVAL 7 DAY"}),
          lambda d: f": {d['results'][0][0]}")
    for name, path in (("session_recordings", "session_recordings/?limit=1"), ("insights", "insights/?limit=1"),
                       ("error_tracking", "error_tracking/issues/?limit=1")):
        probe(f"posthog_{name}", lambda path=path: call("posthog", path))
    probe("sentry_unresolved_14d", lambda: call("sentry", f"organizations/{SENTRY_ORG}/issues/?query=is%3Aunresolved&statsPeriod=14d&limit=25{sentry_projects()}"),
          lambda d: f": {len(d)}")
    probe("sentry_latest_release", lambda: call("sentry", f"organizations/{SENTRY_ORG}/releases/?per_page=1{sentry_projects()}"),
          lambda d: f": {d[0]['version'][:8] if d else None}")
    probe("langfuse_project", lambda: call("langfuse", "projects"), lambda d: f": {[p.get('name') for p in d.get('data', [])]}")
    probe("langfuse_observations", lambda: call("langfuse", "v2/observations?limit=1&fields=core"))
    if key("google-credentials"):
        probe("google_token", lambda: (200, google_token()), lambda d: ": minted")
    print(json.dumps(out, indent=1))
    if any(not v.startswith("HTTP 200") for v in out.values()): sys.exit(1)


def paged(path, max_pages=30):
    """Every item behind a Langfuse cursor-paged list. Stops only when no
    cursor is left (an empty page may still carry one). Past max_pages it
    exits rather than return a list it knows is partial."""
    items, cursor = [], None
    for _ in range(max_pages):
        page = path + (("&" if "?" in path else "?") + "cursor=" + urllib.parse.quote(cursor) if cursor else "")
        s, d = call("langfuse", page)
        if s != 200: sys.exit(json.dumps({"status": s, "body": d}))
        items += d.get("data") or []
        cursor = (d.get("meta") or {}).get("cursor")
        if not cursor: return items
    sys.exit(json.dumps({"error": f"truncated: more than {max_pages} pages behind {path.split('?')[0]}; use a shorter window"}))


# Operations whose candidates an editor approves or rejects one by one, so an
# undecided candidate means unfinished work. Monitored-source listings feed the
# discovery inbox instead, and enrich only fills in one candidate's fields.
EDITOR_DECIDED_OPS = ("admin.manual_source", "admin.parse_url", "admin.source_reparse", "organizer.submission")
CONFIRMED = {"missing", "extraction_error", "fabricated"}
FIELD_GROUPS = {"date_time": ("date", "year", "startTime", "endTime", "occurrences"), "location": ("venue", "city"),
                "title": ("title",), "category": ("category",)}


def _ts(v):
    return datetime.fromisoformat(v.replace("Z", "+00:00")) if v else None


def _pct(values, q):
    v = sorted(values)
    return round(v[min(len(v) - 1, int(q * len(v)))], 1) if v else None


def summarize_parser(gens, scores, now, undecided_after_hours=72):
    """Deterministic parser metrics from Langfuse generations and editor scores.
    Structure and counts only: no candidate wording is read or returned."""
    ops = collections.defaultdict(list)
    for g in gens: ops[(g.get("metadata") or {}).get("operation") or "?"].append(g)
    operations = {}
    for op, rows in sorted(ops.items()):
        md = [r.get("metadata") or {} for r in rows]
        lat = [(_ts(r["endTime"]) - _ts(r["startTime"])).total_seconds() for r in rows if r.get("endTime")]
        cost = sum((r.get("costDetails") or {}).get("total") or 0 for r in rows)
        usage = [r.get("usageDetails") or {} for r in rows]
        rejected = [m.get("validation.startsRejected") for m in md if m.get("validation.startsRejected") is not None]
        operations[op] = {
            "calls": len(rows),
            "levels": dict(collections.Counter(r.get("level") for r in rows)),
            "latency_s": {"p50": _pct(lat, .5), "p95": _pct(lat, .95), "max": _pct(lat, 1)},
            "tokens": {"input": sum(u.get("input") or 0 for u in usage), "output": sum(u.get("output") or 0 for u in usage)},
            "cost_usd": {"total": round(cost, 4), "per_call": round(cost / len(rows), 4)},
            "candidates": sum(m.get("validation.candidates") or 0 for m in md),
            "candidates_needing_review": sum(m.get("validation.candidatesNeedingReview") or 0 for m in md),
            # Absent in traces from before the API recorded it: None, not 0.
            "starts_rejected_by_evidence_check": sum(rejected) if rejected else None,
            "missing_fields": dict(collections.Counter(f for m in md for f in m.get("validation.missingFields") or [])),
            "parse_modes": dict(collections.Counter(m.get("validation.parseMode") for m in md)),
            "stop_reasons": dict(collections.Counter(m.get("stopReason") for m in md)),
            "ran_without_schema": sum(1 for m in md if m.get("structuredOutput") is False),
            "linked_to_posthog_session": sum(1 for m in md if m.get("posthogSessionId")),
        }
    sources = collections.Counter(str((g.get("metadata") or {}).get("event_source_id")) for g in gens
                                  if ((g.get("metadata") or {}).get("operation") or "").startswith("admin.") and (g.get("metadata") or {}).get("event_source_id"))
    decisions = collections.Counter()
    verdicts = collections.defaultdict(collections.Counter)
    decided = set()
    for sc in scores:
        name, value = sc.get("name") or "", sc.get("stringValue") or sc.get("value")
        if name == "editor_decision":
            decisions[value] += 1
            # Reopening overwrites the decision with "reopened": pending again.
            if value != "reopened": decided.add(sc["id"].rsplit("-decision", 1)[0])
        elif name.startswith("field_"):
            verdicts[name[6:]][value] += 1

    def rates(c):
        n = sum(c.values())
        if not n: return None
        return {"judged": n, "verdicts": dict(c), "kept_as_is": round(c["correct"] / n, 3),
                "confirmed_error_rate": round(sum(c[v] for v in CONFIRMED) / n, 3),
                "editorial_rate": round(c["editorial"] / n, 3), "uncertain_rate": round(c["uncertain"] / n, 3)}
    groups = {g: rates(sum((verdicts[f] for f in fs), collections.Counter())) for g, fs in FIELD_GROUPS.items()}
    cutoff = now - timedelta(hours=undecided_after_hours)
    old = [g for g in gens if ((g.get("metadata") or {}).get("operation") or "") in EDITOR_DECIDED_OPS and _ts(g["startTime"]) < cutoff]
    expected = {f"{g['traceId']}-c{i}" for g in old for i in range((g.get("metadata") or {}).get("validation.candidates") or 0)}
    return {
        "generations": len(gens),
        "prompt_versions": dict(collections.Counter(g.get("version") for g in gens)),
        "cost_usd_total": round(sum((g.get("costDetails") or {}).get("total") or 0 for g in gens), 4),
        "operations": operations,
        "reparses": {"calls": len(ops.get("admin.source_reparse", [])), "sources_parsed_more_than_once": sum(1 for n in sources.values() if n > 1)},
        "editor_decisions": dict(decisions),
        "fields": {f: rates(c) for f, c in sorted(verdicts.items())},
        "field_groups": groups,
        "undecided_candidates": {"older_than_hours": undecided_after_hours, "operations": list(EDITOR_DECIDED_OPS),
                                 "candidates": len(expected), "undecided": len(expected - decided)},
    }


def parser_quality(days):
    now = datetime.now(timezone.utc)
    since = (now - timedelta(days=days)).strftime("%Y-%m-%dT%H:%M:%SZ")
    gens = paged(f"v2/observations?type=GENERATION&fromStartTime={since}&limit=100&fields=core,basic,usage,metadata")
    gens = [g for g in gens if (g.get("metadata") or {}).get("operation", "") != "eval.extraction"]
    scores = paged(f"v3/scores?limit=100&fromTimestamp={since}")
    out = {"window": {"from": since, "to": now.strftime("%Y-%m-%dT%H:%M:%SZ")}, **summarize_parser(gens, scores, now)}
    print(json.dumps(out, ensure_ascii=False, indent=1))


def parser_trace(trace_id):
    if not trace_id.isalnum(): sys.exit("traceId: letters and digits only")
    gens = paged(f"v2/observations?traceId={trace_id}&type=GENERATION&limit=50&fields=core,basic,usage,metadata,io")
    scores = paged(f"v3/scores?limit=100&traceId={trace_id}")
    calls = []
    for g in gens:
        output = g.get("output")
        if isinstance(output, str):
            try: output = json.loads(output)
            except ValueError: output = None
        md = g.get("metadata") or {}
        calls.append({"observationId": g.get("id"), "operation": md.get("operation"), "promptVersion": g.get("version"),
                      "startTime": g.get("startTime"), "endTime": g.get("endTime"), "level": g.get("level"), "statusMessage": g.get("statusMessage"),
                      "usage": g.get("usageDetails"), "cost": (g.get("costDetails") or {}).get("total"),
                      "contentCaptured": md.get("contentCaptured"),
                      "ids": {k: v for k, v in md.items() if k.endswith("_id") or k in ("requestId", "posthogSessionId")},
                      "validation": {k[11:]: v for k, v in md.items() if k.startswith("validation.")},
                      "candidates": (output or {}).get("candidates") if isinstance(output, dict) else None})
    by_candidate = collections.defaultdict(dict)
    for sc in scores:
        cand = sc["id"][len(trace_id) + 1:].split("-")[0] if sc["id"].startswith(trace_id) else "?"
        by_candidate[cand][sc.get("name")] = sc.get("stringValue") or sc.get("value")
    print(json.dumps({"traceId": trace_id, "calls": calls, "editor_feedback": by_candidate}, ensure_ascii=False, indent=1))


def main(a):
    if a[:1] == ["check"]: return check()
    if len(a) == 2 and a[0] == "parser-quality" and a[1].isdigit(): return parser_quality(int(a[1]))
    if len(a) == 2 and a[0] == "parser-trace": return parser_trace(a[1])
    if len(a) == 3 and a[0] in ("ga4", "gsc"):
        s, d = google_post(ga4_url(a[1]) if a[0] == "ga4" else gsc_url(a[1]), json.loads(a[2]))
        print(json.dumps({"status": s, "body": d}, ensure_ascii=False))
        if s != 200: sys.exit(1)
        return
    if len(a) != 3 or a[0] not in HOSTS: sys.exit(__doc__)
    svc, cmd, arg = a
    if svc == "posthog" and cmd == "sql": s, d = query({"kind": "HogQLQuery", "query": arg})
    elif svc == "posthog" and cmd == "query": s, d = query(json.loads(arg))
    elif cmd == "get": s, d = call(svc, arg)
    else: sys.exit(__doc__)
    print(json.dumps({"status": s, "body": d}, ensure_ascii=False))
    if s != 200: sys.exit(1)


if __name__ == "__main__":
    main(sys.argv[1:])
