#!/bin/bash
# The `server-down` condition (docs/everything-attention-plan.md §2.6), checked by the deploy agent
# (scripts/server-deploy.sh) at the start of each run, outside a deploy: a server that crashes at
# boot (a failed migration, a boot assertion) is restarted by launchd in a loop and never writes a
# message itself, so this script, which runs outside the server, writes it with sqlite3 the way the
# deploy agent writes its own messages.
#
#   scripts/server-down-check.sh             # check, and raise or resolve
#   scripts/server-down-check.sh --dry-run   # say what it would do, change nothing
#
# /api/health not answering: the first failure's time goes to the state file; once it is
# NW_SERVER_DOWN_AFTER_S old (10 minutes) and no `server-down` notification is open, one is raised.
# A healthy answer removes the state file and resolves the open notification (resolved_by 'check').
# Prints one line when it changes something (or would, with --dry-run); nothing otherwise. Exits 0
# whatever the server's state: the deploy run goes on (a down server still takes the next deploy,
# which may be its fix). Overrides, for tests: NW_SERVER_DOWN_DB, NW_SERVER_DOWN_STATE,
# NW_SERVER_DOWN_API, NW_SERVER_DOWN_NOW (epoch seconds), NW_SERVER_DOWN_AFTER_S, and NW_ENV_FILE
# for the push (scripts/notify.sh): raising and resolving each push a title (docs/push-alerts-plan.md
# P2), the one resolve that pushes.
set -uo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
# shellcheck source=notify.sh
source "$REPO/scripts/notify.sh"
DB="${NW_SERVER_DOWN_DB:-$REPO/server/data/nw-tracker.db}"
STATE="${NW_SERVER_DOWN_STATE:-$REPO/cfraser/.server-down-since}"
API="${NW_SERVER_DOWN_API:-http://127.0.0.1:${PORT:-3001}}"
AFTER_S="${NW_SERVER_DOWN_AFTER_S:-600}"
NOW="${NW_SERVER_DOWN_NOW:-$(date +%s)}"
KEY="server-down"
TITLE="Server not answering"

DRY=0
case "${1:-}" in
  --dry-run) DRY=1 ;;
  "") ;;
  *) echo "Unknown option: $1" >&2; exit 2 ;;
esac

# A crash-looping server may hold the write lock for a moment: wait for it rather than fail.
sql() { sqlite3 -cmd ".timeout 5000" "$DB" "$1" 2>/dev/null; }

healthy() { curl -fsS -m 10 "$API/api/health" >/dev/null 2>&1; }

chile_time() { TZ=America/Santiago date -r "$1" '+%Y-%m-%d %H:%M'; }

# sqlite3 creates a database it is pointed at: a missing file is read as unreadable, never made.
open_count=""
[[ -f "$DB" ]] && open_count="$(sql "SELECT COUNT(*) FROM app_messages WHERE kind = 'notification' AND condition_key = '$KEY' AND resolved_at IS NULL;")"
if [[ ! "$open_count" =~ ^[0-9]+$ ]]; then
  # A database that cannot be read cannot hold the message either (plan §8.5): the deploy log keeps it.
  db_ok=0
  open_count=0
else
  db_ok=1
fi

if healthy; then
  if (( DRY )); then
    (( open_count > 0 )) && echo "Would resolve $KEY: the server answers /api/health."
    exit 0
  fi
  rm -f "$STATE"
  if (( open_count > 0 )); then
    # resolved_by came with migration 446; an older database has no such column.
    has_by="$(sql "SELECT COUNT(*) FROM pragma_table_info('app_messages') WHERE name = 'resolved_by';")"
    set_by=""
    [[ "$has_by" == "1" ]] && set_by=", resolved_by = 'check'"
    if sql "UPDATE app_messages SET resolved_at = datetime('now')$set_by WHERE kind = 'notification' AND condition_key = '$KEY' AND resolved_at IS NULL;" >/dev/null; then
      echo "Resolved $KEY: the server answers /api/health again."
      notify "Server answering again" 3
    else
      echo "Could not resolve $KEY in $DB."
    fi
  fi
  exit 0
fi

since=""
[[ -f "$STATE" ]] && since="$(head -n 1 "$STATE" 2>/dev/null || true)"
if [[ ! "$since" =~ ^[0-9]+$ ]]; then
  since="$NOW"
  if (( DRY )); then
    echo "Would note the server not answering /api/health from $(chile_time "$NOW")."
  else
    echo "$NOW" >"$STATE"
    echo "The server does not answer /api/health ($(chile_time "$NOW")); $KEY is raised after $((AFTER_S / 60)) minutes."
  fi
fi
down_s=$((NOW - since))
if (( down_s >= AFTER_S && open_count == 0 )); then
  if (( ! db_ok )); then
    echo "The server has not answered /api/health for $((down_s / 60)) minutes, and $DB cannot be read: no $KEY message."
    exit 0
  fi
  body="The server at $API has not answered /api/health since $(chile_time "$since") ($((down_s / 60)) minutes), outside a deploy. launchd restarts it when it exits, so a crash at boot (a failed migration, a boot assertion) loops: look at cfraser/server.log. This closes at the deploy agent's first healthy answer."
  # A failed deploy holds it stopped: its own push may not have gone out.
  if [[ -f "$REPO/cfraser/.deploy-undo" ]]; then
    body="The server is stopped since $(chile_time "$since"): a failed deploy left it so, because the old code does not know the database it migrated. On the server: cd $REPO && scripts/server-deploy.sh --undo (says what going back loses), or push a fix. This closes at the deploy agent's first healthy answer."
  fi
  if (( DRY )); then
    echo "Would raise $KEY: $body"
    exit 0
  fi
  q="'"
  esc_body="${body//$q/$q$q}"
  if sql "INSERT INTO app_messages (kind, title, body, condition_key) VALUES ('notification', '$TITLE', '$esc_body', '$KEY');" >/dev/null; then
    echo "Raised $KEY: the server has not answered /api/health for $((down_s / 60)) minutes."
    notify "$TITLE" 5
  else
    echo "Could not raise $KEY in $DB."
  fi
fi
exit 0
