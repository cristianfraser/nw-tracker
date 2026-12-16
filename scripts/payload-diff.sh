#!/bin/bash
# The proof for a «no behaviour change» commit: every GET payload of the API, served by a base
# commit and by this checkout from the same synthetic database, compared.
#
#   scripts/payload-diff.sh [<base ref>] [-- <dump-api-payloads.mjs options>]
#   npm run payload-diff -- origin/main -- --only=flows
#
# <base ref> defaults to origin/main. Both servers run from source on their own copy of one
# database, built by the BASE commit's generator (the Vitest person, `generate-demo-data.ts
# --test`, run in the base worktree), so it stands at the base's migrations: the head applies its
# own newer migrations to a populated copy, and a commit whose migrations must not change any
# payload (a storage change) is compared like any other. Background jobs off, on two free local ports, at the same time, so the
# two dumps fall on the same Chile day. The base commit is checked out into a temporary
# worktree whose node_modules are this checkout's, except the workspace packages, which are
# its own (so the base server runs the base contracts). A base commit whose dependencies differ
# from this checkout's cannot be compared this way: the script refuses it.
#
# PAYLOAD_DIFF_DB=<absolute path> serves another database instead of the generated one — a snapshot
# copy of the real data, on the machine that holds it, to prove a migration on real rows. The file
# is only read (each side serves its own VACUUM INTO copy); the dumps hold real figures, so the
# work folder is deleted at the end unless KEEP=1 — never keep or copy it off that machine.
#
# Exit status: 0 identical, 1 the payloads differ (the differing paths are listed), 2 it could
# not run. A commit that changes a payload on purpose differs by design: read the list, it is the
# change's effect.
# On demand, never in the gate.
set -euo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
BASE_REF="origin/main"
if [ $# -gt 0 ] && [ "$1" != "--" ]; then BASE_REF="$1"; shift; fi
if [ $# -gt 0 ] && [ "$1" = "--" ]; then shift; fi
DUMP_ARGS=("$@")

die() { echo "payload-diff: $*" >&2; exit 2; }

if [ -n "${PAYLOAD_DIFF_DB:-}" ]; then
  case "$PAYLOAD_DIFF_DB" in /*) ;; *) die "PAYLOAD_DIFF_DB must be an absolute path" ;; esac
  [ -f "$PAYLOAD_DIFF_DB" ] || die "no $PAYLOAD_DIFF_DB"
  TEST_DB="$PAYLOAD_DIFF_DB"
fi
BASE_SHA="$(git -C "$REPO" rev-parse --verify --quiet "$BASE_REF^{commit}")" || die "unknown base ref $BASE_REF"
git -C "$REPO" diff --quiet "$BASE_SHA" -- package-lock.json \
  || die "package-lock.json differs between $BASE_REF and this checkout: the base cannot run on these node_modules"

WORK="$(mktemp -d "${TMPDIR:-/tmp}/nw-payload-diff.XXXXXX")"
PIDS=()
cleanup() {
  for pid in "${PIDS[@]:-}"; do [ -n "$pid" ] && kill "$pid" 2>/dev/null || true; done
  wait 2>/dev/null || true
  git -C "$REPO" worktree remove --force "$WORK/base" 2>/dev/null || true
  if [ "${KEEP:-0}" = "1" ]; then echo "payload-diff: kept $WORK"; else rm -rf "$WORK"; fi
}
trap cleanup EXIT

git -C "$REPO" worktree add --quiet --detach "$WORK/base" "$BASE_SHA"

# node_modules for the base: this checkout's packages, the base's own workspaces.
link_modules() { # <from dir> <to dir>
  local from="$1" to="$2" entry name
  [ -d "$from" ] || return 0
  mkdir -p "$to"
  for entry in "$from"/* "$from"/.bin; do
    [ -e "$entry" ] || continue
    name="$(basename "$entry")"
    case "$name" in
      nw-tracker-*) ;; # a workspace: linked below to the base's own
      @*) mkdir -p "$to/$name"; for sub in "$entry"/*; do [ -e "$sub" ] && ln -s "$sub" "$to/$name/$(basename "$sub")"; done ;;
      *) ln -s "$entry" "$to/$name" ;;
    esac
  done
}
link_modules "$REPO/node_modules" "$WORK/base/node_modules"
for ws in $(cd "$REPO/node_modules" && ls -d nw-tracker-*); do
  ln -s "$(cd "$REPO/node_modules" && readlink "$ws")" "$WORK/base/node_modules/$ws"
done
link_modules "$REPO/server/node_modules" "$WORK/base/server/node_modules"
link_modules "$REPO/server/contracts/node_modules" "$WORK/base/server/contracts/node_modules"

if [ -z "${PAYLOAD_DIFF_DB:-}" ]; then
  # The base builds the input: a database at the base's migrations, which the head then migrates.
  TEST_DB="$WORK/input.db"
  (
    cd "$WORK/base/server"
    NW_TRACKER_TEST_DB="$TEST_DB" BACKGROUND_JOBS_ENABLED=0 node --import tsx scripts/generate-demo-data.ts --test
  ) > "$WORK/input.log" 2>&1 || { tail -20 "$WORK/input.log" >&2; die "the base could not generate the input database"; }
fi

free_port() { node -e 'const s=require("net").createServer();s.listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})'; }

start_server() { # <checkout> <name>
  local checkout="$1" name="$2" port
  port="$(free_port)"
  # A checkpointed copy: the base file may have a WAL beside it. Made through the checkout's own
  # better-sqlite3, never the system sqlite3: an older one (macOS ships 3.43) cannot VACUUM INTO a
  # database with a generated column (cc_statements.source_kind).
  ( cd "$checkout/server" && SRC="$TEST_DB" DST="$WORK/$name.db" node -e '
const Database = require("better-sqlite3");
const db = new Database(process.env.SRC, { readonly: true, fileMustExist: true });
db.prepare("VACUUM INTO ?").run(process.env.DST);
db.close();' ) || die "could not copy the input database for $name"
  (
    cd "$checkout/server"
    # Nothing from the checkout's own state, so both servers start alike (the base worktree has
    # neither): NW_TRACKER_ROOT_DOTENV=0 leaves the root .env (credentials, flags) unread, and each
    # server keeps its sync state (server/data/.global-sync-state.json and the like) in an empty
    # folder of its own.
    mkdir -p "$WORK/$name-sync-files"
    PORT="$port" HOST=127.0.0.1 NW_TRACKER_TEST_DB="$WORK/$name.db" BACKGROUND_JOBS_ENABLED=0 \
      NW_TRACKER_ROOT_DOTENV=0 NW_TRACKER_SYNC_FILES_DIR="$WORK/$name-sync-files" exec node --import tsx src/index.ts
  ) > "$WORK/$name.log" 2>&1 &
  PIDS+=("$!")
  echo "$port" > "$WORK/$name.port"
}

wait_healthy() { # <name>
  local name="$1" port i
  port="$(cat "$WORK/$name.port")"
  for i in $(seq 1 120); do
    if curl -fsS -m 2 "http://127.0.0.1:$port/api/health" >/dev/null 2>&1; then return 0; fi
    sleep 1
  done
  tail -20 "$WORK/$name.log" >&2
  die "the $name server did not come up (log above)"
}

start_server "$WORK/base" base
start_server "$REPO" head
wait_healthy base
wait_healthy head

dump() { # <name>
  node "$REPO/scripts/dump-api-payloads.mjs" --base="http://127.0.0.1:$(cat "$WORK/$1.port")" --out="$WORK/dump-$1" \
    ${DUMP_ARGS[@]+"${DUMP_ARGS[@]}"} > "$WORK/dump-$1.log" 2>&1 || { tail -20 "$WORK/dump-$1.log" >&2; die "the $1 dump failed"; }
}
dump base &
DUMP_BASE=$!
dump head &
DUMP_HEAD=$!
wait "$DUMP_BASE" || exit 2
wait "$DUMP_HEAD" || exit 2

echo "payload-diff: $(git -C "$REPO" rev-parse --short "$BASE_SHA") ($BASE_REF) against this checkout, $(ls "$WORK/dump-head" | wc -l | tr -d ' ') files"
set +e
node "$REPO/scripts/diff-api-payloads.mjs" --a="$WORK/dump-base" --b="$WORK/dump-head"
STATUS=$?
set -e
[ "$STATUS" -le 1 ] || die "the diff failed"
exit "$STATUS"
