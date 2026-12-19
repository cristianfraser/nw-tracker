#!/bin/bash
# Install (or reinstall) com.user.nw-tracker-heartbeat on the primary server: every minute it runs
# scripts/heartbeat.sh, which pings HEARTBEAT_URL (root .env) while the server answers /api/health
# (docs/push-alerts-plan.md P1). Only on the machine that runs the primary instance.
#
#   scripts/install-heartbeat-agent.sh
set -euo pipefail

LABEL="com.user.nw-tracker-heartbeat"
REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SRC="$REPO_ROOT/server/$LABEL.plist"
DEST="$HOME/Library/LaunchAgents/$LABEL.plist"
DOMAIN="gui/$(id -u)"

launchctl print "$DOMAIN/com.user.nw-tracker-server" >/dev/null 2>&1 \
  || { echo "The server agent is not loaded here; install it first (server/scripts/install-server-agent.sh)." >&2; exit 1; }
[[ -d "$REPO_ROOT/cfraser" ]] || { echo "No cfraser/ in $REPO_ROOT: install from the main checkout." >&2; exit 1; }
grep -q '^HEARTBEAT_URL=.' "$REPO_ROOT/.env" 2>/dev/null \
  || echo "Note: HEARTBEAT_URL is not set in $REPO_ROOT/.env; the agent does nothing until it is." >&2

# shellcheck source=agent-plist.sh
source "$REPO_ROOT/scripts/agent-plist.sh"
write_agent_plist "$SRC" "$DEST"

if launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1; then
  launchctl bootout "$DOMAIN/$LABEL"
  for _ in $(seq 1 50); do launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1 || break; sleep 0.2; done
fi
launchctl bootstrap "$DOMAIN" "$DEST"
echo "Installed $LABEL (every minute); log: $REPO_ROOT/cfraser/heartbeat.log"
