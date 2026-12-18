"""The receipt parser's driver: an unreadable receipt fails only itself, is recorded beside it and
is not read again until its text, the parser or a retry changes it. Synthetic texts only.

  python3 ingest/python/parse_grocery_receipts_test.py
"""
from __future__ import annotations

import importlib.util
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

SCRIPT_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPT_DIR))

from grocery_receipt_parse_test import STORE_PDF_TEXT  # noqa: E402
from grocery_receipt_text import OCR_ENGINE, OCR_ENGINE_VERSION, sha256_file  # noqa: E402

_spec = importlib.util.spec_from_file_location("parse_grocery_receipts", SCRIPT_DIR / "parse-grocery-receipts.py")
assert _spec and _spec.loader
driver = importlib.util.module_from_spec(_spec)
sys.modules["parse_grocery_receipts"] = driver  # dataclasses look their module up
_spec.loader.exec_module(driver)


def stage_photo(root: Path, name: str, text: str) -> Path:
    """A staged photo whose OCR is already cached, so the engine never runs."""
    d = root / name
    d.mkdir(parents=True)
    image = d / "receipt.jpg"
    image.write_bytes(name.encode())
    (d / "meta.json").write_text(json.dumps({"source": "photo", "source_key": name, "original_file": "receipt.jpg"}))
    (d / "ocr.json").write_text(json.dumps({
        "engine": OCR_ENGINE, "engine_version": OCR_ENGINE_VERSION,
        "source_sha256": sha256_file(image), "width": 10, "height": 10, "blocks": [],
    }))
    (d / "ocr.txt").write_text(text)
    return d


def run(root: Path, *extra: str) -> tuple[int, dict]:
    report = root.parent / "report.json"
    argv = ["parse-grocery-receipts.py", "--lider-root", str(root.parent / "none"), "--generic-root", str(root),
            "--report", str(report), *extra]
    with mock.patch.object(sys, "argv", argv), mock.patch("builtins.print"):
        code = driver.main()
    return code, json.loads(report.read_text())


class DriverTest(unittest.TestCase):
    def test_an_unreadable_receipt_fails_only_itself(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "staged"
            good = stage_photo(root, "a-good", STORE_PDF_TEXT)
            bad = stage_photo(root, "b-bad", "a photo of a cat\n")

            code, report = run(root)
            self.assertEqual(code, 0)
            self.assertTrue((good / "parsed.json").is_file())
            self.assertFalse((good / driver.ERROR_FILE).exists())
            self.assertFalse((bad / "parsed.json").exists())
            self.assertEqual([f["dir"] for f in report["new_failures"]], ["b-bad"])
            record = json.loads((bad / driver.ERROR_FILE).read_text())
            self.assertIn("no issuer RUT", record["error"])
            self.assertEqual((record["parser_version"], record["failure_code"]), (driver.PARSER_VERSION, "unknown_layout"))
            self.assertEqual(report["new_failures"][0]["failure_code"], "unknown_layout")

            # The same text fails the same way: a known failure, not a new one.
            code, report = run(root)
            self.assertEqual((code, report["new_failures"]), (0, []))
            self.assertEqual([(f["dir"], f["failure_code"]) for f in report["known_failures"]], [("b-bad", "unknown_layout")])

            # A corrected text is read again; once it parses, the failure is gone.
            (bad / "ocr.corrected.txt").write_text(STORE_PDF_TEXT.replace("000000000001", "000000000002"))
            code, report = run(root)
            self.assertEqual((code, report["new_failures"], report["known_failures"]), (0, [], []))
            self.assertTrue((bad / "parsed.json").is_file())
            self.assertFalse((bad / driver.ERROR_FILE).exists())

    def test_removing_the_record_retries_and_a_failure_removes_a_stale_parse(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "staged"
            d = stage_photo(root, "a-receipt", STORE_PDF_TEXT)
            run(root)
            self.assertTrue((d / "parsed.json").is_file())
            (d / "ocr.corrected.txt").write_text("not a receipt\n")
            _, report = run(root)
            self.assertEqual([f["dir"] for f in report["new_failures"]], ["a-receipt"])
            self.assertFalse((d / "parsed.json").exists())
            (d / driver.ERROR_FILE).unlink()  # the app's «retry»
            _, report = run(root)
            self.assertEqual([f["dir"] for f in report["new_failures"]], ["a-receipt"])

    def test_a_failure_recorded_by_an_older_parser_is_read_again_for_its_code(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "staged"
            bad = stage_photo(root, "a-bad", "a photo of a cat\n")
            run(root)
            record = json.loads((bad / driver.ERROR_FILE).read_text())
            old = {k: v for k, v in record.items() if k != "failure_code"} | {"parser_version": 5}
            (bad / driver.ERROR_FILE).write_text(json.dumps(old))
            _, report = run(root)
            self.assertEqual([(f["dir"], f["failure_code"]) for f in report["new_failures"]], [("a-bad", "unknown_layout")])
            self.assertEqual(json.loads((bad / driver.ERROR_FILE).read_text())["parser_version"], driver.PARSER_VERSION)

    def test_a_tool_error_stops_the_run(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "staged"
            stage_photo(root, "a-receipt", STORE_PDF_TEXT)

            def broken(*_a: object) -> tuple[str, str]:
                raise driver.ReceiptToolError("swiftc not found")

            with mock.patch.object(driver, "text_for_document", broken), mock.patch("sys.stderr"):
                code, report = run(root)
            self.assertEqual((code, report["new_failures"]), (1, []))


if __name__ == "__main__":
    unittest.main()
