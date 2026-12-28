#!/bin/bash
# Deploy the primary server from GitHub `main` (the home server pulls; nothing pushes to it).
#
#   scripts/server-deploy.sh               # what com.user.nw-tracker-deploy runs every few minutes
#   scripts/server-deploy.sh --check       # say what it would do, change nothing
#   scripts/server-deploy.sh --retest      # forget the commit's test result and test it again (a flaky failure)
#   scripts/server-deploy.sh --skip-tests  # deploy the commit without testing it (an urgent fix; this commit only)
#   scripts/server-deploy.sh --undo        # after a deploy that left the server stopped: says what going back loses, and
#                                          # with --discard-writes too, puts back the database and the code from before it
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
# healthy is rolled back (`roll_back`): old code never runs on a migrated database. From the fast-forward
# until its outcome a deploy keeps a journal ($JOURNAL) and launchd may not load the server (`block_server_start`), so
# a run cut off anywhere (power, a reboot, a kill) is finished by the next one (`recover_deploy`). Only a tested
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
INGEST_AGENT=com.user.nw-tracker-ingest
# What --undo puts back, written when a failed deploy leaves the server stopped (`hold_server`); removed by --undo
# or by the next healthy deploy. One KEY=value per line.
UNDO="$REPO/cfraser/.deploy-undo"
# That snapshot under a second name (a hard link), which the backups' pruning does not see.
UNDO_DB="$REPO/server/data/nw-tracker.undo.db"
# The deploy under way, one KEY=value per line: written before the checkout moves and at each step that changes what a
# later run must do about it, removed at the outcome. One found by a run is a deploy that was cut off.
JOURNAL="$REPO/cfraser/.deploy-journal"
# The tickers in use a deploy could not register, asked again every hour (`retry_registration`).
UNREGISTERED="$REPO/cfraser/.unregistered-symbols"
# The newest test-gate result, one line: `<sha> passed|failed|setup-failed <epoch seconds>`. Its own
# file: $STATE is overwritten by every log_once.
GATE_RESULT="$REPO/cfraser/.deploy-gate-result"
# A gate that could not run (npm ci, the worktree) says nothing about the commit: tried again after this long.
GATE_SETUP_RETRY_S=1800
CHECK=0
SKIP_TESTS=0
RETEST=0
UNDOING=0
DISCARD_WRITES=0
while (($#)); do
  case "$1" in
    --check) CHECK=1 ;;
    --skip-tests) SKIP_TESTS=1 ;;
    --retest) RETEST=1 ;;
    --undo) UNDOING=1 ;;
    --discard-writes) DISCARD_WRITES=1 ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
  shift
done

# Never fails: a run by hand whose terminal went away (SSH) goes on, writing the file only.
LAST_LOG=""
log() {
  local line
  LAST_LOG="$*"
  line="$(printf '[%s] %s' "$(TZ=America/Santiago date '+%Y-%m-%d %H:%M:%S')" "$*")"
  printf '%s\n' "$line" >>"$LOG" || true
  (printf '%s\n' "$line") 2>/dev/null || true
}

# Log a waiting reason once per (target commit, reason), not every few minutes.
log_once() {
  local key="$1"; shift
  if [[ "$(cat "$STATE" 2>/dev/null || true)" != "$key" ]]; then
    echo "$key" > "$STATE"
    log "$*"
  fi
}

# sqlite3 on a database that exists (it would create a missing one), waiting for a writer.
sql() { [[ -f "$1" ]] && sqlite3 -cmd '.timeout 10000' "$1" "$2"; }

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
  local columns="kind, title, body" values="'$1', '$esc_title', '$esc_body'"
  if [[ "$(sql "$DB" "SELECT COUNT(*) FROM pragma_table_info('app_messages') WHERE name = 'job_id';" 2>/dev/null || true)" == "1" ]]; then
    columns+=", job_id" values+=", $job"
  fi
  sql "$DB" "INSERT INTO app_messages ($columns) VALUES ($values);" || log "could not record the message: $2"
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

# Whether the queue still counts the claimed job as running: a build longer than its lease loses it, and an ingest run
# may have started since. No answer is not a no.
job_still_granted() {
  [[ -n "$JOB_ID" ]] || return 0
  local args=(-sS -m 30 -X POST -H 'content-type: application/json' -d '{}' -w '\n%{http_code}') out
  [[ -n "$TOKEN" ]] && args+=(-H "authorization: Bearer $TOKEN")
  out="$(curl "${args[@]}" "$API/api/jobs/$JOB_ID/heartbeat" 2>/dev/null)" || return 0
  [[ "${out##*$'\n'}" != 409 ]] && return 0
  log "the queue no longer holds deploy job $JOB_ID; an ingest run may be on"
  return 1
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
  local answer
  for attempt in 1 2 3 4 5; do
    answer="$(jobs_api "/api/jobs/$JOB_ID/complete" "$body" 120)" && return 0
    # Reported already, by the run this one goes on for.
    [[ "$answer" != *job_not_running* ]] || return 0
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
  # A rollback's packages were installed before: npm's cache has them, with or without a network.
  npm ci --no-audit --no-fund ${2:+--prefer-offline} >>"$LOG" 2>&1 || { log "npm ci failed"; return 1; }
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

install_and_build() { install_deps "$1" && job_heartbeat && build_client "$(git rev-parse --short=8 HEAD)"; }

# Point client/dist at the new build; runs immediately before the restart. First run: a real
# client/dist directory becomes builds/pre-<old sha> (kept as a rollback target and for its
# assets) and the stale dist.prev / dist.next / dist.failed leftovers of the old scheme go.
activate_client() { # sha8
  # Done already by the run this one finishes.
  [[ "$(active_client_build)" != "$1" ]] || return 0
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
# asks Yahoo, so no outcome of it may fail a deploy. The script says in the app's messages what it could not do; the
# tickers in use it leaves without a row are kept for `retry_registration`.
register_instruments() { # [the tickers to ask again]
  local out
  log "register market symbols${1:+ again: $1}"
  touch "$UNREGISTERED" # when it was last asked
  if ! out="$(npm run -s register:market-symbols -w nw-tracker-server -- --apply ${1:+--only="$1" --quiet} 2>>"$LOG")"; then
    log "register:market-symbols failed"
    [[ -z "${1:-}" ]] || return 0
    # Nothing is known of what is missing: the whole lookup is asked again.
    echo all >"$UNREGISTERED"
    message notification "Instruments not looked up after a deploy" "register:market-symbols failed; the deploy of $short stands. It is tried again every hour, or by hand: npm run register:market-symbols -w nw-tracker-server -- --apply. Details in cfraser/deploy.log."
    return 0
  fi
  printf '%s\n' "$out" >>"$LOG"
  sed -n 's/^unregistered: //p' <<<"$out" | tail -1 >"$UNREGISTERED"
  if [[ ! -s "$UNREGISTERED" ]]; then
    rm -f "$UNREGISTERED"
    [[ -z "${1:-}" ]] || message log "Instruments registered" "The instruments a deploy could not look up are registered now ($1)."
  fi
}

# The tickers in use still without a row, asked again an hour after the last try, for as long as one is left.
retry_registration() {
  [[ -s "$UNREGISTERED" && ! -f "$UNDO" && -n "$(find "$UNREGISTERED" -mmin +60)" ]] || return 0
  server_listening || return 0
  local left
  left="$(cat "$UNREGISTERED")"
  if [[ "$left" == all ]]; then short="$(git rev-parse --short=8 HEAD)"; register_instruments; else register_instruments "$left"; fi
}

server_agent_loaded() { launchctl print "$DOMAIN/$SERVER_AGENT" >/dev/null 2>&1; }

# While a deploy is under way or its server is held stopped, launchd must not load the server at a login or a reboot
# (`disable` outlives both, and does nothing to a server already running): it would boot whatever the checkout and the
# database are at that moment. `start_server` lifts it.
block_server_start() { launchctl disable "$DOMAIN/$SERVER_AGENT" || { log "launchctl disable $DOMAIN/$SERVER_AGENT failed"; return 1; }; }
allow_server_start() { launchctl enable "$DOMAIN/$SERVER_AGENT" || { log "launchctl enable $DOMAIN/$SERVER_AGENT failed"; return 1; }; }

# Whether a process has the database open. One lsof cannot answer for counts as open.
database_open() {
  [[ -e "$DB" ]] || return 1
  [[ -n "$(lsof -w -nP -t -- "$DB" 2>&1 || true)" ]]
}

server_gone() { ! server_agent_loaded && ! server_listening && ! database_open; }

SERVER_TOUCHED=0 # 1 once this run asked the server to stop or to start

# Stop the server agent (bootout: a kill would be respawned by KeepAlive, booting the new checkout before its database
# and its client are in place) and prove it: the agent unloaded, the port closed, and no process, the server or any
# other, with the database open.
stop_server() {
  block_server_start || return 1
  SERVER_TOUCHED=1
  if server_agent_loaded; then
    # Its exit status says little (it can answer «in progress»): the proof below decides.
    launchctl bootout "$DOMAIN/$SERVER_AGENT" 2>>"$LOG" || true
  fi
  # A graceful shutdown waits up to 10 s for requests; launchd kills it after 20.
  for _ in $(seq 1 "${NW_DEPLOY_STOP_TRIES:-150}"); do # tests
    if server_gone; then return 0; fi
    sleep 0.2
  done
  log "the server is not proven stopped: agent $(server_agent_loaded && echo loaded || echo unloaded), port $(server_listening && echo open || echo closed); processes with the database open:"
  lsof -w -nP -- "$DB" >>"$LOG" 2>&1 || true
  return 1
}

# The migrations a database has applied, one per line; non-zero when it cannot say.
applied_migrations() { sql "$1" "SELECT id FROM schema_migrations ORDER BY id;" 2>>"$LOG"; }

SNAPSHOT=""
# 1 once $SNAPSHOT was taken with the server stopped: nothing but this deploy can have written since.
SNAPSHOT_FINAL=0
APPLIED_BEFORE="" # applied_migrations before this deploy touched anything
NEW_SERVER_STARTED=0 # 1 once the new server may have run, and so may have written
FORWARDED=0 # 1 once the checkout may be at the new commit
TRIES=0 # how many runs have gone on with this deploy after the one that was cut off

# Where the deploy is, for the run that finds it cut off (`recover_deploy`):
#   forward  the checkout moves, packages and client are built; the database is the old server's
#   migrate  the server is stopped and $SNAPSHOT is what the database was
#   start    the new server may have run
#   restore  $SNAPSHOT is being put in the database's place
#   back     the database is as the old code knows it; the old code is being put back
write_journal() { # phase
  {
    printf 'phase=%s\nold=%s\nnew=%s\nsnapshot=%s\nfinal=%s\nbuild=%s\njob=%s\ntries=%s\n' \
      "$1" "$old" "$new" "$SNAPSHOT" "$SNAPSHOT_FINAL" "$PRIOR_BUILD" "$JOB_ID" "$TRIES"
    printf 'applied=%s\n' "$(tr '\n' ' ' <<<"$APPLIED_BEFORE")"
  } >"$JOURNAL.tmp" && mv -f "$JOURNAL.tmp" "$JOURNAL" || { log "$JOURNAL could not be written"; return 1; }
  sync
}
journal_value() { sed -n "s/^$1=//p" "$JOURNAL" | head -1; }

# A signal waits for the command under way (untrapped, bash would run on_exit at once, beside a migration still
# running), and a closed terminal (SSH) ends nothing.
guard_signals() {
  trap '' HUP
  trap 'exit 143' TERM
  trap 'exit 130' INT
}

# What a deploy needs before it touches anything.
preflight() {
  local tool need free
  for tool in sqlite3 lsof launchctl npm; do
    command -v "$tool" >/dev/null 2>&1 || { log "$tool is not on PATH"; return 1; }
  done
  # Another run may have taken a lock it thought stale.
  [[ "$(cat "$LOCK/pid" 2>/dev/null || true)" == "$$" ]] || { log "the deploy lock is another run's"; return 1; }
  # Two snapshots and a restore, and room for the packages and the client.
  need=$(( $(du -ck "$DB" "$DB-wal" 2>/dev/null | tail -1 | cut -f1) * 4 + 1048576 ))
  free="$(df -Pk "$REPO/server/data" | awk 'NR == 2 { print $4 }')"
  if [[ ! "$free" =~ ^[0-9]+$ ]] || (( free < need )); then
    log "not enough disk: ${free:-unknown} KB free, $need needed"
    return 1
  fi
}

# `immutable` reads a file nobody writes without leaving journal files beside it.
intact() { [[ -s "$1" && "$(sqlite3 "file:$1?immutable=1" 'PRAGMA integrity_check;' 2>>"$LOG")" == "ok" ]]; }

take_snapshot() {
  local taken
  # Read only when the command succeeded: an older one of this commit must not pass for it.
  (cd server && npm run -s db:snapshot -- --label="before-deploy-$short") >>"$LOG" 2>&1 || { log "the snapshot failed"; return 1; }
  # shellcheck disable=SC2012 # snapshot names carry no spaces (dbSnapshot.ts)
  taken="$(ls -t "$REPO/server/data/snapshots/"*-before-deploy-"$short".db 2>/dev/null | head -1 || true)"
  [[ -n "$taken" && "$taken" != "$SNAPSHOT" ]] || { log "no new snapshot labelled before-deploy-$short was written"; return 1; }
  intact "$taken" || { log "the snapshot $taken failed its integrity check"; return 1; }
  [[ "$(sqlite3 "file:$taken?immutable=1" 'SELECT id FROM schema_migrations ORDER BY id;' 2>>"$LOG")" == "$APPLIED_BEFORE" ]] \
    || { log "the snapshot $taken is not of the schema this deploy found"; return 1; }
  SNAPSHOT="$taken"
}

# The migrations, with the server stopped and a second snapshot taken after the stop: the first one lacks what
# the old server wrote during the build. Only database work here, nothing that asks the network: from the first
# migration on, a failure costs a database restore.
apply_migrations() {
  [[ -n "$new_migrations" ]] || return 0
  log "stopping the server: this deploy brings migrations (${new_migrations% })"
  stop_server || return 1
  if [[ "$(applied_migrations "$DB")" != "$APPLIED_BEFORE" ]]; then
    log "the database was migrated before its last snapshot (the server was started again on the new checkout?)"
    return 1
  fi
  take_snapshot || return 1
  SNAPSHOT_FINAL=1
  write_journal migrate || return 1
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
  local snapshot="$1" next="$DB.restoring" f
  ASIDE="${DB%.db}.failed-deploy-$short-$(date +%s).db"
  if ! server_gone; then log "restore: the server is not stopped, or another process has the database open"; return 1; fi
  intact "$snapshot" || { log "restore: the snapshot $snapshot is missing or failed its integrity check"; return 1; }
  rm -f "$next" "$next-wal" "$next-shm"
  if ! cp "$snapshot" "$next" || ! cmp -s "$snapshot" "$next"; then
    log "restore: the snapshot could not be copied"
    rm -f "$next"
    return 1
  fi
  find "$(dirname "$DB")" -maxdepth 1 -name '*.failed-deploy-*.db*' -mtime +30 -delete
  # A write-ahead log left beside the new file would be replayed into it: fold it into the old one, or, when that one
  # is too broken for it, keep it beside it.
  sqlite3 "$DB" 'PRAGMA wal_checkpoint(TRUNCATE);' >/dev/null 2>>"$LOG" || log "restore: the database could not be closed cleanly; its write-ahead log is kept with it"
  ln "$DB" "$ASIDE" || { log "restore: the database could not be kept as $ASIDE"; return 1; }
  if [[ -s "$DB-wal" ]]; then mv -f "$DB-wal" "$ASIDE-wal" || return 1; fi
  for f in "$DB-wal" "$DB-shm" "$next-wal" "$next-shm"; do rm -f "$f"; done
  sync
  mv -f "$next" "$DB" || { log "restore: the snapshot could not be put in place"; return 1; }
  sync
  intact "$DB" || { log "restore: the restored database failed its integrity check"; return 1; }
  log "restored the database from $snapshot (the one it replaced: $ASIDE)"
}

# Start the server agent again after a stop (bootstrap of the installed plist).
start_server() {
  allow_server_start || return 1
  for _ in $(seq 1 50); do
    server_agent_loaded || break
    sleep 0.2
  done
  # launchd can refuse a bootstrap for a moment after a bootout.
  for _ in 1 2 3 4 5; do
    launchctl bootstrap "$DOMAIN" "$SERVER_PLIST" && return 0
    sleep 3
  done
  return 1
}

restart() {
  # The new client goes live together with the server that serves it (not at build time:
  # the migrations run in between, and a KeepAlive respawn would boot the old server onto it).
  # A rollback restarts with its client already restored, so only the forward deploy activates here.
  if [[ "${2:-}" == "activate" ]]; then
    activate_client "$(git rev-parse --short=8 HEAD)" || return 1
    # From here on the new server may write: on file before it can.
    NEW_SERVER_STARTED=1
    write_journal start || return 1
  fi
  SERVER_TOUCHED=1
  # Not loaded: this run stopped it, or an earlier failed deploy left it stopped.
  if server_agent_loaded; then
    allow_server_start || return 1
    launchctl kickstart -k "$DOMAIN/$SERVER_AGENT" || return 1
  else
    start_server || return 1
  fi
  if ingest_changed "$1" && launchctl print "$DOMAIN/$INGEST_AGENT" >/dev/null 2>&1; then
    if launchctl kickstart -k "$DOMAIN/$INGEST_AGENT"; then log "ingest service restarted"; else log "the ingest service could not be restarted"; fi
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

undo_value() { sed -n "s/^$1=//p" "$UNDO" | head -1; }
drop_undo() { rm -f "$UNDO" "$UNDO_DB"; }

# Leave the server stopped: the new one ran on the migrated database and never answered, so requests or its own
# jobs may have written since the snapshot, and only a person decides to lose that. The checkout stays at the
# new commit, and launchd may not load the server, so nothing starts it at a login; a later push can still fix it
# forward. The app is down, so what to do is in the push title and in cfraser/deploy.log.
hold_server() { # why
  local title="Server stopped, deploy $short failed: scripts/server-deploy.sh --undo" state="The server is stopped"
  log "Leaving the server stopped: $1"
  if ! stop_server; then
    title="Deploy $short failed and the server does not stop: see cfraser/deploy.log"
    state="The server could not be stopped (by hand: launchctl bootout $DOMAIN/$SERVER_AGENT)"
    log "$state"
  fi
  # A second failure on top of a held one still goes back to the last version that worked.
  if [[ ! -f "$UNDO" ]]; then
    rm -f "$UNDO_DB"
    ln "$SNAPSHOT" "$UNDO_DB" 2>>"$LOG" || log "$SNAPSHOT could not be linked as $UNDO_DB; the backups' pruning may delete it"
    printf 'old=%s\nnew=%s\nsnapshot=%s\nbuild=%s\njob=%s\n' "$old" "$new" "$SNAPSHOT" "${PRIOR_BUILD:-}" "$JOB_ID" >"$UNDO.tmp"
    mv -f "$UNDO.tmp" "$UNDO"
  fi
  sync
  rm -f "$JOURNAL"
  local undo_snapshot undo_old
  undo_snapshot="$(undo_value snapshot)"
  undo_old="$(undo_value old)"
  log "To go back: cd $REPO && scripts/server-deploy.sh --undo (says what is lost; it restores $undo_snapshot and the code of $(git rev-parse --short=8 "$undo_old")). To go forward: push a fix."
  message notification "$title" "$(printf '%s %s, because the old code does not know the database the deploy left. On the server, `cd %s && scripts/server-deploy.sh --undo` says what going back loses and how to confirm it: it restores %s and the code from before the deploy. Or push a fix, which is deployed as usual. Details in cfraser/deploy.log.\n%s' "$1" "$state" "$REPO" "$undo_snapshot" "$commits")"
  JOB_DONE=1 # no server to complete it with; its lease runs out
}

# The code and the client of $old, and its server; the database is already the one it knows. Sets `problems`, and
# is 0 once that server answers. Whatever stops it, the journal is left for the next run to go on.
problems=""
start_old_code() {
  problems=""
  git reset --hard --quiet "$old" || { problems="The checkout could not go back to the old commit. "; return 1; }
  install_deps "$changed" back || problems+="npm ci on the old commit failed. "
  restore_client || problems+="The previous client could not be put back (see cfraser/deploy.log). "
  # It ran through all of it (the deploy failed before touching it): no reason to stop what it is doing.
  if (( ! SERVER_TOUCHED )) && healthy_at "$old" 3; then
    allow_server_start || problems+="launchd still may not start the server at a login: launchctl enable $DOMAIN/$SERVER_AGENT. "
    return 0
  fi
  restart "$changed" || problems+="Restarting the server failed. "
  healthy_at "$old"
}

# A deploy failed at any step: the previous commit's code again, never on a migrated database. The snapshot is
# restored by itself only while nothing but the deploy can have written since it was taken.
roll_back() { # why
  STAGE=finished
  local why="$1" old_short restored="" held=0 outcome
  old_short="$(git rev-parse --short=8 "$old")"
  deploy_steps_end failed
  echo "$new:failed" > "$STATE"
  log "Deploy of $short failed ($why); rolling back to $old_short"
  [[ ! -f "$UNDO" ]] || held=1
  problems=""
  if (( ! FORWARDED )); then
    # Nothing was changed: not the database either, whatever a read of it says now.
    if (( held )); then outcome="The server is still stopped by an earlier failed deploy."; else outcome="The server still runs $old_short."; allow_server_start || true; fi
    rm -f "$JOURNAL"
  else
    if (( RESTORING )) || database_migrated; then
      if (( NEW_SERVER_STARTED || ! SNAPSHOT_FINAL )); then hold_server "$why, and the database is migrated."; return; fi
      if ! write_journal restore || ! restore_database "$SNAPSHOT"; then hold_server "$why, and the database could not be restored."; return; fi
      restored=1
    fi
    write_journal back || true
    if (( held )); then
      # $old is itself the version an earlier deploy could not start.
      stop_server || problems+="The server could not be stopped again. "
      git reset --hard --quiet "$old" || problems+="The checkout could not go back to $old_short. "
      install_deps "$changed" back || problems+="npm ci on the old commit failed. "
      restore_client || problems+="The previous client could not be put back (see cfraser/deploy.log). "
      rm -f "$JOURNAL"
      log "The server stays stopped, as the earlier failed deploy left it: cd $REPO && scripts/server-deploy.sh --undo"
      message notification "Deploy failed: $short; the server is still stopped" "$(printf '%s. The server was already stopped by an earlier failed deploy: `cd %s && scripts/server-deploy.sh --undo` goes back to the last version that worked. %sDetails in cfraser/deploy.log.\n%s' "$why" "$REPO" "$problems" "$commits")"
      return
    fi
    if start_old_code; then
      outcome="It was rolled back to $old_short."
      rm -f "$JOURNAL"
      # The failed step again, now that a server answers (the first try may have found it restarting).
      job_heartbeat "" "$(deploy_steps_json failed)"
    elif (( TRIES >= 3 )); then
      outcome="It was rolled back to $old_short, which did not come back healthy after $TRIES more tries: it needs a person (cfraser/server.log), or a push."
      rm -f "$JOURNAL"
    else
      outcome="It was rolled back to $old_short, which did not come back healthy either (check cfraser/server.log); the next run tries again."
    fi
  fi
  log "$outcome"
  [[ -z "$problems" ]] || log "rollback problems: $problems"
  job_complete false "$why. $outcome"
  # The tries in between only log.
  if (( TRIES > 0 )) && [[ -f "$JOURNAL" ]]; then return; fi
  message notification "Deploy failed: $short" "$(printf '%s. %s %s%sDetails in cfraser/deploy.log. To try this commit again: `cd %s && scripts/server-deploy.sh --skip-tests` (its tests passed).\n%s' "$why" "$outcome" "$problems" "${restored:+The database was restored from $SNAPSHOT, taken with the server stopped; the one it replaced is $ASIDE. }" "$REPO" "$commits")"
}

RESTORING=0 # 1 when a restore was cut off: the database may be without its write-ahead log, so it is done again

finish_deploy() {
  deploy_steps_end passed
  STAGE=finished
  drop_undo
  rm -f "$JOURNAL"
  prune_client_builds
  log "Deployed $short"
  message log "Deploy $short" "$(printf 'Deployed %s.\n%s' "$short" "$commits")"
  job_complete true ""
  rm -f "$STATE"
  register_instruments
}

# A journal with no run behind it: the power went, the machine restarted or the run was killed. What was under way is
# taken to a version that runs: forward only when the new server may have started already, else back.
recover_deploy() {
  local phase
  phase="$(journal_value phase)"
  old="$(journal_value old)"
  new="$(journal_value new)"
  if ! git cat-file -e "$old^{commit}" || ! git cat-file -e "$new^{commit}" || [[ ! "$phase" =~ ^(forward|migrate|start|restore|back)$ ]]; then
    mv -f "$JOURNAL" "$JOURNAL.unreadable"
    log "$JOURNAL.unreadable does not say where a cut-off deploy was; the server may be stopped (docs/restore.md, «Undoing a failed deploy by hand»)"
    message notification "A deploy was cut off and cannot go on: see cfraser/deploy.log" "$LAST_LOG"
    return 1
  fi
  SNAPSHOT="$(journal_value snapshot)"
  SNAPSHOT_FINAL="$(journal_value final)"
  PRIOR_BUILD="$(journal_value build)"
  JOB_ID="$(journal_value job)"
  TRIES=$(( $(journal_value tries) + 1 ))
  APPLIED_BEFORE="$(journal_value applied | sed 's/ *$//' | tr ' ' '\n')"
  short="$(git rev-parse --short=8 "$new")"
  changed="$(git diff --name-only "$old" "$new")"
  commits="$(git log --format='%h %s' "$old..$new")"
  FORWARDED=1
  # Cut off while the old server was still up, it may be serving on: then it is left alone.
  [[ "$phase" == forward ]] || SERVER_TOUCHED=1
  if [[ "$(active_client_build)" == "$short" || ! -e client/dist ]]; then CLIENT_ACTIVATED=1; fi
  # Nothing else runs git here: this run holds the deploy lock.
  rm -f "$(git rev-parse --git-path index.lock)"
  STAGE=finished
  log "The deploy of $short was cut off at «$phase»; going on with it (try $TRIES)"
  write_journal "$phase" || return 1
  if [[ "$phase" == back && "$(git rev-parse HEAD)" == "$old" ]] && healthy_at "$old" 1; then
    allow_server_start || true
    rm -f "$JOURNAL"
    log "The server runs $(git rev-parse --short=8 "$old")"
    job_complete false "rolled back to $(git rev-parse --short=8 "$old")"
    message notification "Server back after a failed deploy: $short" "The server runs $(git rev-parse --short=8 "$old") again."
    return 0
  fi
  if [[ "$phase" == start ]]; then
    NEW_SERVER_STARTED=1
    if healthy_at "$new" 1 || { restart "$changed" activate && healthy_at "$new" "${NW_DEPLOY_HEALTH_TRIES:-120}"; }; then
      allow_server_start || true
      finish_deploy
      return 0
    fi
  elif server_agent_loaded || server_listening; then
    # launchd may not start it, so a person did, or it never stopped (`forward`).
    NEW_SERVER_STARTED=1
  elif [[ "$phase" == migrate || "$phase" == restore ]] && ! stop_server; then
    # The dead run's migrations may be going on by themselves.
    hold_server "The deploy was cut off at «$phase» and another process has the database open."
    return 0
  fi
  [[ "$phase" != restore ]] || RESTORING=1
  roll_back "the deploy was cut off at «$phase»"
}

# --undo: what hold_server left for a person to decide.
undo_deploy() {
  [[ -f "$UNDO" ]] || { echo "Nothing to undo: no failed deploy left the server stopped." >&2; return 1; }
  if [[ -n "$(git status --porcelain --untracked-files=no)" ]]; then echo "Tracked files are modified in $REPO; not undoing." >&2; return 1; fi
  local snapshot old_short taken
  old="$(undo_value old)"
  new="$(undo_value new)"
  short="$(git rev-parse --short=8 "$new")"
  old_short="$(git rev-parse --short=8 "$old")"
  snapshot="$(undo_value snapshot)"
  [[ -f "$snapshot" ]] || snapshot="$UNDO_DB"
  taken="$(date -r "$snapshot" '+%Y-%m-%d %H:%M:%S' 2>/dev/null)" || { echo "The snapshot $(undo_value snapshot) is gone; not undoing." >&2; return 1; }
  if (( ! DISCARD_WRITES )); then
    cat <<TEXT
Undoing the deploy of $short puts back the code of $old_short and the database as it was at $taken
  ($snapshot).
Whatever was written after that leaves the app: what the failed server wrote, and any later deploy's.
The database was last written at $(date -r "$DB" '+%Y-%m-%d %H:%M:%S'). It is kept for 30 days beside the restored one,
  as ${DB%.db}.failed-deploy-$short-<time>.db.
To do it: cd $REPO && scripts/server-deploy.sh --undo --discard-writes
Or push a fix, which is deployed over it and loses nothing.
TEXT
    return 3
  fi
  guard_signals
  log "Undoing the deploy of $short: back to $old_short and $snapshot"
  APPLIED_BEFORE="$(sqlite3 "file:$snapshot?immutable=1" 'SELECT id FROM schema_migrations ORDER BY id;' 2>>"$LOG")"
  if [[ -z "$APPLIED_BEFORE" ]] || ! preflight || ! stop_server || ! restore_database "$snapshot"; then
    log "Not undone: the server stays stopped (see above). Run it again."
    return 1
  fi
  # From here on the database is never touched again: a run that finds this cut off only puts the code back.
  JOB_ID="$(undo_value job)"
  PRIOR_BUILD="$(undo_value build)"
  CLIENT_ACTIVATED=1
  # $new is what the checkout was at: its packages are what is undone.
  if [[ "$(git rev-parse origin/main)" == "$new" ]]; then echo "$new:failed" >"$STATE"; fi
  new="$(git rev-parse HEAD)"
  changed="$(git diff --name-only "$old" "$new")"
  SNAPSHOT="$snapshot"
  SNAPSHOT_FINAL=0
  write_journal back || return 1
  drop_undo
  if ! start_old_code; then
    log "$old_short did not come back healthy: ${problems}check cfraser/server.log. The deploy agent tries again at its next run."
    JOB_DONE=1
    return 1
  fi
  rm -f "$JOURNAL"
  job_complete false "undone by hand: back to $old_short"
  log "Undone: the server runs $old_short"
  message log "Deploy $short undone" "$(printf 'The server runs %s again, on the database from before the deploy (%s). What was written since is in %s. %s' "$old_short" "$snapshot" "$ASIDE" "$problems")"
}

# A run that is SIGKILLed or loses power leaves the lock behind; without this check every later
# run would exit here, silently, for good. A lock with no pid file (written by an older version
# of this script) only counts as stale after an hour, longer than any deploy.
if ! mkdir "$LOCK" 2>/dev/null; then
  holder="$(cat "$LOCK/pid" 2>/dev/null || true)"
  if [[ -n "$holder" ]]; then
    # After a reboot the number may be another process's.
    if [[ "$(ps -o command= -p "$holder" 2>/dev/null || true)" == *server-deploy.sh* ]]; then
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
  if [[ "$STAGE" == "deploying" ]]; then roll_back "stopped at «${DEPLOY_STEPS[$((deploy_at < 0 ? 0 : deploy_at))]}» (exit $rc${LAST_LOG:+: $LAST_LOG})"; fi
  [[ ! -f "$JOURNAL" ]] || log "This deploy is not finished; the next run goes on with it ($JOURNAL)"
  if [[ -n "$JOB_ID" ]] && (( ! JOB_DONE )); then
    job_complete false "the deploy agent stopped (exit $rc) before finishing; see cfraser/deploy.log"
  fi
  rm -rf "$LOCK"
}
trap on_exit EXIT
cd "$REPO"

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

# A deploy that was cut off is finished before anything else, whatever this run was asked.
if [[ -f "$JOURNAL" ]]; then
  if (( CHECK )); then echo "A deploy was cut off at «$(journal_value phase)»; the next run finishes it."; exit 0; fi
  guard_signals
  recover_deploy || true
  (( ! UNDOING )) || echo "A deploy that was cut off was finished first (cfraser/deploy.log). If the server is stopped, run --undo again." >&2
  exit 0
fi
if (( UNDOING )); then
  undo_deploy || exit $?
  exit 0
fi
(( CHECK )) || retry_registration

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
# A commit that failed and was rolled back is not retried; the next push is, or this one by hand (--skip-tests, --retest).
(( SKIP_TESTS || RETEST )) || [[ "$(cat "$STATE" 2>/dev/null || true)" != "$new:failed" ]] || exit 0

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
guard_signals
log "Deploying $(git rev-parse --short=8 "$old") → $short"
while IFS= read -r line; do log "    $line"; done <<<"$commits"
deploy_step "snapshot"
preflight
APPLIED_BEFORE="$(applied_migrations "$DB")"
[[ -n "$APPLIED_BEFORE" ]]
take_snapshot
# The migrations this deploy brings: the commit's files the database has not applied (read off the database,
# not the commits: an earlier deploy may have failed between the two).
new_migrations="$(comm -23 <(git ls-tree --name-only "$new" server/migrations/ | sed -n 's|^server/migrations/\(.*\.sql\)$|\1|p' | LC_ALL=C sort) \
  <(LC_ALL=C sort <<<"$APPLIED_BEFORE") | tr '\n' ' ')"
deploy_step "fast-forward"
PRIOR_BUILD="$(active_client_build)"
write_journal forward
block_server_start
FORWARDED=1
if ! git merge --ff-only --quiet "$new"; then
  # Refused whole (an untracked file in the way): nothing moved.
  if [[ "$(git rev-parse HEAD)" == "$old" && -z "$(git status --porcelain --untracked-files=no)" ]]; then FORWARDED=0; fi
  log "the checkout could not move to $short"
  exit 1
fi

# A migrated server rebuilds its caches at its first boot, and giving up on it stops the server: wait longer.
health_tries=48
[[ -z "$new_migrations" ]] || health_tries=120
health_tries="${NW_DEPLOY_HEALTH_TRIES:-$health_tries}" # tests
if deploy_step "install and build" && install_and_build "$changed" && job_still_granted \
  && deploy_step "migrations" && apply_migrations \
  && deploy_step "restart" && restart "$changed" activate \
  && deploy_step "health check" && healthy_at "$new" "$health_tries"; then
  finish_deploy
  release_demo_after_deploy
  exit 0
fi

roll_back "$short failed at «${DEPLOY_STEPS[$deploy_at]}»" || true
exit 1

}

main "$@"
