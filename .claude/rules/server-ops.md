---
paths:
  - "scripts/*.sh"
  - "scripts/*.mjs"
  - ".githooks/**"
  - "server/*.plist"
  - "server/scripts/install-server-agent.sh"
  - "server/src/dbBackup*"
  - "server/src/dbSnapshot*"
  - "server/src/pushNotify*"
  - "server/src/serverOutages*"
  - "server/contracts/src/requests/serverOutages.ts"
  - "server/contracts/src/formats/snapshotRetention*"
  - "ingest/src/backup/**"
  - "docs/restore.md"
---

# Server operations: deploy, test gate, backups, push alerts (nw-tracker)

> How each part works is in its script's or module's header comment; this file holds what a change must keep, and why.
> A section named in «…» that is not in this file is in `AGENTS.md` or in the file its index names for it.

## Deploy (`scripts/server-deploy.sh`, `gate.sh`, `deploy-gate.sh`)

**The primary is a home server deploying from GitHub `main`**

- An always-on Mac runs the server and the ingest service. The laptop runs no agents and no live database: dev servers
  use test or demo data, or a snapshot copy with `BACKGROUND_JOBS_ENABLED=0`.
- The server checkout takes no local commits or edits to tracked files (the deploy refuses, and a rollback is a
  `git reset --hard`). Its deploy key is read-only.
- **Never restart under an ingest run**: the deploy job holds `server-restart`. With the server down it deploys without
  the queue.
- **Old code never serves a new schema**: a deploy that brings migrations stops the old server first.
- The client is built beside what is served (`client/builds/<sha>`) and switched only at the restart.
- A commit whose deploy failed is not retried. The next push is.
- **A deploy must not undo machine settings:** poppler and qpdf from MacPorts, settings kept only in the installed
  plists (`scripts/agent-plist.sh` carries the named ones over), the Intel `ingest/python/.venv` built with
  `uv sync --frozen`, and npm skipping install scripts (hence the `better-sqlite3` load check).
- **Restart by hand:** `launchctl kickstart -k gui/$(id -u)/com.user.nw-tracker-server`, never while an
  ingest run is on.
- Agents are installed by `server/scripts/install-server-agent.sh` (run it first), `scripts/install-deploy-agent.sh`
  and `scripts/install-heartbeat-agent.sh`. Outcomes are in `cfraser/deploy.log`.

**Only a commit that passed the test gate is deployed**

- **A red `main` blocks every deploy: fix forward.** The gate is `npm run gate`, and each commit brings its own
  `scripts/gate.sh`. It is its own queue job (`deploy.gate`), started only when no other job runs.
- The commit that passed is the one deployed, even if `main` moved since. A later push is tested by a later run.
- A commit that failed is not tested again, except by `--retest` or Retry on its gate job.
- A gate that could not run (worktree, `npm ci`, `uv`) says nothing about the commit and is tried again.
- **The `<repo>-gate` worktree is the gate's own**: every run resets it and removes untracked files, so keep nothing
  there.
- The gate's test database is rebuilt unless nothing that builds it changed (`scripts/test-db-key.mjs`), so a failed
  commit's migrations never reach the next one.
- **By hand on the server:**
  - `scripts/server-deploy.sh --check` says what it would do.
  - `scripts/server-deploy.sh --retest` tests a commit again after a flaky failure.
  - `scripts/server-deploy.sh --skip-tests` deploys this one commit untested, for an urgent fix.
  - `scripts/deploy-gate.sh [<commit>]` tests without deploying.

**Deploy rollback**

- **The database is never restored automatically**: requests may have written since the snapshot. Migrations that ran
  stay applied, and the old code runs on that schema.
- To undo them, stop the server (`launchctl bootout`, since KeepAlive restarts a killed one) and restore the
  `before-deploy-<sha>` snapshot by hand. Anything written since is lost. The notification names both.

## Backups (`dbSnapshot.ts`, `dbBackupScheduler.ts`, `ingest/src/backup/`)

Rebuilding the server from the copies is `docs/restore.md`.

**`DB_BACKUP_*`** (`DB_BACKUP_ENABLED`, `DB_BACKUP_KEEP`, `DB_BACKUP_DIR`, `DB_BACKUP_DIR_KEEP`,
`DB_BACKUP_DIR_MONTHLY`)

- One snapshot per day for a window, then one per month. **Every label is pruned alike**, deploy and hand-made
  snapshots included.
- Prune by hand with `npm run db:prune-snapshots -w nw-tracker-server [-- --dir=<folder> --apply]` (report-first).
- On the home server `DB_BACKUP_DIR` is an iCloud Drive folder holding only the last few days (monthly off).
- **The copies that leave the machine** are the nightly mail (newest snapshot and config files, Gmail label
  `nw-tracker-backups`) and the Drive copy of `cfraser/`. Both are sealed with the Keychain passphrase
  `nw-tracker-db-backup`, which must also stay in the password manager.

**A snapshot proves itself**

- It is renamed into place only after SQLite's `quick_check` passes. A failed copy is deleted and the call throws.
- **A missing `DB_BACKUP_DIR` is an error, never created**: it may be an unmounted volume.

## Alerts (`server-down-check.sh`, `heartbeat.sh`, `notify.sh`, `pushNotify.ts`)

**`server-down`**

- A server crash-looping at boot writes nothing, so the deploy agent checks from outside and writes with `sqlite3`.
- A run holding the deploy lock checks nothing, and a deploy's own restart is no outage.
- It never creates a database (`sqlite3` would). A missing or unreadable one gets no message.

**Push alerts and the external heartbeat** (`docs/push-alerts-plan.md`)

- Off unless the root `.env` sets `HEARTBEAT_URL`, `DEMO_HEALTH_URL` with `DEMO_HEARTBEAT_URL`, or `NTFY_TOPIC`
  (`NTFY_SERVER` optional). Topic and URLs are secrets and are never printed.
- **ntfy is a public relay, so a push carries a title only**: no body, no click URL. A triage push adds at most the
  key's family, never the rest of the key or a finding's text.
- Only the condition keys in `PUSH_CONDITION_ALLOWLIST` push from the server (`error:` is left out as noisy). Every
  notification the deploy script writes pushes too.
- **A failed push is never a condition**: the push channel failing must not push.
- **The heartbeat only ever stops pinging, it never reports a failure**, so a deploy's restart does not read as down.
  It is its own agent (the deploy agent exits silently while a gate holds the lock) and uses no database and no node,
  so it works when the rest is broken.
- `scripts/notify-test.sh` sends one test push and one ping.
