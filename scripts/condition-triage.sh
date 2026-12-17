#!/bin/bash
# The condition triage worker, as the LaunchAgent com.user.nw-tracker-triage runs it
# (docs/condition-triage-plan.md §1.3): from the triage worktree, which holds no personal file,
# claims one queued `condition.triage` job and runs it (server/scripts/condition-triage.ts).
# First moves the worktree to the commit the server's /api/health names.
#
#   scripts/condition-triage.sh
#
# The worker refuses a checkout holding cfraser/, .env or PARSERS.md once it has claimed a job, so
# the refusal fails that job and shows (§1.6). Builds the synthetic person the reproductions are
# copied from when this checkout has none (server/data/nw-tracker.test.db, the test suite's base:
# generate-demo-data.ts --test).
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO_ROOT"

BASE="$REPO_ROOT/server/data/nw-tracker.test.db"

# Follow the deployed commit (§1.3, kept like the gate's worktree): the server's /api/health names
# it, and the deploy's fetch has put it in the objects this worktree shares with the main checkout.
# launchd never starts this agent twice at once, so no job is running here while it moves.
SERVER_URL="${CONDITION_TRIAGE_SERVER_URL:-http://127.0.0.1:3001}"
deployed="$(curl -fsS --max-time 10 "$SERVER_URL/api/health" | sed -n 's/.*"sha":"\([0-9a-f]*\)".*/\1/p' || true)"
if [ -n "$deployed" ]; then
  target="$(git rev-parse --verify --quiet "$deployed^{commit}" || true)"
  current="$(git rev-parse HEAD)"
  if [ -n "$target" ] && [ "$target" != "$current" ]; then
    echo "condition triage: moving the worktree ${current:0:8} -> ${target:0:8}"
    changed="$(git diff --name-only "$current" "$target")"
    git checkout --quiet --detach "$target"
    if grep -qE '^(package-lock\.json|[^/]+/package\.json|package\.json)$' <<<"$changed"; then
      npm ci --no-audit --no-fund >/dev/null
    fi
    # The synthetic person is built by this commit's generator on its schema.
    if grep -qE '^server/(migrations/|scripts/generate-demo-data\.ts|src/demoData/|src/schemaBaseline\.ts)' <<<"$changed"; then
      rm -f "$BASE" "$BASE-wal" "$BASE-shm"
    fi
  fi
fi
if [ ! -f "$BASE" ]; then
  echo "condition triage: building the synthetic person at $BASE"
  (cd "$REPO_ROOT/server" && NW_TRACKER_TEST_DB="$BASE" BACKGROUND_JOBS_ENABLED=0 NW_TRACKER_ROOT_DOTENV=0 \
    "$REPO_ROOT/node_modules/.bin/tsx" scripts/generate-demo-data.ts --test)
fi

cd "$REPO_ROOT/server"
exec "$REPO_ROOT/node_modules/.bin/tsx" scripts/condition-triage.ts
