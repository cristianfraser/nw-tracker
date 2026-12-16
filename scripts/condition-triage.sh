#!/bin/bash
# The condition triage worker, as the LaunchAgent com.user.nw-tracker-triage runs it
# (docs/condition-triage-plan.md §1.3): from the triage worktree, which holds no personal file,
# claims one queued `condition.triage` job and runs it (server/scripts/condition-triage.ts).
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
if [ ! -f "$BASE" ]; then
  echo "condition triage: building the synthetic person at $BASE"
  (cd "$REPO_ROOT/server" && NW_TRACKER_TEST_DB="$BASE" BACKGROUND_JOBS_ENABLED=0 NW_TRACKER_ROOT_DOTENV=0 \
    "$REPO_ROOT/node_modules/.bin/tsx" scripts/generate-demo-data.ts --test)
fi

cd "$REPO_ROOT/server"
exec "$REPO_ROOT/node_modules/.bin/tsx" scripts/condition-triage.ts
