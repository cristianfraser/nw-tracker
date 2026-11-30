#!/bin/bash
# Deploy the primary server from GitHub `main` (the home server pulls; nothing pushes to it).
#
#   scripts/server-deploy.sh            # what com.user.nw-tracker-deploy runs every few minutes
#   scripts/server-deploy.sh --check    # say what it would do, change nothing
#
# Each run: fetch origin/main; when it moved, enqueue a deploy job in the server's job queue
# (docs/job-queue-plan.md) and claim it — the queue grants it only when nothing else runs (the
# `server-restart` resource: an ingest run in flight finishes first, and nothing new starts while
# the deploy waits or runs). Once granted: snapshot the database, fast-forward, `npm ci` only when
# a package file changed, rebuild the client beside the served one and swap it in, register the
# instruments the registry lacks (the script also applies pending migrations), restart the server (and the ingest service when its
# code changed), wait for /api/health to report the new commit, and complete the job. A deploy
# whose server does not come back healthy is rolled back to the previous commit. Pushes made while
# a deploy waits are deployed together: the queued job moves to the newest commit. Outcomes go to
# cfraser/deploy.log, to the job, and to the app's messages (a failure as a notification).
set -euo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
LOG="$REPO/cfraser/deploy.log"
STATE="$REPO/cfraser/.deploy-state"
LOCK="$REPO/cfraser/.deploy.lock"
DB="$REPO/server/data/nw-tracker.db"
API="http://127.0.0.1:${PORT:-3001}"
DOMAIN="gui/$(id -u)"
SERVER_AGENT=com.user.nw-tracker-server
INGEST_AGENT=com.user.nw-tracker-ingest
CHECK=0
[[ "${1:-}" == "--check" ]] && CHECK=1

log() { printf '[%s] %s\n' "$(TZ=America/Santiago date '+%Y-%m-%d %H:%M:%S')" "$*" | tee -a "$LOG"; }

# Log a waiting reason once per (target commit, reason), not every few minutes.
log_once() {
  local key="$1"; shift
  if [[ "$(cat "$STATE" 2>/dev/null || true)" != "$key" ]]; then
    echo "$key" > "$STATE"
    log "$*"
  fi
}

message() { # kind title body
  # SQL doubles a single quote. The pattern must be a variable: inside double quotes `\'` keeps
  # its backslash, so a commit title with an apostrophe broke the INSERT (2026-10-30).
  local q="'"
  local esc_title="${2//$q/$q$q}" esc_body="${3//$q/$q$q}"
  # Attached to the claimed deploy job (`app_messages.job_id`), so the job queue lists it under the
  # deploy's row; a deploy with the server down claims no job and writes none. This script runs
  # outside the server and can meet a database without the column (migration 391 not applied yet:
  # the old server still runs, or a restored older snapshot), so it asks the table at each message —
  # the restarted server may have added it since the last one — and leaves the job out without it.
  local job="NULL"
  [[ "${JOB_ID:-}" =~ ^[0-9]+$ ]] && job="$JOB_ID"
  local has_job_column
  has_job_column="$(sqlite3 "$DB" "SELECT COUNT(*) FROM pragma_table_info('app_messages') WHERE name = 'job_id';" 2>/dev/null || true)"
  if [[ "$has_job_column" == "1" ]]; then
    sqlite3 "$DB" "INSERT INTO app_messages (kind, title, body, job_id) VALUES ('$1', '$esc_title', '$esc_body', $job);" \
      || log "could not record the message: $2"
  else
    sqlite3 "$DB" "INSERT INTO app_messages (kind, title, body) VALUES ('$1', '$esc_title', '$esc_body');" \
      || log "could not record the message: $2"
  fi
}

server_listening() { lsof -nP -iTCP:"${PORT:-3001}" -sTCP:LISTEN >/dev/null 2>&1; }

# The queue's worker endpoints take the ingest token when the server has one.
TOKEN="${INGEST_TOKEN:-}"
if [[ -z "$TOKEN" && -f "$REPO/.env" ]]; then TOKEN="$(sed -n 's/^INGEST_TOKEN=//p' "$REPO/.env" | tail -1)"; fi
JOB_ID=""
JOB_DONE=0
# "" until the deploy proper starts, "deploying" after, "finished" once it reached an outcome.
STAGE=""

jobs_api() { # path json [timeout s] → response body on stdout; non-zero on a failed request
  local args=(-sS -m "${3:-30}" -X POST -H 'content-type: application/json' -d "$2" -w '\n%{http_code}')
  [[ -n "$TOKEN" ]] && args+=(-H "authorization: Bearer $TOKEN")
  local out code
  out="$(curl "${args[@]}" "$API$1")" || return 1
  code="${out##*$'\n'}"
  printf '%s' "${out%$'\n'*}"
  [[ "$code" == 2* ]]
}

json_field() { /usr/bin/python3 -c 'import json,sys
v=json.load(sys.stdin)
for k in sys.argv[1].split("."):
    v=None if v is None else v.get(k)
print("" if v is None else v)' "$1"; }

# Keep the claimed job's lease (a deploy holds it 20 minutes without a heartbeat). The server
# restarting in between is expected: a missed heartbeat is not an error.
job_heartbeat() { [[ -n "$JOB_ID" ]] && jobs_api "/api/jobs/$JOB_ID/heartbeat" '{}' >/dev/null 2>&1 || true; }

job_complete() { # ok(true|false) error-or-empty
  [[ -z "$JOB_ID" ]] && return 0
  JOB_DONE=1
  local err="null"
  [[ -n "$2" ]] && err="$(/usr/bin/python3 -c 'import json,sys; print(json.dumps(sys.argv[1]))' "$2")"
  # Right after the restart the new server is busy rebuilding its caches and can take minutes to
  # answer; a deploy job left running holds `server-restart` (no ingest run starts) until its lease
  # runs out, so keep asking for up to ~10 minutes (2026-10-30: one 30 s try left job 9 holding it).
  local body="{\"ok\":$1,\"result\":{\"from\":\"$old\",\"to\":\"$new\"},\"error\":$err}"
  for attempt in 1 2 3 4 5; do
    jobs_api "/api/jobs/$JOB_ID/complete" "$body" 120 >/dev/null && return 0
    log "completing deploy job $JOB_ID: attempt $attempt did not get an answer"
    sleep 5
  done
  log "could not complete deploy job $JOB_ID (its lease will run out)"
}

# A run that is SIGKILLed or loses power leaves the lock behind; without this check every later
# run would exit here, silently, for good. A lock with no pid file (written by an older version
# of this script) only counts as stale after an hour, longer than any deploy.
if ! mkdir "$LOCK" 2>/dev/null; then
  holder="$(cat "$LOCK/pid" 2>/dev/null || true)"
  if [[ -n "$holder" ]]; then
    kill -0 "$holder" 2>/dev/null && exit 0
  elif [[ -z "$(find "$LOCK" -maxdepth 0 -mmin +60)" ]]; then
    exit 0
  fi
  log "Removing a stale deploy lock (pid ${holder:-unknown} is not running)"
  rm -rf "$LOCK"
  mkdir "$LOCK" 2>/dev/null || exit 0
fi
echo $$ > "$LOCK/pid"

# Whatever stops this run once it holds a job or has started deploying (a failed snapshot, a
# fast-forward refused by an untracked file, any `set -e` exit): complete the job, so it stops
# holding `server-restart` (no ingest run starts while it does), and do not retry this commit.
on_exit() {
  local rc=$?
  set +e
  if [[ "$STAGE" == "deploying" ]]; then
    log "Deploy of $short stopped (exit $rc) before it finished; not retrying this commit"
    echo "$new:failed" > "$STATE"
    message notification "Deploy failed: $short" "$(printf 'The deploy agent stopped (exit %s) before finishing %s; HEAD is %s. Details in cfraser/deploy.log.' "$rc" "$short" "$(git rev-parse --short=8 HEAD)")"
  fi
  if [[ -n "$JOB_ID" ]] && (( ! JOB_DONE )); then
    job_complete false "the deploy agent stopped (exit $rc) before finishing; see cfraser/deploy.log"
  fi
  rm -rf "$LOCK"
}
trap on_exit EXIT
cd "$REPO"

git fetch --quiet origin main
old="$(git rev-parse HEAD)"
new="$(git rev-parse origin/main)"
[[ "$old" == "$new" ]] && exit 0
short="$(git rev-parse --short=8 "$new")"
# A commit that failed and was rolled back is not retried; the next push is.
[[ "$(cat "$STATE" 2>/dev/null || true)" == "$new:failed" ]] && exit 0

if ! git merge-base --is-ancestor "$old" "$new"; then
  log_once "$new:diverged" "Not deploying $short: HEAD $(git rev-parse --short=8 "$old") has commits that are not on origin/main."
  exit 1
fi
if [[ -n "$(git status --porcelain --untracked-files=no)" ]]; then
  log_once "$new:dirty" "Not deploying $short: tracked files are modified in $REPO."
  exit 1
fi

changed="$(git diff --name-only "$old" "$new")"
commits="$(git log --format='%h %s' "$old..$new")"
if (( CHECK )); then
  echo "Would enqueue a deploy of $(git rev-parse --short=8 "$old") → $short:"; echo "$commits"
  exit 0
fi

# Never restart under an ingest run: the job queue grants the deploy when nothing else runs.
if server_listening; then
  if ! answer="$(jobs_api /api/jobs "{\"kind\":\"deploy\",\"sha\":\"$new\",\"reason\":\"deploy-agent: origin/main $short\"}")"; then
    log_once "$new:enqueue" "Not deploying $short: the server refused or did not answer the deploy job ($answer)."
    exit 1
  fi
  waiting=""
  # Poll the claim for a while (a run about to finish), then leave the job queued: the next run
  # of this agent enqueues it again, which also keeps it from going stale.
  for _ in $(seq 1 15); do
    claim="$(jobs_api /api/jobs/claim '{"kind":"deploy","worker":"deploy-agent"}')" || { waiting="the server did not answer the claim"; break; }
    JOB_ID="$(json_field job.id <<<"$claim")"
    [[ -n "$JOB_ID" ]] && break
    waiting="$(json_field waiting <<<"$claim")"
    sleep 10
  done
  if [[ -z "$JOB_ID" ]]; then
    log_once "$new:queued" "Waiting to deploy $short: $waiting."
    exit 0
  fi
  claimed="$(json_field job.payload_json <<<"$claim" | json_field sha)"
  if [[ "$claimed" != "$new" ]]; then
    job_complete false "claimed $claimed, but origin/main is $new"
    log "Deploy job $JOB_ID targets $claimed, not origin/main $new; completed it as failed, the next run enqueues again."
    exit 1
  fi
  log "Deploy job $JOB_ID granted"
else
  log "The server is not listening: deploying $short without the job queue."
fi

# patches/ holds patch-package's fixes to dependencies, applied by the root postinstall.
needs_ci() { grep -qE '(^|/)package(-lock)?\.json$|^patches/' <<<"$1"; }
ingest_changed() { grep -qE '^(ingest/|server/contracts/)|(^|/)package(-lock)?\.json$' <<<"$1"; }

install_deps() {
  needs_ci "$1" || return 0
  log "npm ci"
  npm ci --no-audit --no-fund >>"$LOG" 2>&1 || { log "npm ci failed"; return 1; }
  # npm 11 skips install scripts it has not been told to allow; the SQLite binding must load.
  if ! (cd server && node -e 'require("better-sqlite3")' 2>/dev/null); then
    log "better-sqlite3 did not load; rebuilding it"
    (cd server/node_modules/better-sqlite3 && npx --yes node-gyp rebuild --release) >>"$LOG" 2>&1 \
      || { log "better-sqlite3 rebuild failed"; return 1; }
  fi
}

# 1 once this run swapped a new build into client/dist (the one it replaced is client/dist.prev).
CLIENT_SWAPPED=0

build_client() {
  # Build beside the served client and swap it in with two renames: an in-place build empties
  # client/dist first, and the running server answered 404 for the whole build.
  log "client build"
  rm -rf client/dist.next
  npm run build -w nw-tracker-client -- --outDir dist.next >>"$LOG" 2>&1 || { log "client build failed"; return 1; }
  [[ -f client/dist.next/index.html ]] || { log "client build wrote no index.html"; return 1; }
  rm -rf client/dist.prev
  if [[ -d client/dist ]]; then mv client/dist client/dist.prev; fi
  mv client/dist.next client/dist
  CLIENT_SWAPPED=1
}

install_and_build() { install_deps "$1" && build_client; }

# The rollback's client: the build this run replaced, swapped back (no rebuild); a rebuild only
# when there is none to swap back. Nothing to do when the failed deploy never swapped its client
# in (the old one is still served). Prints nothing; returns non-zero when the old client is not
# being served.
restore_client() {
  (( CLIENT_SWAPPED )) || return 0
  if [[ -f client/dist.prev/index.html ]]; then
    rm -rf client/dist.failed
    mv client/dist client/dist.failed && mv client/dist.prev client/dist || { log "rollback: swapping client/dist.prev back failed"; return 1; }
    rm -rf client/dist.failed
    log "rollback: previous client swapped back from client/dist.prev"
    return 0
  fi
  log "rollback: no client/dist.prev to swap back; rebuilding the client"
  build_client || { log "rollback: client rebuild failed"; return 1; }
}

# Register the instruments the registry lacks (docs/demo-app-features-plan.md §4). Runs from the
# new checkout while the old server keeps serving: opening the database applies pending migrations
# (305's ADD COLUMNs, which the old code does not read), then every ticker in use gets its row from
# its price provider. A failure fails the deploy (the rollback path) with the script's output in the log.
register_instruments() {
  log "register market symbols"
  npm run -s register:market-symbols -w nw-tracker-server -- --apply >>"$LOG" 2>&1 || { log "register:market-symbols failed"; return 1; }
}

restart() {
  launchctl kickstart -k "$DOMAIN/$SERVER_AGENT" || return 1
  if ingest_changed "$1" && launchctl print "$DOMAIN/$INGEST_AGENT" >/dev/null 2>&1; then
    launchctl kickstart -k "$DOMAIN/$INGEST_AGENT"
    log "ingest service restarted"
  fi
}

healthy_at() { # sha → 0 when /api/health reports it, within 4 minutes
  local want="$1" got
  for _ in $(seq 1 48); do
    sleep 5
    got="$(curl -fsS -m 5 "$API/api/health" 2>/dev/null \
      | /usr/bin/python3 -c 'import json,sys; print(json.load(sys.stdin)["version"]["sha"])' 2>/dev/null || true)"
    [[ -n "$got" && "$want" == "$got"* ]] && return 0
  done
  return 1
}

# Optional, off by default (releasing the demo is the user's call): with NW_DEPLOY_RELEASE_DEMO=1 in
# the installed agent's environment, a healthy deploy of main is also released to the hosted demo
# (scripts/release-demo.sh --yes), pushing `demo` through RELEASE_DEMO_PUSH_REMOTE — a remote with a
# write credential, since the deploy key is read-only (docs/demo-market-publish-plan.md, «Releasing
# from the home server»). A refused or failed release never undoes the deploy: it is logged and
# raised as a notification.
release_demo_after_deploy() {
  [[ "${NW_DEPLOY_RELEASE_DEMO:-0}" == "1" ]] || return 0
  if [[ -z "${RELEASE_DEMO_PUSH_REMOTE:-}" ]]; then
    log "NW_DEPLOY_RELEASE_DEMO=1 but RELEASE_DEMO_PUSH_REMOTE is unset; not releasing $short"
    message notification "Demo not released: $short" "NW_DEPLOY_RELEASE_DEMO=1 needs RELEASE_DEMO_PUSH_REMOTE (a git remote that may push demo). Details in cfraser/deploy.log."
    return 0
  fi
  local out
  if out="$(RELEASE_DEMO_PUSH_REMOTE="$RELEASE_DEMO_PUSH_REMOTE" scripts/release-demo.sh --yes "$new" 2>&1)"; then
    printf '%s\n' "$out" | sed 's/^/    /' >>"$LOG"
    log "Released $short to the demo"
    message log "Demo release $short" "$(printf 'Released %s to the demo branch; Render builds it.\n%s' "$short" "$out")"
  else
    printf '%s\n' "$out" | sed 's/^/    /' >>"$LOG"
    log "Releasing $short to the demo failed (the deploy stands)"
    message notification "Demo release failed: $short" "$(printf 'The deploy of %s succeeded; releasing it to the demo did not.\n%s' "$short" "$out")"
  fi
}

STAGE=deploying
log "Deploying $(git rev-parse --short=8 "$old") → $short"
echo "$commits" | sed 's/^/    /' | tee -a "$LOG"
(cd server && npm run -s db:snapshot -- --label="before-deploy-$short") >>"$LOG" 2>&1
# shellcheck disable=SC2012 # snapshot names carry no spaces (dbSnapshot.ts)
SNAPSHOT="$(ls -t server/data/snapshots/*-before-deploy-"$short".db 2>/dev/null | head -1 || true)"
SNAPSHOT="${SNAPSHOT:-server/data/snapshots/<timestamp>-before-deploy-$short.db}"
# The migrations this deploy brings: they stay applied if it is rolled back (named in the notification).
new_migrations="$(git diff --name-only --diff-filter=A "$old" "$new" -- server/migrations | sed 's|^server/migrations/||' | tr '\n' ' ')"
git merge --ff-only --quiet "$new"

if job_heartbeat && install_and_build "$changed" && job_heartbeat && register_instruments && job_heartbeat && restart "$changed" && healthy_at "$new"; then
  STAGE=finished
  log "Deployed $short"
  message log "Deploy $short" "$(printf 'Deployed %s.\n%s' "$short" "$commits")"
  job_complete true ""
  rm -f "$STATE"
  release_demo_after_deploy
  exit 0
fi

STAGE=finished
log "Deploy of $short failed; rolling back to $(git rev-parse --short=8 "$old")"
git reset --hard --quiet "$old"
# No automatic database restore: requests may have written since the snapshot. The notification
# says which migrations stay applied and which snapshot to restore by hand.
rollback_problems=""
install_deps "$changed" || rollback_problems+="npm ci on the old commit failed. "
restore_client || rollback_problems+="The previous client could not be put back (see cfraser/deploy.log). "
restart "$changed" || rollback_problems+="Restarting the server failed. "
old_short="$(git rev-parse --short=8 "$old")"
if healthy_at "$old"; then
  outcome="was rolled back to $old_short"
  log "Rolled back to $old_short"
  job_complete false "the server did not come back healthy on $short; rolled back"
else
  outcome="was rolled back to $old_short, which did not come back healthy either (check cfraser/server.log)"
  log "Rollback did not come back healthy either — check cfraser/server.log"
  # Complete the job anyway, so it does not hold `server-restart` for the rest of its lease.
  job_complete false "the server did not come back healthy on $short, nor on $old_short after the rollback"
fi
[[ -n "$rollback_problems" ]] && log "rollback problems: $rollback_problems"
db_note="The database was not restored."
[[ -n "$new_migrations" ]] && db_note+=" The migrations $short brings stay applied once they ran (the old code now runs on that schema): ${new_migrations% }."
db_note+=" To undo them, stop the server and restore by hand from $SNAPSHOT (written before the deploy; anything written since is lost)."
message notification "Deploy failed: $short" "$(printf 'The server did not come back healthy on %s and %s. %s%s Details in cfraser/deploy.log.\n%s' "$short" "$outcome" "$rollback_problems" "$db_note" "$commits")"
echo "$new:failed" > "$STATE"
exit 1
