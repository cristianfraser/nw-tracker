#!/bin/bash
# The external heartbeat (docs/push-alerts-plan.md P1, P5, P6), run every minute by the LaunchAgent
# com.user.nw-tracker-heartbeat (scripts/install-heartbeat-agent.sh).
#
#   scripts/heartbeat.sh
#
# Two independent parts (one never stops the other):
#
# LOCAL — off unless HEARTBEAT_URL is set. The server answers /api/health (200 with `ok: true`) → one
# ping to HEARTBEAT_URL (a healthchecks.io check, period 1 min, grace 5 min). Anything else → NO ping:
# healthchecks' grace decides, so a deploy's restart (a minute or two) never reads as «down», while a
# server, Mac, power or network gone longer pushes «down» from healthchecks itself, and «up» when pings
# resume. The same run keeps the last minute it saw the server healthy; on the first healthy answer
# after a gap of more than HEARTBEAT_GAP_S (5 min) it reports the gap to the server
# (POST /api/ingest/server-outages, ingest access rules: INGEST_TOKEN from the env or .env), which
# writes one «Server was unreachable from … to …» log. A report the server did not accept stays in
# the state file and is sent again at the next run.
#
# DEMO — off unless DEMO_HEALTH_URL (the hosted demo's https://…/api/health) and DEMO_HEARTBEAT_URL
# (a second healthchecks check) are both set. The demo answers 200 with `ok: true` → one ping to
# DEMO_HEARTBEAT_URL; anything else → none. Independent of the local server and of HEARTBEAT_URL.
# /api/health is no visit and never wakes the demo's market (demoAnalytics.ts, demo-ops rules).
#
# No lock, no database, no node: this must keep working when everything else is broken. Prints one
# line only when a state changes; the URLs and the token are secrets and are never printed. The
# agent's log is cfraser/heartbeat.log. Always exits 0. Overrides, for tests: NW_ENV_FILE (the .env
# read; default <repo>/.env), NW_HEALTH_URL (default http://127.0.0.1:<PORT of the env or .env, else
# 3001>/api/health), NW_HEARTBEAT_STATE (default <repo>/cfraser/.heartbeat-state),
# NW_HEARTBEAT_GAP_STATE (last healthy minute and unreported gaps; default <repo>/cfraser/.heartbeat-gap),
# NW_DEMO_HEARTBEAT_STATE (default <repo>/cfraser/.demo-heartbeat-state), NW_HEARTBEAT_NOW (epoch
# seconds), HEARTBEAT_GAP_S.
set -uo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
# shellcheck source=notify.sh
source "$REPO/scripts/notify.sh"

now() { TZ=America/Santiago date '+%Y-%m-%d %H:%M:%S'; }
epoch_now() { printf '%s' "${NW_HEARTBEAT_NOW:-$(date +%s)}"; }

# One line when the state differs from the last run's in `file` (the state file is best effort).
note_state() {
  local file="$1" state="$2" line="$3" last=""
  [[ -f "$file" ]] && last="$(head -n 1 "$file" 2>/dev/null || true)"
  if [[ "$last" != "$state" ]]; then
    printf '%s\n' "$state" >"$file" 2>/dev/null || true
    printf '[%s] %s\n' "$(now)" "$line"
  fi
}

# A health URL answers 200 with `"ok": true`.
healthy() {
  local body
  body="$(curl -fsS -m "${2:-10}" "$1" 2>/dev/null || true)"
  printf '%s' "$body" | grep -Eq '"ok"[[:space:]]*:[[:space:]]*true'
}

# --- Gap reports (docs/push-alerts-plan.md P6) ------------------------------------------------
# The gap state file: line 1 = the epoch second of the last healthy answer; each further line
# «<from> <to>» = a gap the server has not accepted yet (at most 5 are kept, the newest).
GAP_STATE="${NW_HEARTBEAT_GAP_STATE:-$REPO/cfraser/.heartbeat-gap}"
GAP_S="${HEARTBEAT_GAP_S:-300}"
[[ "$GAP_S" =~ ^[0-9]+$ ]] || GAP_S=300

# POST one gap; 0 = settled (accepted, or refused as invalid: 400 will never be accepted).
report_gap() {
  local from="$1" to="$2" token code
  token="$(notify_env_value INGEST_TOKEN)"
  # The token goes through a curl config on stdin, never an argument (ps shows arguments).
  code="$( {
      printf 'url = "%s"\n' "$API_BASE/api/ingest/server-outages"
      [[ -n "$token" ]] && printf 'header = "Authorization: Bearer %s"\n' "$token"
    } | curl -sS -m 10 -o /dev/null -w '%{http_code}' -X POST -H 'content-type: application/json' \
        --data "{\"from_at\":$from,\"to_at\":$to}" --config - 2>/dev/null || true)"
  [[ "$code" =~ ^2 || "$code" == "400" ]]
}

track_gap() {
  local now_s last_ok="" pending=() line from to kept=()
  now_s="$(epoch_now)"
  if [[ -f "$GAP_STATE" ]]; then
    last_ok="$(head -n 1 "$GAP_STATE" 2>/dev/null || true)"
    while IFS= read -r line; do [[ "$line" =~ ^[0-9]+\ [0-9]+$ ]] && pending+=("$line"); done < <(tail -n +2 "$GAP_STATE" 2>/dev/null)
  fi
  if [[ "$last_ok" =~ ^[0-9]+$ ]] && (( now_s - last_ok > GAP_S )); then
    pending+=("$last_ok $now_s")
    printf '[%s] The server answers again after a gap from %s to %s.\n' "$(now)" \
      "$(TZ=America/Santiago date -r "$last_ok" '+%Y-%m-%d %H:%M')" "$(TZ=America/Santiago date -r "$now_s" '+%Y-%m-%d %H:%M')"
  fi
  # Oldest first; stop at the first refusal so the order holds, and keep the rest.
  local failed=0
  for line in ${pending[@]+"${pending[@]}"}; do
    from="${line% *}"; to="${line#* }"
    if (( failed )) || ! report_gap "$from" "$to"; then failed=1; kept+=("$line"); fi
  done
  (( failed )) && printf '[%s] The outage report was not accepted; it is sent again at the next run.\n' "$(now)"
  local tmp="$GAP_STATE.tmp"
  { printf '%s\n' "$now_s"; for line in ${kept[@]+"${kept[@]}"}; do printf '%s\n' "$line"; done | tail -n 5; } >"$tmp" 2>/dev/null && mv -f "$tmp" "$GAP_STATE" 2>/dev/null || true
}

# --- LOCAL ------------------------------------------------------------------------------------
local_part() {
  local ping_url port_value health_url
  ping_url="$(notify_env_value HEARTBEAT_URL)"
  [[ -n "$ping_url" ]] || return 0
  # The server takes PORT from the root .env too; the agent's environment has none.
  port_value="$(notify_env_value PORT)"
  health_url="${NW_HEALTH_URL:-http://127.0.0.1:${port_value:-3001}/api/health}"
  API_BASE="${health_url%/api/health}"
  local state="${NW_HEARTBEAT_STATE:-$REPO/cfraser/.heartbeat-state}"

  if ! healthy "$health_url"; then
    note_state "$state" unhealthy "The server does not answer /api/health: no ping (healthchecks' grace decides)."
    return 0
  fi
  track_gap
  # The URL is the check's secret: neither line names it.
  if curl -fsS -m 10 -o /dev/null "$ping_url" 2>/dev/null; then
    note_state "$state" ok "The server answers /api/health; pinging the heartbeat."
  else
    note_state "$state" ping-failed "The server answers /api/health, but the heartbeat ping failed (curl exit $?)."
  fi
}

# --- DEMO -------------------------------------------------------------------------------------
demo_part() {
  local health_url ping_url
  health_url="$(notify_env_value DEMO_HEALTH_URL)"
  ping_url="$(notify_env_value DEMO_HEARTBEAT_URL)"
  [[ -n "$health_url" && -n "$ping_url" ]] || return 0
  local state="${NW_DEMO_HEARTBEAT_STATE:-$REPO/cfraser/.demo-heartbeat-state}"
  # A hosted instance may need a while to answer after idling.
  if ! healthy "$health_url" 25; then
    note_state "$state" unhealthy "The demo does not answer /api/health: no demo ping (healthchecks' grace decides)."
    return 0
  fi
  if curl -fsS -m 10 -o /dev/null "$ping_url" 2>/dev/null; then
    note_state "$state" ok "The demo answers /api/health; pinging the demo heartbeat."
  else
    note_state "$state" ping-failed "The demo answers /api/health, but the demo heartbeat ping failed (curl exit $?)."
  fi
}

local_part
demo_part
exit 0
