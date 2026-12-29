# Rebuilding the home server from its backups

What to do when the home server is gone: a new Mac (or the laptop) takes over from the copies
that leave the machine every night. Rehearsed 2026-12-15 (docs/verification-layers-plan.md,
Wave 7 item 2). The repository is public: no value of a secret or of a personal account is
written here, only where it lives.

## What exists off the machine

| Copy | Where | What it holds |
|---|---|---|
| Database mail | Gmail, label `nw-tracker-backups` (one per day for 30 days, then one per month) | `<snapshot>.db.xz.enc` (the newest snapshot of that night) and `config-<snapshot stamp>.tar.xz.enc` (`.env`, `PARSERS.md`, every top-level `cfraser/*.json` / `*.md`, `server/data/fintual-goal-map.json`). The mail's text states each file's sha256 and its restore commands. |
| `cfraser/` | Google Drive, folder `nw-tracker-cfraser-backups` (the OAuth app's own folder) | A weekly full copy `<stamp>-cfraser-full.tar.xz.enc` and the newest change set `<stamp>-cfraser-changes.tar.xz.enc`, each beside its `<name>.manifest.json.xz.enc`. No browser profiles, traces, captures, diagnostics, mail cache or logs. |
| Secrets | The owner's password manager | The backup passphrase and every Keychain item below, and the Drive OAuth client's id and secret. |
| Code | GitHub `main` | Everything else. |

Every sealed file is xz, then `openssl enc -aes-256-cbc -md sha256 -pbkdf2 -iter 600000` with
the one backup passphrase (Keychain `nw-tracker-db-backup` / `passphrase`). A Drive copy records
its iteration count in its Drive app properties (`iterations`), not visible in the web UI; every
copy so far used 600000, the code's `DB_BACKUP_PBKDF2_ITERATIONS`.

## 1. The machine

- macOS, logged in to a GUI session (the bank fetchers need a window server), `pmset` set never
  to sleep if it is the always-on machine.
- nvm with the Node of `.nvmrc`; never `npm i -g npm@latest`.
- MacPorts: `poppler`, `qpdf`, `xz`; `uv` on PATH.
- Clone `main`, then `npm ci` at the root. npm 11 may skip `better-sqlite3`'s install script:
  check `cd server && node -e 'require("better-sqlite3")(":memory:")'`, and if it fails run
  `npx --yes node-gyp rebuild --release` in `server/node_modules/better-sqlite3` (the deploy does the same).
- `cd ingest/python && uv sync --frozen`; then
  `npm run build:lider-reader -w nw-tracker-ingest` for the Lider fetcher's own venv (the versions of
  `ingest/python/lider-reader.lock`, and its browser). The deploy never runs it: run it again after a
  commit that changes that file.

## 2. The secrets

Put the passphrase in the new machine's Keychain first (it prompts; paste from the password
manager):

```bash
security add-generic-password -s nw-tracker-db-backup -a passphrase -w
```

The other `nw-tracker-*` items, from the password manager, each with the account the fetcher's
config names (`cfraser/<site>-fetch.json` once restored): `17track`, `afc`, `afp-uno`, `buk`,
`buda` (two accounts, which `npm run setup:buda` asks for), `clave-unica`, `gmail`, `lider`, `metlife`, `racional`, `santander`. `nw-tracker-google-drive` is
not typed: `npm run backup:drive-auth -w nw-tracker-ingest` writes it (step 6). Run these in a
Terminal on the machine itself: the Keychain is locked over SSH.

## 3. The copies

Download into an empty folder, say `~/nw-restore-inputs`: both attachments of the newest mail
under `label:nw-tracker-backups` (Gmail's plain search does not match a label name), and from
Drive the newest full copy, its manifest, and the newest change set with its manifest if one is
newer than the full. Then, with `R` the clone:

```bash
IN=~/nw-restore-inputs; W=~/nw-restore-work; mkdir -p "$W"
for f in "$IN"/*.xz.enc; do
  b=$(basename "$f" .enc)
  security find-generic-password -s nw-tracker-db-backup -a passphrase -w \
    | openssl enc -d -aes-256-cbc -md sha256 -pbkdf2 -iter 600000 -pass stdin -in "$f" -out "$W/$b"
  xz -d -f "$W/$b"
done
shasum -a 256 "$W"/*
```

If the passphrase has an accent or an «ñ», `-w` prints its hexadecimal digits instead. A copy sealed before the server ran
the change that reads secrets with `-g` (December 2026) was sealed with those digits, so the command above opens it; a later one
is sealed with the passphrase itself: take it from the password manager and give it to `openssl` with `-pass file:<file>`.

The database and config tar must print the sha256 the mail states. Then unpack **in this
order**, newest last, since the config tar and the `cfraser/` copies overlap and the newer must
win (`tar -C` always: never unpack inside another checkout):

```bash
tar -xf "$W"/config-*.tar -C "$R"
tar -xf "$W"/*-cfraser-full.tar -C "$R"
tar -xf "$W"/*-cfraser-changes.tar -C "$R"   # only when a change set is newer than the full
```

then delete every path the change set's manifest lists under `deleted`, and check every file
against the newest manifest (a change set's manifest lists only its own files; the rest are the
full's):

```bash
python3 -I - "$W"/<newest>.manifest.json "$R" <<'EOF'
import json, sys, hashlib, os
m = json.load(open(sys.argv[1])); root = sys.argv[2]
for p in m["deleted"]:
    if os.path.exists(os.path.join(root, p)): print("still there:", p)
bad = [f["path"] for f in m["files"]
       if hashlib.sha256(open(os.path.join(root, f["path"]), "rb").read()).hexdigest() != f["sha256"]]
print(len(m["files"]) - len(bad), "ok,", len(bad), "differ:", bad[:10])
EOF
```

A name with an accent comes back from tar decomposed (NFD); macOS opens it under either form.
Finally `cp "$W"/<snapshot>.db "$R/server/data/nw-tracker.db"`.

## 4. First boot, read-only

Before anything can fetch or write elsewhere:

```bash
cd "$R/server" && SERVE_CLIENT_DIST=1 BACKGROUND_JOBS_ENABLED=0 PORT=3091 npx tsx src/index.ts
```

(build the client first: `npm run build -w nw-tracker-client`). Expect migrations to apply or
be up to date, `/api/health` ok with a `client_build`, the home page, and
`/api/import-sync/document-coverage` with the documents present. Stop it.

Look at `.env` before going live: `ALLOWED_HOSTS` names the old machine's private-network
address and public name, `DB_BACKUP_DIR` a folder that must exist (or remove the key).

## 5. The agents

```bash
server/scripts/install-server-agent.sh
ingest/switch-schedule.sh to-server
scripts/install-deploy-agent.sh
scripts/install-heartbeat-agent.sh
```

The tracked plists are templates (`scripts/agent-plist.sh` fills this checkout's path and the
PATH of this shell's Node and MacPorts). `switch-schedule.sh to-server` is what turns the polls
on (`INGEST_SCHEDULER_ENABLED=1` in the installed server plist); without it nothing fetches and
nothing says so. The heartbeat agent pings only while `HEARTBEAT_URL` is in `.env`; then run
`scripts/notify-test.sh` once (one push, one ping: docs/push-alerts-plan.md P4). Machine settings that live only in the installed copies, set by hand with
`plutil -replace EnvironmentVariables.<KEY> -string <value>` and kept by every reinstall: the
ingest service's run gates (`NW_TRACKER_PARALLEL_BANK_SESSIONS=1` on the home server, after its
supervised trial; `ingest/src/runner/runGates.ts`).

## 6. The sessions that need a person

- Drive: `npm run backup:drive-auth -w nw-tracker-ingest` with the OAuth client's id and secret.
- Racional asks for this device's passkey: run `npm run fetch:racional -w nw-tracker-ingest` in a
  terminal at the screen and confirm it (PARSERS.md «Racional»).
- Lider BCI signs in by itself on the first run. Only with `"solve_bot_check": false` in `cfraser/lider-fetch.json`:
  `npm run fetch:lider-bci -w nw-tracker-ingest -- --hand-check` at the screen, pass the site's bot check in the
  window, and the app signs in and keeps the session.
- Santander, the AFP and AFC portals, MetLife and Buk sign in on the first run; watch the first
  daily poll.

## What is lost

What happened after the newest snapshot (up to a day). Most of it the next polls fetch again:
mail streams restart from their cursors in `cfraser/` (restored), bank listings re-list the open
month. Hand edits made in the app since the snapshot are gone.

## Undoing a failed deploy by hand

Only when `scripts/server-deploy.sh --undo --discard-writes` cannot (it says why in `cfraser/deploy.log`). The snapshot, the
old commit and the client build are in `cfraser/.deploy-undo` (`cfraser/.deploy-journal` for a deploy that was cut off);
fill the three lines from it. If that snapshot is gone, `server/data/nw-tracker.undo.db` is the same file.

```bash
cd ~/Projects/nw-tracker
SNAP=<snapshot>; OLD=<old>; BUILD=<build>
launchctl bootout gui/$(id -u)/com.user.nw-tracker-deploy   # or it goes on with the deploy meanwhile
launchctl disable gui/$(id -u)/com.user.nw-tracker-server
launchctl bootout gui/$(id -u)/com.user.nw-tracker-server   # an error is fine: it was not loaded
lsof server/data/nw-tracker.db   # must print nothing: any other process still has the database open
sqlite3 "file:$SNAP?immutable=1" 'PRAGMA integrity_check;'   # must print ok, or stop here
for s in "" -wal -shm; do [ -e server/data/nw-tracker.db$s ] && mv server/data/nw-tracker.db$s server/data/nw-tracker.failed-deploy-by-hand.db$s; done
cp "$SNAP" server/data/nw-tracker.db
git reset --hard "$OLD" && npm ci && ln -sfh "builds/$BUILD" client/dist
rm -f cfraser/.deploy-undo cfraser/.deploy-journal server/data/nw-tracker.undo.db
launchctl enable gui/$(id -u)/com.user.nw-tracker-server
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.user.nw-tracker-server.plist
echo "$(git rev-parse origin/main):failed" > cfraser/.deploy-state   # or the agent deploys the same commit again
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.user.nw-tracker-deploy.plist
```

The database and the code go back together: old code on the migrated database does not start.

A server that does not start at a login although nothing failed: `launchctl print-disabled gui/$(id -u)` lists it as
disabled when a deploy was cut off and the deploy agent never ran again. Run `scripts/server-deploy.sh` once: it finishes
that deploy.
