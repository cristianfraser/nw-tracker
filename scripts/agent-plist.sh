#!/bin/bash
# Sourced by the agent installers (server/scripts/install-server-agent.sh, ingest/switch-schedule.sh).
#
#   write_agent_plist <tracked template> <installed plist> [<machine setting> ...]
#
# The tracked plists are templates: __REPO_ROOT__ becomes this checkout and __PATH__ the PATH
# launchd needs here (this shell's nvm Node, then MacPorts and Homebrew for poppler / qpdf / xz /
# uv). The named EnvironmentVariables are this machine's settings, kept only in the installed copy
# (INGEST_SCHEDULER_ENABLED, NW_TRACKER_PARALLEL_BANK_SESSIONS, …): a value the installed copy has
# is carried into the new one, so a reinstall never drops it.

write_agent_plist() {
  local src="$1" dest="$2"
  shift 2
  local repo_root node
  repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
  node="$(command -v node)" || { echo "node is not on PATH (nvm use first)" >&2; return 1; }
  local path_value
  path_value="$(dirname "$node"):/opt/local/bin:/opt/local/sbin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

  local kept=() key value
  for key in "$@"; do
    if value="$(plutil -extract "EnvironmentVariables.$key" raw "$dest" 2>/dev/null)"; then
      kept+=("$key" "$value")
    fi
  done

  local tmp
  tmp="$(mktemp "${TMPDIR:-/tmp}/agent-plist.XXXXXX")"
  sed -e "s#__REPO_ROOT__#$repo_root#g" -e "s#__PATH__#$path_value#g" "$src" >"$tmp"
  if grep -q "__[A-Z_]*__" "$tmp"; then
    echo "$src: a placeholder this installer does not fill" >&2
    rm -f "$tmp"
    return 1
  fi
  plutil -lint "$tmp" >/dev/null
  local i
  for ((i = 0; i < ${#kept[@]}; i += 2)); do
    plutil -replace "EnvironmentVariables.${kept[i]}" -string "${kept[i + 1]}" "$tmp"
  done
  mv "$tmp" "$dest"
}
