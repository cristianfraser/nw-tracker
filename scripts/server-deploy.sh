#!/bin/bash
# Deploy the primary server from GitHub `main` (the home server pulls; nothing pushes to it).
#
#   scripts/server-deploy.sh               # what com.user.nw-tracker-deploy runs every few minutes
#   scripts/server-deploy.sh --check       # say what it would do, change nothing
#   scripts/server-deploy.sh --retest      # forget the commit's test result and test it again (a flaky failure)
#   scripts/server-deploy.sh --skip-tests  # deploy the commit without testing it (an urgent fix; this commit only)
#   scripts/server-deploy.sh --undo        # after a deploy that left the server stopped: the database and the code from before it
#
# Each run: fetch origin/main; when it moved, run the test gate for the new commit in a second
# worktree (scripts/deploy-gate.sh → scripts/gate.sh: typechecks, conventions, lint, every test
# suite), which touches nothing the server runs from. The gate is a job of its own in the queue
# (`deploy.gate`, docs/history/deploy-gate-job-plan.md): enqueued and claimed like the deploy, granted only
# when no other job runs (ingest runs may start beside it), heartbeated with the step it is on, and
# completed with its outcome, so the Activity page's queue shows it. A queued gate job naming a
# commit whose tests failed (the queue's Retry) tests it again. A commit that fails is never
# deployed: it raises a notification and waits for the next push. The commit's deploy job is queued as soon as its
# gate is granted, waiting for the gate (the server links the two: not due, so it holds the queue for nothing, until the
# gate passes; superseded if it fails). Once it passed, enqueue the deploy again (docs/job-queue-plan.md) and claim it —
# the queue grants it only when nothing else runs (the
# `server-restart` resource: an ingest run in flight finishes first, and nothing new starts while
# the deploy waits or runs). Once granted: snapshot the database, fast-forward, `npm ci` only when
# a package file changed, build the client into client/builds/<sha> (what the running server serves
# is not touched), apply the migrations the commit brings with the server stopped (it never serves the
# new schema), repoint the client/dist symlink at the new build and restart the server right after
# (and the ingest service when its code changed), wait for /api/health to report the new commit, complete the
# job, and last look up the instruments the registry lacks. A deploy whose server does not come back
# healthy is rolled back (`roll_back`): old code never runs on a migrated database. Only a tested
# commit is deployed: a push made while a tested commit waits for its deploy is tested by the run
# after that deploy. Outcomes go to
# cfraser/deploy.log, to the job, and to the app's messages (a failure as a notification).
set -euo pipefail

# The whole body is one function, called on the last line: bash reads a script as it runs, and this
# script fast-forwards its own file mid-run (`git merge`), so a body parsed piecemeal could read a
# half-old, half-new script. With `main` the file is parsed before anything runs.
main() {

REPO="$(cd "$(dirname "$0")/.." && pwd)"
# notify (phone push, title only; docs/push-alerts-plan.md P2), sourced before anything checks out
# another commit: this run keeps the functions it started with whatever the checkout becomes.
if [[ -f "$REPO/scripts/notify.sh" ]]; then
  # shellcheck source=notify.sh
  source "$REPO/scripts/notify.sh"
else
  notify() { :; }
fi
LOG="$REPO/cfraser/deploy.log"
STATE="$REPO/cfraser/.deploy-state"
LOCK="$REPO/cfraser/.deploy.lock"
# The first failed health check outside a deploy (scripts/server-down-check.sh).
SERVER_DOWN_STATE="$REPO/cfraser/.server-down-since"
DB="$REPO/server/data/nw-tracker.db"
API="http://127.0.0.1:${PORT:-3001}"
DOMAIN="gui/$(id -u)"
SERVER_AGENT=com.user.nw-tracker-server
SERVER_PLIST="$HOME/Library/LaunchAgents/$SERVER_AGENT.plist"
SERVER_STOPPED=0 # 1 while stop_server_for_migrations has the server agent booted out
INGEST_AGENT=com.user.nw-tracker-ingest
# What --undo puts back, written when a failed deploy leaves the server stopped (`hold_server`); removed by --undo
# or by the next healthy deploy. One KEY=value per line.
UNDO="$REPO/cfraser/.deploy-undo"
# The newest test-gate result, one line: `<sha> passed|failed|setup-failed <epoch seconds>`. Its own
# file: $STATE is overwritten by every log_once.
GATE_RESULT="$REPO/cfraser/.deploy-gate-result"
# A gate that could not run (npm ci, the worktree) says nothing about the commit: tried again after this long.
GATE_SETUP_RETRY_S=1800
CHECK=0
SKIP_TESTS=0
RETEST=0
UNDOING=0
while (($#)); do
  case "$1" in
    --check) CHECK=1 ;;
    --skip-tests) SKIP_TESTS=1 ;;
    --retest) RETEST=1 ;;
    --undo) UNDOING=1 ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
  shift
done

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
  # These rows carry no condition key, so the server's push allowlist never sees them: a
  # notification pushes from here, whether or not the INSERT worked (a database that cannot be
  # written is when the push matters most).
  if [[ "$1" == "notification" ]]; then notify "$2" 4; fi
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
# restarting in between is expected: a missed heartbeat is not an error. The first argument is what
# the job is doing now (the test gate's step), shown on its row; the second its step list as JSON
# (`jobStepsSchema`, contracts jobs.ts), the job's checklist. A server that refuses the steps (one
# older than this script) still gets the heartbeat without them, so the lease never lapses over it.
job_heartbeat() {
  [[ -n "$JOB_ID" ]] || return 0
  local body
  body="$(/usr/bin/python3 -c '
import json, sys
body = {}
if sys.argv[1]: body["progress"] = sys.argv[1][:200]
if sys.argv[2]: body["steps"] = json.loads(sys.argv[2])
print(json.dumps(body))' "${1:-}" "${2:-}")"
  if ! jobs_api "/api/jobs/$JOB_ID/heartbeat" "$body" >/dev/null 2>&1 && [[ -n "${2:-}" ]]; then
    body="$(/usr/bin/python3 -c 'import json,sys; print(json.dumps({"progress": sys.argv[1][:200]} if sys.argv[1] else {}))' "${1:-}")"
    jobs_api "/api/jobs/$JOB_ID/heartbeat" "$body" >/dev/null 2>&1 || true
  fi
  return 0
}

# The test gate's checklist, from its log: the plan it prints first (`gate: planned <name>`), then
# each step's start (`== gate: <name> (<command>)`), pass (`== gate: <name> passed in <n> s`) or
# failure (`gate: FAILED at <name>`). Empty while the gate has printed no plan (still setting up, or a
# commit whose gate.sh predates the plan).
gate_steps() {
  /usr/bin/python3 - "$REPO/cfraser/deploy-gate.log" <<'PY'
import json, re, sys
names, state, seconds, prev_planned = [], {}, {}, False
try:
    lines = open(sys.argv[1], errors="replace").read().splitlines()
except OSError:
    lines = []
for ln in lines:
    if ln.startswith("gate: planned "):
        if not prev_planned:
            names, state, seconds = [], {}, {}
        names.append(ln[len("gate: planned "):])
        prev_planned = True
        continue
    prev_planned = False
    m = re.match(r"^== gate: (.+) passed in (\d+) s$", ln)
    if m:
        state[m[1]], seconds[m[1]] = "passed", int(m[2])
    elif ln.startswith("gate: FAILED at "):
        state[ln[len("gate: FAILED at "):]] = "failed"
    else:
        for n in names:
            if n not in state and ln.startswith(f"== gate: {n} ("):
                state[n] = "running"
if names:
    print(json.dumps([{"name": n, "state": state.get(n, "pending"), "seconds": seconds.get(n)} for n in names]))
PY
}

# The deploy's checklist: its steps in order, the one it is on, and each finished step's seconds.
DEPLOY_STEPS=("snapshot" "fast-forward" "install and build" "migrations" "restart" "health check")
DEPLOY_STEP_SECONDS=()
deploy_at=-1
deploy_step_started=0
deploy_steps_json() { # state of the current step: running | passed | failed
  /usr/bin/python3 -c '
import json, sys
names = sys.argv[3].split("\n")
secs = sys.argv[4].split()
at, current = int(sys.argv[1]), sys.argv[2]
out = []
for i, n in enumerate(names):
    st = "passed" if i < at else current if i == at else "pending"
    out.append({"name": n, "state": st, "seconds": int(secs[i]) if st == "passed" and i < len(secs) else None})
print(json.dumps(out))' "$deploy_at" "$1" "$(printf '%s\n' "${DEPLOY_STEPS[@]}")" "${DEPLOY_STEP_SECONDS[*]:-}"
}
deploy_step() { # name: the step before it passed, this one runs; always succeeds
  local i
  (( deploy_at >= 0 )) && DEPLOY_STEP_SECONDS[deploy_at]=$((SECONDS - deploy_step_started))
  for i in "${!DEPLOY_STEPS[@]}"; do [[ "${DEPLOY_STEPS[$i]}" == "$1" ]] && deploy_at=$i; done
  deploy_step_started=$SECONDS
  job_heartbeat "$1" "$(deploy_steps_json running)"
}
deploy_steps_end() { # passed | failed: the step it is on ends so (passed: every step passed)
  (( deploy_at >= 0 )) || return 0
  DEPLOY_STEP_SECONDS[deploy_at]=$((SECONDS - deploy_step_started))
  if [[ "$1" == passed ]]; then deploy_at=${#DEPLOY_STEPS[@]}; fi
  job_heartbeat "" "$(deploy_steps_json "$1")"
}

# The step the test gate is on, from its log: a setup step (`== npm ci`, `== uv sync --frozen`,
# `== rebuilding better-sqlite3`) or a check (`== gate: <name> (<command>)`).
gate_progress() {
  local line
  line="$(grep -E '^== (gate: |npm ci|uv sync|rebuilding)' "$REPO/cfraser/deploy-gate.log" 2>/dev/null | grep -v ' passed in ' | tail -1 || true)"
  line="${line#== }"
  line="${line#gate: }"
  line="${line% (*}"
  printf '%s' "${line:-starting}"
}

# Run the test gate for $new: sets gate_rc and gate_out (scripts/deploy-gate.sh's exit status and
# line). Holding a gate job, it runs in the background and the job is heartbeated each minute with
# the step it is on (its lease is 5 minutes), and within 5 s of a new step starting: the server
# times the running step from the first heartbeat that names it.
run_gate() {
  gate_rc=0
  if [[ -z "$JOB_ID" ]]; then
    gate_out="$("$REPO/scripts/deploy-gate.sh" "$new")" || gate_rc=$?
    return 0
  fi
  local out_file pid last step reported
  out_file="$(mktemp "${TMPDIR:-/tmp}/deploy-gate-out.XXXXXX")"
  "$REPO/scripts/deploy-gate.sh" "$new" >"$out_file" &
  pid=$!
  GATE_PID=$pid
  # The first word a few seconds in, once the gate has started its log; then every minute and
  # whenever the step changes.
  last=$((SECONDS - 55))
  reported=""
  while kill -0 "$pid" 2>/dev/null; do
    step="$(gate_progress)"
    if (( SECONDS - last >= 60 )) || [[ -n "$reported" && "$step" != "$reported" ]]; then
      job_heartbeat "$step" "$(gate_steps)"
      last=$SECONDS
      reported="$step"
    fi
    sleep 5
  done
  wait "$pid" || gate_rc=$?
  GATE_PID=""
  # The checklist as the gate left it, before the job is completed.
  job_heartbeat "" "$(gate_steps)"
  gate_out="$(cat "$out_file")"
  rm -f "$out_file"
}

# The backgrounded gate and everything it started (npm, vitest, …), children first.
GATE_PID=""
kill_tree() {
  local child
  for child in $(pgrep -P "$1" 2>/dev/null); do kill_tree "$child"; done
  kill -TERM "$1" 2>/dev/null || true
}

# A queued test-gate job for this commit: the queue's Retry on a failed one (the app's --retest).
gate_retest_queued() {
  server_listening || return 1
  local n
  n="$(sqlite3 -readonly "$DB" "SELECT COUNT(*) FROM jobs WHERE status = 'queued' AND kind = 'deploy.gate' AND json_extract(payload_json, '$.sha') = '$new';" 2>/dev/null || true)"
  [[ "$n" =~ ^[0-9]+$ ]] && (( n > 0 ))
}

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

# patches/ holds patch-package's fixes to dependencies, applied by the root postinstall.
needs_ci() { grep -qE '(^|/)package(-lock)?\.json$|^patches/' <<<"$1"; }
ingest_changed() { grep -qE '^(ingest/|server/contracts/)|(^|/)package(-lock)?\.json$' <<<"$1"; }

# The ingest Python environment (ingest/python/.venv) is built from the committed lockfile with uv.
# A missing uv is a warning, not a failed deploy: the ingest steps that need Python fail fast with the
# install command until it is there.
# uv installs to ~/.local/bin, which the agent plist's PATH does not list.
export PATH="$HOME/.local/bin:$PATH"
python_changed() { grep -qE '^ingest/python/(pyproject\.toml|uv\.lock|\.python-version)$' <<<"$1"; }
sync_python_env() {
  python_changed "$1" || return 0
  if ! command -v uv >/dev/null 2>&1; then
    log "uv is not installed: ingest/python/.venv not synced (install uv, then: cd ingest/python && uv sync --frozen)"
    return 0
  fi
  log "uv sync --frozen (ingest/python)"
  (cd ingest/python && uv sync --frozen) >>"$LOG" 2>&1 || log "uv sync failed: ingest steps that need Python will fail until it is fixed"
  return 0
}

install_deps() {
  sync_python_env "$1"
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

# Client builds live in client/builds/<sha>; client/dist is a symlink to the active one. A server
# process pins the real path of client/dist when it boots and serves that build for its whole life
# (server/src/staticClientDist.ts), so building a new client touches nothing it serves, and the
# switch happens only at the restart (activate_client right before it).
BUILDS=client/builds
# The build client/dist pointed at before this run activated anything (the rollback target);
# CLIENT_ACTIVATED = 1 once this run repointed client/dist.
PRIOR_BUILD=""
CLIENT_ACTIVATED=0

# Repoint: a symlink made beside client/dist replaces it by one rename. `mv -h` (BSD) treats an
# existing client/dist symlink as a file; a plain `mv` would move the new link INTO the directory
# it points at. Where `mv -h` is refused, the link is removed and made again: not atomic, which is
# harmless since every server process pins its build at boot and nothing reads client/dist between.
repoint_client() { # build-name
  rm -f client/dist.tmp
  ln -s "builds/$1" client/dist.tmp || return 1
  mv -h client/dist.tmp client/dist 2>>"$LOG" && return 0
  log "mv -h refused; replacing the client/dist symlink in two steps"
  rm -f client/dist.tmp
  [[ -L client/dist || ! -e client/dist ]] || { log "client/dist is not a symlink; not replacing it"; return 1; }
  rm -f client/dist && ln -s "builds/$1" client/dist
}

# The build name client/dist points at ("" when it is not a symlink into client/builds).
active_client_build() {
  [[ -L client/dist ]] || return 0
  local target
  target="$(readlink client/dist)"
  [[ "$target" == builds/* ]] && printf '%s' "${target#builds/}"
  return 0
}

build_client() { # sha8 → client/builds/<sha8>, built beside everything served
  local name="$1"
  log "client build ($name)"
  mkdir -p "$BUILDS"
  # A leftover of that name (an earlier run failed after building it) is rebuilt: it may be partial.
  rm -rf "$BUILDS/$name.next" "$BUILDS/$name"
  npm run build -w nw-tracker-client -- --outDir "builds/$name.next" >>"$LOG" 2>&1 || { log "client build failed"; return 1; }
  [[ -f "$BUILDS/$name.next/index.html" ]] || { log "client build wrote no index.html"; return 1; }
  mv "$BUILDS/$name.next" "$BUILDS/$name"
}

install_and_build() { install_deps "$1" && build_client "$(git rev-parse --short=8 HEAD)"; }

# Point client/dist at the new build; runs immediately before the restart. First run: a real
# client/dist directory becomes builds/pre-<old sha> (kept as a rollback target and for its
# assets) and the stale dist.prev / dist.next / dist.failed leftovers of the old scheme go.
activate_client() { # sha8
  PRIOR_BUILD="$(active_client_build)"
  # From here on a failure is rolled back by restore_client (it repoints at PRIOR_BUILD), so a
  # conversion that moved the old directory but could not link it never leaves no client/dist.
  CLIENT_ACTIVATED=1
  if [[ -d client/dist && ! -L client/dist ]]; then
    PRIOR_BUILD="pre-$(git rev-parse --short=8 "$old")"
    mkdir -p "$BUILDS"
    rm -rf "${BUILDS:?}/$PRIOR_BUILD"
    mv client/dist "$BUILDS/$PRIOR_BUILD" || { log "client/dist could not move to $BUILDS/$PRIOR_BUILD"; return 1; }
    log "client/dist converted: the old directory is now $BUILDS/$PRIOR_BUILD"
  fi
  repoint_client "$1" || { log "client/dist could not point at $BUILDS/$1"; return 1; }
  rm -rf client/dist.prev client/dist.next client/dist.failed
}

# Keep the active build and the two most recent others; run only after the new server is healthy.
prune_client_builds() {
  local active n=0 name
  active="$(active_client_build)"
  [[ -n "$active" ]] || return 0
  # shellcheck disable=SC2012 # build names carry no spaces
  while IFS= read -r name; do
    [[ "$name" == "$active" || "$name" == *.next ]] && continue
    n=$((n + 1))
    (( n > 2 )) && { rm -rf "${BUILDS:?}/$name"; log "pruned client build $name"; }
  done < <(ls -t "$BUILDS" 2>/dev/null)
  return 0
}

# The rollback's client: client/dist repointed at the build it served before this run (no
# rebuild); the old commit's client is built only when there is none. Nothing to do when this run
# never activated its client (the old one is still served).
restore_client() {
  (( CLIENT_ACTIVATED )) || return 0
  # A conversion that failed before moving the old directory left it serving as it was.
  if [[ -d client/dist && ! -L client/dist && -f client/dist/index.html ]]; then return 0; fi
  if [[ -n "$PRIOR_BUILD" && -f "$BUILDS/$PRIOR_BUILD/index.html" ]]; then
    repoint_client "$PRIOR_BUILD" || { log "rollback: repointing client/dist at $PRIOR_BUILD failed"; return 1; }
    log "rollback: client/dist points at $PRIOR_BUILD again"
    return 0
  fi
  local name
  name="$(git rev-parse --short=8 HEAD)"
  log "rollback: no previous client build to point at; rebuilding the client of $name"
  build_client "$name" && repoint_client "$name" || { log "rollback: client rebuild failed"; return 1; }
}

# Register the instruments the registry lacks (docs/demo-app-features-plan.md §4), once the new server answers: it
# asks Yahoo, so no outcome of it may fail a deploy. The script says in the app's messages what it could not do.
register_instruments() {
  log "register market symbols"
  npm run -s register:market-symbols -w nw-tracker-server -- --apply >>"$LOG" 2>&1 && return 0
  log "register:market-symbols failed (the deploy stands)"
  message notification "Instruments not looked up after a deploy" "register:market-symbols failed; the deploy of $short stands. Run it again by hand: npm run register:market-symbols -w nw-tracker-server -- --apply. Details in cfraser/deploy.log."
}

server_agent_loaded() { launchctl print "$DOMAIN/$SERVER_AGENT" >/dev/null 2>&1; }

# Stop the server agent (bootout: a kill would be respawned by KeepAlive, booting the new checkout
# before its database and its client are in place).
stop_server() {
  server_agent_loaded || return 0
  launchctl bootout "$DOMAIN/$SERVER_AGENT" || return 1
  SERVER_STOPPED=1
  # bootout returns before the job is gone (graceful shutdown waits up to 10 s for requests).
  for _ in $(seq 1 150); do
    server_agent_loaded || return 0
    sleep 0.2
  done
  log "the server agent did not stop within 30 s"
  return 1
}

# The migrations a database has applied, one per line; non-zero when it cannot say.
applied_migrations() { sqlite3 "$1" "SELECT id FROM schema_migrations ORDER BY id;" 2>>"$LOG"; }

SNAPSHOT=""
# 1 once $SNAPSHOT was taken with the server stopped: nothing but this deploy can have written since.
SNAPSHOT_FINAL=0
APPLIED_BEFORE="" # applied_migrations before this deploy touched anything
NEW_SERVER_STARTED=0 # 1 once the new server may have run, and so may have written
FORWARDED=0 # 1 once the checkout may be at the new commit

take_snapshot() {
  (cd server && npm run -s db:snapshot -- --label="before-deploy-$short") >>"$LOG" 2>&1 || { log "the snapshot failed"; return 1; }
  # shellcheck disable=SC2012 # snapshot names carry no spaces (dbSnapshot.ts)
  SNAPSHOT="$(ls -t "$REPO/server/data/snapshots/"*-before-deploy-"$short".db 2>/dev/null | head -1 || true)"
  [[ -n "$SNAPSHOT" ]] || { log "no snapshot labelled before-deploy-$short was written"; return 1; }
}

# The migrations, with the server stopped and a second snapshot taken after the stop: the first one lacks what
# the old server wrote during the build. Only database work here, nothing that asks the network: from the first
# migration on, a failure costs a database restore.
apply_migrations() {
  [[ -n "$new_migrations" ]] || return 0
  log "stopping the server: this deploy brings migrations (${new_migrations% })"
  stop_server || return 1
  if server_listening; then log "something still answers on the server's port; not migrating under it"; return 1; fi
  if [[ "$(applied_migrations "$DB")" != "$APPLIED_BEFORE" ]]; then
    log "the database was migrated before its last snapshot (the server was started again on the new checkout?)"
    return 1
  fi
  take_snapshot || return 1
  SNAPSHOT_FINAL=1
  log "applying the migrations"
  npm run -s migrate -w nw-tracker-server >>"$LOG" 2>&1 || { log "the migrations failed"; return 1; }
}

# Whether the database is no longer at the schema the deploy found; one that cannot be read counts as changed.
database_migrated() { [[ "$(applied_migrations "$DB" || echo unreadable)" != "$APPLIED_BEFORE" ]]; }

# Put a snapshot in the database's place, with the server stopped. The database it replaces is kept beside it
# for 30 days ($ASIDE). The swap is one rename: whenever this stops, there is a database. Refuses (non-zero,
# nothing changed) when anything else has the database open.
ASIDE=""
restore_database() { # snapshot
  local snapshot="$1" next="$DB.restoring"
  ASIDE="${DB%.db}.failed-deploy-$short-$(date +%s).db"
  [[ -f "$snapshot" ]] || { log "restore: no snapshot $snapshot"; return 1; }
  if server_agent_loaded || server_listening; then log "restore: the server is not stopped"; return 1; fi
  if lsof -- "$DB" >/dev/null 2>&1; then log "restore: another process has the database open"; return 1; fi
  rm -f "$next" "$next-wal" "$next-shm"
  cp "$snapshot" "$next" || { log "restore: the snapshot could not be copied"; return 1; }
  if [[ "$(sqlite3 "$next" 'PRAGMA quick_check;' 2>>"$LOG")" != "ok" ]]; then
    log "restore: the snapshot failed quick_check"
    rm -f "$next" "$next-wal" "$next-shm"
    return 1
  fi
  # A write-ahead log left beside the new file would be replayed into it: fold it into the old one first.
  sqlite3 "$DB" 'PRAGMA wal_checkpoint(TRUNCATE);' >/dev/null 2>>"$LOG" || { log "restore: the database could not be closed cleanly"; return 1; }
  if [[ -s "$DB-wal" || -s "$next-wal" ]]; then log "restore: a write-ahead log is still in use"; return 1; fi
  rm -f "$DB-wal" "$DB-shm" "$next-wal" "$next-shm"
  find "$(dirname "$DB")" -maxdepth 1 -name '*.failed-deploy-*.db' -mtime +30 -delete
  ln "$DB" "$ASIDE" && mv -f "$next" "$DB" || { log "restore: the snapshot could not be put in place"; return 1; }
  log "restored the database from $snapshot (the one it replaced: $ASIDE)"
}

# Start the server agent again after a stop (bootstrap of the installed plist).
start_server() {
  for _ in $(seq 1 50); do
    server_agent_loaded || break
    sleep 0.2
  done
  # launchd can refuse a bootstrap for a moment after a bootout.
  for _ in 1 2 3 4 5; do
    if launchctl bootstrap "$DOMAIN" "$SERVER_PLIST"; then SERVER_STOPPED=0; return 0; fi
    sleep 3
  done
  return 1
}

restart() {
  # The new client goes live together with the server that serves it (not at build time:
  # the migrations run in between, and a KeepAlive respawn would boot the old server onto it).
  # A rollback restarts with its client already restored, so only the forward deploy activates here.
  if [[ "${2:-}" == "activate" ]]; then activate_client "$(git rev-parse --short=8 HEAD)" || return 1; fi
  # From here on the new server may write.
  [[ "${2:-}" != "activate" ]] || NEW_SERVER_STARTED=1
  # Not loaded: this run stopped it, or an earlier failed deploy left it stopped.
  if (( SERVER_STOPPED )) || ! server_agent_loaded; then
    start_server || return 1
  else
    launchctl kickstart -k "$DOMAIN/$SERVER_AGENT" || return 1
  fi
  if ingest_changed "$1" && launchctl print "$DOMAIN/$INGEST_AGENT" >/dev/null 2>&1; then
    launchctl kickstart -k "$DOMAIN/$INGEST_AGENT"
    log "ingest service restarted"
  fi
}

healthy_at() { # sha [tries, 5 s each] → 0 when /api/health reports it, within 4 minutes
  local want="$1" got
  for _ in $(seq 1 "${2:-${NW_DEPLOY_HEALTH_TRIES:-48}}"); do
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
# write credential, since the deploy key is read-only (docs/history/demo-market-publish-plan.md, «Releasing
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
  # The release refuses a commit the home server does not run: here that is this server.
  if out="$(RELEASE_DEMO_PUSH_REMOTE="$RELEASE_DEMO_PUSH_REMOTE" RELEASE_DEMO_HOME_URL="$API" scripts/release-demo.sh --yes "$new" 2>&1)"; then
    printf '%s\n' "$out" | sed 's/^/    /' >>"$LOG"
    log "Released $short to the demo"
    message log "Demo release $short" "$(printf 'Released %s to the demo branch; Render builds it.\n%s' "$short" "$out")"
  else
    printf '%s\n' "$out" | sed 's/^/    /' >>"$LOG"
    log "Releasing $short to the demo failed (the deploy stands)"
    message notification "Demo release failed: $short" "$(printf 'The deploy of %s succeeded; releasing it to the demo did not.\n%s' "$short" "$out")"
  fi
}

# Leave the server stopped: the new one ran on the migrated database and never answered, so requests or its own
# jobs may have written since the snapshot, and only a person decides to lose that. The checkout stays at the
# new commit, so nothing that starts the server (a login, a person) runs old code on the new schema, and a later
# push can still fix it forward. The app is down, so what to do is in the push title and in cfraser/deploy.log.
hold_server() { # why
  log "Leaving the server stopped: $1"
  stop_server || log "the server could not be stopped; stop it by hand: launchctl bootout $DOMAIN/$SERVER_AGENT"
  SERVER_STOPPED=0 # on purpose: on_exit must not start it
  # A second failure on top of a held one still goes back to the last version that worked.
  if [[ ! -f "$UNDO" ]]; then
    printf 'old=%s\nnew=%s\nsnapshot=%s\nbuild=%s\njob=%s\n' "$old" "$new" "$SNAPSHOT" "${PRIOR_BUILD:-}" "$JOB_ID" >"$UNDO"
  fi
  local undo_snapshot undo_old
  undo_snapshot="$(undo_value snapshot)"
  undo_old="$(undo_value old)"
  log "To go back: scripts/server-deploy.sh --undo (restores $undo_snapshot and the code of $(git rev-parse --short=8 "$undo_old"); what was written since is kept in ${DB%.db}.failed-deploy-*.db). To go forward: push a fix."
  message notification "Server stopped, deploy $short failed: scripts/server-deploy.sh --undo" "$(printf '%s The server is stopped, because the database has migrations the old code does not know. On the server, `scripts/server-deploy.sh --undo` restores %s and the code from before the deploy; or push a fix, which is deployed as usual. Details in cfraser/deploy.log.\n%s' "$1" "$undo_snapshot" "$commits")"
  JOB_DONE=1 # no server to complete it with; its lease runs out
}

undo_value() { sed -n "s/^$1=//p" "$UNDO" | head -1; }

# A deploy failed at any step: the previous commit's code again, never on a migrated database. The snapshot is
# restored by itself only while nothing but the deploy can have written since it was taken.
roll_back() { # why
  STAGE=finished
  local why="$1" old_short restored="" held=0
  old_short="$(git rev-parse --short=8 "$old")"
  deploy_steps_end failed
  echo "$new:failed" > "$STATE"
  log "Deploy of $short failed ($why); rolling back to $old_short"
  [[ ! -f "$UNDO" ]] || held=1
  if database_migrated; then
    if (( NEW_SERVER_STARTED || ! SNAPSHOT_FINAL )); then hold_server "$why, and the database is migrated."; return; fi
    if ! restore_database "$SNAPSHOT"; then hold_server "$why, and the database could not be restored."; return; fi
    restored=1
  fi
  local outcome problems=""
  if (( FORWARDED )); then
    if (( held )); then stop_server || problems+="The server could not be stopped again. "; fi
    if ! git reset --hard --quiet "$old"; then hold_server "$why, and the checkout could not go back to $old_short."; return; fi
    install_deps "$changed" || problems+="npm ci on the old commit failed. "
    restore_client || problems+="The previous client could not be put back (see cfraser/deploy.log). "
    if (( held )); then
      # $old is itself the version an earlier deploy could not start.
      log "The server stays stopped, as the earlier failed deploy left it: scripts/server-deploy.sh --undo"
      SERVER_STOPPED=0
      message notification "Deploy failed: $short; the server is still stopped" "$(printf '%s. The server was already stopped by an earlier failed deploy: `scripts/server-deploy.sh --undo` goes back to the last version that worked. %sDetails in cfraser/deploy.log.\n%s' "$why" "$problems" "$commits")"
      return
    fi
    restart "$changed" || problems+="Restarting the server failed. "
    if healthy_at "$old"; then
      outcome="It was rolled back to $old_short."
      # The failed step again, now that a server answers (the first try may have found it restarting).
      job_heartbeat "" "$(deploy_steps_json failed)"
    else
      outcome="It was rolled back to $old_short, which did not come back healthy either (check cfraser/server.log)."
    fi
  else
    outcome="The server still runs $old_short."
  fi
  log "$outcome"
  job_complete false "$why. $outcome"
  [[ -z "$problems" ]] || log "rollback problems: $problems"
  message notification "Deploy failed: $short" "$(printf '%s. %s %s%sDetails in cfraser/deploy.log.\n%s' "$why" "$outcome" "$problems" "${restored:+The database was restored from $SNAPSHOT, taken with the server stopped, so nothing written was lost. }" "$commits")"
}

# --undo: what hold_server left for a person to decide.
undo_deploy() {
  [[ -f "$UNDO" ]] || { echo "Nothing to undo: no failed deploy left the server stopped." >&2; return 1; }
  if [[ -n "$(git status --porcelain --untracked-files=no)" ]]; then echo "Tracked files are modified in $REPO; not undoing." >&2; return 1; fi
  old="$(undo_value old)"
  new="$(undo_value new)"
  short="$(git rev-parse --short=8 "$new")"
  local snapshot old_short
  snapshot="$(undo_value snapshot)"
  old_short="$(git rev-parse --short=8 "$old")"
  changed="$(git diff --name-only "$old" HEAD)"
  log "Undoing the deploy of $short: back to $old_short and $snapshot"
  stop_server || return 1
  SERVER_STOPPED=0 # a restore that fails leaves it stopped: the checkout and the database are still the new ones
  restore_database "$snapshot" || return 1
  git reset --hard --quiet "$old" || return 1
  install_deps "$changed" || return 1
  PRIOR_BUILD="$(undo_value build)"
  CLIENT_ACTIVATED=1
  restore_client || return 1
  restart "$changed" || return 1
  JOB_ID="$(undo_value job)"
  rm -f "$UNDO"
  if ! healthy_at "$old"; then log "$old_short did not come back healthy (check cfraser/server.log)"; return 1; fi
  job_complete false "undone by hand: back to $old_short"
  log "Undone: the server runs $old_short"
  message log "Deploy $short undone" "$(printf 'The server runs %s again, on the database from before the deploy (%s). What was written since is in %s.' "$old_short" "$snapshot" "$ASIDE")"
}

# A run that is SIGKILLed or loses power leaves the lock behind; without this check every later
# run would exit here, silently, for good. A lock with no pid file (written by an older version
# of this script) only counts as stale after an hour, longer than any deploy.
if ! mkdir "$LOCK" 2>/dev/null; then
  holder="$(cat "$LOCK/pid" 2>/dev/null || true)"
  if [[ -n "$holder" ]]; then
    if kill -0 "$holder" 2>/dev/null; then
      # The agent's own runs leave quietly; a run by hand is told why nothing happened.
      (( CHECK || SKIP_TESTS || RETEST || UNDOING )) && echo "Another deploy run (pid $holder) is in progress, maybe testing a commit; try again when it ends (cfraser/deploy.log)." >&2
      exit 0
    fi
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
  # A run stopped mid-test must not leave its gate running in the worktree the next run uses.
  if [[ -n "$GATE_PID" ]]; then
    log "Stopping the test gate (pid $GATE_PID): the deploy agent is exiting"
    kill_tree "$GATE_PID"
  fi
  # This run restarted the server: its own restart is no outage, so the next run's clock starts afresh.
  if [[ -n "$STAGE" ]]; then rm -f "$SERVER_DOWN_STATE"; fi
  if [[ "$STAGE" == "deploying" ]]; then roll_back "the deploy agent stopped (exit $rc) before finishing"; fi
  # Never leave the server down: an exit between the stop and the restart starts it again.
  if (( SERVER_STOPPED )); then
    log "Starting the server again: the deploy stopped it and exited before restarting it"
    start_server || log "Starting the server again failed; start it by hand (launchctl bootstrap $DOMAIN $SERVER_PLIST)"
  fi
  if [[ -n "$JOB_ID" ]] && (( ! JOB_DONE )); then
    job_complete false "the deploy agent stopped (exit $rc) before finishing; see cfraser/deploy.log"
  fi
  rm -rf "$LOCK"
}
trap on_exit EXIT
cd "$REPO"

if (( UNDOING )); then
  undo_deploy || { log "The undo stopped before finishing; the server is not confirmed running (see above)"; exit 1; }
  exit 0
fi

# `server-down`: the server has not answered /api/health for 10 minutes outside a deploy (a crash at
# boot loops under launchd and writes nothing itself; scripts/server-down-check.sh). Checked here,
# before anything can end the run, and never stopping it: a down server still takes the next
# deploy, which may be its fix. A run that holds the lock (a deploy, a test gate) checks nothing.
if (( CHECK )); then
  "$REPO/scripts/server-down-check.sh" --dry-run || true
else
  down_note="$("$REPO/scripts/server-down-check.sh" 2>&1 || true)"
  if [[ -n "$down_note" ]]; then log "$down_note"; fi
fi

git fetch --quiet origin main
old="$(git rev-parse HEAD)"
new="$(git rev-parse origin/main)"
[[ "$old" == "$new" ]] && exit 0

gate_sha="" gate_status="" gate_at=""
if [[ -f "$GATE_RESULT" ]]; then read -r gate_sha gate_status gate_at <"$GATE_RESULT" || true; fi
# A commit that passed the gate and still waits for its deploy (the queue was busy) goes first,
# even when main moved since: the newer commit is tested by the run after this deploy. Testing
# the newer one now would leave the queued deploy holding back ingest runs for the whole test run.
# Not a commit whose deploy failed: it is never retried, and the newer commit may be its fix.
if [[ "$gate_status" == "passed" && "$gate_sha" != "$old" && "$gate_sha" != "$new" ]] \
  && [[ "$(cat "$STATE" 2>/dev/null || true)" != "$gate_sha:failed" ]] \
  && git cat-file -e "$gate_sha^{commit}" 2>/dev/null \
  && git merge-base --is-ancestor "$old" "$gate_sha" && git merge-base --is-ancestor "$gate_sha" "$new"; then
  new="$gate_sha"
fi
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

# The test gate. Its result for this commit: passed, failed, setup-failed (could not run) or none yet.
gate=""
[[ "$gate_sha" == "$new" ]] && gate="$gate_status"
if (( CHECK )); then
  case "$gate" in
    passed) echo "Would enqueue a deploy of $(git rev-parse --short=8 "$old") → $short (its tests passed):" ;;
    failed) echo "Would not deploy $(git rev-parse --short=8 "$old") → $short: its tests failed (--retest tests it again, --skip-tests deploys it untested):" ;;
    *) echo "Would test $short, with a deploy of $(git rev-parse --short=8 "$old") → $short queued behind the tests (dropped if they fail):" ;;
  esac
  echo "$commits"
  exit 0
fi
if (( SKIP_TESTS )); then
  gate="passed"
  echo "$new passed $(date +%s)" >"$GATE_RESULT"
  log "Tests skipped by hand for $short (--skip-tests)"
  message log "Deploy $short: tests skipped" "$(printf 'scripts/server-deploy.sh --skip-tests: %s is deployed without its tests.\n%s' "$short" "$commits")"
elif (( RETEST )); then
  gate=""
elif [[ "$gate" == "failed" || "$gate" == "setup-failed" ]] && gate_retest_queued; then
  log "A retest of $short was asked from the queue"
  gate=""
fi
# A commit whose tests failed is not tested again; the next push is.
[[ "$gate" == "failed" ]] && exit 0
if [[ "$gate" == "setup-failed" && "$gate_at" =~ ^[0-9]+$ ]] && (( $(date +%s) - gate_at < GATE_SETUP_RETRY_S )); then exit 0; fi
if [[ "$gate" != "passed" ]]; then
  # The test run takes every core for minutes: the queue grants its job only when no other job runs
  # (ingest runs may still start beside it). With the server down it runs without the queue.
  if server_listening; then
    if ! answer="$(jobs_api /api/jobs "{\"kind\":\"deploy.gate\",\"sha\":\"$new\",\"reason\":\"deploy-agent: test origin/main $short\"}")"; then
      log_once "$new:gate-enqueue" "Not testing $short: the server refused or did not answer the test job ($answer)."
      exit 1
    fi
    if ! claim="$(jobs_api /api/jobs/claim '{"kind":"deploy.gate","worker":"deploy-agent"}')"; then
      log_once "$new:gate-claim" "Not testing $short yet: the server did not answer the claim of its test job."
      exit 0
    fi
    JOB_ID="$(json_field job.id <<<"$claim")"
    if [[ -z "$JOB_ID" ]]; then
      # Left queued: the next run enqueues it again (keeping it fresh) and asks once more.
      log_once "$new:gate-waiting" "Waiting to test $short: $(json_field waiting <<<"$claim")."
      exit 0
    fi
    claimed="$(json_field job.payload_json <<<"$claim" | json_field sha)"
    if [[ "$claimed" != "$new" ]]; then
      job_complete false "claimed $claimed, but the commit to test is $new"
      log "Test job $JOB_ID targets $claimed, not $new; completed it as failed, the next run enqueues again."
      exit 1
    fi
    log "Test job $JOB_ID granted"
    # The deploy is queued now, behind its tests: the server makes it wait for this gate job (not due,
    # so nothing waits on it), the Activity page shows it there, and a failed gate supersedes it. Not
    # queued here is no harm: it is queued once the tests pass, as before.
    if ! answer="$(jobs_api /api/jobs "{\"kind\":\"deploy\",\"sha\":\"$new\",\"reason\":\"deploy-agent: origin/main $short\"}")"; then
      log "Deploy of $short not queued behind its tests ($answer); it is queued once they pass."
    fi
  fi
  log "Testing $short (scripts/deploy-gate.sh; output in cfraser/deploy-gate.log)"
  run_gate
  if (( gate_rc == 0 )); then
    echo "$new passed $(date +%s)" >"$GATE_RESULT"
    log "Tests of $short: $gate_out"
    job_complete true ""
  elif (( gate_rc == 1 )); then
    echo "$new failed $(date +%s)" >"$GATE_RESULT"
    log "Not deploying $short: its tests $gate_out"
    failed_log="$REPO/cfraser/deploy-gate-failed-$short.log"
    seed="$(grep -ioE 'seed[^0-9]{0,12}[0-9]+' "$failed_log" 2>/dev/null | tail -1 || true)"
    # Vitest's own list of failed tests (colour codes stripped), else the end of the log.
    failures="$(sed $'s/\x1b\\[[0-9;]*m//g' "$failed_log" 2>/dev/null | grep -E '^ *FAIL ' | sort -u | head -20 || true)"
    [[ -n "$failures" ]] || failures="$(sed $'s/\x1b\\[[0-9;]*m//g' "$failed_log" 2>/dev/null | tail -n 30 || true)"
    message notification "Tests failed: $short (not deployed)" "$(printf 'The tests of %s %s.%s\nThe server stays on %s until a later commit passes. Retry on the test job in the queue on the Activity page (or `scripts/server-deploy.sh --retest` on the server) tests this commit again (a flaky failure); `--skip-tests` deploys it untested.\n%s\n\n%s' \
      "$short" "$gate_out" "${seed:+ Vitest $seed.}" "$(git rev-parse --short=8 "$old")" "$commits" "$failures")"
    job_complete false "$gate_out"
    exit 1
  else
    echo "$new setup-failed $(date +%s)" >"$GATE_RESULT"
    # One notification per commit; the retries after it only log.
    if [[ "$(cat "$STATE" 2>/dev/null || true)" != "$new:gate-setup" ]]; then
      message notification "Tests could not run: $short (not deployed)" "$(printf 'The test gate for %s %s. Nothing is known about the commit; the gate is tried again every %s minutes.' "$short" "$gate_out" "$((GATE_SETUP_RETRY_S / 60))")"
    fi
    log_once "$new:gate-setup" "Not deploying $short yet: its tests $gate_out"
    job_complete false "$gate_out"
    exit 1
  fi
  # The gate job is done; the deploy is a job of its own.
  JOB_ID=""
  JOB_DONE=0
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

STAGE=deploying
log "Deploying $(git rev-parse --short=8 "$old") → $short"
echo "$commits" | sed 's/^/    /' | tee -a "$LOG"
deploy_step "snapshot"
APPLIED_BEFORE="$(applied_migrations "$DB")"
take_snapshot
# The migrations this deploy brings: the commit's files the database has not applied (read off the database,
# not the commits: an earlier deploy may have failed between the two).
new_migrations="$(comm -23 <(git ls-tree --name-only "$new" server/migrations/ | sed -n 's|^server/migrations/\(.*\.sql\)$|\1|p' | LC_ALL=C sort) \
  <(LC_ALL=C sort <<<"$APPLIED_BEFORE") | tr '\n' ' ')"
deploy_step "fast-forward"
FORWARDED=1
git merge --ff-only --quiet "$new"

# A migrated server rebuilds its caches at its first boot, and giving up on it stops the server: wait longer.
health_tries=48
[[ -z "$new_migrations" ]] || health_tries=120
health_tries="${NW_DEPLOY_HEALTH_TRIES:-$health_tries}" # tests
if deploy_step "install and build" && install_and_build "$changed" \
  && deploy_step "migrations" && apply_migrations \
  && deploy_step "restart" && restart "$changed" activate \
  && deploy_step "health check" && healthy_at "$new" "$health_tries"; then
  deploy_steps_end passed
  STAGE=finished
  rm -f "$UNDO"
  prune_client_builds
  log "Deployed $short"
  message log "Deploy $short" "$(printf 'Deployed %s.\n%s' "$short" "$commits")"
  job_complete true ""
  rm -f "$STATE"
  register_instruments
  release_demo_after_deploy
  exit 0
fi

roll_back "$short failed at «${DEPLOY_STEPS[$deploy_at]}»" || true
exit 1

}

main "$@"
