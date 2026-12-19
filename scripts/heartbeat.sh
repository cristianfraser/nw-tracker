#!/bin/bash
# The external heartbeat (docs/push-alerts-plan.md P1), run every minute by the LaunchAgent
# com.user.nw-tracker-heartbeat (scripts/install-heartbeat-agent.sh).
#
#   scripts/heartbeat.sh
#
# The server answers /api/health (200 with `ok: true`) → one ping to HEARTBEAT_URL (a
# healthchecks.io check, period 1 min, grace 5 min). Anything else → NO ping: healthchecks' grace
# decides, so a deploy's restart (a minute or two) never reads as «down», while a server, Mac,
# power or network gone longer pushes «down» from healthchecks itself, and «up» when pings resume.
# No lock, no database, no node: this must keep working when everything else is broken.
#
# Off (does nothing at all) unless HEARTBEAT_URL is set, in the environment or the root .env.
# Prints one line only when the state changes (healthy and pinged / unhealthy / ping failed); the
# agent's log is cfraser/heartbeat.log. Always exits 0. Overrides, for tests: NW_ENV_FILE (the .env
# read; default <repo>/.env), NW_HEALTH_URL (default http://127.0.0.1:<PORT of the env or .env, else 3001>/api/health),
# NW_HEARTBEAT_STATE (default <repo>/cfraser/.heartbeat-state).
set -uo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
# shellcheck source=notify.sh
source "$REPO/scripts/notify.sh"

PING_URL="$(notify_env_value HEARTBEAT_URL)"
[[ -n "$PING_URL" ]] || exit 0

# The server takes PORT from the root .env too; the agent's environment has none.
PORT_VALUE="$(notify_env_value PORT)"
HEALTH_URL="${NW_HEALTH_URL:-http://127.0.0.1:${PORT_VALUE:-3001}/api/health}"
STATE="${NW_HEARTBEAT_STATE:-$REPO/cfraser/.heartbeat-state}"

now() { TZ=America/Santiago date '+%Y-%m-%d %H:%M:%S'; }

# One line when the state differs from the last run's (the state file is best effort).
note_state() {
  local state="$1" line="$2" last=""
  [[ -f "$STATE" ]] && last="$(head -n 1 "$STATE" 2>/dev/null || true)"
  if [[ "$last" != "$state" ]]; then
    printf '%s\n' "$state" >"$STATE" 2>/dev/null || true
    printf '[%s] %s\n' "$(now)" "$line"
  fi
}

health="$(curl -fsS -m 10 "$HEALTH_URL" 2>/dev/null || true)"
if ! printf '%s' "$health" | grep -Eq '"ok"[[:space:]]*:[[:space:]]*true'; then
  note_state unhealthy "The server does not answer /api/health: no ping (healthchecks' grace decides)."
  exit 0
fi

# The URL is the check's secret: neither line names it.
if curl -fsS -m 10 -o /dev/null "$PING_URL" 2>/dev/null; then
  note_state ok "The server answers /api/health; pinging the heartbeat."
else
  note_state ping-failed "The server answers /api/health, but the heartbeat ping failed (curl exit $?)."
fi
exit 0
