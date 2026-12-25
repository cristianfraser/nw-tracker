"""The cartola of Santander's foreign-currency cuenta corriente («CUENTA CORRIENTE ME»), read from
the PDF's word positions. `parse-checking-cartola-pdfs.py --foreign` runs it.

It shares the peso cartola's page head and totals block, not its table: the rows are grouped under
«Cheques o Cargos» and «Depositos o Abonos» with one MONTO column, so a row's direction is its
section's, and the closing balances of the days are a block of their own to the right (SALDOS
DIARIOS), oldest first, whose lines have nothing to do with the rows printed beside them.

What the document does not say is left open, for the server to settle: its currency (it prints only
«ME»), and the year of a DD/MM row when its period, which can span years, holds that day more than
once (`dates` then has every one).

Every line of the table is accounted for: a word no column takes, a line that is no row, a section
of unknown title and a commission listed under «Resumen de Comisiones» (never seen) all raise. The
rows must add up to the printed totals and to every printed daily balance.
"""
from __future__ import annotations

import re
from decimal import Decimal
from typing import Dict, List, NamedTuple, Optional, Tuple

from cartola_layout import (
    ROW_Y_TOLERANCE,
    CartolaColumnError,
    CartolaRowDateError,
    PdfWord,
    cartola_row_date_candidates,
    checking_summary_cells,
    word_mid_y,
)
from cartola_pdf_kind import account_digits, peek_cartola_account, peek_cartola_header
from cartola_text import cartola_text
from statement_values import parse_chilean_decimal

RE_DD_MM = re.compile(r"\d{2}/\d{2}", re.ASCII)
RE_AMOUNT = re.compile(r"\d{1,3}(?:\.\d{3})*,\d{2}", re.ASCII)
RE_DOCUMENT = re.compile(r"\d+", re.ASCII)
RE_RULE = re.compile(r"\*+")

SECTION_SIGNS = {"CHEQUES O CARGOS": -1, "DEPOSITOS O ABONOS": 1}
COMMISSIONS_TITLE = "RESUMEN DE COMISIONES"
NO_COMMISSIONS = "SIN COMISIONES EN EL PERIODO"
# A cell starts up to this far left of the edge its column is cut at.
X_TOLERANCE = 2.0


class ForeignRow(NamedTuple):
    dd_mm: str
    amount: Decimal
    branch: str
    description: str
    document_no: str


class DailyBalance(NamedTuple):
    dd_mm: str
    balance: Decimal


class _Columns(NamedTuple):
    """Left edges of the table's columns; an amount ends before the SUCURSAL label."""

    date: float
    amount: float
    branch: float
    daily_date: float
    daily_balance: float


def printed_amount(text: str, where: str) -> Decimal:
    value = parse_chilean_decimal(text) if RE_AMOUNT.fullmatch(text) else None
    if value is None:
        raise CartolaColumnError(f"{where}: «{text}» is not an amount")
    return Decimal(str(value))


def _lines(words: List[PdfWord]) -> List[List[PdfWord]]:
    """The words grouped by printed line, top to bottom, each line left to right."""
    out: List[List[PdfWord]] = []
    for w in sorted(words, key=lambda w: (word_mid_y(w), w[0])):
        if out and abs(word_mid_y(out[-1][0]) - word_mid_y(w)) <= ROW_Y_TOLERANCE:
            out[-1].append(w)
        else:
            out.append([w])
    return [sorted(line, key=lambda w: w[0]) for line in out]


def _header(lines: List[List[PdfWord]], where: str) -> Optional[Tuple[int, _Columns]]:
    """The table header's line and columns, or None when the page has no table."""
    for i, line in enumerate(lines):
        texts = [w[4] for w in line]
        if "DESCRIPCION" not in texts:
            continue
        if texts != ["Nº", "DCTO", "FECHA", "MONTO", "SUCURSAL", "DESCRIPCION", "FECHA", "SALDO"]:
            raise CartolaColumnError(f"{where}: the table header reads «{' '.join(texts)}»")
        _no, _dcto, date, amount, branch, _description, daily_date, daily_balance = (w[0] for w in line)
        return i, _Columns(date, amount, branch, daily_date, daily_balance)
    if any(w[4] == "DETALLE" for line in lines for w in line):
        raise CartolaColumnError(f"{where}: prints DETALLE DE MOVIMIENTOS without its table header")
    return None


def _daily_balance(words: List[PdfWord], where: str) -> DailyBalance:
    texts = [w[4] for w in words]
    if len(texts) != 2 or not RE_DD_MM.fullmatch(texts[0]):
        raise CartolaColumnError(f"{where}: SALDOS DIARIOS prints «{' '.join(texts)}», not a day and its balance")
    return DailyBalance(texts[0], printed_amount(texts[1], where))


def _row(words: List[PdfWord], columns: _Columns, description_x: float, sign: int, where: str) -> ForeignRow:
    cells: Dict[str, List[str]] = {"document": [], "date": [], "amount": [], "branch": [], "description": []}
    for w in words:
        if w[0] >= description_x - X_TOLERANCE:
            cells["description"].append(w[4])
        elif w[2] <= columns.date:
            cells["document"].append(w[4])
        elif w[2] <= columns.amount:
            cells["date"].append(w[4])
        elif w[2] <= columns.branch and not cells["amount"]:
            cells["amount"].append(w[4])
        else:
            cells["branch"].append(w[4])
    if len(cells["date"]) != 1 or not RE_DD_MM.fullmatch(cells["date"][0]):
        raise CartolaColumnError(f"{where}: «{' '.join(cells['date'])}» in the FECHA column")
    if len(cells["document"]) > 1 or not all(RE_DOCUMENT.fullmatch(d) for d in cells["document"]):
        raise CartolaColumnError(f"{where}: «{' '.join(cells['document'])}» in the Nº DCTO column")
    if not cells["amount"] or not cells["branch"] or not cells["description"]:
        raise CartolaColumnError(f"{where}: a row needs its MONTO, SUCURSAL and DESCRIPCION")
    amount = printed_amount(cells["amount"][0], where)
    if amount == 0:
        raise CartolaColumnError(f"{where}: a row of zero")
    return ForeignRow(
        cells["date"][0],
        sign * amount,
        cartola_text(" ".join(cells["branch"])),
        cartola_text(" ".join(cells["description"])),
        "".join(cells["document"]),
    )


def foreign_table(pages: List[List[PdfWord]], source_file: str) -> Tuple[List[ForeignRow], List[DailyBalance]]:
    """The rows and the daily balances of DETALLE DE MOVIMIENTOS, each in printed order. The table
    ends at «Resumen de Comisiones»; one continued on the next page goes on under its repeated header."""
    rows: List[ForeignRow] = []
    daily: List[DailyBalance] = []
    section: Optional[Tuple[int, float]] = None
    commissions = ended = False
    for page_no, words in enumerate(pages, start=1):
        if ended:
            break
        page = f"{source_file}: page {page_no}"
        lines = _lines(words)
        header = _header(lines, page)
        if header is None:
            continue
        start, columns = header
        for line in lines[start + 1 :]:
            left = [w for w in line if w[0] < columns.daily_date - X_TOLERANCE]
            right = [w for w in line if w[0] >= columns.daily_date - X_TOLERANCE]
            text = " ".join(w[4] for w in left)
            where = f"{page}: line «{' '.join(w[4] for w in line)}»"
            if commissions and text and not RE_RULE.fullmatch(text):
                # The end of the table: one commission would be a layout nobody has read yet.
                if text.upper() != NO_COMMISSIONS:
                    raise CartolaColumnError(f"{where}: Resumen de Comisiones lists a commission, which is not read yet")
                ended = True
            if right:
                daily.append(_daily_balance(right, where))
            if ended:
                break
            if not left or RE_RULE.fullmatch(text):
                continue
            if text.upper() == COMMISSIONS_TITLE:
                commissions = True
            elif text.upper() in SECTION_SIGNS:
                # The section's title starts where the descriptions under it do.
                section = (SECTION_SIGNS[text.upper()], left[0][0])
            elif section is None:
                raise CartolaColumnError(f"{where}: before any section")
            else:
                rows.append(_row(left, columns, section[1], section[0], where))
    if not ended:
        raise CartolaColumnError(f"{source_file}: the table does not end in «{NO_COMMISSIONS}»")
    return rows, daily


def _check_totals(rows: List[ForeignRow], totals: List[Decimal]) -> None:
    opening, deposits, credits, cheques, charges, taxes, closing = totals
    for name, printed, read in (
        ("abonos", deposits + credits, sum((r.amount for r in rows if r.amount > 0), Decimal(0))),
        ("cargos", cheques + charges + taxes, -sum((r.amount for r in rows if r.amount < 0), Decimal(0))),
    ):
        if printed != read:
            raise CartolaColumnError(f"{name}: the rows add up to {read}, the cartola prints {printed}")
    if opening + deposits + credits - cheques - charges - taxes != closing:
        raise CartolaColumnError(f"SALDO INICIAL {opening} and the totals do not give SALDO FINAL {closing}")


def _days(rows: List[ForeignRow], daily: List[DailyBalance], opening: Decimal, closing: Decimal, desde: str, hasta: str) -> List[dict]:
    """The rows under the day they are of, days in the order SALDOS DIARIOS prints them, each day's
    balance the one before plus its rows."""
    printed = [d.dd_mm for d in daily]
    twice = sorted({d for d in printed if printed.count(d) > 1})
    if twice:
        raise CartolaColumnError(f"SALDOS DIARIOS prints {', '.join(twice)} twice: which rows are of which year is not printed")
    loose = [r.dd_mm for r in rows if r.dd_mm not in printed]
    if loose:
        raise CartolaColumnError(f"SALDOS DIARIOS prints no balance for {', '.join(loose)}")
    running = opening
    days: List[dict] = []
    for d in daily:
        dates = cartola_row_date_candidates(int(d.dd_mm[:2]), int(d.dd_mm[3:]), desde, hasta)
        if not dates:
            raise CartolaRowDateError(f"{d.dd_mm} is not a date of the period {desde}..{hasta}")
        mine = [r for r in rows if r.dd_mm == d.dd_mm]
        running += sum((r.amount for r in mine), Decimal(0))
        if running != d.balance:
            raise CartolaColumnError(f"{d.dd_mm}: the rows give a balance of {running}, SALDOS DIARIOS prints {d.balance}")
        days.append(
            {
                "dates": dates,
                "closing_balance": float(d.balance),
                "movements": [
                    {"amount": float(r.amount), "branch": r.branch, "description": r.description, "document_no": r.document_no}
                    for r in mine
                ],
            }
        )
    if running != closing:
        raise CartolaColumnError(f"the daily balances end at {running}, SALDO FINAL is {closing}")
    return days


def parse_foreign_cartola(text: str, pages: List[List[PdfWord]], source_file: str) -> dict:
    """One cartola as its JSON entry (`parsed-foreign-cartola-pdf-file` schema): `parse_status` ok, or
    error with the reason and nothing else read."""
    entry: dict = {
        "source_file": source_file,
        "account_number": account_digits(peek_cartola_account(text)) or None,
        "cartola_no": None,
        "period_from": None,
        "period_to": None,
        "opening_balance": None,
        "closing_balance": None,
        "days": [],
        "parse_status": "error",
        "parse_error": None,
    }
    try:
        header = peek_cartola_header(text)
        if header is None or entry["account_number"] is None:
            raise CartolaColumnError("no printed CARTOLA / DESDE / HASTA header or account number")
        cartola_no, desde, hasta = header
        cells = checking_summary_cells(re.sub(r"\s+", " ", text))
        if cells is None:
            raise CartolaColumnError("no INFORMACION DE CUENTA CORRIENTE totals")
        totals = [printed_amount(c, "INFORMACION DE CUENTA CORRIENTE") for c in cells]
        rows, daily = foreign_table(pages, source_file)
        _check_totals(rows, totals)
        days = _days(rows, daily, totals[0], totals[-1], desde, hasta)
    except (CartolaColumnError, CartolaRowDateError) as e:
        return {**entry, "parse_error": str(e)}
    return {
        **entry,
        "cartola_no": cartola_no,
        "period_from": desde,
        "period_to": hasta,
        "opening_balance": float(totals[0]),
        "closing_balance": float(totals[-1]),
        "days": days,
        "parse_status": "ok",
    }
