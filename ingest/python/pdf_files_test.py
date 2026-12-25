#!/usr/bin/env python3
"""PDF file names against `server/contracts/data/pdfFileNameCases.json` (the table
`server/contracts/src/formats/pdfFileName.test.ts` asserts too), and the folder listing."""
from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPT_DIR))

import pdf_files as mod  # noqa: E402

CASES = SCRIPT_DIR.parent.parent / "server" / "contracts" / "data" / "pdfFileNameCases.json"


class PdfFilesTest(unittest.TestCase):
    def test_every_shared_case(self) -> None:
        cases = json.loads(CASES.read_text(encoding="utf-8"))["cases"]
        self.assertTrue(cases)
        for case in cases:
            with self.subTest(case["name"]):
                self.assertEqual(mod.is_pdf_name(case["name"]), case["expect"])

    def test_a_folder_lists_its_pdfs_whatever_the_case_of_the_extension(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for name in ("b.PDF", "a.pdf", "c.Pdf", "notes.txt"):
                (root / name).write_bytes(b"x")
            (root / "folder.pdf").mkdir()
            (root / "sub").mkdir()
            (root / "sub" / "d.PDF").write_bytes(b"x")
            self.assertEqual([p.name for p in mod.pdf_files(root)], ["a.pdf", "b.PDF", "c.Pdf"])
            self.assertEqual([p.name for p in mod.pdf_files(root, recursive=True)], ["a.pdf", "b.PDF", "c.Pdf", "d.PDF"])


if __name__ == "__main__":
    unittest.main()
