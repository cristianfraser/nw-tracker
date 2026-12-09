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
set -uo pipefail

cd "$(dirname "$0")/.."

# name|command
STEPS=(
  "typecheck and conventions|npm run -s typecheck"
  "client lint (errors only)|npm run -s lint -w nw-tracker-client -- --quiet"
  "ingest lint|npm run -s lint -w nw-tracker-ingest"
  "server lint|npm run -s lint -w nw-tracker-server"
  "unused code (knip)|npm run -s knip"
  "sql row shapes|npm run -s check:sql-rows -w nw-tracker-server"
  "contracts tests|npm run -s test -w nw-tracker-contracts"
  "ingest tests|npm run -s test -w nw-tracker-ingest"
  "python parser tests|npm run -s test:python -w nw-tracker-ingest"
  "client tests|npm run -s test:vitest -w nw-tracker-client"
  "server tests|npm run -s test:vitest -w nw-tracker-server"
)

started=$SECONDS
for step in "${STEPS[@]}"; do
  name="${step%%|*}"
  command="${step#*|}"
  step_started=$SECONDS
  echo "== gate: $name ($command)"
  if ! $command; then
    echo "gate: FAILED at $name"
    exit 1
  fi
  echo "== gate: $name passed in $((SECONDS - step_started)) s"
done
echo "gate: passed in $((SECONDS - started)) s"
