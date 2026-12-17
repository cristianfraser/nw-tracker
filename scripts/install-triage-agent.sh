#!/bin/bash
# Install (or reinstall) com.user.nw-tracker-triage, the condition triage worker
# (docs/condition-triage-plan.md §1.3), from the triage worktree this script lives in.
#
#   scripts/install-triage-agent.sh
#
# Refuses in a checkout holding personal files (the main checkout): the worker must run from a
# worktree without cfraser/, .env or PARSERS.md. Set the machine's settings in the installed plist
# once (they are kept by every reinstall):
#   plutil -replace EnvironmentVariables.NW_CONDITION_TRIAGE_DIR -string <main checkout>/server/data/condition-triage <plist>
#   plutil -replace EnvironmentVariables.CONDITION_TRIAGE_MAIN_CHECKOUT -string <main checkout> <plist>
#   plutil -replace EnvironmentVariables.CONDITION_TRIAGE_SUDO_USER -string nwtriage <plist>
#   plutil -replace EnvironmentVariables.CONDITION_TRIAGE_HANDOFF_DIR -string /Users/nwtriage/handoff <plist>
#   plutil -replace EnvironmentVariables.INGEST_TOKEN -string <the server's INGEST_TOKEN> <plist>
set -euo pipefail

LABEL="com.user.nw-tracker-triage"
REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SRC="$REPO_ROOT/server/$LABEL.plist"
DEST="$HOME/Library/LaunchAgents/$LABEL.plist"
DOMAIN="gui/$(id -u)"

for personal in cfraser .env PARSERS.md; do
  if [ -e "$REPO_ROOT/$personal" ]; then
    echo "Refusing: $REPO_ROOT holds $personal. Install from the triage worktree." >&2
    exit 1
  fi
done

# shellcheck source=agent-plist.sh
source "$REPO_ROOT/scripts/agent-plist.sh"
write_agent_plist "$SRC" "$DEST" NW_CONDITION_TRIAGE_DIR CONDITION_TRIAGE_MAIN_CHECKOUT CONDITION_TRIAGE_SUDO_USER \
  CONDITION_TRIAGE_WRAPPER CONDITION_TRIAGE_HANDOFF_DIR CONDITION_TRIAGE_MODEL CONDITION_TRIAGE_SEND INGEST_TOKEN

if launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1; then
  launchctl bootout "$DOMAIN/$LABEL"
  for _ in $(seq 1 50); do launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1 || break; sleep 0.2; done
fi
launchctl bootstrap "$DOMAIN" "$DEST"
echo "Installed $LABEL (every minute); log: $REPO_ROOT/server/data/condition-triage-worker.log"
