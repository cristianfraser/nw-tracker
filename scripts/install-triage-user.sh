#!/bin/bash
# The triage user of docs/condition-triage-plan.md §1.7: a standard macOS account that runs only the
# Claude CLI, so the model can never reach the owner's checkout, live database, .env or cfraser/.
# Run ONCE BY HAND on the home server, as the owner (the user that runs the server and the
# triage worker), with an admin password for sudo:
#
#   scripts/install-triage-user.sh <main checkout>
#
# It creates (each step skipped when already done):
#   - the user `nwtriage` (standard, hidden, no admin, a random password nobody keeps);
#   - the group `nwhandoff` holding the owner and nwtriage (it grants nothing but the handoff folder), and /Users/nwtriage/handoff (nwtriage:nwhandoff,
#     2770) where the worker writes each call's folder; the triage home is 0711 so the owner can
#     reach that folder and nothing else;
#   - a clone of the public repo in /Users/nwtriage/nw-tracker (HTTPS, no credential) with its
#     own node_modules, and the Claude CLI under /Users/nwtriage/.local;
#   - the wrapper /Users/nwtriage/bin/triage-claude (root-owned): it refuses to start the CLI when
#     the owner's .env or server/data opens, moves the clone to the commit the worker names, and
#     runs server/scripts/conditionTriage/claudeCall.ts over the call folder;
#   - /etc/sudoers.d/nw-tracker-triage: the owner may run exactly that wrapper as nwtriage, keeping
#     only CLAUDE_CODE_OAUTH_TOKEN and CONDITION_TRIAGE_MODEL.
#
# Needs a Node outside the owner's home (MacPorts `nodejs22`: /opt/local/bin/node, or
# /usr/local/bin/node): the owner's nvm Node is in a folder nwtriage cannot read.
set -euo pipefail

TRIAGE_USER="nwtriage"
GROUP="nwhandoff"
OWNER="$(id -un)"
MAIN_CHECKOUT="${1:-}"
HOME_DIR="/Users/$TRIAGE_USER"
WRAPPER="$HOME_DIR/bin/triage-claude"

[ "$(id -u)" -ne 0 ] || { echo "Run as the owner, not as root (sudo is asked for each step)." >&2; exit 1; }
[ "$OWNER" != "$TRIAGE_USER" ] || { echo "Run as the owner, not as $TRIAGE_USER." >&2; exit 1; }
[ -t 0 ] || { echo "Run by hand in a terminal." >&2; exit 1; }
[ -n "$MAIN_CHECKOUT" ] && [ -d "$MAIN_CHECKOUT/.git" ] || { echo "usage: $0 <main checkout (absolute)>" >&2; exit 1; }
case "$MAIN_CHECKOUT" in /*) ;; *) echo "The main checkout must be an absolute path." >&2; exit 1 ;; esac
[ -f "$MAIN_CHECKOUT/.env" ] || { echo "$MAIN_CHECKOUT/.env not found: is that the owner's main checkout?" >&2; exit 1; }

NODE=""
for candidate in /opt/local/bin/node /usr/local/bin/node; do
  if [ -x "$candidate" ]; then NODE="$candidate"; break; fi
done
[ -n "$NODE" ] || { echo "No Node outside the owner's home (install MacPorts nodejs22)." >&2; exit 1; }
NODE_DIR="$(dirname "$NODE")"

ORIGIN="$(git -C "$MAIN_CHECKOUT" remote get-url origin)"
case "$ORIGIN" in
  git@github.com:*) REPO_URL="https://github.com/${ORIGIN#git@github.com:}" ;;
  https://github.com/*) REPO_URL="$ORIGIN" ;;
  *) echo "origin $ORIGIN is not a GitHub remote" >&2; exit 1 ;;
esac

# From /: the triage user cannot enter the folder this script was started in (the owner's home is closed to it).
as_triage() { (cd / && sudo -u "$TRIAGE_USER" -H env PATH="$HOME_DIR/.local/bin:$NODE_DIR:/usr/bin:/bin" "$@"); }

echo "== user $TRIAGE_USER"
if ! id "$TRIAGE_USER" >/dev/null 2>&1; then
  sudo sysadminctl -addUser "$TRIAGE_USER" -fullName "nw-tracker triage" -password "$(openssl rand -base64 30)" -home "$HOME_DIR"
  sudo createhomedir -c -u "$TRIAGE_USER" >/dev/null
  sudo dscl . -create "/Users/$TRIAGE_USER" IsHidden 1
fi
if dseditgroup -o checkmember -m "$TRIAGE_USER" admin >/dev/null 2>&1; then
  echo "$TRIAGE_USER is an admin: refusing." >&2
  exit 1
fi

echo "== group $GROUP and the handoff folder"
dseditgroup -o read "$GROUP" >/dev/null 2>&1 || sudo dseditgroup -o create "$GROUP"
sudo dseditgroup -o edit -a "$OWNER" -t user "$GROUP"
# The triage user writes the CLI's answer into the call folders the owner makes there.
sudo dseditgroup -o edit -a "$TRIAGE_USER" -t user "$GROUP"
sudo chmod 0711 "$HOME_DIR"
sudo mkdir -p "$HOME_DIR/handoff"
sudo chown "$TRIAGE_USER:$GROUP" "$HOME_DIR/handoff"
sudo chmod 2770 "$HOME_DIR/handoff"

echo "== clone and CLI"
if [ ! -d "$HOME_DIR/nw-tracker/.git" ]; then
  as_triage git clone --quiet "$REPO_URL" "$HOME_DIR/nw-tracker"
fi
as_triage bash -c "cd '$HOME_DIR/nw-tracker' && npm ci --no-audit --no-fund >/dev/null"
# The gate a prepared code fix runs includes the Python parser tests: the clone needs its own environment.
UV_BIN="$(command -v uv || true)"
[ -n "$UV_BIN" ] || { echo "uv is not installed (https://docs.astral.sh/uv/)" >&2; exit 1; }
as_triage bash -c "cd '$HOME_DIR/nw-tracker/ingest/python' && '$UV_BIN' sync --frozen --quiet"
as_triage npm install --prefix "$HOME_DIR/.local" --global --no-audit --no-fund @anthropic-ai/claude-code >/dev/null

echo "== wrapper $WRAPPER"
sudo mkdir -p "$HOME_DIR/bin"
sudo chown root:wheel "$HOME_DIR/bin"
sudo chmod 0755 "$HOME_DIR/bin"
tmp="$(mktemp)"
cat >"$tmp" <<WRAPPER
#!/bin/bash
# Runs as $TRIAGE_USER (sudo). Written by scripts/install-triage-user.sh; do not edit by hand.
#   triage-claude <call folder under $HOME_DIR/handoff> <commit>
set -euo pipefail
dir="\${1:-}"
commit="\${2:-}"
case "\$dir" in $HOME_DIR/handoff/*) ;; *) echo "triage-claude: not a handoff folder" >&2; exit 2 ;; esac
case "\$dir" in *..*) echo "triage-claude: not a handoff folder" >&2; exit 2 ;; esac
[[ "\$commit" =~ ^[0-9a-f]{40}\$ ]] || { echo "triage-claude: not a commit" >&2; exit 2; }
# The owner's files must be closed to this user (§1.7): refuse when either opens.
if head -c 1 "$MAIN_CHECKOUT/.env" >/dev/null 2>&1 || ls "$MAIN_CHECKOUT/server/data" >/dev/null 2>&1; then
  echo "triage-claude: the owner's checkout is readable by $TRIAGE_USER; refusing" >&2
  exit 3
fi
export PATH="$HOME_DIR/.local/bin:$NODE_DIR:/usr/bin:/bin"
export HOME="$HOME_DIR"
export CONDITION_TRIAGE_CLAUDE_BIN="$HOME_DIR/.local/bin/claude"
cd "$HOME_DIR/nw-tracker"
if [ "\$(git rev-parse HEAD)" != "\$commit" ]; then
  before="\$(git rev-parse HEAD:package-lock.json)"
  before_uv="\$(git rev-parse HEAD:ingest/python/uv.lock)"
  git fetch --quiet origin
  git checkout --quiet --detach "\$commit"
  [ "\$(git rev-parse HEAD:package-lock.json)" = "\$before" ] || npm ci --no-audit --no-fund >/dev/null
  [ "\$(git rev-parse HEAD:ingest/python/uv.lock)" = "\$before_uv" ] || (cd ingest/python && $UV_BIN sync --frozen --quiet)
fi
exec "$HOME_DIR/nw-tracker/node_modules/.bin/tsx" server/scripts/conditionTriage/claudeCall.ts "\$dir"
WRAPPER
sudo install -o root -g wheel -m 0755 "$tmp" "$WRAPPER"
rm -f "$tmp"

echo "== sudoers"
tmp="$(mktemp)"
cat >"$tmp" <<SUDOERS
# nw-tracker condition triage (docs/condition-triage-plan.md §1.7): the owner runs only the wrapper as $TRIAGE_USER.
Defaults!$WRAPPER env_keep += "CLAUDE_CODE_OAUTH_TOKEN CONDITION_TRIAGE_MODEL"
$OWNER ALL=($TRIAGE_USER) NOPASSWD: $WRAPPER
SUDOERS
sudo visudo -cf "$tmp" >/dev/null
sudo install -o root -g wheel -m 0440 "$tmp" /etc/sudoers.d/nw-tracker-triage
rm -f "$tmp"

echo "== check: the triage user cannot read the owner's files"
if (cd / && sudo -u "$TRIAGE_USER" head -c 1 "$MAIN_CHECKOUT/.env") >/dev/null 2>&1; then
  echo "$TRIAGE_USER can read $MAIN_CHECKOUT/.env: close the owner's home (chmod 700 $HOME) and re-run." >&2
  exit 1
fi
echo "Done. Set CONDITION_TRIAGE_SUDO_USER=$TRIAGE_USER and CONDITION_TRIAGE_HANDOFF_DIR=$HOME_DIR/handoff in the triage agent's plist."
