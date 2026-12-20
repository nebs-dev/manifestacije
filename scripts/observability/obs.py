#!/usr/bin/env python3
"""Read-only access to Manifestacije's production observability.

  obs.py check                       verify each service answers with the stored credentials
  obs.py posthog sql "<HogQL>"       HogQL query (SELECT / WITH only)
  obs.py posthog query '<json>'      Trends/Funnels/Retention/Paths/Stickiness/Lifecycle query
  obs.py posthog get <path>          GET https://eu.posthog.com/api/projects/@current/<path>
  obs.py sentry get <path>           GET https://de.sentry.io/api/0/<path>
  obs.py langfuse get <path>         GET https://cloud.langfuse.com/api/public/<path>

Output is JSON on stdout: {"status": <http status>, "body": <response>}.

Only GET is ever sent, except PostHog's query endpoint, which accepts only the
read query kinds above. Hosts are fixed. Credentials come from the macOS
Keychain (service names manifestacije-obs-*, stored by store-key.sh) and are
never printed. See docs/agents/observability.md.
"""
import base64, json, subprocess, sys, urllib.error, urllib.parse, urllib.request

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


def sentry_projects():
    return "".join(f"&project={i}" for i in SENTRY_PROJECTS.values())


def check():
    out = {}
    s, d = query({"kind": "HogQLQuery", "query": "SELECT count() FROM events WHERE timestamp > now() - INTERVAL 7 DAY"})
    out["posthog_events_7d"] = f"HTTP {s}" + (f": {d['results'][0][0]}" if s == 200 else f" {str(d)[:160]}")
    for name, path in (("session_recordings", "session_recordings/?limit=1"), ("insights", "insights/?limit=1"),
                       ("error_tracking", "error_tracking/issues/?limit=1")):
        s, d = call("posthog", path); out[f"posthog_{name}"] = f"HTTP {s}" + ("" if s == 200 else f" {str(d)[:120]}")
    s, d = call("sentry", f"organizations/{SENTRY_ORG}/issues/?query=is%3Aunresolved&statsPeriod=14d&limit=25{sentry_projects()}")
    out["sentry_unresolved_14d"] = f"HTTP {s}" + (f": {len(d)}" if s == 200 else f" {str(d)[:120]}")
    s, d = call("sentry", f"organizations/{SENTRY_ORG}/releases/?per_page=1{sentry_projects()}")
    out["sentry_latest_release"] = f"HTTP {s}" + (f": {d[0]['version'][:8] if d else None}" if s == 200 else "")
    s, d = call("langfuse", "projects")
    out["langfuse_project"] = f"HTTP {s}" + (f": {[p.get('name') for p in d.get('data', [])]}" if s == 200 else "")
    s, d = call("langfuse", "v2/observations?limit=1&fields=core")
    out["langfuse_observations"] = f"HTTP {s}" + ("" if s == 200 else f" {str(d)[:120]}")
    print(json.dumps(out, indent=1))
    if any(not v.startswith("HTTP 200") for v in out.values()): sys.exit(1)


def main(a):
    if a[:1] == ["check"]: return check()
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
