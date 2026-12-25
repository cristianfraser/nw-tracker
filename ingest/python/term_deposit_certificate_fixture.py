#!/usr/bin/env python3
"""A synthetic Santander deposit certificate (DJ 1890) as a PDF, with the bank's layout: the table on
upright pages and the monthly summary on a page printed upside down. Every value is invented."""
from __future__ import annotations

from pathlib import Path
from typing import List, Mapping, Sequence, Tuple

WIDTH, HEIGHT = 612.0, 792.0
SIZE = 6.0

# symbol, number, operation, maturity, principal, payout, interest, real interest, origin
Row = Tuple[str, str, str, str, str, str, str, str, str]
RENEWED: List[Row] = [
    ("$", "099900000001", "02/10/2023", "02/11/2023", "1.000.000,00", "1.005.000,00", "5.000,00", "1.200", "03"),
    ("$", "099900000001", "02/11/2023", "04/12/2023", "1.005.000,00", "1.010.500,00", "5.500,00", "-700", "03"),
]
COLUMN_X = (48, 65, 126, 183, 271, 356, 441, 532, 559)
# The summary's columns as the reader sees them, once the page is turned: positive and negative by turns.
SUMMARY_X = (86, 120, 146, 179, 205, 239, 353, 387, 424, 465, 498, 538)
FACTOR_X = 324
MONTHS = ("Enero", "Febrero", "Marzo", "Abril", "Mayo", "Junio", "Julio", "Agosto", "Septiembre", "Octubre", "Noviembre", "Diciembre")
# Two periods of one month round together: 333 and 333 at 1,007 are 671, and each alone 335.
TWO_IN_A_MONTH: List[Row] = [
    ("$", "099900000001", "02/10/2023", "02/11/2023", "1.000.000,00", "1.005.000,00", "5.000,00", "333", "03"),
    ("$", "099900000002", "03/10/2023", "03/11/2023", "1.000.000,00", "1.005.000,00", "5.000,00", "333", "03"),
]


def write_certificate(
    path: Path,
    rows: Sequence[Row] = RENEWED,
    *,
    year: int = 2023,
    number: str = "7000001",
    issuer: str = "Santander Chile",
    total: str = "500",
    positive: str = "1.200",
    negative: str = "700",
    adjusted_positive: str = "1.208",
    adjusted_negative: str = "700",
    factors: Mapping[int, str] = {11: "1,007"},
    months: Mapping[int, Mapping[int, str]] = {11: {0: "1.200", 6: "1.208"}, 12: {1: "700", 7: "700"}},
    rows_per_page: int = 40,
) -> Path:
    import fitz  # type: ignore

    doc = fitz.open()
    pages = [rows[i : i + rows_per_page] for i in range(0, len(rows), rows_per_page)]
    for n, chunk in enumerate(pages):
        page = doc.new_page(width=WIDTH, height=HEIGHT)

        def put(x: float, y: float, text: str) -> None:
            page.insert_text((x, y), text, fontsize=SIZE)

        put(471, 36, f"Certificado Nº {number}")
        put(90, 82, "CERTIFICADO SOBRE INTERESES U OTRAS RENTAS POR OPERACIONES")
        put(170, 95, "DE CAPTACIÓN DE CUALQUIER NATURALEZA")
        put(42, 140, f"El Banco {issuer}, certifica que al inversionista Sr.(a) NOMBRE SINTETICO, Rut Nº 11.111.111-1")
        put(42, 150, f"durante el año {year}, se le han pagado los siguientes intereses u otras rentas.")
        put(66, 184, "NUMERO DE")
        for x, label in zip((81, 138, 194, 265, 350, 430, 509, 559), ("(1)", "(2)", "(3)", "(4)", "(5)", "(6)", "(7)", "(*)")):
            put(x, 240, label)
        for i, row in enumerate(chunk):
            for x, cell in zip(COLUMN_X, row):
                put(x, 261 + i * 9.1, cell)
        if n == len(pages) - 1:
            put(48, 261 + len(chunk) * 9.1 + 4, "TOTALES")
            put(532, 261 + len(chunk) * 9.1 + 4, total)
        put(66, 686, "(*)")
        put(80, 687, "ORIGEN")
        put(66, 710, "03 - DEPOSITO PLAZO BANCO")
    page = doc.new_page(width=WIDTH, height=HEIGHT)

    def turned(x: float, y: float, text: str) -> None:
        page.insert_text((WIDTH - x, HEIGHT - y), text, fontsize=SIZE, rotate=180)

    turned(147, 95, "CUADRO RESUMEN DE INTERESES U OTRAS RENTAS")
    for i, x in enumerate(SUMMARY_X):
        turned(x, 222, "NEGATIVO" if i % 2 else "POSITIVO")
    for m, name in enumerate(MONTHS, start=1):
        y = 228 + m * 12
        turned(43, y, name)
        turned(FACTOR_X, y, factors.get(m, "1,000"))
        for i, value in months.get(m, {}).items():
            turned(SUMMARY_X[i] + 4, y, value)
    turned(43, 404, "TOTALES")
    for i, value in ((0, positive), (1, negative), (6, adjusted_positive), (7, adjusted_negative)):
        turned(SUMMARY_X[i] + 4, 404, value)
    doc.save(str(path))
    doc.close()
    return path
