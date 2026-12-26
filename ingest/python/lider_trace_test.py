#!/usr/bin/env python3
"""Tests for the Lider trace writer (lider_trace.py). Synthetic values only; no browser."""
from __future__ import annotations

import contextlib
import gzip
import io
import json
import os
import re
import tempfile
import unittest
from pathlib import Path
from typing import Any

import lider_trace as lt

DAY = 86_400
JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.c2lnbmF0dXJl"


def gunzip(path: Path) -> str:
    return gzip.decompress(path.read_bytes()).decode()


class FakeFrame:
    def __init__(self, html: str | Exception) -> None:
        self.html = html

    def content(self) -> str:
        if isinstance(self.html, Exception):
            raise self.html
        return self.html


class FakePage:
    def __init__(self, frames: list[FakeFrame], screenshot_error: Exception | None = None) -> None:
        self.frames = frames
        self.screenshot_error = screenshot_error
        self.screenshot_timeouts: list[Any] = []

    def inner_text(self, selector: str, timeout: float | None = None) -> str:
        return "page text"

    def locator(self, selector: str) -> str:
        return selector

    def screenshot(self, path: str, full_page: bool, timeout: float, mask: list[str]) -> None:
        assert mask == [lt.PASSWORD_FIELD]
        self.screenshot_timeouts.append(timeout)
        if self.screenshot_error:
            raise self.screenshot_error
        Path(path).write_bytes(b"png")


class RedactionTest(unittest.TestCase):
    def test_masks_bearer_jwt_and_token_keys(self) -> None:
        text = f'Bearer abcdefghijklmnop12345 {JWT} {{"access_token": "sekret", "Authorization": "x", "name": "ok"}}'
        out = lt.mask_tokens(text)
        for leaked in ("abcdefghijklmnop12345", JWT, "sekret"):
            self.assertNotIn(leaked, out)
        self.assertIn('"name": "ok"', out)
        self.assertIn("Bearer «token»", out)

    def test_sanitize_html_drops_the_bot_checks_answer(self) -> None:
        for html in ('<input type="hidden" name="cf-turnstile-response" value="0.sekret">',
                     '<input value="0.sekret" id="cf-x" name="cf-turnstile-response">'):
            out = lt.sanitize_html(f"<body>{html}<p>kept</p></body>")
            self.assertNotIn("sekret", out)
            self.assertIn("<p>kept</p>", out)

    def test_sanitize_html_drops_scripts_and_password_values(self) -> None:
        html = ('<body><script>var t="secret"</script><SCRIPT type="x">more</SCRIPT>'
                '<input type="password" name="p" value="hunter2"><input type=\'password\' value=\'pw2\'>'
                '<input type="text" value="visible"><p>ok</p></body>')
        out = lt.sanitize_html(html)
        for leaked in ("secret", "more", "hunter2", "pw2"):
            self.assertNotIn(leaked, out)
        self.assertIn("«redacted»", out)
        self.assertIn('value="visible"', out)
        self.assertIn("<p>ok</p>", out)

    def test_sanitize_html_masks_tokens_in_markup(self) -> None:
        self.assertNotIn(JWT, lt.sanitize_html(f'<div data-x="{JWT}">hi</div>'))


class PathAndLineTest(unittest.TestCase):
    def test_path_drops_query_and_replaces_what_is_no_name(self) -> None:
        line = lt.network_line("t", "login", "request", "GET",
                               f"https://api.example.test/v1/11111111-1/{'a' * 100}/{JWT}?token=zzz&x=1",
                               "xhr")
        self.assertEqual(line["host"], "api.example.test")
        self.assertEqual(line["path"], "/v1/«id»/«id»/«id»")
        self.assertNotIn("zzz", json.dumps(line))

    def test_the_shared_redaction_cases(self) -> None:
        cases_path = Path(__file__).resolve().parents[2] / "server" / "contracts" / "data" / "urlRedactionCases.json"
        cases = json.loads(cases_path.read_text(encoding="utf-8"))
        self.assertTrue(cases)
        for c in cases["paths"]:
            self.assertEqual(lt.mask_path(c["path"]), c["redacted"], c["what"])
        for c in cases["texts"]:
            self.assertEqual(lt.redact_urls_in(c["text"]), c["redacted"], c["what"])

    def test_a_traceback_holds_no_address(self) -> None:
        out = io.StringIO()
        try:
            raise RuntimeError("Page.goto: Timeout at https://h.test/a/11111111-1?rut=11111111-1")
        except RuntimeError as e:
            with contextlib.redirect_stderr(out):
                lt.print_redacted_traceback(type(e), e, e.__traceback__)
        self.assertIn("Timeout at https://h.test/a/«id»", out.getvalue())
        self.assertNotIn("11111111-1", out.getvalue())

    def test_addresses_inside_a_message(self) -> None:
        self.assertEqual(
            lt.redact_urls_in("page at https://h.test/a/11111111-1?k=1#/my-card. Again"),
            "page at https://h.test/a/«id»#/my-card. Again")

    def test_keys_that_do_not_apply_are_left_out(self) -> None:
        line = lt.network_line("t", None, "failed", "GET", "https://h.test/p", "fetch", failure="net::ERR")
        self.assertEqual(set(line), {"at", "step", "event", "method", "host", "path", "resource_type", "failure"})
        self.assertIsNone(line["step"])

    def test_navigated_keeps_the_fragment_route_not_the_query(self) -> None:
        line = lt.navigated_line("t", "login", "https://h.test/private-home/dashboard?code=abc#/my-card/x?y=1", True)
        self.assertEqual(line["path"], "/private-home/dashboard#/my-card/x")
        self.assertEqual(line["frame"], "main")
        self.assertEqual(lt.navigated_line("t", None, "https://h.test/a", False)["frame"], "sub")

    def test_console_line_masks_cuts_and_drops_the_query(self) -> None:
        line = lt.console_line("t", "error", f"boom {JWT} " + "x" * 3000, "https://h.test/app.js?v=9")
        self.assertEqual(len(line["text"]), lt.CONSOLE_TEXT_MAX)
        self.assertNotIn(JWT, line["text"])
        self.assertEqual(line["url"], "https://h.test/app.js")

    def test_summary_helpers_read_the_network_lines(self) -> None:
        lines = [
            lt.network_line("t", "dashboard", "request", "POST", "https://api-ssff.retailcard.cl/api/consultasaldos", "xhr"),
            lt.network_line("t", "dashboard", "response", "POST", "https://api-ssff.retailcard.cl/api/consultasaldos",
                            "xhr", 500, "text/html"),
            lt.network_line("t", "dashboard", "request", "GET", "https://other.test/consultasaldos", "xhr"),
            lt.network_line("t", "dashboard", "failed", "GET", "https://api-ssff.retailcard.cl/api/otro", "xhr", failure="x"),
            lt.navigated_line("t", "dashboard", "https://api-ssff.retailcard.cl/consultasaldos", True),
        ]
        self.assertEqual(lt.balances_requests(lines, "consultasaldos"),
                         ["POST request", "POST response 500 text/html", "GET request"])
        self.assertEqual(lt.bank_endpoints_seen(lines, "retailcard.cl"), ["consultasaldos", "otro"])


class PageReadsTest(unittest.TestCase):
    def test_no_reader_is_no_selector_and_api_presence_only(self) -> None:
        body = {"cupoutilpesos": "1,00", "cupodisppesos": "2,00", "cupoutildolar": "", "x": "1"}
        reads = {r["figure"]: r for r in lt.page_reads(body)}
        self.assertEqual(list(reads), ["cupo_utilizado_clp", "cupo_disponible_clp", "cupo_utilizado_usd", "cupo_disponible_usd"])
        self.assertEqual(reads["cupo_utilizado_clp"], {"figure": "cupo_utilizado_clp", "api": "present", "page": {"status": "no_selector"}})
        self.assertEqual(reads["cupo_utilizado_usd"]["api"], "missing")
        self.assertEqual(reads["cupo_disponible_usd"]["api"], "missing")
        self.assertNotIn("1,00", json.dumps(reads))
        self.assertTrue(all(r["api"] == "missing" for r in lt.page_reads(None)))

    def test_a_reader_that_raises_is_unreadable_and_never_fails(self) -> None:
        def boom() -> dict[str, Any]:
            raise RuntimeError("selector exploded")

        reads = {r["figure"]: r["page"] for r in lt.page_reads({}, {
            "cupo_utilizado_clp": lambda: {"status": "read", "printed": "$1", "value": 1},
            "cupo_disponible_clp": boom,
            "cupo_utilizado_usd": lambda: {"status": "not_found"},
            "cupo_disponible_usd": lambda: {"status": "weird"},
        })}
        self.assertEqual(reads["cupo_utilizado_clp"]["status"], "read")
        self.assertEqual(reads["cupo_disponible_clp"]["status"], "unreadable")
        self.assertEqual(reads["cupo_utilizado_usd"], {"status": "not_found"})
        self.assertEqual(reads["cupo_disponible_usd"]["status"], "unreadable")


class WriterTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.cfraser = Path(self._tmp.name) / "cfraser"
        self.cfraser.mkdir()
        self.logs: list[str] = []

    def trace(self, stamp: str = "2026-12-11T10-00-00") -> lt.LiderTrace:
        return lt.LiderTrace(self.cfraser, stamp, re.compile(r"noisy"), self.logs.append)

    def test_layout_and_sequence(self) -> None:
        t = self.trace()
        self.assertEqual(t.dir, (self.cfraser / "lider-traces" / "2026-12-11T10-00-00").resolve())
        t.step = "login"
        t.write_call("consultasaldos", "https://api.test/x/consultasaldos?q=1", 200, {"m": f"Bearer {'a' * 20}"})
        t.write_stage(FakePage([FakeFrame("<p>a</p>"), FakeFrame(RuntimeError("detached")), FakeFrame("<p>c</p>")]), "login", True)
        names = sorted(p.name for p in t.dir.iterdir())
        self.assertEqual(names, ["0001-consultasaldos.json.gz", "0002-login-end-frame0.html.gz", "0003-login-end-frame2.html.gz"])
        doc = json.loads(gunzip(t.dir / names[0]))
        self.assertEqual(doc["step"], "login")
        self.assertIsNone(doc["context"])
        self.assertEqual(doc["call"]["url"], "https://api.test/x/consultasaldos")
        self.assertEqual(doc["call"]["endpoint"], "consultasaldos")
        self.assertNotIn("a" * 20, json.dumps(doc))
        self.assertEqual(self.logs, [])

    def test_failed_stage_keeps_html_text_and_a_bounded_screenshot(self) -> None:
        t = self.trace()
        page = FakePage([FakeFrame(f'<input type="password" value="hunter2"><script>{JWT}</script>')])
        t.write_stage(page, "dashboard-revisit", False)
        names = sorted(p.name for p in t.dir.iterdir())
        self.assertEqual(names, ["0001-dashboard-revisit-FAILED-frame0.html.gz", "0002-dashboard-revisit-FAILED.txt.gz",
                                 "0003-dashboard-revisit-FAILED.png"])
        self.assertNotIn("hunter2", gunzip(t.dir / names[0]))
        self.assertEqual(page.screenshot_timeouts, [lt.SCREENSHOT_TIMEOUT_MS])

    def test_jsonl_survives_without_finish(self) -> None:
        t = self.trace()
        t.step = "dashboard"
        t.network_event("request", "GET", "https://a.test/p?secret=1", "document")
        t.network_event("response", "GET", "https://a.test/p?secret=1", "document", 200, "text/html")
        t.network_event("request", "GET", "https://noisy.example/p", "script")
        t.navigated("https://a.test/#/home?x=1", True)
        t.console_event("log", "ignored")
        t.console_event("error", "bad")
        t.console_event("pageerror", "uncaught")
        rows = [json.loads(line) for line in (t.dir / "network.jsonl").read_text().splitlines()]
        self.assertEqual([r["event"] for r in rows], ["request", "response", "navigated"])
        self.assertEqual(rows[1]["status"], 200)
        self.assertEqual(rows[0]["step"], "dashboard")
        self.assertNotIn("secret", (t.dir / "network.jsonl").read_text())
        cons = [json.loads(line) for line in (t.dir / "console.jsonl").read_text().splitlines()]
        self.assertEqual([c["type"] for c in cons], ["error", "pageerror"])

    def test_finish_gzips_the_logs_removes_the_plain_files_and_writes_the_summary(self) -> None:
        t = self.trace()
        t.network_event("request", "GET", "https://a.test/p", "document")
        t.console_event("error", "bad")
        t.finish({"ok": True, "stamp": "s"})
        names = sorted(p.name for p in t.dir.iterdir())
        self.assertEqual(names, ["console.jsonl.gz", "network.jsonl.gz", "summary.json"])
        self.assertEqual(json.loads(gunzip(t.dir / "network.jsonl.gz").splitlines()[0])["path"], "/p")
        summary = json.loads((t.dir / "summary.json").read_text())
        self.assertEqual(summary, {"ok": True, "stamp": "s", "files": 2})

    def test_failed_run_gets_the_mark_and_a_missing_balance_can_force_it(self) -> None:
        a = self.trace("a")
        a.finish({"ok": False, "reason": "boom"})
        self.assertTrue((a.dir / "FAILED").exists())
        b = self.trace("b")
        b.finish({"ok": True}, failed=True)
        self.assertTrue((b.dir / "FAILED").exists())
        c = self.trace("c")
        c.finish({"ok": True})
        self.assertFalse((c.dir / "FAILED").exists())

    def test_retention_is_7_days_and_60_when_failed(self) -> None:
        now = 1_800_000_000.0
        ok_run, failed_run, fresh = self.trace("old-ok"), self.trace("old-failed"), self.trace("fresh")
        ok_run.finish({"ok": True})
        failed_run.finish({"ok": False})

        def age(t: lt.LiderTrace, days: float) -> None:
            assert t.dir
            os.utime(t.dir, (now - days * DAY, now - days * DAY))

        age(ok_run, 8)
        age(failed_run, 30)
        age(fresh, 1)
        self.assertEqual(lt.prune_traces(self.cfraser, now), ["old-ok"])
        age(failed_run, 61)
        self.assertEqual(lt.prune_traces(self.cfraser, now), ["old-failed"])
        assert fresh.dir
        self.assertTrue(fresh.dir.exists())
        self.assertEqual(lt.prune_traces(self.cfraser / "nowhere", now), [])

    def test_a_folder_outside_cfraser_is_refused(self) -> None:
        with self.assertRaises(ValueError):
            self.trace("../../escape")
        with self.assertRaises(ValueError):
            lt.assert_inside(self.cfraser, Path(self._tmp.name) / "elsewhere")
        off = lt.LiderTrace.open(self.cfraser, "../../escape", None, self.logs.append)
        self.assertFalse(off.enabled)
        self.assertTrue(any("trace skipped" in m for m in self.logs))
        off.network_event("request", "GET", "https://a.test/", None)
        off.finish({"ok": True})
        self.assertFalse((Path(self._tmp.name) / "escape").exists())

    def test_a_write_error_never_raises(self) -> None:
        t = self.trace()
        assert t.dir
        for child in t.dir.iterdir():
            child.unlink()
        t.dir.rmdir()  # every later write now fails
        t.network_event("request", "GET", "https://a.test/", "document")
        t.navigated("https://a.test/", True)
        t.console_event("error", "x")
        t.write_call("e", "https://a.test/e", 200, {})
        t.write_stage(FakePage([FakeFrame("<p/>")], RuntimeError("shot")), "login", False)
        t.finish({"ok": False})
        self.assertTrue(any(m.startswith("[lider] trace skipped (") for m in self.logs))

    def test_a_screenshot_error_keeps_the_rest(self) -> None:
        t = self.trace()
        t.write_stage(FakePage([FakeFrame("<p>x</p>")], RuntimeError("Timeout 15000ms exceeded")), "login", False)
        self.assertEqual(sorted(p.name for p in t.dir.iterdir()),
                         ["0001-login-FAILED-frame0.html.gz", "0002-login-FAILED.txt.gz"])
        self.assertTrue(any("screenshot" in m for m in self.logs))


if __name__ == "__main__":
    unittest.main()
