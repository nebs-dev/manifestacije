# Pinning the validated address (DNS rebinding)

**Status:** fixed. This document now records how, and what is left.

## The gap

`apps/api/src/common/ssrf.ts` validates every URL the server fetches on a
user's behalf. But a hostname was resolved once for the check and again when
the socket opened, so a DNS server answering differently between those two
moments could point the connection somewhere the check never saw. This is the
standard time-of-check/time-of-use gap in any guard that validates a hostname
rather than a connection.

## The fix

`assertPublicHttpUrl` now returns the addresses that passed, and `safeFetch`
hands those to an undici `Agent` through `connect.lookup`, so the socket can
only go to an address the guard already approved. Nothing else about the
transport changed: it is still `fetch`, still manual redirects with each hop
re-checked, still the same response cap and time budget.

Until 18 December 2026 that was true of `safeFetch` only. `politeFetch`
(`monitored-sources/source-fetch.ts`), which every monitored-source check uses
and which also fetches the sub-page and API URLs those checks find inside the
pages they read, ran the same check and then a plain `fetch` — so on that path
the name was still resolved twice. It now goes through `safeFetch`'s transport
(`safeFetchFollowingRedirects`, which also reports the final URL), and
`apps/api/test/source-fetch.spec.ts` proves the connection uses the approved
address: a name that only the guard's resolver can answer still reaches the
test server. Its timeout is now one 12-second budget for the whole call,
every redirect hop and the body included, instead of 12 seconds per hop.

`safeFetch` itself used to stop its timer once headers arrived, so a source
that answered at once and then sent a byte at a time could hold any caller
open for as long as it kept sending. The timer now runs until the body has
been read; `source-fetch.spec.ts` covers it with a server that drips a byte
every half second.

`apps/api/test/ssrf-pinning.spec.ts` proves it against a hostile resolver —
one that answers with a public address the first time, so the check passes,
and a loopback address every time after, which is what a rebinding attack
does. Real sockets and a real local server, because the point is what the
transport does; a mocked `fetch` could not show it.

## Why the undici version is pinned exactly

An `Agent` from the wrong undici is rejected by Node's own `fetch` with
`TypeError: fetch failed — invalid onRequestStart method`. This was measured,
not assumed, on the versions this project runs:

| undici | Node 22.13.0 | Node 22.23.4 (production) | Node 24.22.2 | Node 26.5.0 |
| --- | --- | --- | --- | --- |
| 8.12.4 | fails to import | rejected | rejected | works |
| **7.30.2** | **works** | **works** | **works** | **works** |
| 6.29.1 | works | works | not measured | not measured |

So `undici` is a runtime dependency pinned to `7.30.2`, not a range. It must
stay a `dependencies` entry rather than `devDependencies`: the API's build
installs production dependencies only, so a dev-only entry would be missing at
runtime.

Treat an undici or Node upgrade as a change that needs this table re-measured.
`ssrf-pinning.spec.ts` fails loudly if the combination stops working, which is
the point of having it.

## What this does not cover

- **Pinning follows the guard, not the other way round.** If
  `assertPublicHttpUrl` ever returns an address it should not have, the
  connection goes there. The address classifier is what keeps that honest, and
  it has its own tests. On 18 December 2026 it learned IPv4-translated
  addresses (`::ffff:0:a.b.c.d`), local-use NAT64 (`64:ff9b:1::/48`), Teredo,
  site-local, the discard prefix and the IPv4/IPv6 documentation ranges, and
  stopped refusing all of `192.0.0.0/16` when only `192.0.0.0/24` is reserved
  — the wider check had been refusing WordPress.com (`192.0.78.0/24`).
- **A host that is legitimately multi-homed** is pinned to the first validated
  address for the whole call, including across redirects to the same host.
  That is a small availability trade, not a correctness problem: every address
  was validated before any of them was used.
