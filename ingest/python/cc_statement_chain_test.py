#!/usr/bin/env python3
"""The successor-opening check against `server/contracts/data/ccStatementChainCases.json` (the table
`server/src/cards/statementChain.test.ts` asserts too) — synthetic statements only."""
from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPT_DIR))

import cc_statement_chain as mod  # noqa: E402

CASES = SCRIPT_DIR.parent.parent / "server" / "contracts" / "data" / "ccStatementChainCases.json"


def _statement(name: str, ym: str, opening, lines: int, *, group: str = "INTL", currency: str = "usd", family: str = "international"):
    y, m = (int(x) for x in ym.split("-"))
    prev = f"23/12/{y - 1}" if m == 1 else f"23/{m - 1:02d}/{y}"
    meta = {"source_pdf": name, "currency": currency, "statement_date": f"22/{m:02d}/{y}", "period_from": prev, "period_to": f"22/{m:02d}/{y}"}
    return mod.chain_statement(meta, card_group=group, family=family, opening_minor=opening, lines_minor=lines)


class SharedChainCasesTest(unittest.TestCase):
    def test_every_case(self) -> None:
        cases = json.loads(CASES.read_text(encoding="utf-8"))["cases"]
        self.assertTrue(cases)
        for case in cases:
            with self.subTest(case=case["name"]):
                self.assertEqual(mod.chain_verdict(case["s"], case["t"]), case["verdict"])


class BrokenChainsTest(unittest.TestCase):
    def test_names_the_statement_whose_successor_opens_with_another_balance(self) -> None:
        march = _statement("march.pdf", "2037-03", 2000, -1001)
        april = _statement("april.pdf", "2037-04", 1000, 500)
        self.assertEqual(
            mod.broken_chains([march], [march, april]),
            [{"statement": "march.pdf", "successor": "april.pdf", "currency": "usd", "opening_minor": 2000, "lines_minor": -1001, "successor_opening_minor": 1000}],
        )

    def test_a_chain_that_closes_or_has_no_proved_successor_breaks_nothing(self) -> None:
        march = _statement("march.pdf", "2037-03", 2000, -1001)
        self.assertEqual(mod.broken_chains([march], [march, _statement("april.pdf", "2037-04", 999, 500)]), [])
        # A month missing, another currency, another card group, a successor printing no opening.
        self.assertEqual(mod.broken_chains([march], [march, _statement("may.pdf", "2037-05", 1, 0)]), [])
        self.assertEqual(mod.broken_chains([march], [march, _statement("april-clp.pdf", "2037-04", 1, 0, currency="clp")]), [])
        self.assertEqual(mod.broken_chains([march], [march, _statement("april-b.pdf", "2037-04", 1, 0, group="B")]), [])
        self.assertEqual(mod.broken_chains([march], [march, _statement("april.pdf", "2037-04", None, 0)]), [])
        # A national statement's opening is no running balance.
        national = _statement("national.pdf", "2037-03", 2000, -1001, family="national")
        self.assertEqual(mod.broken_chains([national], [national, _statement("april.pdf", "2037-04", 1, 0)]), [])


if __name__ == "__main__":
    unittest.main()
