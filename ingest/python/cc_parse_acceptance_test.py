#!/usr/bin/env python3
"""Accepted statement parses — synthetic files only."""
from __future__ import annotations

import importlib.util
import json
import subprocess
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock
from typing import Any, Dict, List

_TMP = tempfile.TemporaryDirectory()
CACHE_DIR = Path(_TMP.name) / "cache"
os.environ["CC_PARSE_CACHE_DIR"] = str(CACHE_DIR)
# Synthetic card registry (see ccCardsFixture.json) — never the personal cfraser/cc-cards.json.
os.environ["NW_TRACKER_CC_CARDS"] = str(
    Path(__file__).resolve().parents[2] / "server" / "src" / "test" / "ccCardsFixture.json"
)

SCRIPT = Path(__file__).resolve().parent / "parse-cc-statement-pdfs.py"
spec = importlib.util.spec_from_file_location("parse_cc_statement_pdfs_acceptance", SCRIPT)
mod = importlib.util.module_from_spec(spec)
assert spec.loader is not None
sys.modules["parse_cc_statement_pdfs_acceptance"] = mod
spec.loader.exec_module(mod)

import cc_parse_acceptance as acceptance  # noqa: E402


def _payload(pdf: Path, lines: List[Dict[str, Any]]) -> Dict[str, Any]:
    return {
        "source_pdf": pdf.name,
        "card_group": "A",
        "effective_group": "A",
        "parser": "compact",
        "meta": {"statement_date": "20/01/2031", "card_last4": "0001", "period_from": "21/12/2030", "period_to": "20/01/2031"},
        "parsed": lines,
        "full": "synthetic text",
        "layout": "",
    }


LINE_A = {"merchant": "SYNTHETIC SHOP", "amount_clp": 1000, "fecha": "05/01/2031"}
LINE_B = {"merchant": "SYNTHETIC CAFE", "amount_clp": 2500, "fecha": "07/01/2031"}


class AcceptedParseTest(unittest.TestCase):
    def setUp(self) -> None:
        self._work = tempfile.TemporaryDirectory()
        self.pdfs = Path(self._work.name) / "statements"
        self.pdfs.mkdir()
        self.pdf = self.pdfs / "2031-01-20 estado de cuenta tarjeta 0001.pdf"
        self.pdf.write_bytes(os.urandom(32))
        self.csv = Path(self._work.name) / "parsed.csv"
        self.csv.write_text("rows of the run\n", encoding="utf-8")
        self.parses: List[Path] = []
        self._parse_one_pdf = mod.parse_one_pdf

    def tearDown(self) -> None:
        mod.parse_one_pdf = self._parse_one_pdf
        for name in ("accepted.json", "parse-manifest.json"):
            (CACHE_DIR / name).unlink(missing_ok=True)
        self._work.cleanup()

    def _accept_run(self, version: str, lines: List[Dict[str, Any]]) -> str:
        """One parser run at `version` followed by a successful import."""
        pdf_hash = mod.save_parse_cache(self.pdf, version, _payload(self.pdf, lines))
        acceptance.write_manifest(
            CACHE_DIR, self.csv, [{"pdf_sha256": pdf_hash, "parser_version": version, "source_pdf": self.pdf.name}]
        )
        acceptance.accept_manifest(CACHE_DIR)
        return pdf_hash

    def test_a_parse_not_yet_accepted_is_read_again_by_a_new_parser(self) -> None:
        mod.save_parse_cache(self.pdf, "v1", _payload(self.pdf, [LINE_A]))
        accepted = acceptance.load_accepted(CACHE_DIR)
        self.assertIsNotNone(mod.load_parse_cache(self.pdf, "v1", accepted))
        self.assertIsNone(mod.load_parse_cache(self.pdf, "v2", accepted))

    def test_an_accepted_parse_is_kept_by_a_new_parser(self) -> None:
        self._accept_run("v1", [LINE_A])
        kept = mod.load_parse_cache(self.pdf, "v2", acceptance.load_accepted(CACHE_DIR))
        assert kept is not None
        self.assertEqual(kept["parser_version"], "v1")
        self.assertEqual(kept["parsed"], [LINE_A])

    def test_an_accepted_parse_whose_entry_is_another_reading_fails_naming_it(self) -> None:
        self._accept_run("v1", [LINE_A])
        # The accepted reading was overwritten by another one: the record is gone, never re-read.
        mod.save_parse_cache(self.pdf, "v2", _payload(self.pdf, [LINE_A, LINE_B]))
        for version in ("v2", "v3"):
            with self.assertRaisesRegex(mod.AcceptedReadingUnreadable, "is not its accepted parse"):
                mod.load_parse_cache(self.pdf, version, acceptance.load_accepted(CACHE_DIR))

    def test_an_accepted_parse_whose_entry_is_corrupt_fails_naming_it(self) -> None:
        pdf_hash = self._accept_run("v1", [LINE_A])
        entry = mod.parse_cache_file_path(pdf_hash)
        entry.write_text('{"parser_version": "v1", "pdf_sha', encoding="utf-8")
        with self.assertRaisesRegex(mod.AcceptedReadingUnreadable, f"{pdf_hash}.json is unreadable"):
            mod.load_parse_cache(self.pdf, "v2", acceptance.load_accepted(CACHE_DIR))
        entry.unlink()
        with self.assertRaisesRegex(mod.AcceptedReadingUnreadable, "is unreadable"):
            mod.load_parse_cache(self.pdf, "v2", acceptance.load_accepted(CACHE_DIR))

    def test_a_corrupt_entry_no_acceptance_names_is_a_miss(self) -> None:
        pdf_hash = mod.save_parse_cache(self.pdf, "v1", _payload(self.pdf, [LINE_A]))
        mod.parse_cache_file_path(pdf_hash).write_text("{", encoding="utf-8")
        self.assertIsNone(mod.load_parse_cache(self.pdf, "v1", {}))

    def test_a_cache_entry_is_written_whole(self) -> None:
        pdf_hash = mod.save_parse_cache(self.pdf, "v1", _payload(self.pdf, [LINE_A]))
        names = [p.name for p in mod.PARSE_CACHE_PER_PDF_DIR.iterdir() if pdf_hash in p.name]
        self.assertEqual(names, [f"{pdf_hash}.json"])

    def test_nothing_is_accepted_when_the_csv_changed_after_the_run(self) -> None:
        pdf_hash = mod.save_parse_cache(self.pdf, "v1", _payload(self.pdf, [LINE_A]))
        acceptance.write_manifest(
            CACHE_DIR, self.csv, [{"pdf_sha256": pdf_hash, "parser_version": "v1", "source_pdf": self.pdf.name}]
        )
        self.csv.write_text("another run's rows\n", encoding="utf-8")
        with self.assertRaises(RuntimeError):
            acceptance.accept_manifest(CACHE_DIR)
        self.assertEqual(acceptance.load_accepted(CACHE_DIR), {})

    def test_force_reparse_never_reads_an_accepted_parse_again(self) -> None:
        self._accept_run("v1", [LINE_A])
        accepted = acceptance.load_accepted(CACHE_DIR)
        kept = mod.load_parse_cache(self.pdf, "v2", accepted, force=True)
        assert kept is not None
        self.assertEqual(kept["parsed"], [LINE_A])

    def test_force_reparse_reads_a_parse_no_acceptance_names(self) -> None:
        # Read by v2, never imported: not accepted.
        mod.save_parse_cache(self.pdf, "v2", _payload(self.pdf, [LINE_A, LINE_B]))
        self.assertIsNotNone(mod.load_parse_cache(self.pdf, "v2", {}))
        self.assertIsNone(mod.load_parse_cache(self.pdf, "v2", {}, force=True))

    def test_is_accepted_names_the_entry_version(self) -> None:
        pdf_hash = self._accept_run("v1", [LINE_A])
        accepted = acceptance.load_accepted(CACHE_DIR)
        self.assertTrue(acceptance.is_accepted({"pdf_sha256": pdf_hash, "parser_version": "v1"}, accepted))
        self.assertFalse(acceptance.is_accepted({"pdf_sha256": pdf_hash, "parser_version": "v2"}, accepted))
        self.assertFalse(acceptance.is_accepted({"pdf_sha256": "f" * 64, "parser_version": "v1"}, accepted))


class ReparseTest(unittest.TestCase):
    """`--reparse`: a named PDF's acceptance is dropped, its accepted entry kept aside, and the PDF
    read again (a new statement imported with a misread, after the parser fix)."""

    def setUp(self) -> None:
        self._work = tempfile.TemporaryDirectory()
        self.pdfs = Path(self._work.name) / "statements"
        (self.pdfs / "0001" / "clp").mkdir(parents=True)
        self.pdf = self.pdfs / "0001" / "clp" / "2031-01-20 estado de cuenta tarjeta 0001.pdf"
        self.pdf.write_bytes(os.urandom(32))
        self.csv = Path(self._work.name) / "parsed.csv"
        self.saved = {k: getattr(mod, k) for k in ("parse_one_pdf", "is_readable_cc_statement_text", "peek_pdf_text", "ensure_readable_for_parse")}
        self.reads: List[Path] = []

    def tearDown(self) -> None:
        for k, v in self.saved.items():
            setattr(mod, k, v)
        (CACHE_DIR / "accepted.json").unlink(missing_ok=True)
        self._work.cleanup()

    def _fake_parse(self, card_group: str, pdf: Path, *, cc_root: Any = None) -> Any:
        self.reads.append(pdf)
        meta = {"statement_date": "20/01/2031", "card_last4": "0001", "period_from": "21/12/2030", "period_to": "20/01/2031"}
        return [], {"parser": "compact", "pdf_path": str(pdf), "source_pdf": pdf.name, "meta": meta,
                    "parsed": [], "full": "fixed reading", "layout": ""}

    def _main(self, *args: str) -> int:
        mod.parse_one_pdf = self._fake_parse
        env = {"CFRASER_PDFS_DIR": str(self.pdfs), "CC_PARSE_OUTPUT_CSV": str(self.csv)}
        with mock.patch.dict(os.environ, env), mock.patch.object(sys, "argv", ["parse", "--no-reconcile", *args]):
            return mod.main()

    def test_reparse_drops_the_acceptance_keeps_the_old_entry_and_reads_again(self) -> None:
        pdf_hash = mod.save_parse_cache(self.pdf, "v1", _payload(self.pdf, [LINE_A]))
        acceptance.save_accepted(CACHE_DIR, {pdf_hash: {"parser_version": "v1", "source_pdf": self.pdf.name}})
        mod.is_readable_cc_statement_text = lambda _t: True
        mod.peek_pdf_text = lambda _p: "statement text"
        self.assertEqual(self._main(f"--reparse={self.pdf.name}"), 0)
        self.assertEqual(self.reads, [self.pdf])
        self.assertEqual(acceptance.load_accepted(CACHE_DIR), {})
        kept = json.loads((CACHE_DIR / "superseded" / f"{pdf_hash}.v1.json").read_text(encoding="utf-8"))
        self.assertEqual(kept["parsed"], [LINE_A])
        fresh = json.loads(mod.parse_cache_file_path(pdf_hash).read_text(encoding="utf-8"))
        self.assertEqual(fresh["parser_version"], mod.parser_cache_version())
        self.assertEqual(fresh["full"], "fixed reading")

    def test_without_reparse_the_accepted_parse_is_served(self) -> None:
        pdf_hash = mod.save_parse_cache(self.pdf, "v1", _payload(self.pdf, [LINE_A]))
        acceptance.save_accepted(CACHE_DIR, {pdf_hash: {"parser_version": "v1", "source_pdf": self.pdf.name}})
        self.assertEqual(self._main(), 0)
        self.assertEqual(self.reads, [])

    def test_a_reading_made_for_another_issuer_is_read_again_or_fails_when_accepted(self) -> None:
        # The job's card group (this name: Santander) is the issuer; a cached BCI reading of the same
        # bytes (an upload to the wrong card shares the cache) is not this statement's.
        mod.is_readable_cc_statement_text = lambda _t: True
        mod.peek_pdf_text = lambda _p: "statement text"
        pdf_hash = mod.save_parse_cache(self.pdf, mod.parser_cache_version(), {**_payload(self.pdf, [LINE_A]), "card_group": "BCI"})
        self.assertEqual(self._main(), 0)
        self.assertEqual(self.reads, [self.pdf])
        mod.save_parse_cache(self.pdf, "v1", {**_payload(self.pdf, [LINE_A]), "card_group": "BCI"})
        acceptance.save_accepted(CACHE_DIR, {pdf_hash: {"parser_version": "v1", "source_pdf": self.pdf.name}})
        self.reads.clear()
        self.assertEqual(self._main(), 1)
        self.assertEqual(self.reads, [])

    def test_reparse_by_path_matches_that_job_only(self) -> None:
        jobs = [("A", self.pdf), ("A", self.pdfs / "other" / self.pdf.name)]
        matched, unknown = mod.reparse_targets([str(self.pdf), "0001/clp/" + self.pdf.name, "nope.pdf"], jobs, self.pdfs)
        self.assertEqual(matched, [self.pdf])
        self.assertEqual(unknown, ["nope.pdf"])
        matched, _ = mod.reparse_targets([self.pdf.name], jobs, self.pdfs)
        self.assertEqual(matched, [p for _g, p in jobs])

    def test_a_reparse_naming_no_pdf_fails_the_run(self) -> None:
        self.assertEqual(self._main("--reparse=nope.pdf"), 2)
        self.assertEqual(self.reads, [])

    def test_a_side_run_names_an_unreadable_pdf_last(self) -> None:
        # As the statement upload runs it: one text-less file alone in a folder, output piped.
        upload = Path(self._work.name) / "upload"
        upload.mkdir()
        (upload / "scan.pdf").write_bytes(b"%PDF-1.4 no text layer")
        env = {**os.environ, "CFRASER_PDFS_DIR": str(upload), "CC_PARSE_OUTPUT_CSV": str(upload / "parsed.csv")}
        run = subprocess.run([sys.executable, str(SCRIPT)], env=env, capture_output=True, text=True)
        self.assertEqual(run.returncode, 1, run.stdout + run.stderr)
        last = run.stdout.strip().splitlines()[-1]
        self.assertTrue(last.startswith("# FAIL unreadable:"), last)
        self.assertIn("scan.pdf", last)


class WithheldStatementRunTest(unittest.TestCase):
    """A corpus run holds every new reading to its printed totals: a reading with no rows or too few
    is withheld, left out of the manifest, and the run goes on (synthetic)."""

    TEXT = "2. PERIODO ACTUAL\n1. TOTAL OPERACIONES $ 250.000\nSANTIAGO 05/01/2031 TIENDA UNO $ 150.000"
    META = {"statement_date": "20/01/2031", "card_last4": "4141", "period_from": "21/12/2030", "period_to": "20/01/2031"}
    LINE = {"merchant": "TIENDA UNO", "amount_clp": 150000, "fecha": "05/01/2031", "layout": "wide_master_simple",
            "description_raw": "SANTIAGO 05/01/2031 TIENDA UNO $ 150.000"}

    def setUp(self) -> None:
        self._work = tempfile.TemporaryDirectory()
        self.root = Path(self._work.name)
        self.pdfs = self.root / "statements"
        (self.pdfs / "4141" / "clp").mkdir(parents=True)
        self.empty = self.pdfs / "4141" / "clp" / "2031-01-20 estado de cuenta tarjeta 4141.pdf"
        self.short = self.pdfs / "4141" / "clp" / "2031-02-20 estado de cuenta tarjeta 4141.pdf"
        for pdf in (self.empty, self.short):
            pdf.write_bytes(os.urandom(32))
        self.saved = {k: getattr(mod, k) for k in ("parse_one_pdf", "is_readable_cc_statement_text", "peek_pdf_text", "CFRASER_DIR")}

    def tearDown(self) -> None:
        for k, v in self.saved.items():
            setattr(mod, k, v)
        for name in ("accepted.json", "parse-manifest.json"):
            (CACHE_DIR / name).unlink(missing_ok=True)
        self._work.cleanup()

    def _fake_parse(self, card_group: str, pdf: Path, *, cc_root: Any = None) -> Any:
        meta = {**self.META, "statement_date": "20/02/2031", "period_to": "20/02/2031"} if pdf == self.short else self.META
        parsed = [self.LINE] if pdf == self.short else []
        source = f"{pdf.stem} read.pdf"
        rows = mod.rows_from_parse_payload(effective_group="A", source_pdf=source, meta=meta, parsed=parsed)
        return rows, {"parser": "compact", "pdf_path": str(pdf), "source_pdf": source, "meta": meta, "parsed": parsed,
                      "full": self.TEXT, "layout": self.TEXT, "issuer": mod.ISSUER_SANTANDER}

    def test_no_rows_or_a_short_reading_under_a_printed_total_is_withheld(self) -> None:
        mod.parse_one_pdf = self._fake_parse
        mod.is_readable_cc_statement_text = lambda _t: True
        mod.peek_pdf_text = lambda _p: self.TEXT
        mod.CFRASER_DIR = self.root
        with mock.patch.dict(os.environ, {"CFRASER_PDFS_DIR": str(self.pdfs)}), mock.patch.object(sys, "argv", ["parse"]):
            self.assertEqual(mod.main(), 0)
        results = [json.loads(l) for l in (self.root / "cc-statements-parse-reconciliation.jsonl").read_text(encoding="utf-8").splitlines()]
        self.assertEqual(sorted((r["source_pdf"], r["withheld"]) for r in results), [
            (f"{self.empty.stem} read.pdf", True), (f"{self.short.stem} read.pdf", True),
        ])
        self.assertEqual(json.loads((CACHE_DIR / "parse-manifest.json").read_text(encoding="utf-8"))["entries"], [])


class BootstrapTest(unittest.TestCase):
    def test_bootstrap_accepts_each_entry_at_its_own_version_once(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            cache = Path(tmp)
            per_pdf = acceptance.per_pdf_dir(cache)
            per_pdf.mkdir()
            for pdf_hash, version in (("a" * 64, "v1"), ("b" * 64, "v2")):
                (per_pdf / f"{pdf_hash}.json").write_text(
                    json.dumps({"pdf_sha256": pdf_hash, "parser_version": version, "source_pdf": "x.pdf"}),
                    encoding="utf-8",
                )
            self.assertEqual(acceptance.bootstrap_accept_cache(cache), 2)
            accepted = acceptance.load_accepted(cache)
            self.assertEqual(accepted["a" * 64]["parser_version"], "v1")
            self.assertEqual(accepted["b" * 64]["parser_version"], "v2")
            with self.assertRaises(RuntimeError):
                acceptance.bootstrap_accept_cache(cache)


if __name__ == "__main__":
    unittest.main()
