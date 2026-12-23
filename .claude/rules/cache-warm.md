---
paths:
  - "server/src/dashboardCacheWarmer*"
  - "server/src/visitedPagesWarm*"
  - "server/src/rentabilidadDailyWarm*"
  - "server/src/cacheWarm*"
  - "server/src/apiRequestsInFlight*"
  - "server/src/requestInputs*"
  - "server/src/seriesIdentity*"
  - "server/src/plIdentity*"
  - "server/src/cacheCanary*"
  - "server/scripts/profile-warm-holds.ts"
  - "server/scripts/cache-canary.ts"
---

# The dashboard cache warmer and the checks that follow it (nw-tracker)

> How it works is in the header comments of `dashboardCacheWarmer.ts`, `apiRequestsInFlight.ts`,
> `requestInputs.ts`, `cacheRegistry.ts`, `seriesIdentity.ts`, `plIdentity.ts` and `cacheCanary.ts`; this file
> holds the rules a change must keep and why. A section named in «…» that is not in this file is in `AGENTS.md` or in the file
> that index names for it.

- **The warmed object is the served response** (`CACHE_WARM_ENABLED`, default on). The warm fills the same cache
  entries a request reads, so a payload it builds another way is never found.
- **Nothing invalidates a cache by hand.** The change log drops what a write reached (`cacheRegistry.ts`, families in
  `cacheFamilies.ts`); a manual drop hides a missing dependency, which then goes stale on the next path.
- **A live price move starts no warm.** With the stream a price moves every few seconds; the request that needs the
  payload rebuilds it on the cached history.
- **Requests go first.** Only the gaps between steps wait for `/api` to go quiet. A step in progress must not: a request
  may be awaiting its promise and would wait on itself.
- **The warm never holds the event loop long**, because the hosted demo has half a CPU and is restarted when its health
  check goes unanswered. A new input is its own cached entry, built ahead of the payload through `warmSlicer`; one with no
  cached pieces goes through `warmAggregationInPieces`. Check a new step with `server/scripts/profile-warm-holds.ts`
  (the limit is in demo-ops.md «The warm keeps `/api/health` answering»).
  - Work cut into pieces yields with `loopTurn` (`loopTurn.ts`), never one bare `setImmediate`: the loop accepts one
    connection per turn, so a page's burst of requests otherwise waits a whole piece each, the health check last. The
    stall log shows nothing of it.
  - Nothing read before a gap may reach an entry built after it, since a write can land in the gap: each stretch opens
    its own memos.
  - The checking expense lines' matching is one pass over every account with one shared set of deposits; split by account,
    two accounts could claim the same deposit.
- **A cold home-page request builds its inputs in the same pieces** (`requestInputs.ts`), with a slicer that never waits
  for the API to go quiet, because a request is waiting for the work. A new input of the home bundle goes in both the warm
  and `requestInputs.ts`.
- **The checks after a warm** (docs/invariants.md I4, I5, I6) compare two independent builds of the same figures, so
  neither side may be made to read the other's cache. None runs on the demo. The two identities' streaks
  are stored (`settleStoredStreak`), so a deploy neither restarts one nor notifies twice.
  - `series-identity:<unit>`: monthly against daily net worth, after each full warm; notifies on the second warm.
  - `pl-identity:<unit>`: daily against monthly P/L per group, once a Chile day; notifies on the second day. A debt
    member's first months are set aside on purpose.
  - `cache-canary:<unit>`: the served past against a cold build on a snapshot, 23:20 Chile, before the rollover drops
    what it tests. It only logs until `CACHE_CANARY_NOTIFIES` is on, which waits for clean nights on the home server.
- **A check that throws never fails the warm**: it is `check-failed:<check>` and ends when that check next completes. A warm
  or slow-lane run that fails is the condition `cache-warm`, ended once no lane is failing.
