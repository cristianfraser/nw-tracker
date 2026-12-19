#!/bin/bash
# Phone push through ntfy (docs/push-alerts-plan.md P2), for the scripts that run outside the server
# (scripts/server-deploy.sh, scripts/server-down-check.sh). Sourced:
#
#   source "$REPO/scripts/notify.sh"
#   notify "<title>" [priority 1-5, default 4]
#
# or run directly: scripts/notify.sh "<title>" [priority].
#
# ntfy.sh is a public relay: a push carries a TITLE ONLY — no message body, no click URL, no amount,
# account or name. Published as JSON to the server's root (`{"topic", "title", "priority"}`), so a
# title with «» or accents needs no header encoding. Off unless NTFY_TOPIC is set (the environment,
# else the root .env); NTFY_SERVER defaults to https://ntfy.sh. `notify` never fails: every error is
# one stderr line and status 0, so a caller under `set -e` goes on. Overrides, for tests:
# NW_ENV_FILE (the .env read when the environment has no value; default <repo>/.env).

_NOTIFY_REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# A key of the environment, else of the .env file (last assignment wins, optional quotes removed).
notify_env_value() {
  local key="$1" value="${!1:-}"
  local file="${NW_ENV_FILE:-$_NOTIFY_REPO/.env}"
  if [[ -z "$value" && -f "$file" ]]; then
    value="$(sed -n "s/^$key=//p" "$file" 2>/dev/null | tail -1)"
    value="${value%$'\r'}"
    value="${value%\"}"; value="${value#\"}"; value="${value%\'}"; value="${value#\'}"
  fi
  printf '%s' "$value"
}

# A JSON string literal: control characters dropped, backslash and quote escaped.
_notify_json_string() {
  local s
  s="$(printf '%s' "$1" | LC_ALL=C tr -d '\000-\037\177')"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  printf '"%s"' "$s"
}

# Publishes one push; returns curl's status (0 = the relay accepted it), 0 when NTFY_TOPIC is unset,
# 2 for a topic or priority ntfy would refuse.
ntfy_publish() {
  local title="${1:-}" priority="${2:-4}"
  local topic server
  topic="$(notify_env_value NTFY_TOPIC)"
  [[ -n "$topic" ]] || return 0
  server="$(notify_env_value NTFY_SERVER)"
  server="${server:-https://ntfy.sh}"
  server="${server%/}"
  if [[ ! "$topic" =~ ^[A-Za-z0-9_-]{1,64}$ ]]; then
    echo "notify: NTFY_TOPIC is not a valid ntfy topic; no push" >&2
    return 2
  fi
  [[ "$priority" =~ ^[1-5]$ ]] || priority=4
  local body
  body="$(printf '{"topic":"%s","title":%s,"priority":%s}' "$topic" "$(_notify_json_string "$title")" "$priority")"
  curl -m 10 -fsS -o /dev/null -X POST -H 'content-type: application/json' --data-binary "$body" "$server/" 2>/dev/null
}

notify() {
  local rc=0
  ntfy_publish "$@" || rc=$?
  # The topic is the secret: the line names neither it nor the URL.
  if (( rc != 0 && rc != 2 )); then echo "notify: push not sent (curl exit $rc)" >&2; fi
  return 0
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  set -uo pipefail
  [[ $# -ge 1 ]] || { echo "usage: scripts/notify.sh <title> [priority 1-5]" >&2; exit 2; }
  notify "$@"
fi
