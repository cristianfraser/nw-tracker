#!/usr/bin/env python3
"""The foreign-currency cartola on synthetic pages (`cartola_pdf_fixture.foreign_page`).

  python3 ingest/python/foreign_checking_cartola_test.py
"""
from __future__ import annotations

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import cartola_pdf_fixture as fx  # noqa: E402
from foreign_checking_cartola import parse_foreign_cartola  # noqa: E402
from shared_schema import load_schema, validate  # noqa: E402

# October: opens at 200,00; a wire of 1.500,25, a fee of 10,00 and a cash withdrawal of 1.490,25.
CARGOS = ("Cheques o Cargos", [("", "15/10", 1000, "Agencia Uno", "Cargo de prueba"), ("", "20/10", 149025, "Agencia Do", "Giro de prueba")])
ABONOS = ("Depositos o Abonos", [("7000001", "14/10", 150025, "Agencia. T", "Rec Or de Pago 000000000042")])
DAILY = [("14/10", 170025), ("15/10", 169025), ("20/10", 20000)]
TOTALS = [20000, 0, 150025, 0, 150025, 0, 20000]


def parse(*, sections=(CARGOS, ABONOS), daily=DAILY, totals=TOTALS, desde="30/09/2026", hasta="30/10/2026", pages=None, mail=False, **page):
    if mail:
        grid = pages or [fx.foreign_mail_page(list(sections), [cents for _, cents in daily], **page)]
    else:
        grid = pages or [fx.foreign_page(list(sections), list(daily), **page)]
    text = fx.foreign_layout_text(account="0-051-00-00000-1", number="3", desde=desde, hasta=hasta, totals=list(totals))
    return parse_foreign_cartola(text, [fx.words_from_grid(g) for g in grid], "synthetic.pdf")


class ForeignCartolaTest(unittest.TestCase):
    def assertRefused(self, reason: str, **kw) -> None:
        entry = parse(**kw)
        self.assertEqual((entry["parse_status"], entry["days"]), ("error", []))
        self.assertIn(reason, entry["parse_error"])

    def test_rows_take_their_sections_sign_and_their_day(self) -> None:
        entry = parse()
        self.assertEqual((entry["parse_status"], entry["parse_error"]), ("ok", None))
        self.assertEqual((entry["account_number"], entry["cartola_no"]), ("005100000001", "3"))
        self.assertEqual((entry["period_from"], entry["period_to"]), ("2026-09-30", "2026-10-30"))
        self.assertEqual((entry["opening_balance"], entry["closing_balance"]), (200.0, 200.0))
        self.assertEqual([(d["dates"], d["closing_balance"]) for d in entry["days"]], [(["2026-10-14"], 1700.25), (["2026-10-15"], 1690.25), (["2026-10-20"], 200.0)])
        self.assertEqual(
            entry["days"][0]["movements"],
            [{"amount": 1500.25, "branch": "Agencia. T", "description": "Rec Or de Pago 000000000042", "document_no": "7000001"}],
        )
        self.assertEqual([m["amount"] for d in entry["days"][1:] for m in d["movements"]], [-10.0, -1490.25])

    def test_a_period_of_years_leaves_every_date_a_row_can_be(self) -> None:
        entry = parse(desde="20/10/2024")
        self.assertEqual([d["dates"] for d in entry["days"]], [["2025-10-14", "2026-10-14"], ["2025-10-15", "2026-10-15"], ["2024-10-20", "2025-10-20", "2026-10-20"]])

    def test_a_table_continued_under_its_repeated_header(self) -> None:
        whole = fx.foreign_page([CARGOS, ABONOS], DAILY)
        entry = parse(pages=[whole[:5], [whole[0], whole[1], *whole[5:]]])
        self.assertEqual((entry["parse_status"], entry["parse_error"]), ("ok", None))
        self.assertEqual(sum(len(d["movements"]) for d in entry["days"]), 3)

    def test_what_does_not_add_up_is_refused(self) -> None:
        self.assertRefused("abonos: the rows add up to", totals=[20000, 0, 150000, 0, 150025, 0, 19975])
        self.assertRefused("do not give SALDO FINAL", totals=[*TOTALS[:6], 20001])
        self.assertRefused("14/10: the rows give a balance", daily=[("14/10", 170000), *DAILY[1:]])
        self.assertRefused("prints no balance for 15/10", daily=[DAILY[0], ("20/10", 20000)])
        self.assertRefused("twice", daily=[*DAILY, ("14/10", 20000)])
        self.assertRefused("not a date of the period", desde="16/10/2026")

    def test_a_line_it_does_not_know_is_refused(self) -> None:
        self.assertRefused("lists a commission", commissions=("COMISION DE PRUEBA 1,00",))
        self.assertRefused("in the FECHA column", sections=[("Cheques o Cargos", []), ("Otros Titulos", []), ABONOS])
        self.assertRefused("the table header reads", header=fx.FOREIGN_HEADER.replace("MONTO", "VALOR"))
        self.assertRefused("before any section", sections=[("Otros Titulos", [])])

    def test_the_mailed_layout_reads_as_the_sites(self) -> None:
        # One year, and two, where each balance's day comes from what its rows add up to.
        for desde in ("30/09/2026", "20/10/2024"):
            mailed = parse(mail=True, desde=desde)
            self.assertEqual((mailed["parse_status"], mailed["parse_error"]), ("ok", None))
            self.assertEqual(mailed, parse(desde=desde))
        whole = fx.foreign_mail_page([CARGOS, ABONOS], [cents for _, cents in DAILY])
        head = len(fx.FOREIGN_MAIL_HEADER) + 1
        self.assertEqual(parse(mail=True, pages=[whole[: head + 4], [*whole[:head], *whole[head + 4 :]]]), parse())

    def test_the_mailed_layout_orders_balances_by_date_within_a_year(self) -> None:
        # Two days that move the same amount: their dates say which balance is whose.
        abonos = ("Depositos o Abonos", [("7000001", "16/10", 500, "Agencia Uno", "Abono"), ("7000002", "14/10", 500, "Agencia Uno", "Abono")])
        kw = dict(sections=[abonos], daily=[("14/10", 500), ("16/10", 1000)], totals=[0, 0, 1000, 0, 0, 0, 1000])
        self.assertEqual(parse(mail=True, **kw), parse(**kw))
        self.assertEqual(parse(mail=True, **kw)["parse_status"], "ok")
        self.assertRefused("2 days take", mail=True, desde="20/10/2024", **kw)

    def test_what_the_mailed_layout_does_not_settle_is_refused(self) -> None:
        self.assertRefused("2 balances for rows of 3 days", mail=True, daily=DAILY[1:])
        self.assertRefused("the rows give a balance", mail=True, daily=[("14/10", 170000), *DAILY[1:]])
        self.assertRefused("0 days take", mail=True, desde="20/10/2024", daily=[("14/10", 170000), *DAILY[1:]])
        self.assertRefused("not a date of the period", mail=True, desde="16/10/2026")
        self.assertRefused("has never held an amount", mail=True, amount_end=90)
        self.assertRefused("a layout this parser does not know", mail=True, header=fx.FOREIGN_MAIL_HEADER[:2])
        self.assertRefused(
            "a layout this parser does not know",
            mail=True,
            header=[fx.FOREIGN_MAIL_HEADER[0], fx.FOREIGN_MAIL_HEADER[1].replace("SALDO", "VALOR"), fx.FOREIGN_MAIL_HEADER[2]],
        )

    def test_the_entry_is_the_shared_schemas(self) -> None:
        schema = load_schema("parsed-foreign-cartola-pdf-file")
        entries = [{**e, "pdf_sha256": "0" * 64} for e in (parse(), parse(totals=[*TOTALS[:6], 1]))]
        validate({"generated_at": "2026-11-01T00:00:00Z", "pdfs_dir": "/x", "cartolas": entries}, schema)


if __name__ == "__main__":
    unittest.main()
