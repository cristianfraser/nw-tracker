#!/bin/bash
# The test gate: every check a commit must pass before the home server deploys it
# (scripts/server-deploy.sh runs this, through scripts/deploy-gate.sh, in a second worktree checked
# out at the commit under test). It runs in the checkout it lives in, so it can also be run by hand:
#
#   npm run gate
#
# Steps run one after another, cheapest first, and the first failure stops the run. The last line
# is `gate: passed in <n> s` or `gate: FAILED at <step>`; the exit status says the same.
# Every step is a workspace script: the server tests go through `test:vitest`, which names the test
# database (never bare vitest, see CLAUDE.md).
#
# With NW_GATE_TIMINGS_DIR set (scripts/deploy-gate.sh sets it), each Vitest step also writes its
# JSON report to <dir>/<suite>.json and prints a summary of where its wall time went
# (scripts/vitest-timing-summary.mjs: slowest files, time with one file running) into the output.
set -uo pipefail

cd "$(dirname "$0")/.."

TIMINGS="${NW_GATE_TIMINGS_DIR:-}"
if [ -n "$TIMINGS" ]; then
  case "$TIMINGS" in /*) ;; *) echo "gate: NW_GATE_TIMINGS_DIR must be an absolute path"; exit 1 ;; esac
  mkdir -p "$TIMINGS"
fi

# The client's ESLint rules read no type information, so a file's result depends only on its own
# text and the config: its cache is exact. It lives in the root node_modules (the path is from
# client/), which `npm ci` replaces whenever a package changes, so a plugin upgrade starts from an
# empty cache. The server and ingest rules are type-aware (no-floating-promises: an unchanged file
# can break when another file's types change), so they are never cached; they lint on two
# threads instead (each thread builds its own TypeScript program: on the home server's 4 cores and
# 8 GB, server lint took 101 s on one thread, 59 s on two, 77 s on three, 99 s on four).
CLIENT_LINT_CACHE="--cache --cache-strategy content --cache-location ../node_modules/.cache/eslint-client/"
LINT_THREADS="${NW_GATE_LINT_THREADS:-2}"

# name|suite|command — suite names a Vitest step's timing report (empty for every other step).
STEPS=(
  "typecheck and conventions||npm run -s typecheck"
  "client lint (errors only)||npm run -s lint -w nw-tracker-client -- --quiet $CLIENT_LINT_CACHE"
  "ingest lint||npm run -s lint -w nw-tracker-ingest -- --concurrency=$LINT_THREADS"
  "server lint||npm run -s lint -w nw-tracker-server -- --concurrency=$LINT_THREADS"
  "unused code (knip)||npm run -s knip"
  "sql row shapes||npm run -s check:sql-rows -w nw-tracker-server"
  "contracts tests|contracts|npm run -s test -w nw-tracker-contracts"
  "ingest tests|ingest|npm run -s test -w nw-tracker-ingest"
  "python parser tests||npm run -s test:python -w nw-tracker-ingest"
  "client tests|client|npm run -s test:vitest -w nw-tracker-client"
  "server tests|server|npm run -s test:vitest -w nw-tracker-server"
)

# The plan first, one line per step: the deploy agent reads it off the log, with each step's start,
# pass and failure, into the test job's checklist (server-deploy.sh `gate_steps`).
for step in "${STEPS[@]}"; do
  echo "gate: planned ${step%%|*}"
done

started=$SECONDS
for step in "${STEPS[@]}"; do
  name="${step%%|*}"
  rest="${step#*|}"
  suite="${rest%%|*}"
  command="${rest#*|}"
  report=""
  if [ -n "$TIMINGS" ] && [ -n "$suite" ]; then
    report="$TIMINGS/$suite.json"
    rm -f "$report"
    command="$command -- --reporter=default --reporter=json --outputFile.json=$report"
  fi
  step_started=$SECONDS
  echo "== gate: $name ($command)"
  $command
  status=$?
  # The summary is a report about the run, not a check: a failure to summarize is said, never
  # turned into a failed commit.
  if [ -n "$report" ]; then
    if [ -f "$report" ]; then
      node scripts/vitest-timing-summary.mjs "$report" || echo "gate: timing summary of $suite failed"
    else
      echo "gate: $suite wrote no timing report"
    fi
  fi
  if [ $status -ne 0 ]; then
    echo "gate: FAILED at $name"
    exit 1
  fi
  echo "== gate: $name passed in $((SECONDS - step_started)) s"
done
echo "gate: passed in $((SECONDS - started)) s"
