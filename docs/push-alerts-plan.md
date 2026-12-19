# Push alerts and an external heartbeat

Plan of 2026-12-18 (wave P of `docs/next-wave-plan.md`). P1–P3 built 2026-12-18 (branch
`claude/wave-p-push-212af8`); P4 is the owner's, by hand. Where the build differs from the text
below:

- **A push is published as JSON** (`POST <NTFY_SERVER>/` with `{"topic", "title", "priority"}`),
  not with `Title:` / `Priority:` headers: a title with «» or accents needs no header encoding in
  `curl` or `fetch` (undici refuses non-Latin-1 header values). Still a title only, no click URL.
- **The overflow push reads «More notifications on the Activity page»**, sent with the sixth push of
  a window: the count is not known then, and a timer to send it at the window's end was not worth it.
- **Inside a transaction** the server's push waits one turn and goes only if the row is still there
  (a rollback took it back).
- **The scripts read `NW_ENV_FILE`** (default the root `.env`) so tests never read a real one; an
  environment value wins over the file. `notify-test.sh` exits 1 when either path is not set or not
  accepted.

## Extensions (2026-12-19)

- **P5. Demo heartbeat.** `scripts/heartbeat.sh` also probes the hosted demo: with `DEMO_HEALTH_URL`
  (its `https://…/api/health`) and `DEMO_HEARTBEAT_URL` (a second healthchecks check, same period and
  grace, ntfy integration on the same topic) both set in the root `.env`, a 200 with `ok: true` pings
  the second check; anything else pings nothing. Independent of the local server and of
  `HEARTBEAT_URL`; its own state file (`cfraser/.demo-heartbeat-state`, `NW_DEMO_HEARTBEAT_STATE`) and
  log lines, the URLs never printed. The probe is no visit and does not wake the demo's market:
  `/api/health` is excluded by `isCountableRequest` (`demoAnalytics.ts`), the only caller of
  `noteDemoMarketActivity`; curl's user agent is a bot too. It appears as a `GET /api/health` row in
  the usage and performance log, as Render's own checks do.
- **P6. Outage log.** The healthchecks push says a server is down; nothing in the app recorded it
  when the whole Mac was off. The heartbeat keeps the last minute it saw the server healthy
  (`cfraser/.heartbeat-gap`); on the first healthy answer after more than 5 minutes it POSTs the gap
  (`{from_at, to_at}`, epoch seconds) to `/api/ingest/server-outages`, which writes one keyless `log`
  «Server was unreachable from <from> to <to>» (Chile time) under «Other activity». Decisions: the
  route sits under the ingest access rules (local, `INGEST_TOKEN`, never the demo) as the service's
  error reports do; epoch seconds avoid a zone to misread; a malformed, reversed, over-30-day or
  future gap is a 400 and is dropped by the script; a gap the server did not accept stays in the
  state file (at most 5) and is retried every run; no server-side dedupe (no table for a log line:
  only a lost answer after the write could log a gap twice); not a condition and not a push.

## Why

Every notification is an `app_messages` row read on the Activity page. When the home server, the
Mac, its power or its network is gone, nothing tells the owner: `server-down` is itself a row, and a
database that cannot be opened was accepted as «only the agent's log and the nightly backup mail not
arriving» (`docs/everything-attention-plan.md` §2.6, §8.5). This plan closes that gap with two
things outside the machine: a **dead-man's switch** (silence = alert) and a **phone push** for a
short list of critical notifications.

## Decisions (2026-12-18)

1. **Heartbeat: healthchecks.io** (free tier), one check, period 1 min, grace 5 min. Its own ntfy
   integration delivers «down» and «back up», so the dead-man needs nothing from the Mac.
2. **Push: ntfy.sh** with an unguessable topic (no account; the iOS app subscribes; one `curl`).
   ntfy.sh is a public relay: a push carries a **title only** — never a body, an amount, an account
   number or a name — and **no click URL**: it would hand the home server's public name to the relay,
   and the API has no login (the host allowlist is its fence).
3. **A separate tiny LaunchAgent** pings the heartbeat, not the deploy agent: the deploy agent exits
   silently while a gate or deploy holds `cfraser/.deploy.lock` (`server-deploy.sh:213-219`), which
   would read as an outage for the gate's whole run.
4. **Secrets in the root `.env`**: `HEARTBEAT_URL`, `NTFY_TOPIC` (and optional `NTFY_SERVER`,
   default `https://ntfy.sh`). The server reads them live (`LIVE_ENV_VARS`, `config.ts`), the scripts
   with `sed` like `INGEST_TOKEN` (`server-deploy.sh:105`). Unset = everything off.
5. **Never on the demo or under Vitest** (`!process.env.VITEST && !deploymentProfile().demo`, the
   `runtimeErrorsRecorded` rule, `runtimeErrors.ts:258`).

## P1. Heartbeat agent

- `scripts/heartbeat.sh`: `curl -m 10 http://127.0.0.1:<port>/api/health`; healthy (200, `ok: true`)
  → `curl -m 10 -fsS "$HEARTBEAT_URL"`; unhealthy → **no ping**, so healthchecks' 5-minute grace
  decides. A deploy restarts the server (one with migrations stops it first), and an explicit `/fail`
  would push «down» on every deploy; `server-down-check.sh` waits 10 minutes for the same reason. No
  lock, no database, no node. Every curl `|| true`, so the script always exits 0.
- LaunchAgent `com.user.nw-tracker-heartbeat`, `StartInterval` 60, installed by
  `scripts/install-heartbeat-agent.sh` (copy of `install-deploy-agent.sh`: plist via
  `scripts/agent-plist.sh`, `plutil -lint`, bootout/bootstrap). Log `cfraser/heartbeat.log`, one line
  only on a state change.
- What it proves: the Mac is awake, launchd runs agents, the network reaches the internet, and the
  server answers. A server down longer than the grace is a healthchecks «down» push (and «up» when it
  answers again). It does not replace `server-down` (that one stays the in-app record).

## P2. Push from the shell scripts

- `scripts/notify.sh`, sourced: `notify <title> [priority]` → `curl -m 10 -fsS -H "Title: …"
  -H "Priority: …" -d "" "$NTFY_SERVER/$NTFY_TOPIC" || true`.
- `server-deploy.sh` `message()` (:78-99) calls `notify` when the kind is `notification`: «Deploy
  failed», «Tests failed: <sha> (not deployed)», «Tests could not run», the demo release failures.
  These rows carry no condition key, so the server-side hook never sees them.
- `server-down-check.sh`: `notify` on raise (:98) and on resolve (:65, «Server answering again»).
  This is the one resolve that pushes.

## P3. Push from the server

- `server/src/pushNotify.ts`: `pushNotification(title, conditionKey)` — `fetchOut` with a 10 s
  timeout, fire-and-forget, never throws (a failure is a stderr line; the push channel failing must
  not become a condition of its own that pushes). Off unless `NTFY_TOPIC` is set, and never on the
  demo or under Vitest.
- Called from `insertAppMessage` (`appMessages.ts:62-77`, the only server writer) after the INSERT,
  for `kind === "notification"` whose `conditionKey` matches the allowlist, and never with `dryRun`. `raiseConditionOnce`
  already inserts once per open condition, so a push happens once per episode.
- Allowlist (prefixes), in one exported constant beside the key builders:
  `db-backup`, `db-backup-secondary`, `ingest:nightly`, `bank-login:`, `job-overdue:`,
  `cache-warm`, `foreign-keys`, `condition-triage`. Not `error:` (noisy; a daily digest is Later).
- Storm cap: at most 5 pushes per 10 minutes in memory; past that one «N more notifications on the
  Activity page» and silence until the window ends.

## P4. Owner setup (one time, by hand)

1. Install the ntfy iOS app, subscribe to a new random topic (e.g. 24 random characters).
2. Create a healthchecks.io check (period 1 min, grace 5 min), add the ntfy integration on the same
   topic.
3. Put `HEARTBEAT_URL` and `NTFY_TOPIC` in the home server's `.env`; restart the server
   (`nw-server-restart`) and run `scripts/install-heartbeat-agent.sh`.
4. `scripts/notify-test.sh` sends a test push and one heartbeat ping; then stop the heartbeat agent
   for six minutes once to see healthchecks' «down» push arrive, so both paths are proven before they
   are relied on.

## Tests

- `pushNotify.test.ts`: allowlist matching, the storm cap, off without the env var and on the demo,
  a rejected fetch never throws (stubbed with `vi.stubGlobal`).
- Shell: `heartbeat.sh` and `notify.sh` honour `NW_*` overrides (`NW_HEALTH_URL`, `NTFY_SERVER`
  pointed at a local stub) like `server-down-check.sh` does; a run with nothing set does nothing.

## Docs

AGENTS.md «Server runtime modes»: a bullet for the heartbeat agent and the push allowlist;
`docs/everything-attention-plan.md` §8.5's accepted gap now points here; `docs/restore.md` lists the
heartbeat agent among the agents to reinstall.

## Triage pushes

The condition triage pushes a stored finding the owner can act on: «Claude fixed it automatically», «Claude has a question» (blocking, unanswered) or «Claude has a fix ready», each with the condition family slug only (never the key's account ids, a title or a summary: ntfy.sh is a public relay). Hooked in `POST /api/conditions/findings` after auto-apply; shares `admitPush`/`publishPush` and the storm cap. By-hand options, `unknown` and `code_bug` findings push nothing.
