#!/usr/bin/env python3
"""The Lider fetch's sign-in rules, run through `main()` with the browser faked. Synthetic values; no network."""
from __future__ import annotations

import contextlib
import gzip
import io
import json
import sys
import tempfile
import types
import unittest
from pathlib import Path
from typing import Any, Callable
from unittest import mock

import lider_bci_fetch as lf
import lider_hand_check as hc

SWITCH_CASES = Path(__file__).resolve().parents[2] / "server" / "contracts" / "data" / "liderBotCheckSwitchCases.json"
RUT, CLAVE = "11111111-1", "synthetic-clave"
API = "https://api.retailcard.cl/ssff/api/"
LOGIN, HOME = lf.LOGIN_URL, lf.DASHBOARD_URL


class FakeResponse:
    def __init__(self, endpoint: str, body: Any, status: int = 200) -> None:
        self.url, self.status, self._body = API + endpoint, status, body
        self.headers = {"content-type": "application/json"}
        self.request = types.SimpleNamespace(method="POST", resource_type="xhr")

    def json(self) -> Any:
        return self._body


class FakeFrame:
    def __init__(self, url: str) -> None:
        self.url = url

    def content(self) -> str:
        return "<body></body>"

    def frame_element(self) -> Any:
        return types.SimpleNamespace(is_visible=lambda: True)


class FakeLocator:
    def __init__(self, site: "FakeSite", selector: str) -> None:
        self.site, self.selector, self.first = site, selector, self

    def wait_for(self, state: str, timeout: float) -> None:
        self.site.form_waits += 1
        if self.site.form_waits <= self.site.stuck_waits or self.site.form_after_ms is None or timeout < self.site.form_after_ms:
            if self.site.redirects_while_waiting:
                self.site.signed_in = True
                self.site.go(HOME)
            raise TimeoutError(f"Locator.wait_for: Timeout {timeout}ms exceeded.")

    def count(self) -> int:
        return 1

    def nth(self, index: int) -> "FakeLocator":
        return self

    def is_visible(self) -> bool:
        return "/login" in self.site.url

    def is_enabled(self) -> bool:
        return True

    def input_value(self) -> str:
        return self.site.token if self.selector == lf.SEL_TOKEN else self.site.typed.get(self.selector, "")

    def press_sequentially(self, text: str, delay: int) -> None:
        if self.site.typing_fails and self.selector == lf.SEL_PASS:
            # As the driver words it: its call log quotes the text.
            raise TimeoutError(f'Timeout 60000ms exceeded.\nCall log:\n  - elementHandle.type("{text}")')
        self.site.typed[self.selector] = self.site.typed.get(self.selector, "") + text

    def click(self, timeout: float | None = None) -> None:
        self.site.clicks.append(self.selector)
        if self.selector == lf.SEL_SUBMIT:
            self.site.signed_in = True
            self.site.go(HOME)


class FakeSite:
    """The site and its page: private pages answer a signed-in browser and send any other to /login."""

    def __init__(self, signed_in: bool = False, person_passes_after: int | None = None,
                 drops_after_dashboard: bool = False, check_on_private_pages: bool = False,
                 solver_passes: bool = True, shows: dict[int, str] | None = None, ends_at: int | None = None) -> None:
        self.solver_passes = solver_passes
        self.typing_fails = False
        # How long the sign-in form takes to be seen (None: never), and whether its field is in the page.
        self.form_after_ms: float | None = 0
        self.form_on_page = True
        # Waits for the form so far, and how many of the first never end by themselves.
        self.form_waits, self.stuck_waits = 0, 0
        self.content_fails = False
        self.redirects_while_waiting = False
        self.masked: list[list[str]] = []
        # What the movements page shows by itself, and when the site ends the session, in seconds on it.
        self.shows, self.ends_at, self.seconds = shows or {}, ends_at, 0.0
        self.body = "page text"
        self.signed_in = signed_in
        self.person_passes_after = person_passes_after
        self.drops_after_dashboard = drops_after_dashboard
        self.check_on_private_pages = check_on_private_pages
        self.url, self.token, self.waits = "about:blank", "", 0
        self.typed: dict[str, str] = {}
        self.clicks: list[str] = []
        self.visited: list[str] = []
        self.handlers: dict[str, Callable[[Any], None]] = {}
        self.pending: list[FakeResponse] = []
        self.keyboard = types.SimpleNamespace(press=lambda key: None)
        self.frames: list[FakeFrame] = [FakeFrame("https://site.test/")]

    def on(self, event: str, handler: Callable[[Any], None]) -> None:
        self.handlers[event] = handler

    def go(self, url: str) -> None:
        self.visited.append(url)
        if url != LOGIN and self.check_on_private_pages:
            self.url = url
            self.frames = [FakeFrame(hc.CHALLENGE_FRAME + "turnstile")]
        elif url == LOGIN or not self.signed_in:
            self.url = LOGIN
        else:
            self.url = url
            if url == HOME:
                self.pending.append(FakeResponse(lf.EP_BALANCES, {"ok": True}))
                self.signed_in = not self.drops_after_dashboard
            else:
                self.pending += [
                    FakeResponse(lf.EP_HEADER, {"titular": {"tarjeta": "XXXX0000"}}),
                    FakeResponse(lf.EP_NATIONAL, {"movimiento": []}),
                ]

    def goto(self, url: str, wait_until: str) -> None:
        self.go(url)

    def wait_for_timeout(self, ms: float) -> None:
        self.waits += 1
        if self.url == lf.MOVEMENTS_URL:
            self.seconds += ms / 1000
            for at, text in self.shows.items():
                if self.seconds >= at:
                    self.body = text
            if self.ends_at is not None and self.seconds >= self.ends_at:
                self.url = LOGIN
        if self.person_passes_after is not None and self.waits >= self.person_passes_after:
            self.token = "synthetic-token"
        self.deliver()

    def deliver(self) -> None:
        arrived, self.pending = self.pending, []
        for response in arrived:
            if "response" in self.handlers:
                self.handlers["response"](response)

    def wait_for_url(self, matches: Callable[[str], bool], timeout: float) -> None:
        if not matches(self.url):
            raise TimeoutError("still there")

    def locator(self, selector: str) -> FakeLocator:
        return FakeLocator(self, selector)

    def get_by_text(self, text: str, exact: bool) -> FakeLocator:
        return FakeLocator(self, text)

    def inner_text(self, selector: str, timeout: float | None = None) -> str:
        return self.body

    def content(self) -> str:
        if self.content_fails:
            raise RuntimeError("Execution context was destroyed")
        field = '<input placeholder="Rut">' if self.url == LOGIN and self.form_on_page else ""
        return f'<div role="dialog">{self.body}{field}<script>x</script></div>'

    def screenshot(self, path: str, full_page: bool, mask: list[FakeLocator], timeout: float | None = None) -> None:
        self.masked.append([locator.selector for locator in mask])
        Path(path).write_bytes(b"png")


class FetchTest(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.cfraser = self.root / "cfraser"
        self.profile = self.cfraser / "profile"
        self.latch = self.cfraser / "hand-check.json"
        self.feed = self.cfraser / "feed"
        self.profile.mkdir(parents=True)
        self.set_switch(False)
        self.keychain = mock.Mock(return_value=CLAVE)
        self.sessions: list[dict[str, Any]] = []
        self.fetches: list[dict[str, Any]] = []
        for name, value in {
            "REPO": self.root, "CFRASER": self.cfraser, "CONFIG_PATH": self.cfraser / "config.json",
            "LATCH_PATH": self.cfraser / "rejected.json", "HAND_CHECK_LATCH_PATH": self.latch,
            "TURNSTILE_LATCH_PATH": self.cfraser / "turnstile.json",
            "FEED_DIR": self.feed, "DIAGNOSTICS": self.cfraser / "diagnostics", "PROFILE_DIR": self.profile,
            "CAPTURES": self.cfraser / "captures", "BUILD_MARKER": self.root / "building", "keychain_password": self.keychain, "TRACE": lf.TRACE,
        }.items():
            patch = mock.patch.object(lf, name, value)
            patch.start()
            self.addCleanup(patch.stop)

    def run_main(self, site: FakeSite, *argv: str, tty: bool = True) -> tuple[int, str]:
        """`main()` against the fake site: its exit status and everything it printed."""
        test = self

        class FakeSession:
            def __init__(self, **kwargs: Any) -> None:
                test.sessions.append(kwargs)

            def __enter__(self) -> "FakeSession":
                return self

            def __exit__(self, *exc: Any) -> None:
                return None

            def fetch(self, url: str, page_setup: Callable[[Any], None], page_action: Callable[[Any], None], **kwargs: Any) -> None:
                test.fetches.append(kwargs)
                page_setup(site)
                site.go(url)
                # The first page answers while it loads, before the action runs.
                site.deliver()
                if kwargs.get("solve_cloudflare") and site.solver_passes and "/login" in site.url:
                    site.token = "synthetic-token"
                page_action(site)
                # The library loads the page again after a failure of its own.
                page_action(site)

        library = types.SimpleNamespace(StealthySession=FakeSession)
        out = io.StringIO()
        code = 0
        with mock.patch.dict(sys.modules, {"scrapling": types.SimpleNamespace(fetchers=library), "scrapling.fetchers": library}), \
                mock.patch.object(sys, "argv", ["lider_bci_fetch.py", *argv]), \
                mock.patch.object(sys, "stdin", types.SimpleNamespace(isatty=lambda: tty)), \
                contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
            try:
                lf.main()
            except SystemExit as e:
                code = e.code if isinstance(e.code, int) else 1
        return code, out.getvalue()

    def set_switch(self, value: Any) -> None:
        config = {"rut": RUT, "keychain_service": "synthetic", "solve_bot_check": value}
        (self.cfraser / "config.json").write_text(json.dumps(config))

    def staged(self) -> list[Path]:
        return list(self.feed.glob("*.json")) if self.feed.exists() else []

    def assert_form_untouched(self, site: FakeSite) -> None:
        self.assertEqual(site.typed, {})
        self.assertEqual([c for c in site.clicks if c != "Internacionales"], [])
        self.keychain.assert_not_called()

    def assert_never_solves(self) -> None:
        for kwargs in self.sessions:
            self.assertIs(kwargs["solve_cloudflare"], False)
        for kwargs in self.fetches:
            self.assertFalse(kwargs.get("solve_cloudflare", False))

    # a run by hand
    def test_hand_check_waits_for_the_person_then_signs_in_once_and_reads(self) -> None:
        hc.write_latch(self.latch, hc.SESSION_ENDED)
        site = FakeSite(person_passes_after=20)
        code, out = self.run_main(site, "--hand-check")
        self.assertEqual(code, 0, out)
        self.assertGreaterEqual(site.waits, 20)
        self.assertEqual(site.typed, {lf.SEL_RUT: RUT, lf.SEL_PASS: CLAVE})
        self.assertEqual(site.clicks.count(lf.SEL_SUBMIT), 1)
        self.assertFalse(self.latch.exists())
        self.assertEqual(len(self.staged()), 1)
        self.assertIs(self.sessions[0]["headless"], False)
        self.assertEqual(self.sessions[0]["user_data_dir"], str(self.profile))
        self.assertIs(self.sessions[0]["load_dom"], True)
        self.assertIs(self.sessions[0]["google_search"], True)
        self.assert_never_solves()
        self.assertIn("pass the check in the window", out)
        for secret in (CLAVE, "synthetic-token", RUT):
            self.assertNotIn(secret, out)

    def test_a_failure_while_typing_keeps_the_clave_out_of_the_output_and_the_files(self) -> None:
        site = FakeSite(person_passes_after=1)
        site.typing_fails = True
        code, out = self.run_main(site, "--hand-check")
        self.assertEqual(code, 1)
        self.assertIn("elementHandle.type", out)
        self.assertNotIn(CLAVE, out)
        for path in (p for p in self.cfraser.rglob("*") if p.is_file()):
            raw = path.read_bytes()
            text = gzip.decompress(raw) if path.suffix == ".gz" else raw
            self.assertNotIn(CLAVE.encode(), text, path)
        self.assertTrue(site.masked)
        for selectors in site.masked:
            self.assertEqual(selectors, [lf.PASSWORD_FIELD])

    def test_hand_check_nobody_answers_types_nothing_and_keeps_the_latch(self) -> None:
        hc.write_latch(self.latch, hc.SESSION_ENDED)
        site = FakeSite()
        code, out = self.run_main(site, "--hand-check")
        self.assertEqual(code, 1)
        self.assertIn("was not passed within 5 min", out)
        self.assertEqual((site.typed, site.clicks), ({}, []))
        self.assertTrue(self.latch.exists())

    def test_hand_check_needs_a_terminal_and_a_window(self) -> None:
        for argv, tty in ((["--hand-check"], False), (["--hand-check", "--headless"], True), (["--form-only"], True)):
            code, _ = self.run_main(FakeSite(), *argv, tty=tty)
            self.assertEqual(code, 2, argv)
        self.assertEqual(self.sessions, [])

    def test_form_only_sends_nothing(self) -> None:
        site = FakeSite(person_passes_after=1)
        code, out = self.run_main(site, "--hand-check", "--form-only")
        self.assertEqual(code, 0, out)
        self.assertEqual(site.typed[lf.SEL_PASS], CLAVE)
        self.assertNotIn(lf.SEL_SUBMIT, site.clicks)

    def test_a_half_installed_environment_ends_as_a_missing_one_before_anything_is_read(self) -> None:
        (self.root / "building").write_text("1")
        self.set_switch(True)
        code, out = self.run_main(FakeSite(), tty=False)
        self.assertEqual(code, 127)
        self.assertIn("build:lider-reader", out)
        self.assertEqual(self.sessions, [])
        self.keychain.assert_not_called()

    # a scheduled run
    def test_a_scheduled_run_reads_with_the_saved_session(self) -> None:
        site = FakeSite(signed_in=True)
        code, out = self.run_main(site, tty=False)
        self.assertEqual(code, 0, out)
        # The dashboard's own answer was kept: it is not opened a second time for it.
        self.assertEqual(site.visited, [HOME, lf.MOVEMENTS_URL])
        self.assertEqual(len(self.staged()), 1)
        self.assert_form_untouched(site)
        self.assert_never_solves()

    def test_a_scheduled_run_stops_at_an_ended_session_even_with_a_token_on_the_page(self) -> None:
        site = FakeSite(person_passes_after=0)
        site.token = "synthetic-token"
        code, out = self.run_main(site, tty=False)
        self.assertEqual(code, lf.EXIT_HAND_CHECK, out)
        self.assertEqual(json.loads(self.latch.read_text())["reason"], hc.SESSION_ENDED)
        self.assertIn(hc.HAND_CHECK_COMMAND, out)
        self.assert_form_untouched(site)
        self.assert_never_solves()

    def test_a_scheduled_run_stops_at_a_shown_check(self) -> None:
        site = FakeSite(signed_in=True, check_on_private_pages=True)
        code, out = self.run_main(site, tty=False)
        self.assertEqual(code, lf.EXIT_HAND_CHECK, out)
        self.assertEqual(json.loads(self.latch.read_text())["reason"], hc.CHECK_SHOWN)
        self.assert_form_untouched(site)

    def test_a_session_that_ends_between_pages_is_a_persons(self) -> None:
        site = FakeSite(signed_in=True, drops_after_dashboard=True)
        code, out = self.run_main(site, tty=False)
        self.assertEqual(code, lf.EXIT_HAND_CHECK, out)
        self.assertEqual(self.staged(), [])
        self.assert_form_untouched(site)

    def test_no_browser_opens_while_a_person_is_awaited_or_before_the_first_sign_in(self) -> None:
        hc.write_latch(self.latch, hc.CHECK_SHOWN)
        code, _ = self.run_main(FakeSite(signed_in=True), "--force", tty=False)
        self.assertEqual(code, lf.EXIT_HAND_CHECK)
        self.latch.unlink()
        self.profile.rmdir()
        code, _ = self.run_main(FakeSite(signed_in=True), tty=False)
        self.assertEqual(code, lf.EXIT_HAND_CHECK)
        self.assertEqual(json.loads(self.latch.read_text())["reason"], hc.NEVER_SIGNED_IN)
        self.assertFalse(self.profile.exists())
        self.assertEqual(self.sessions, [])


    # the installation's switch
    def test_with_the_switch_on_a_scheduled_run_signs_in_when_the_session_ended(self) -> None:
        self.set_switch(True)
        hc.write_latch(self.latch, hc.SESSION_ENDED)
        site = FakeSite()
        code, out = self.run_main(site, tty=False)
        self.assertEqual(code, 0, out)
        self.assertIs(self.sessions[0]["solve_cloudflare"], True)
        self.assertIs(self.fetches[0]["solve_cloudflare"], True)
        self.assertEqual(site.clicks.count(lf.SEL_SUBMIT), 1)
        self.assertEqual(len(self.staged()), 1)
        self.assertFalse(self.latch.exists())
        self.assertNotIn(CLAVE, out)

    def test_with_the_switch_on_a_failed_check_latches_for_20_hours_and_waits_for_nobody(self) -> None:
        self.set_switch(True)
        site = FakeSite(solver_passes=False)
        code, out = self.run_main(site, tty=False)
        self.assertEqual(code, lf.EXIT_TURNSTILE, out)
        self.assertEqual(site.typed, {})
        self.assertFalse(self.latch.exists())
        code, _ = self.run_main(FakeSite(), tty=False)
        self.assertEqual((code, len(self.sessions)), (lf.EXIT_TURNSTILE, 1))
        code, out = self.run_main(FakeSite(), "--retry-turnstile", tty=False)
        self.assertEqual((code, len(self.sessions)), (0, 2), out)
        self.assertFalse(lf.TURNSTILE_LATCH_PATH.exists())

    def test_a_form_a_busy_browser_shows_late_is_still_signed_in_once(self) -> None:
        self.set_switch(True)
        site = FakeSite()
        site.form_after_ms = 80_000
        code, out = self.run_main(site, tty=False)
        self.assertEqual(code, 0, out)
        self.assertEqual(site.clicks.count(lf.SEL_SUBMIT), 1)

    def test_a_wait_stuck_with_the_form_on_the_page_is_followed_by_a_fresh_one(self) -> None:
        self.set_switch(True)
        site = FakeSite()
        site.stuck_waits = 1
        code, out = self.run_main(site, tty=False)
        self.assertEqual(code, 0, out)
        self.assertEqual((site.form_waits, site.clicks.count(lf.SEL_SUBMIT)), (2, 1))

    def test_a_page_that_cannot_answer_after_the_waits_is_still_a_stall(self) -> None:
        self.set_switch(True)
        site = FakeSite()
        site.form_after_ms, site.content_fails = None, True
        site.frames = [FakeFrame(hc.CHALLENGE_FRAME + "turnstile")]
        code, out = self.run_main(site, tty=False)
        self.assertEqual(code, lf.EXIT_LOGIN_STALL, out)
        self.assertEqual(site.typed, {})
        self.assertFalse(lf.TURNSTILE_LATCH_PATH.exists())

    def test_a_form_that_never_comes_is_a_stall_that_types_and_latches_nothing(self) -> None:
        self.set_switch(True)
        site = FakeSite()
        site.form_after_ms = None
        # The check's own widget is part of the sign-in page: beside the field it is no failed check.
        site.frames = [FakeFrame(hc.CHALLENGE_FRAME + "turnstile")]
        code, out = self.run_main(site, tty=False)
        self.assertEqual(code, lf.EXIT_LOGIN_STALL, out)
        self.assertEqual((site.typed, site.clicks), ({}, []))
        self.assertFalse(lf.TURNSTILE_LATCH_PATH.exists() or self.latch.exists() or lf.LATCH_PATH.exists())
        waits = json.loads(out.split("[lider] summary ")[1].splitlines()[0])["sign_in_waits"]
        self.assertEqual(([w["seen"] for w in waits["form_waits"]], waits["form_in_page"], waits["challenge_frame"]), ([False, False], True, True))

    def test_a_check_in_place_of_the_form_is_a_failed_check(self) -> None:
        self.set_switch(True)
        site = FakeSite()
        site.form_after_ms, site.form_on_page = None, False
        site.frames = [FakeFrame(hc.CHALLENGE_FRAME + "turnstile")]
        code, out = self.run_main(site, tty=False)
        self.assertEqual(code, lf.EXIT_TURNSTILE, out)
        self.assertTrue(lf.TURNSTILE_LATCH_PATH.exists())
        self.assertEqual(site.typed, {})

    def test_a_saved_session_that_opens_during_the_wait_needs_no_sign_in(self) -> None:
        self.set_switch(True)
        site = FakeSite()
        site.form_after_ms, site.redirects_while_waiting = None, True
        code, out = self.run_main(site, tty=False)
        self.assertEqual(code, 0, out)
        self.assertEqual((site.typed, len(self.staged())), ({}, 1))

    def test_with_the_switch_on_a_hand_check_still_leaves_the_check_to_the_person(self) -> None:
        self.set_switch(True)
        site = FakeSite(person_passes_after=20)
        code, out = self.run_main(site, "--hand-check")
        self.assertEqual(code, 0, out)
        self.assertGreaterEqual(site.waits, 20)
        self.assert_never_solves()

    def test_the_switch_off_ignores_what_only_the_switch_on_uses(self) -> None:
        self.set_switch(False)
        lf.TURNSTILE_LATCH_PATH.write_text("{}")
        site = FakeSite()
        code, _ = self.run_main(site, "--retry-turnstile", tty=False)
        self.assertEqual(code, lf.EXIT_HAND_CHECK)
        self.assert_form_untouched(site)
        self.assert_never_solves()

    def test_the_switch_is_on_when_the_file_does_not_name_it(self) -> None:
        (self.cfraser / "config.json").write_text(json.dumps({"rut": RUT, "keychain_service": "synthetic"}))
        code, out = self.run_main(FakeSite(), tty=False)
        self.assertEqual(code, 0, out)
        self.assertIs(self.sessions[0]["solve_cloudflare"], True)

    def test_any_other_value_of_the_switch_refuses_to_run(self) -> None:
        for value in ("true", 1, None):
            self.set_switch(value)
            self.assertEqual(self.run_main(FakeSite(signed_in=True), tty=False)[0], 1)
        (self.cfraser / "config.json").write_text("{")
        self.assertEqual(self.run_main(FakeSite(signed_in=True), tty=False)[0], 1)
        self.assertEqual(self.sessions, [])

    def test_the_switch_reads_as_the_runner_reads_it(self) -> None:
        for case in json.loads(SWITCH_CASES.read_text()):
            if case["file"] is None:
                continue  # the fetcher needs the file: it holds the RUT
            with self.subTest(case["file"]):
                if case["expect"] == "throws":
                    with self.assertRaisesRegex(SystemExit, "lider-fetch.json"):
                        hc.solves_bot_check(hc.fetch_config(case["file"]))
                else:
                    self.assertIs(hc.solves_bot_check(hc.fetch_config(case["file"])), case["expect"])

    # a supervised capture
    def test_a_supervised_capture_keeps_what_the_open_session_shows_until_it_ends(self) -> None:
        modal = "Puedes mantener tu sesion activa eyJhbGciOiJI.eyJzdWIiOiJ0.c2lnbmF0"
        site = FakeSite(person_passes_after=1, shows={600: modal}, ends_at=900)
        code, out = self.run_main(site, "--hand-check", "--capture")
        self.assertEqual(code, 0, out)
        folder = next((self.cfraser / "captures").iterdir())
        kept = "".join(p.read_text() for p in sorted(folder.glob("watch-*")) if p.suffix != ".png")
        self.assertIn("mantener tu sesion activa", kept)
        self.assertNotIn("eyJhbGciOiJI", kept)
        watch = json.loads((folder / "result.json").read_text())["session_watch"]
        self.assertAlmostEqual(watch["ended_after_seconds"], 892, delta=10)
        self.assertEqual(len(watch["events"]), 2)
        self.assertNotIn(modal, site.clicks)


class SavedSessionTest(unittest.TestCase):
    def test_a_refused_answer_is_judged_only_once_the_wait_ends(self) -> None:
        site = FakeSite(signed_in=True)
        site.url = HOME
        site.on("response", lambda r: None)
        # Refused first, then the page renews its session and is answered.
        self.assertTrue(hc.prove_saved_session(site, lambda: site.waits >= 3, lambda: site.waits < 3))
        with self.assertRaises(hc.HandCheckNeeded) as stopped:
            hc.prove_saved_session(site, lambda: False, lambda: True)
        self.assertEqual(stopped.exception.reason, hc.SESSION_ENDED)
        self.assertFalse(hc.prove_saved_session(site, lambda: False, lambda: False))


if __name__ == "__main__":
    unittest.main()
