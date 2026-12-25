"""Who answers the Lider BCI site's bot check: a person, never the program.

The sign-in page carries Cloudflare's «verify you are human» check. Only a run by hand
(`--hand-check`) signs in: a person passes the check in the visible window, and the browser profile
keeps the session. Every other run reads with that saved session and touches no sign-in form; when
the session has ended, or a check shows, it stops and leaves `cfraser/.lider-hand-check-needed.json`,
which keeps every later run from opening the site until a `--hand-check` run has signed in
(`ingest/src/runner/liderState.ts` reports it, the server raises `bank-login:lider`).

Nothing here imports the browser library: a page is anything with `url`, `frames`, `locator` and
`wait_for_timeout`.
"""
from __future__ import annotations

import json
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

HAND_CHECK_COMMAND = "npm run fetch:lider-bci -w nw-tracker-ingest -- --hand-check"
# How long a person has to pass the check (the wait of Racional's passkey step).
HAND_CHECK_WAIT_SECONDS = 300
# How long a saved session has to prove itself on the dashboard: its first answer from the bank.
SESSION_PROOF_SECONDS = 30
POLL_MS = 500

CHALLENGE_FRAME = "https://challenges.cloudflare.com/"

NEVER_SIGNED_IN = "never_signed_in"
SESSION_ENDED = "session_ended"
CHECK_SHOWN = "check_shown"
REASON_TEXT = {
    NEVER_SIGNED_IN: "nobody has signed in to the site from this computer yet",
    SESSION_ENDED: "the saved session has ended",
    CHECK_SHOWN: "the site shows its bot check",
}


class HandCheckNeeded(RuntimeError):
    """The site waits for a person: `reason` is a key of `REASON_TEXT`."""

    def __init__(self, reason: str) -> None:
        super().__init__(f"{REASON_TEXT[reason]}: a person has to sign in with `{HAND_CHECK_COMMAND}`")
        self.reason = reason


class HandCheckTimedOut(RuntimeError):
    """Nobody passed the check in time; nothing was typed or sent."""


def on_login(page: Any) -> bool:
    return "/login" in page.url


def check_shown(page: Any) -> bool:
    """A visible frame of Cloudflare's check. An invisible one is no question to a person."""
    return any(f.url.startswith(CHALLENGE_FRAME) and f.frame_element().is_visible() for f in page.frames)


def person_needed(page: Any, refused: bool) -> str | None:
    """Why the page waits for a person, or None. `refused`: the bank answered a read with 401 or 403."""
    if on_login(page) or refused:
        return SESSION_ENDED
    return CHECK_SHOWN if check_shown(page) else None


def prove_saved_session(page: Any, answered: Callable[[], bool], refused: Callable[[], bool]) -> bool:
    """Wait on the dashboard until the bank answers the saved session; raises `HandCheckNeeded` when it
    asks for a person instead. False: neither within the wait (the read that follows decides)."""
    for _ in range(SESSION_PROOF_SECONDS * 1000 // POLL_MS):
        if answered():
            return True
        # A refused answer is judged at the end only: the page may renew its session and ask again.
        reason = person_needed(page, refused=False)
        if reason:
            raise HandCheckNeeded(reason)
        page.wait_for_timeout(POLL_MS)
    if refused():
        raise HandCheckNeeded(SESSION_ENDED)
    return False


def wait_for_person(page: Any, form_ready: Callable[[], bool], log: Callable[[str], None]) -> bool:
    """Wait while a person passes the check. True: the form can be filled; False: the page left
    /login by itself (still signed in, or the person signed in). Only looks at the page."""
    if not on_login(page):
        return False
    log("⏳ Lider BCI asks to verify you are human — pass the check in the window and type nothing: "
        f"the app fills in the RUT and the clave after it (waiting up to {HAND_CHECK_WAIT_SECONDS // 60} min)")
    for _ in range(HAND_CHECK_WAIT_SECONDS * 1000 // POLL_MS):
        if not on_login(page):
            return False
        if form_ready():
            return True
        page.wait_for_timeout(POLL_MS)
    raise HandCheckTimedOut(
        f"the check was not passed within {HAND_CHECK_WAIT_SECONDS // 60} min; nothing was typed or sent. "
        f"Run it again: {HAND_CHECK_COMMAND}"
    )


# ── the latch ─────────────────────────────────────────────────────────────────────────────────────

def write_latch(path: Path, reason: str) -> None:
    needed_at = datetime.now(timezone.utc).isoformat()
    path.write_text(json.dumps({"needed_at": needed_at, "reason": reason}, indent=2))


def clear_latch(path: Path, log: Callable[[str], None]) -> None:
    if path.exists():
        path.unlink()
        log("signed in: scheduled runs may read the site again")
