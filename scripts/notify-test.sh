#!/bin/bash
# Proves both external alert paths once (docs/push-alerts-plan.md P4): one test push to the ntfy
# topic and one ping to the heartbeat check, each reported. Run by hand on the home server after
# setting NTFY_TOPIC and HEARTBEAT_URL in the root .env.
#
#   scripts/notify-test.sh
#
# Exits 1 when either is not set or not accepted. Overrides: NW_ENV_FILE, as scripts/notify.sh.
set -uo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
# shellcheck source=notify.sh
source "$REPO/scripts/notify.sh"

failed=0
if [[ -z "$(notify_env_value NTFY_TOPIC)" ]]; then
  echo "NTFY_TOPIC is not set: no push."
  failed=1
elif ntfy_publish "nw-tracker test push" 3; then
  echo "Push sent: the phone should show «nw-tracker test push»."
else
  echo "The push was not accepted (curl exit $?)."
  failed=1
fi

ping_url="$(notify_env_value HEARTBEAT_URL)"
if [[ -z "$ping_url" ]]; then
  echo "HEARTBEAT_URL is not set: no ping."
  failed=1
elif curl -fsS -m 10 -o /dev/null "$ping_url" 2>/dev/null; then
  echo "Heartbeat pinged: the check shows a ping just now."
else
  echo "The heartbeat ping failed (curl exit $?)."
  failed=1
fi
exit "$failed"
