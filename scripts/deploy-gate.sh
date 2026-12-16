#!/bin/bash
# Run the test gate (scripts/gate.sh) for one commit in a second worktree, so the checkout the
# server runs from is never touched. scripts/server-deploy.sh calls this before it deploys a
# commit; by hand it tests a commit without deploying anything:
#
#   scripts/deploy-gate.sh            # origin/main as last fetched
#   scripts/deploy-gate.sh <commit>
#
# The worktree (NW_DEPLOY_GATE_DIR, default `<repo>-gate` beside the repo) is kept between runs
# with its own node_modules, Python environment and test database: `npm ci` runs only when a
# package file changed since the last run that installed and `uv sync --frozen` only when the
# Python lockfile did; the test database is kept while nothing that builds it changed (below).
#
# Exit status: 0 the commit passed; 1 a check failed (the commit is bad); 2 the gate could not run
# (worktree, install: nothing is known about the commit). One line on stdout says which. The
# checks' whole output is in cfraser/deploy-gate.log, replaced by each run; a failed run's log is
# also kept as cfraser/deploy-gate-failed-<sha8>.log. Each Vitest step's JSON report goes to
# cfraser/deploy-gate-timings/<sha8>/<suite>.json (its summary is in the log; the newest
# TIMINGS_KEEP runs are kept).
set -uo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
GATE="${NW_DEPLOY_GATE_DIR:-$REPO-gate}"
# The checks, run inside the worktree: the commit under test brings its own list.
GATE_CMD="${NW_DEPLOY_GATE_CMD:-scripts/gate.sh}"
LOG="$REPO/cfraser/deploy-gate.log"
# uv installs to ~/.local/bin, which a LaunchAgent's PATH does not list.
export PATH="$HOME/.local/bin:$PATH"

cd "$REPO"
mkdir -p "$REPO/cfraser"
sha="$(git rev-parse --verify --quiet "${1:-origin/main}^{commit}")" || { echo "could not run: ${1:-origin/main} is not a commit"; exit 2; }
short="$(git rev-parse --short=8 "$sha")"
: >"$LOG"

setup_failed() { echo "could not run: $1 (cfraser/deploy-gate.log)"; exit 2; }

if [[ ! -e "$GATE/.git" ]]; then
  git worktree prune
  git worktree add --detach "$GATE" "$sha" >>"$LOG" 2>&1 || setup_failed "the worktree $GATE could not be created"
else
  # The worktree is the gate's own: whatever a run left modified in tracked files is discarded.
  # Untracked files go too (ignored ones stay: node_modules, .venv): a file a run or a person left
  # there would block the checkout of a commit that adds a file at the same path.
  { git -C "$GATE" reset --hard --quiet && git -C "$GATE" clean -fd --quiet && git -C "$GATE" checkout --quiet --detach "$sha"; } >>"$LOG" 2>&1 \
    || setup_failed "the worktree $GATE could not be moved to $short"
fi

# The commit whose dependencies the worktree last installed; kept outside the tree, and written
# only after an install succeeded, so a failed install is repeated by the next run.
marker="$(git -C "$GATE" rev-parse --absolute-git-dir)/gate-deps-sha"
deps_sha="$(cat "$marker" 2>/dev/null || true)"
if [[ -n "$deps_sha" ]] && git cat-file -e "$deps_sha^{commit}" 2>/dev/null; then
  changed="$(git diff --name-only "$deps_sha" "$sha")"
else
  deps_sha=""
  changed=""
fi

cd "$GATE"

# patches/ holds patch-package's fixes to dependencies, applied by the root postinstall.
if [[ -z "$deps_sha" || ! -d node_modules ]] || grep -qE '(^|/)package(-lock)?\.json$|^patches/' <<<"$changed"; then
  echo "== npm ci" >>"$LOG"
  npm ci --no-audit --no-fund >>"$LOG" 2>&1 || setup_failed "npm ci failed"
fi
# npm 11 skips install scripts it has not been told to allow; the SQLite binding must load.
if ! (cd server && node -e 'require("better-sqlite3")' 2>/dev/null); then
  echo "== rebuilding better-sqlite3" >>"$LOG"
  (cd server/node_modules/better-sqlite3 && npx --yes node-gyp rebuild --release) >>"$LOG" 2>&1 \
    || setup_failed "better-sqlite3 did not load and its rebuild failed"
fi

if [[ -z "$deps_sha" || ! -d ingest/python/.venv ]] || grep -qE '^ingest/python/(pyproject\.toml|uv\.lock|\.python-version)$' <<<"$changed"; then
  command -v uv >/dev/null 2>&1 || setup_failed "uv is not installed (the Python parser tests need ingest/python/.venv)"
  echo "== uv sync --frozen" >>"$LOG"
  (cd ingest/python && uv sync --frozen) >>"$LOG" 2>&1 || setup_failed "uv sync failed"
fi

# The test database is generated when missing and otherwise only migrated
# (server/src/vitest.globalSetup.ts), so a kept one must have been built from exactly this commit's
# inputs: scripts/test-db-key.mjs hashes every file the generator and the migration runner read,
# the lockfile, the Node version and today's Chile date. The database is kept while its key is the
# one stored for it, which is written only after a run passed; any other run builds it anew
# (about 30 s on the home server). A killed run's clones always go.
TEST_DB=server/data/nw-tracker.test.db
# Kept outside the tree, like the install marker: `git clean` would take an untracked file.
TEST_DB_KEY_FILE="$(git -C "$GATE" rev-parse --absolute-git-dir)/gate-test-db-key"
test_db_key="$(node "$REPO/scripts/test-db-key.mjs" "$GATE" 2>>"$LOG")" || setup_failed "the test database key could not be computed"
test_db_key="${test_db_key%% *}"
if [[ -f "$TEST_DB" && "$(cat "$TEST_DB_KEY_FILE" 2>/dev/null || true)" == "$test_db_key" ]]; then
  echo "== test database kept (key $test_db_key)" >>"$LOG"
else
  echo "== test database built anew (key $test_db_key)" >>"$LOG"
  rm -f "$TEST_DB" "$TEST_DB-wal" "$TEST_DB-shm"
fi
rm -f "$TEST_DB_KEY_FILE"
rm -f server/data/nw-tracker.test.r*.db server/data/nw-tracker.test.r*.db-wal server/data/nw-tracker.test.r*.db-shm

echo "$sha" >"$marker"

# Per-file test timings of this run (scripts/gate.sh reads the variable; a commit whose gate.sh
# predates it ignores it). A retest of the commit replaces its reports.
TIMINGS_ROOT="$REPO/cfraser/deploy-gate-timings"
TIMINGS_KEEP=10
rm -rf "${TIMINGS_ROOT:?}/$short"
mkdir -p "$TIMINGS_ROOT/$short"
ls -1t "$TIMINGS_ROOT" | tail -n +$((TIMINGS_KEEP + 1)) | while read -r old; do rm -rf "${TIMINGS_ROOT:?}/$old"; done
export NW_GATE_TIMINGS_DIR="$TIMINGS_ROOT/$short"

echo "== gate for $short: $GATE_CMD" >>"$LOG"
started=$SECONDS
if nice -n 10 $GATE_CMD >>"$LOG" 2>&1; then
  [[ -f "$TEST_DB" ]] && echo "$test_db_key" >"$TEST_DB_KEY_FILE"
  echo "passed in $((SECONDS - started)) s"
  exit 0
fi
step="$(sed -n 's/^gate: FAILED at //p' "$LOG" | tail -1)"
cp "$LOG" "$REPO/cfraser/deploy-gate-failed-$short.log"
echo "failed at ${step:-an unnamed step} after $((SECONDS - started)) s (cfraser/deploy-gate-failed-$short.log)"
exit 1
