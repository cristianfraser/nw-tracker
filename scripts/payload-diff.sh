#!/bin/bash
# The proof for a «no behaviour change» commit: every GET payload of the API, served by a base
# commit and by this checkout from the same synthetic database, compared.
#
#   scripts/payload-diff.sh [<base ref>] [-- <dump-api-payloads.mjs options>]
#   npm run payload-diff -- origin/main -- --only=flows
#
# <base ref> defaults to origin/main. Both servers run from source on their own copy of the
# test database (server/data/nw-tracker.test.db, the Vitest person; run the server tests once
# to generate it), with background jobs off, on two free local ports, at the same time, so the
# two dumps fall on the same Chile day. The base commit is checked out into a temporary
# worktree whose node_modules are this checkout's, except the workspace packages, which are
# its own (so the base server runs the base contracts). A base commit whose dependencies differ
# from this checkout's cannot be compared this way: the script refuses it.
#
# Exit status: 0 identical, 1 the payloads differ (the differing paths are listed), 2 it could
# not run. Each side applies its own migrations to its copy, so a commit that adds a migration
# or changes a payload on purpose differs by design: read the list, it is the change's effect.
# On demand, never in the gate.
set -euo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
BASE_REF="origin/main"
if [ $# -gt 0 ] && [ "$1" != "--" ]; then BASE_REF="$1"; shift; fi
if [ $# -gt 0 ] && [ "$1" = "--" ]; then shift; fi
DUMP_ARGS=("$@")

die() { echo "payload-diff: $*" >&2; exit 2; }

TEST_DB="$REPO/server/data/nw-tracker.test.db"
[ -f "$TEST_DB" ] || die "no $TEST_DB: run the server tests once to generate the test database"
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

free_port() { node -e 'const s=require("net").createServer();s.listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})'; }

start_server() { # <checkout> <name>
  local checkout="$1" name="$2" port
  port="$(free_port)"
  # A checkpointed copy: the base file may have a WAL beside it.
  sqlite3 "$TEST_DB" "VACUUM INTO '$WORK/$name.db'"
  (
    cd "$checkout/server"
    PORT="$port" HOST=127.0.0.1 NW_TRACKER_TEST_DB="$WORK/$name.db" BACKGROUND_JOBS_ENABLED=0 \
      exec node --import tsx src/index.ts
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
