#!/usr/bin/env python3
from __future__ import annotations

import importlib.util
import os
import sys
import unittest
from pathlib import Path

# Synthetic card registry (see ccCardsFixture.json) — never the personal cfraser/cc-cards.json.
os.environ["NW_TRACKER_CC_CARDS"] = str(
    Path(__file__).resolve().parents[2] / "server" / "src" / "test" / "ccCardsFixture.json"
)

SCRIPT = Path(__file__).resolve().parent / "cc_statement_pdf_paths.py"
spec = importlib.util.spec_from_file_location("cc_paths", SCRIPT)
mod = importlib.util.module_from_spec(spec)
assert spec.loader is not None
sys.modules["cc_paths"] = mod
spec.loader.exec_module(mod)


class CcStatementPdfPathsTest(unittest.TestCase):
    def test_dest_path_layout(self) -> None:
        root = Path("/tmp/cc-test-root")
        dest = mod.cc_dest_path(
            root, "4141", True, "2026-03-26 estado de cuenta tarjeta usd 4141"
        )
        self.assertEqual(
            dest,
            root / "4141" / "usd" / "2026-03-26 estado de cuenta tarjeta usd 4141.pdf",
        )

    def test_dest_path_predecessor_card_uses_successor_folder(self) -> None:
        root = Path("/tmp/cc-test-root")
        dest = mod.cc_dest_path(
            root, "4114", True, "2018-02-22 estado de cuenta tarjeta usd 4114"
        )
        self.assertEqual(
            dest,
            root / "4141" / "usd" / "2018-02-22 estado de cuenta tarjeta usd 4114.pdf",
        )


if __name__ == "__main__":
    unittest.main()
