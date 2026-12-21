#!/bin/bash
# Release a commit of `main` to the hosted demo: fast-forward the `demo` branch on GitHub, which
# Render deploys (render.yaml `branch: demo`). Pushes to `main` deploy only the home server
# (scripts/server-deploy.sh); nothing reaches the demo until it is released here.
#
#   npm run release:demo                       # release origin/main's tip
#   npm run release:demo -- <sha>              # release an earlier commit of main
#   npm run release:demo -- --yes              # no confirmation prompt
#   npm run release:demo -- --rollback <sha>   # move demo BACK to an earlier commit of main
#   npm run release:demo -- --without-home-server   # skip the home-server check (the machine is down for good)
#
# Refuses a commit that is not on origin/main (demo never carries commits main lacks), a release
# that is not a fast-forward of demo (unless --rollback), a dirty working tree, and a commit the
# home server does not run: the home server deploys a commit only after its tests passed
# (scripts/server-deploy.sh), so the demo only gets what was tested and came up healthy at home.
# RELEASE_DEMO_HOME_URL (the environment, or the root .env) is the home server's address as this
# machine reaches it; there is no default, since a dev server on this machine would answer for it.
set -euo pipefail

cd "$(dirname "$0")/.."

# The remote `demo` is pushed to: origin on a laptop; on the home server, whose origin is a
# read-only deploy key, a remote with a write credential (scripts/server-deploy.sh).
PUSH_REMOTE="${RELEASE_DEMO_PUSH_REMOTE:-origin}"

YES=0
ROLLBACK=0
HOME_CHECK=1
TARGET=""
while (($#)); do
  case "$1" in
    --yes) YES=1 ;;
    --rollback) ROLLBACK=1 ;;
    --without-home-server) HOME_CHECK=0 ;;
    -*) echo "Unknown option: $1" >&2; exit 2 ;;
    *) [[ -z "$TARGET" ]] || { echo "Only one commit may be given." >&2; exit 2; }; TARGET="$1" ;;
  esac
  shift
done
if ((ROLLBACK)) && [[ -z "$TARGET" ]]; then
  echo "--rollback needs the commit to move demo back to." >&2
  exit 2
fi

if [[ -n "$(git status --porcelain --untracked-files=no)" ]]; then
  echo "The working tree has uncommitted changes to tracked files; commit or stash them first." >&2
  exit 1
fi

git fetch --quiet origin main demo
sha="$(git rev-parse --verify "${TARGET:-origin/main}^{commit}")"
demo="$(git rev-parse --verify origin/demo^{commit})"
short="$(git rev-parse --short=8 "$sha")"

if ! git merge-base --is-ancestor "$sha" origin/main; then
  echo "$short is not on origin/main; push it to main first." >&2
  exit 1
fi
if [[ "$sha" == "$demo" ]]; then
  echo "demo is already at $short; nothing to release."
  exit 0
fi

# Only a commit the home server runs (that one, or one before it) is released.
if ((HOME_CHECK)); then
  home_url="${RELEASE_DEMO_HOME_URL:-}"
  if [[ -z "$home_url" && -f .env ]]; then home_url="$(sed -n 's/^RELEASE_DEMO_HOME_URL=//p' .env | tail -1)"; fi
  if [[ -z "$home_url" ]]; then
    echo "RELEASE_DEMO_HOME_URL is not set (the environment or the root .env): the home server's address, e.g. https://<its name>." >&2
    echo "The demo only gets commits the home server runs; --without-home-server skips the check." >&2
    exit 1
  fi
  home_url="${home_url%/}"
  if ! health="$(curl -fsS -m 20 "$home_url/api/health")"; then
    echo "The home server did not answer $home_url/api/health, so what it runs is unknown; not releasing $short." >&2
    exit 1
  fi
  home_reported="$(/usr/bin/python3 -c 'import json,sys; print(json.load(sys.stdin)["version"]["sha"])' <<<"$health")"
  if ! home_sha="$(git rev-parse --verify --quiet "$home_reported^{commit}")"; then
    echo "The home server runs $home_reported, a commit this checkout does not have; not releasing $short." >&2
    exit 1
  fi
  if ! git merge-base --is-ancestor "$sha" "$home_sha"; then
    echo "The home server runs $(git rev-parse --short=8 "$home_sha"); $short is not that commit or one before it." >&2
    echo "It deploys a commit of main once its tests pass (a few minutes); a commit whose tests failed is never deployed (the app's Activity page, cfraser/deploy.log)." >&2
    exit 1
  fi
  echo "Home server: runs $(git rev-parse --short=8 "$home_sha"), which has $short."
else
  echo "Home-server check skipped (--without-home-server): $short may not have been tested."
fi

if ((ROLLBACK)); then
  if ! git merge-base --is-ancestor "$sha" "$demo"; then
    echo "--rollback moves demo back; $short is not behind demo ($(git rev-parse --short=8 "$demo"))." >&2
    exit 1
  fi
  echo "Rolling demo back from $(git rev-parse --short=8 "$demo") to $short, dropping:"
  git log --oneline "$sha..$demo"
else
  if ! git merge-base --is-ancestor "$demo" "$sha"; then
    echo "$short is not a fast-forward of demo ($(git rev-parse --short=8 "$demo")); use --rollback to move it back." >&2
    exit 1
  fi
  echo "Releasing to the demo ($(git rev-parse --short=8 "$demo") → $short):"
  git log --oneline "$demo..$sha"
fi

# The Render build reads the demo's market from the asset the home server publishes every night
# (docs/history/demo-market-publish-plan.md) and refuses one complete through more than three days before
# its yesterday: refuse the release first, with the fix. The header is a small public asset.
meta_url="https://github.com/cristianfraser/nw-tracker/releases/download/demo-market/demo-market.meta.json"
if ! meta="$(curl -fsSL -m 30 "$meta_url")"; then
  echo "Could not read the demo market asset's header ($meta_url); the Render build would not find the asset." >&2
  echo "Check the home server's nightly publish (cfraser/server.log, «demo-market-publish»), or run it there by hand:" >&2
  echo "  npm run demo:publish-market -w nw-tracker-server -- --upload" >&2
  exit 1
fi
market_through="$(/usr/bin/python3 -c 'import json,sys; print(json.load(sys.stdin)["complete_through"])' <<<"$meta")"
market_min="$(date -v-4d +%F 2>/dev/null || date -d '4 days ago' +%F)"
if [[ "$market_through" < "$market_min" ]]; then
  echo "The demo market asset is complete through $market_through, older than $market_min: the Render build would refuse it." >&2
  echo "Check the home server's nightly publish (cfraser/server.log, «demo-market-publish»), or run it there by hand:" >&2
  echo "  npm run demo:publish-market -w nw-tracker-server -- --upload" >&2
  exit 1
fi
echo "Demo market asset: complete through $market_through."

# The link-preview image (client/public/og-image.jpg) is a screenshot of the dashboard. Say so when
# a file the dashboard is drawn from (scripts/og-image-inputs.mjs) changed after it was last
# rendered; never block the release over it.
if ((!ROLLBACK)); then
  og=client/public/og-image.jpg
  og_sha="$(git log -1 --format=%H "$sha" -- "$og" || true)"
  if [[ -z "$og_sha" ]]; then
    echo
    echo "Note: $og is not in $short; render it with:"
    echo "  node scripts/render-og-image.mjs --url=https://nw-demo.crfrsr.io"
  elif ! og_inputs="$(node scripts/og-image-inputs.mjs)"; then
    echo
    echo "Note: could not list the files $og is drawn from (scripts/og-image-inputs.mjs failed above); check it by hand."
  else
    og_files=() # bash 3.2 (macOS): no mapfile
    while IFS= read -r f; do og_files+=("$f"); done <<<"$og_inputs"
    ui_changes="$(git rev-list --count "$og_sha..$sha" -- "${og_files[@]}")"
    if ((ui_changes > 0)); then
      echo
      echo "Note: $og was rendered at $(git rev-parse --short=8 "$og_sha") ($(git log -1 --format=%cs "$og_sha")); $ui_changes commit(s) since changed the dashboard."
      echo "Once this release is live, re-render it against the demo and commit it to main:"
      echo "  node scripts/render-og-image.mjs --url=https://nw-demo.crfrsr.io"
      echo "It ships with the next release: releasing that commit alone redeploys the demo (~40 s down) for one image."
    fi
  fi
fi

if ((!YES)); then
  read -r -p "Push to demo? [y/N] " answer
  [[ "$answer" == [yY] ]] || { echo "Not released."; exit 1; }
fi

if ((ROLLBACK)); then
  git push --force-with-lease="demo:$demo" "$PUSH_REMOTE" "$sha:refs/heads/demo"
else
  git push "$PUSH_REMOTE" "$sha:refs/heads/demo"
fi
echo "demo is at $short; Render deploys it unless every change is on render.yaml's buildFilter.ignoredPaths. Check https://nw-demo.crfrsr.io/api/health once the build is done."
