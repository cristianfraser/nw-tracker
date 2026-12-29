#!/bin/bash
# Gets a Mac ready to run nw-tracker, from inside the clone (the checklist: docs/install.md).
#
#   scripts/install.sh           check each item in order, install what is missing, stop at the first thing a person must do
#   scripts/install.sh --check   check every item and change nothing
#
# It can be run again at any point: what is there is left alone. It installs only what needs no administrator
# password and opens no window, and names it first: poppler, qpdf and uv with Homebrew, the Node of .nvmrc with nvm,
# the npm packages, the Python environment. Apple's command line tools, Homebrew, nvm and Chrome are the person's:
# their official commands are printed or pointed to, never run. It writes no shell profile, runs no setup and starts nothing.
#
# Exit 0: this Mac is ready (the setup may still be to do). 1: something is missing or an install failed. 2: bad usage.
#
# What it checks itself is what comes before Node and the packages. The verdict is `npm run check:machine`, the rules
# of `npm start` and the setup (ingest/src/start/startPlan.ts): a new requirement goes there.
#
# Bash 3.2, which every Mac has. Overrides, for tests: NW_BREW_PREFIXES (where Homebrew is looked for when PATH has
# none), HOME, NVM_DIR.

REPO="$(cd "$(dirname "$0")/.." && pwd)" || exit 1
CHECK=0
case "$#:${1:-}" in
  0:) ;;
  1:--check) CHECK=1 ;;
  *) echo "usage: scripts/install.sh [--check]" >&2; exit 2 ;;
esac

MISSING=0
NOTES=""     # what a new terminal window will lack
PREFIX_CMD="" # what the next command needs in front in a window that lacks it

ok() { printf '  ok       %s\n' "$*"; }
note() { NOTES="$NOTES
  - $*"; }
# Something only a person can do: what, then the command. --check goes on to the next item.
person() {
  MISSING=1
  printf '  MISSING  %s\n           For you to do: %s\n' "$1" "$2"
  if [[ "$CHECK" == 1 ]]; then return; fi
  printf '\nThen run this again: "%s/scripts/install.sh"\n' "$REPO"
  exit 1
}
# Something this script installs. True when it should do it now.
installs() {
  if [[ "$CHECK" == 1 ]]; then
    MISSING=1
    printf '  MISSING  %s\n           scripts/install.sh installs it: %s\n' "$1" "$2"
    return 1
  fi
  printf '\nInstalling %s: %s\n' "$1" "$2"
}
failed() {
  printf '\nThat did not work: %s. Nothing after it was tried.\nThe lines above say why; this script can be run again.\n' "$1" >&2
  exit 1
}
in_profile() {
  grep -qs -- "$1" "$HOME/.zprofile" "$HOME/.zshrc" "$HOME/.zshenv" "$HOME/.bash_profile" "$HOME/.bashrc" "$HOME/.profile"
}

if [[ "$(uname -s)" != Darwin ]]; then
  echo "nw-tracker runs on a Mac only: it keeps the passwords in the macOS Keychain."
  exit 1
fi
if [[ "$(id -u)" == 0 ]]; then
  echo "Run this as yourself, without sudo: Homebrew and npm refuse to install, or install for the wrong user, as root."
  exit 1
fi
if [[ "$CHECK" == 1 ]]; then
  echo "Checking this Mac for nw-tracker. Nothing is installed or changed."
else
  echo "Getting this Mac ready for nw-tracker."
fi
echo

# 1. Apple's command line tools. Asked first: without them `git` is a stand-in that opens Apple's install window.
APPLE_TOOLS=1
if ! xcode-select -p >/dev/null 2>&1; then
  APPLE_TOOLS=0
  person "Apple's command line tools (git, and the compiler of the database module)" "xcode-select --install   (press Install in the window it opens, and wait for it to end)"
else
  git_says="$(git --version 2>&1)"
  git_status=$?
fi
if [[ "$APPLE_TOOLS" == 0 ]]; then
  :
elif [[ "$git_status" == 69 ]]; then # the status of every tool of an Xcode whose license nobody accepted
  APPLE_TOOLS=0
  person "Xcode is installed and its license was not accepted, so git does not run" "sudo xcodebuild -license accept   (it asks for your Mac's password)"
elif [[ "$git_status" != 0 ]]; then
  APPLE_TOOLS=0
  person "Apple's command line tools are there but git does not run: ${git_says%%$'\n'*}" "xcode-select --install   (an update of macOS can leave them unusable; press Install in the window it opens)"
else
  ok "Apple's command line tools"
fi

# 2. The folder itself: `npm start` reads the version from git, which a ZIP download does not have.
if [[ "$APPLE_TOOLS" == 1 ]]; then
  if git -C "$REPO" rev-parse HEAD >/dev/null 2>&1 && [[ -z "$(git -C "$REPO" rev-parse --show-prefix 2>/dev/null)" ]]; then
    ok "nw-tracker, cloned in $REPO"
  else
    person "$REPO is not a git clone (a ZIP download?), and the app reads its version from git" "git clone https://github.com/cristianfraser/nw-tracker.git ~/nw-tracker   (then use that folder)"
  fi
fi
case "$REPO/" in
  "$HOME/Desktop/"* | "$HOME/Documents/"* | "$HOME/Library/Mobile Documents/"*)
    note "This folder is inside Desktop, Documents or iCloud Drive. If iCloud keeps those, it uploads your financial data and can damage the database: a folder like ~/nw-tracker is better, and easiest to change before the setup." ;;
esac

# 3. Homebrew, needed for what it installs, and the PDF tools and uv.
BREW="$(command -v brew)"
if [[ -z "$BREW" ]]; then
  for prefix in ${NW_BREW_PREFIXES-/opt/homebrew /usr/local}; do
    if [[ -x "$prefix/bin/brew" ]]; then
      BREW="$prefix/bin/brew"
      PATH="$prefix/bin:$PATH"
      PREFIX_CMD="eval \"\$($BREW shellenv)\" && "
      in_profile "brew shellenv" || note "Homebrew is installed, but new terminal windows will not find it. Its own instructions add one line to your shell profile: echo 'eval \"\$($BREW shellenv)\"' >> ~/.zprofile"
      break
    fi
  done
fi
lacking=""
command -v pdftotext >/dev/null || lacking="$lacking poppler"
command -v qpdf >/dev/null || lacking="$lacking qpdf"
command -v uv >/dev/null || lacking="$lacking uv"
lacking="${lacking# }"
if [[ -n "$BREW" ]]; then
  ok "Homebrew"
elif [[ -n "$lacking" ]]; then
  person "Homebrew, which installs $lacking" '/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"
           It is the command on https://brew.sh; it asks for your Mac'"'"'s password. At its end it prints "Next steps":
           run those lines too.'
fi
if [[ -z "$lacking" ]]; then
  ok "the PDF tools (poppler, qpdf) and uv"
elif installs "$lacking (poppler and qpdf read the PDFs, uv installs the Python that parses them)" "brew install $lacking"; then
  # shellcheck disable=SC2086 # one word per formula
  "$BREW" install $lacking || failed "brew install $lacking"
  hash -r
  for tool in pdftotext qpdf uv; do command -v "$tool" >/dev/null || failed "$tool is still not found after brew install $lacking"; done
  ok "the PDF tools (poppler, qpdf) and uv"
fi

# 4. Node, the exact version: npm refuses to install the packages with another (.npmrc, engine-strict).
WANTED="$(tr -d '[:space:]' <"$REPO/.nvmrc")"
[[ -n "$WANTED" ]] || failed "$REPO/.nvmrc names no Node version"
node_is_wanted() { [[ "$(node --version 2>/dev/null)" == "v$WANTED" ]]; }
if ! node_is_wanted; then
  NVM_SH=""
  for candidate in "${NVM_DIR:-$HOME/.nvm}/nvm.sh" "${BREW:+${BREW%/bin/brew}/opt/nvm/nvm.sh}"; do
    if [[ -n "$candidate" && -s "$candidate" ]]; then NVM_SH="$candidate"; break; fi
  done
  if [[ -z "$NVM_SH" ]]; then
    person "nvm, which installs Node $WANTED" 'touch ~/.zshrc, then the install command on https://github.com/nvm-sh/nvm#installing-and-updating
           It adds lines to ~/.zshrc, which a new Mac does not have (that is what the touch is for).'
  else
    had_nvm_dir="${NVM_DIR:-}"
    export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
    # Homebrew's nvm.sh is outside NVM_DIR: loaded without it, it looks for Node beside itself.
    set_dir=""
    if [[ "$NVM_SH" != "$NVM_DIR/nvm.sh" ]]; then set_dir="export NVM_DIR=\"$NVM_DIR\" && "; fi
    if [[ -z "$had_nvm_dir" ]]; then
      in_profile "nvm.sh" || note "nvm is installed, but new terminal windows will not load it. To add it to your shell profile: echo '$set_dir. \"$NVM_SH\"' >> ~/.zshrc"
    fi
    PREFIX_CMD="$PREFIX_CMD$set_dir. \"$NVM_SH\" && nvm use && "
    # shellcheck disable=SC1090 # the person's own nvm
    . "$NVM_SH" --no-use
    if [[ "$(nvm version "$WANTED")" != "v$WANTED" ]] && installs "Node $WANTED" "nvm install $WANTED"; then
      nvm install "$WANTED" || failed "nvm install $WANTED"
    fi
    nvm use "$WANTED" >/dev/null 2>&1
    if [[ "$CHECK" == 0 ]] && ! node_is_wanted; then failed "Node $WANTED does not run after nvm use"; fi
  fi
fi

# 5. The packages, the Python environment, and the app's own check of all of it.
if ! node_is_wanted; then
  MISSING=1
  echo "  later    the app's packages and the Python environment: they are checked once Node is there"
else
  ok "Node $WANTED"
  cd "$REPO" || exit 1
  if lock="$(node scripts/npm-lock-check.mjs 2>&1)"; then
    ok "the app's packages"
    PACKAGES=1
  elif installs "the app's packages (a few minutes)" "npm ci"; then
    if [[ -L node_modules ]]; then failed "node_modules is a link to another checkout's, which npm ci would empty"; fi
    npm ci || failed "npm ci"
    node scripts/npm-lock-check.mjs || failed "npm ci left packages out"
    ok "the app's packages"
    PACKAGES=1
  else
    echo "           $lock"
    PACKAGES=0
  fi

  # The environment's own check (ingest/python/env_lock_check.py): no line when it is what uv.lock states.
  PYTHON_ENV=1
  python="$REPO/ingest/python/.venv/bin/python"
  if [[ -x "$python" ]] && behind="$("$python" -B "$REPO/ingest/python/env_lock_check.py" 2>&1)" && [[ -z "$behind" ]]; then
    ok "the Python environment"
  elif installs "the Python environment of the PDF parsers (uv downloads Python itself if it needs to)" "cd ingest/python && uv sync --frozen"; then
    (cd ingest/python && uv sync --frozen) || failed "uv sync --frozen"
    ok "the Python environment"
  else
    PYTHON_ENV=0
  fi

  if [[ "$PACKAGES" == 1 ]]; then
    if verdict="$(npm run --silent check:machine 2>&1)"; then
      ok "the app's own check of this Mac"
    else
      MISSING=1
      # What was named above is not said twice, with another command.
      if [[ "$PYTHON_ENV" == 0 ]]; then verdict="$(grep -v '^The Python environment' <<<"$verdict")"; fi
      if [[ -n "$lacking" && "$CHECK" == 1 ]]; then verdict="$(grep -v '^The PDF tools are missing' <<<"$verdict")"; fi
      if [[ -n "$verdict" ]]; then printf '  MISSING  the app'"'"'s own check says:\n%s\n' "$verdict"; fi
    fi
  fi
fi

if [[ -n "$NOTES" ]]; then printf '\nGood to know:%s\n' "$NOTES"; fi
echo
if [[ "$MISSING" == 1 ]]; then
  if [[ "$CHECK" == 1 ]]; then echo "Not ready yet: see MISSING above."; else echo "Not ready yet: run the command named above, then this script again."; fi
  exit 1
fi
if [[ -e "$REPO/cfraser/setup.json" ]]; then
  next="npm start"
  echo "This Mac is ready, and the setup was run before. To start the app:"
else
  next="npm run setup"
  echo "This Mac is ready. Next is the setup, which asks for your passwords: run it yourself, in your own terminal window."
fi
printf '\n  cd "%s" && %s%s\n' "$REPO" "$PREFIX_CMD" "$next"
