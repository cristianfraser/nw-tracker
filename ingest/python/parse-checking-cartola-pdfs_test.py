#!/usr/bin/env python3
"""Tests for the cuenta corriente cartola PDF parser.

Each synthetic cartola comes in the two renderings the parser reads (`cartola_pdf_fixture.py`): the
`pdftotext -layout` text (period and totals) and the PDF's word positions (the rows). Branches, descriptions and amounts are
invented.

  python3 ingest/python/parse-checking-cartola-pdfs_test.py
"""
from __future__ import annotations

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from cartola_pdf_fixture import (  # noqa: E402
    GRID_HEADER,
    cells as _cells,
    grid_page,
    grid_row,
    layout_text as cartola_text,
    load_parser,
    parse,
    words_from_grid,
)

mod = load_parser()


def movement_cells(parsed) -> list:
    return [(m.occurred_on, m.branch, m.description, m.document_no, m.amount_clp) for m in parsed.movements]


def month(rows: list, *, opening: str = "100.000", abonos: str = "0", cargos: str = "0", closing: str) -> object:
    """The parser's reading of a cartola with these table rows and printed totals. The text's own
    rows are never read: they are the first grid row here."""
    layout = cartola_text([rows[0]], opening=opening, abonos=abonos, cargos=cargos, closing=closing)
    return parse(layout, grid_page(rows))


class CellsByPositionTest(unittest.TestCase):
    def setUp(self) -> None:
        self.parsed = month(
            [
                grid_row("02/10", "Centro", "Traspaso a Cuenta de Otro Banco", cargo="25.000"),
                grid_row("05/10", "Centro", "*/Giro Nacional VD", "1112223", cargo="40.000", saldo="35.000"),
                grid_row("06/10", "G.Ejemplo", "0111111111 DEVOLUCION      TIENDA EJEM", abono="12.345"),
                grid_row("07/10", "Centro", "0222222222 Transf. EMPRESA EJEMPLO SEG", "3334445", abono="1", saldo="47.346"),
                grid_row("08/10", "OPER. SUR", "0333333333K Remuneraciones Octubre 2026", "4445556", abono="500.000", saldo="547.346"),
                # Amounts below 1.000, with and without a saldo after them.
                grid_row("09/10", "Centro", "Intereses Linea de Credito", "2623601", cargo="28"),
                grid_row("09/10", "Centro", "Impuesto Sobregiro", "2623601", cargo="8", saldo="547.310"),
                grid_row("10/10", "Centro", "Abono Ejemplo", "1162776", abono="780"),
            ],
            abonos="513.126",
            cargos="65.036",
            closing="548.090",
        )

    def test_every_cell_of_every_row(self) -> None:
        self.assertEqual(self.parsed.parse_status, "ok", self.parsed.parse_error)
        self.assertEqual(
            movement_cells(self.parsed),
            [
                ("2026-10-02", "Centro", "Traspaso a Cuenta de Otro Banco", "", -25000),
                ("2026-10-05", "Centro", "*/Giro Nacional VD", "1112223", -40000),
                ("2026-10-06", "G.Ejemplo", "0111111111 DEVOLUCION TIENDA EJEM", "", 12345),
                ("2026-10-07", "Centro", "0222222222 Transf. EMPRESA EJEMPLO SEG", "3334445", 1),
                ("2026-10-08", "OPER. SUR", "0333333333K Remuneraciones Octubre 2026", "4445556", 500000),
                ("2026-10-09", "Centro", "Intereses Linea de Credito", "2623601", -28),
                ("2026-10-09", "Centro", "Impuesto Sobregiro", "2623601", -8),
                ("2026-10-10", "Centro", "Abono Ejemplo", "1162776", 780),
            ],
        )


class OldLayoutTest(unittest.TestCase):
    """The 2018–2021 PDFs: date and branch are one word, the SALDO is clipped at the page's edge, and
    a long description runs past the document number and into the amount columns."""

    def test_reads_as_the_current_layout(self) -> None:
        parsed = month(
            [
                _cells((0, "02/10Centro"), (17, "PAGO TIENDA EJEMPLO"), (62, "6574012"), (71, "S.A."), (104, "25.000")),
                _cells((0, "05/10Centro"), (17, "COM.MANTENCION PLAN"), (82, "JUAN"), (105, "5.000"), (150, "70.00")),
            ],
            cargos="30.000",
            closing="70.000",
        )
        self.assertEqual(parsed.parse_status, "ok", parsed.parse_error)
        self.assertEqual(
            movement_cells(parsed),
            [
                ("2026-10-02", "Centro", "PAGO TIENDA EJEMPLO S.A.", "6574012", -25000),
                ("2026-10-05", "Centro", "COM.MANTENCION PLAN JUAN", "", -5000),
            ],
        )


class SharedTextReadingTest(unittest.TestCase):
    """Every movement's cells go through the shared reading (`cartola_text.py`)."""

    def test_accent_damage_is_repaired(self) -> None:
        parsed = month([grid_row("02/10", "Centro", "Transf a JosA© MuA±oz", cargo="25.000")], cargos="25.000", closing="75.000")
        self.assertEqual(movement_cells(parsed), [("2026-10-02", "Centro", "Transf a José Muñoz", "", -25000)])


class ColumnErrorTest(unittest.TestCase):
    def assert_refused(self, rows: list, *words: str) -> None:
        with self.assertRaises(mod.CartolaColumnError) as ctx:
            mod.checking_table_rows([words_from_grid(rows)], "synthetic.pdf")
        for word in ("synthetic.pdf", *words):
            self.assertIn(word, str(ctx.exception))

    def test_row_with_nothing_in_the_branch_column(self) -> None:
        # The PDF places the row's first cell right of the SUCURSAL label: it fits no branch.
        self.assert_refused(grid_page([_cells((0, "02/10"), (17, "Centro Traspaso"), (104, "25.000"))]), "02/10", "SUCURSAL")

    def test_table_without_its_header(self) -> None:
        self.assert_refused([_cells((10, "DETALLE DE MOVIMIENTOS")), grid_row("02/10", "Centro", "Traspaso", cargo="25.000")], "header")

    def test_header_labels_of_a_reissued_pdf(self) -> None:
        # The site's PDFs of old months print «ABONOS» 8.1 points under the SUCURSAL line, and the first row 21.
        def word(x: float, y: float, text: str, width: float = 30.0) -> tuple:
            return (x, y, x + width, y + 8.0, text)

        page = [
            word(32, 0, "FECHA", 24), word(67, 0, "SUCURSAL", 39), word(191, 0, "DESCRIPCION", 49), word(328, 0, "Nº", 8),
            word(368, 0, "CHEQUES", 35), word(554, 0, "SALDO", 24), word(387, 8.1, "CARGOS"), word(469, 8.1, "ABONOS"),
            word(32, 21.2, "02/10", 24), word(59, 21.2, "Centro"), word(112, 21.2, "Traspaso"), word(494, 21.2, "25.000", 29),
        ]
        [row] = mod.checking_table_rows([page], "sintetica.pdf")
        self.assertEqual((row.description, row.cargo, row.abono), ("Traspaso", "", "25.000"))

    def test_row_with_no_amount_or_with_both(self) -> None:
        self.assert_refused(grid_page([grid_row("02/10", "Centro", "Traspaso")]), "02/10 Centro Traspaso", "neither")
        self.assert_refused(grid_page([grid_row("02/10", "Centro", "Traspaso", cargo="1.000", abono="2.000")]), "both")

    def test_branch_word_right_of_the_sucursal_label(self) -> None:
        # «Villa Alta»: the second word starts right of the SUCURSAL label's edge (col 16), so it
        # would read as the description's first word; its row's description starts off the column.
        rows = [
            grid_row("01/10", "Centro", "Traspaso a Cuenta de Otro Banco", cargo="25.000"),
            _cells((0, "02/10"), (6, "Villa"), (12, "AltaLejana"), (17, "Deposito en Efectivo"), (104, "7.000")),
        ]
        self.assert_refused(grid_page(rows), "02/10 Villa AltaLejana", "DESCRIPCION column")


class PrintedTotalsTest(unittest.TestCase):
    def test_a_missing_row_is_refused_by_the_totals(self) -> None:
        parsed = month([grid_row("02/10", "Centro", "Traspaso", cargo="20.000")], cargos="25.000", closing="75.000")
        self.assertEqual(parsed.parse_status, "error")
        self.assertIn("cargos mismatch", parsed.parse_error)

    def test_a_saldo_its_rows_do_not_reach_is_refused(self) -> None:
        rows = [
            grid_row("02/10", "Centro", "Transf a Persona Uno", cargo="20.000", saldo="95.000"),
            grid_row("03/10", "Centro", "Transf a Persona Dos", cargo="5.000", saldo="75.000"),
        ]
        parsed = month(rows, cargos="25.000", closing="75.000")
        self.assertEqual(parsed.parse_status, "error")
        self.assertIn("02/10 Centro Transf a Persona Uno", parsed.parse_error)
        self.assertIn("95.000", parsed.parse_error)


class TwoPageTableTest(unittest.TestCase):
    def test_table_continues_under_the_repeated_header(self) -> None:
        page1 = [
            _cells((10, "DETALLE DE MOVIMIENTOS")),
            GRID_HEADER,
            grid_row("02/10", "Centro", "Traspaso a Cuenta de Otro Banco", cargo="25.000", saldo="75.000"),
        ]
        page2 = grid_page([grid_row("05/10", "Centro", "COM.MANTENCION PLAN", cargo="5.000", saldo="70.000")])
        rows = mod.checking_table_rows([words_from_grid(page1), words_from_grid(page2)], "synthetic.pdf")
        self.assertEqual([(r.page, r.dd_mm, r.cargo, r.saldo) for r in rows], [(1, "02/10", "25.000", "75.000"), (2, "05/10", "5.000", "70.000")])


if __name__ == "__main__":
    unittest.main()
