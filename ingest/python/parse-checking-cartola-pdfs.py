#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Parse Santander Chile checking-account cartola PDFs into JSON.

Uses `pdftotext -layout`, with each table row's SUCURSAL cell placed by the PDF's word positions
(PyMuPDF, `checking_table_rows`). A PDF without a readable text layer is `unreadable`: nothing
reads scans.

From repo root:
  npm run parse:checking-cartola-pdfs
  npm run import:checking-cartolas -w nw-tracker-ingest

Requires: poppler (`pdftotext`) and pymupdf from the uv environment (`ingest/python/.venv`):
PDFs: `cfraser/cartolas-cuenta-corriente/`
Output: cfraser/checking-cartolas-from-pdf.json (a record: back it up). A cartola read once keeps
its stored reading: its PDF is not read again while its bytes are the ones read
(`cartola_layout.read_cartolas`). `--only=a.pdf,b.pdf` limits the run to those PDFs (a stored ok
reading among them is still kept); `--reparse=a.pdf` (repeatable) reads a PDF again whatever is
stored — a new cartola a parser misread, after the parser fix (a re-read that fails keeps the
stored reading).

`--foreign`: the foreign-currency account's cartolas instead (`foreign_checking_cartola.py`), from
`cfraser/cartolas-cuenta-corriente-me/` into cfraser/foreign-checking-cartolas-from-pdf.json.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
from dataclasses import asdict, dataclass, field
from datetime import datetime
from pathlib import Path
from typing import List, NamedTuple, Optional, Tuple

SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parent.parent
CFRASER_DIR = REPO_ROOT / "cfraser"
sys.path.insert(0, str(SCRIPT_DIR))

from cartola_layout import (
    ROW_Y_TOLERANCE,
    CartolaColumnError,
    CartolaRowDateError,
    PdfCartolaRowDates,
    PdfWord,
    cartola_reparse_names,
    merge_cartola_entries,
    parse_checking_summary_totals,
    read_cartolas,
    reconcile_cartola_movements,
    stored_cartola_entries,
    unknown_reparse_names,
    word_mid_y,
    write_cartola_json,
)
from cartola_pdf_kind import account_digits, peek_cartola_pdf_account
from cartola_text import cartola_text
from foreign_checking_cartola import parse_foreign_cartola
from pdf_files import pdf_files
from statement_values import parse_clp_amount, parse_dd_mm_yy_to_iso

RE_PERIOD_PAIR = re.compile(
    r"CARTOLA\s+DESDE\s+HASTA.*?(\d{2}/\d{2}/\d{4})\s+(\d{2}/\d{2}/\d{4})",
    re.I | re.S,
)
RE_SALDO_ROW = re.compile(
    r"SALDO\s+INICIAL\s+DEPOSITOS\s+OTROS\s+ABONOS\s+CHEQUES\s+OTROS\s+CARGOS\s+IMPUESTOS\s+SALDO\s+FINAL\s+"
    r"([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)",
    re.I | re.S,
)


def resolve_pdfs_dir(foreign: bool = False) -> Path:
    name = "CFRASER_FOREIGN_CHECKING_CARTOLA_PDFS_DIR" if foreign else "CFRASER_CHECKING_CARTOLA_PDFS_DIR"
    env = os.environ.get(name, "").strip()
    if env:
        return Path(env).resolve()
    return CFRASER_DIR / ("cartolas-cuenta-corriente-me" if foreign else "cartolas-cuenta-corriente")


def period_month_from_hasta(hasta_iso: str) -> str:
    return hasta_iso[:7]


def extract_pdf_text_pdftotext(pdf_path: Path) -> Optional[str]:
    pdftotext = shutil.which("pdftotext")
    if not pdftotext:
        return None
    proc = subprocess.run(
        [pdftotext, "-layout", str(pdf_path), "-"],
        capture_output=True,
        text=True,
        check=False,
    )
    if proc.returncode == 0 and proc.stdout.strip():
        return proc.stdout
    return None


def is_readable_cartola_text(text: str) -> bool:
    flat = re.sub(r"\s+", " ", text)
    return "DETALLE DE MOVIMIENTOS" in flat and bool(
        RE_PERIOD_PAIR.search(flat) or re.search(r"\d{2}/\d{2}/\d{4}\s+\d{2}/\d{2}/\d{4}", flat)
    )


def parse_period_and_saldos(flat: str) -> Tuple[Optional[str], Optional[str], Optional[str], Optional[int], Optional[int], Optional[str]]:
    period_from: Optional[str] = None
    period_to: Optional[str] = None
    period_month: Optional[str] = None
    cartola_no: Optional[str] = None

    m = RE_PERIOD_PAIR.search(flat)
    if not m:
        m = re.search(r"(\d{2}/\d{2}/\d{4})\s+(\d{2}/\d{2}/\d{4})", flat)
    if m:
        period_from = parse_dd_mm_yy_to_iso(m.group(1))
        period_to = parse_dd_mm_yy_to_iso(m.group(2))
        if period_to:
            period_month = period_month_from_hasta(period_to)

    cm = re.search(
        r"0323-M-C-00\s+(\d+)\s+(\d{2}/\d{2}/\d{4})\s+(\d{2}/\d{2}/\d{4})",
        flat,
    )
    if cm:
        cartola_no = cm.group(1)
        if not period_from:
            period_from = parse_dd_mm_yy_to_iso(cm.group(2))
        if not period_to:
            period_to = parse_dd_mm_yy_to_iso(cm.group(3))
        if period_to and not period_month:
            period_month = period_month_from_hasta(period_to)

    saldo_inicial: Optional[int] = None
    saldo_final: Optional[int] = None
    sm = RE_SALDO_ROW.search(flat)
    if sm:
        saldo_inicial = parse_clp_amount(sm.group(1))
        saldo_final = parse_clp_amount(sm.group(7))

    return period_month, period_from, period_to, saldo_inicial, saldo_final, cartola_no


@dataclass
class Movement:
    occurred_on: str
    amount_clp: int
    branch: str
    description: str
    document_no: str = ""
    debit_clp: Optional[int] = None
    credit_clp: Optional[int] = None
    balance_clp: Optional[int] = None


@dataclass
class ParsedCartola:
    source_file: str
    period_month: str
    period_from: Optional[str]
    period_to: Optional[str]
    saldo_inicial_clp: Optional[int]
    saldo_final_clp: Optional[int]
    cartola_no: Optional[str] = None
    movements: List[Movement] = field(default_factory=list)
    parse_status: str = "ok"
    parse_error: Optional[str] = None
    extractor: str = ""


RE_ROW_DATE_WORD = re.compile(r"\d{2}/\d{2}")
# The 2018–2021 PDFs print a row's date and branch as one word («02/01» glued to the branch name).
RE_GLUED_DATE_WORD = re.compile(r"(\d{2}/\d{2})(\S+)")


@dataclass(frozen=True)
class TableRow:
    """One DETALLE DE MOVIMIENTOS row as the PDF places it: its date, the words of its SUCURSAL
    column and the words after it, cut by position (`checking_table_rows`). `description_x` is
    where the first word after the branch starts (None when the row holds only its date).
    `cargo`, `abono` and `saldo` are its amounts as printed, `document_no` the digits in the N° DCTO
    column and `description` the other words, one space apart: the cells the xlsx prints for the row."""

    page: int
    dd_mm: str
    branch: str
    after_branch: str
    description_x: Optional[float] = None
    description: str = ""
    document_no: str = ""
    cargo: str = ""
    abono: str = ""
    saldo: str = ""

    def text(self) -> str:
        return " ".join(p for p in (self.dd_mm, self.branch, self.after_branch) if p)


class PdfDependencyError(RuntimeError):
    """PyMuPDF, which reads the PDF's word positions, is not installed."""


def import_fitz():
    try:
        import fitz  # type: ignore
    except ImportError as e:
        raise PdfDependencyError(
            f"PyMuPDF is required to read cartola PDFs: {e} (run `uv sync --frozen` in ingest/python)"
        ) from None
    return fitz


def _table_header(words: List[PdfWord]) -> Optional[Tuple[PdfWord, PdfWord]]:
    """The SUCURSAL and DESCRIPCION labels of the table header (one line; the page head also prints
    «SUCURSAL:» above the account, on a line of its own)."""
    for suc in words:
        if suc[4] != "SUCURSAL":
            continue
        for desc in words:
            if desc[4] == "DESCRIPCION" and abs(word_mid_y(desc) - word_mid_y(suc)) <= ROW_Y_TOLERANCE:
                return suc, desc
    return None


# The header's two-line labels («CHEQUES Y OTROS / CARGOS») sit a little off the DESCRIPCION line: up to
# 8.1 points in the PDFs the site reissues of old months, whose first row is 12 or more below it.
HEADER_LABEL_Y_TOLERANCE = 10.0
# The N° DCTO cells start this close left of the label (the number is right-aligned under it).
DOCUMENT_X_TOLERANCE = 6.0
RE_DOCUMENT_WORD = re.compile(r"\d{4,10}")
RE_AMOUNT_WORD = re.compile(r"[0-9]{1,3}(?:\.[0-9]{3})*")
# The 2018–2021 PDFs clip the SALDO cell at the page's edge («1.234.56» of 1.234.567).
RE_SALDO_WORD = re.compile(r"-?[0-9][0-9.]*-?")


class HeaderColumns(NamedTuple):
    """Where the table's columns start: the N° DCTO cells, the amounts, and the ABONOS and SALDO
    labels. An amount is right-aligned a little past its own label and ends before the next one."""

    document: float
    amounts: float
    abonos: float
    saldo: float


def _header_columns(words: List[PdfWord], desc: PdfWord, source_file: str, page_no: int) -> HeaderColumns:
    y = word_mid_y(desc)
    near = sorted(
        (w for w in words if abs(word_mid_y(w) - y) <= HEADER_LABEL_Y_TOLERANCE and w[0] > desc[2]), key=lambda w: w[0]
    )

    def label(name: str, *spellings: str) -> float:
        x = next((w[0] for w in near if w[4] in spellings), None)
        if x is None:
            raise CartolaColumnError(f"{source_file}: page {page_no}: the table header prints no {name} label")
        return x

    columns = HeaderColumns(
        label("N° DCTO", "N°", "Nº") - DOCUMENT_X_TOLERANCE,
        label("CHEQUES Y OTROS CARGOS", "CHEQUES"),
        label("ABONOS", "ABONOS"),
        label("SALDO", "SALDO"),
    )
    if list(columns) != sorted(columns):
        raise CartolaColumnError(f"{source_file}: page {page_no}: the table header's columns are not in their order")
    return columns


def _row_cells(rest: List[PdfWord], columns: HeaderColumns, where: str) -> dict:
    """A row's cells after the branch, each word placed by position. A word past the amounts' left
    edge that is no amount is the end of a long description."""
    cells: dict = {"document_no": [], "cargo": [], "abono": [], "saldo": [], "description": []}
    for w in rest:
        if w[0] >= columns.saldo and RE_SALDO_WORD.fullmatch(w[4]):
            cells["saldo"].append(w[4])
        elif w[0] >= columns.amounts and RE_AMOUNT_WORD.fullmatch(w[4]):
            cells["cargo" if w[2] <= columns.abonos else "abono"].append(w[4])
        elif columns.document <= w[0] < columns.amounts and RE_DOCUMENT_WORD.fullmatch(w[4]):
            cells["document_no"].append(w[4])
        else:
            cells["description"].append(w[4])
    description = " ".join(cells.pop("description"))
    for name, found in cells.items():
        if len(found) > 1:
            raise CartolaColumnError(f"{where}: several numbers in the {name} column ({', '.join(found)})")
    if not description:
        raise CartolaColumnError(f"{where}: nothing in the DESCRIPCION column")
    if bool(cells["cargo"]) == bool(cells["abono"]):
        raise CartolaColumnError(f"{where}: {'both' if cells['cargo'] else 'neither'} a cargo and an abono")
    return {"description": description, **{name: "".join(found) for name, found in cells.items()}}


def _is_table_end(words: List[PdfWord], i: int) -> bool:
    text = words[i][4].upper()
    nxt = words[i + 1][4].upper() if i + 1 < len(words) else ""
    if text == "RESUMEN" and nxt == "DE":
        return True
    if text == "INFORMACION" and nxt == "DE":
        return True
    return text == "MENSAJES"


def _split_glued_dates(words: List[PdfWord]) -> List[PdfWord]:
    """A word that is a date glued to the branch becomes the two words, the branch placed where its
    first character falls (the cartola's font is fixed-pitch)."""
    out: List[PdfWord] = []
    for w in words:
        m = RE_GLUED_DATE_WORD.fullmatch(w[4])
        if m is None:
            out.append(w)
            continue
        pitch = (w[2] - w[0]) / len(w[4])
        split_x = w[0] + pitch * len(m.group(1))
        out.append((w[0], w[1], split_x, w[3], m.group(1)))
        out.append((split_x, w[1], w[2], w[3], m.group(2)))
    return out


# The description cells of one cartola start at one x; a row whose first word after the branch
# starts elsewhere has a branch word the SUCURSAL label's edge did not take (or a stray word).
DESCRIPTION_X_TOLERANCE = 1.0


def checking_table_rows(pages: List[List[PdfWord]], source_file: str) -> List[TableRow]:
    """
    Every DETALLE DE MOVIMIENTOS row of a cuenta corriente cartola, in reading order, with its
    cells cut by position: the header labels are centred over their columns and the
    branch cell starts under or before the SUCURSAL label, so a word starting left of that label's
    right edge is the branch and the description starts at the first word right of it. Spacing
    plays no part (`pdftotext -layout` renders the October 2026 layout with one space between the
    two cells, and stacks the cells of a 2018–2021 row on lines of their own). Rows end where the table does (Resumen de Comisiones, INFORMACION DE…, MENSAJES);
    a table continued on the next page under its repeated header goes on
    there. Raises when a page prints the table title without its header, or when the description
    cells do not all start at one x.
    """
    rows: List[TableRow] = []
    for page_no, words in enumerate(pages, start=1):
        ordered = sorted(_split_glued_dates(words), key=lambda w: (round(word_mid_y(w)), w[0]))
        header = _table_header(ordered)
        if header is None:
            if any(w[4].upper() == "DETALLE" for w in ordered):
                raise CartolaColumnError(
                    f"{source_file}: page {page_no} prints DETALLE DE MOVIMIENTOS without its "
                    "SUCURSAL / DESCRIPCION header"
                )
            continue
        suc, desc = header
        columns = _header_columns(ordered, desc, source_file, page_no)
        header_y = word_mid_y(suc)
        end_y = None
        for i, w in enumerate(ordered):
            if word_mid_y(w) > header_y + ROW_Y_TOLERANCE and _is_table_end(ordered, i):
                end_y = word_mid_y(w)
                break
        for w in ordered:
            y = word_mid_y(w)
            if y <= header_y + ROW_Y_TOLERANCE or (end_y is not None and y >= end_y - ROW_Y_TOLERANCE):
                continue
            if not RE_ROW_DATE_WORD.fullmatch(w[4]) or w[2] > suc[0]:
                continue
            cells = sorted(
                (o for o in ordered if o is not w and abs(word_mid_y(o) - y) <= ROW_Y_TOLERANCE and o[0] >= w[2]),
                key=lambda o: o[0],
            )
            branch = [o[4] for o in cells if o[0] < suc[2]]
            rest = [o for o in cells if o[0] >= suc[2]]
            where = f"{source_file}: row «{w[4]} {' '.join(o[4] for o in cells)}» (page {page_no})"
            if not branch:
                raise CartolaColumnError(f"{where}: nothing in the SUCURSAL column")
            rows.append(
                TableRow(
                    page_no,
                    w[4],
                    " ".join(branch),
                    " ".join(o[4] for o in rest),
                    rest[0][0] if rest else None,
                    **_row_cells(rest, columns, where),
                )
            )
        if end_y is not None:
            break
    starts = [r.description_x for r in rows if r.description_x is not None]
    if starts:
        # The x most description cells start at.
        column_x = max(starts, key=lambda x: sum(1 for o in starts if abs(o - x) <= DESCRIPTION_X_TOLERANCE))
        for r in rows:
            if r.description_x is not None and abs(r.description_x - column_x) > DESCRIPTION_X_TOLERANCE:
                raise CartolaColumnError(
                    f"{source_file}: row «{r.text()}» (page {r.page}): its text after the branch "
                    f"«{r.branch}» starts at x={r.description_x:.1f}, the DESCRIPCION column at x={column_x:.1f}"
                )
    return rows


def read_pdf_words(pdf_path: Path) -> List[List[PdfWord]]:
    """Each page's words with their positions (PyMuPDF)."""
    fitz = import_fitz()
    with fitz.open(str(pdf_path)) as doc:
        return [[(w[0], w[1], w[2], w[3], w[4]) for w in page.get_text("words")] for page in doc]


def movement_from_row(row: TableRow, occurred_on: str) -> Movement:
    cargo = parse_clp_amount(row.cargo) if row.cargo else None
    abono = parse_clp_amount(row.abono) if row.abono else None
    return Movement(
        occurred_on=occurred_on,
        amount_clp=abono if abono is not None else -cargo,
        # Every reader stores a cell in the one shared reading (`cartola_text.py`).
        branch=cartola_text(row.branch),
        description=cartola_text(row.description),
        document_no=cartola_text(row.document_no),
        debit_clp=cargo,
        credit_clp=abono,
        balance_clp=None,
    )


# How many of a clipped SALDO's last digits the page's edge may cut.
SALDO_MAX_CLIPPED_DIGITS = 2


def saldo_chain_error(rows: List[TableRow], movements: List[Movement], opening: int) -> Optional[str]:
    """What is wrong when a day's printed SALDO is not the balance its rows add up to: an amount
    read in the other column, or two misreadings the month's totals cancel out."""
    running = opening
    for row, movement in zip(rows, movements, strict=True):
        running += movement.amount_clp
        if not row.saldo:
            continue
        printed, expected = re.sub(r"\D", "", row.saldo), str(abs(running))
        if not expected.startswith(printed) or len(expected) - len(printed) > SALDO_MAX_CLIPPED_DIGITS:
            return f"row «{row.text()}» (page {row.page}): prints the saldo {row.saldo}, its rows add up to {running}"
    return None


def finalize_checking_cartola(
    source_file: str,
    period_month: str,
    period_from: str,
    period_to: str,
    flat: str,
    saldo_inicial: Optional[int],
    saldo_final: Optional[int],
    cartola_no: Optional[str],
    movements: List[Movement],
    table_rows: List[TableRow],
    extractor: str,
) -> ParsedCartola:
    summary = parse_checking_summary_totals(flat)
    if summary is None and movements:
        return ParsedCartola(
            source_file=source_file,
            period_month=period_month,
            period_from=period_from,
            period_to=period_to,
            saldo_inicial_clp=saldo_inicial,
            saldo_final_clp=saldo_final,
            cartola_no=cartola_no,
            movements=movements,
            parse_status="error",
            parse_error="Could not parse INFORMACION DE CUENTA CORRIENTE summary totals",
            extractor=extractor,
        )
    if summary is not None:
        err = reconcile_cartola_movements(summary, movements) or saldo_chain_error(
            table_rows, movements, summary.saldo_inicial_clp
        )
        if err:
            return ParsedCartola(
                source_file=source_file,
                period_month=period_month,
                period_from=period_from,
                period_to=period_to,
                saldo_inicial_clp=summary.saldo_inicial_clp,
                saldo_final_clp=summary.saldo_final_clp,
                cartola_no=cartola_no,
                movements=movements,
                parse_status="error",
                parse_error=err,
                extractor=extractor,
            )
        return ParsedCartola(
            source_file=source_file,
            period_month=period_month,
            period_from=period_from,
            period_to=period_to,
            saldo_inicial_clp=summary.saldo_inicial_clp,
            saldo_final_clp=summary.saldo_final_clp,
            cartola_no=cartola_no,
            movements=movements,
            parse_status="ok",
            parse_error=None,
            extractor=extractor,
        )
    if not movements:
        return ParsedCartola(
            source_file=source_file,
            period_month=period_month,
            period_from=period_from,
            period_to=period_to,
            saldo_inicial_clp=saldo_inicial,
            saldo_final_clp=saldo_final,
            cartola_no=cartola_no,
            movements=[],
            parse_status="ok",
            parse_error=None,
            extractor=extractor,
        )
    return ParsedCartola(
        source_file=source_file,
        period_month=period_month,
        period_from=period_from,
        period_to=period_to,
        saldo_inicial_clp=saldo_inicial,
        saldo_final_clp=saldo_final,
        cartola_no=cartola_no,
        movements=movements,
        parse_status="error",
        parse_error="Could not parse INFORMACION DE CUENTA CORRIENTE summary totals",
        extractor=extractor,
    )


def row_date_error_cartola(
    source_file: str,
    period_month: str,
    period_from: str,
    period_to: str,
    cartola_no: Optional[str],
    error: CartolaRowDateError,
    extractor: str,
) -> ParsedCartola:
    return ParsedCartola(
        source_file=source_file,
        period_month=period_month,
        period_from=period_from,
        period_to=period_to,
        saldo_inicial_clp=None,
        saldo_final_clp=None,
        cartola_no=cartola_no,
        movements=[],
        parse_status="error",
        parse_error=str(error),
        extractor=extractor,
    )


def parse_cartola_text(
    text: str,
    source_file: str,
    extractor: str,
    table_rows: List[TableRow],
) -> ParsedCartola:
    """Parse one cartola: its period and totals from the `pdftotext -layout` text, its movements from
    the PDF's table rows (`checking_table_rows`)."""
    flat = re.sub(r"\s+", " ", text)
    period_month, period_from, period_to, saldo_inicial, saldo_final, cartola_no = (
        parse_period_and_saldos(flat)
    )
    if not period_month or not period_from or not period_to:
        return ParsedCartola(
            source_file=source_file,
            period_month=period_month or "",
            period_from=period_from,
            period_to=period_to,
            saldo_inicial_clp=saldo_inicial,
            saldo_final_clp=saldo_final,
            cartola_no=cartola_no,
            movements=[],
            parse_status="error",
            parse_error="Could not parse CARTOLA DESDE/HASTA dates.",
            extractor=extractor,
        )

    try:
        row_dates = PdfCartolaRowDates(source_file, period_from, period_to)
        movements = [movement_from_row(row, row_dates.resolve(row.dd_mm, row.text())) for row in table_rows]
    except CartolaRowDateError as e:
        return row_date_error_cartola(
            source_file, period_month, period_from, period_to, cartola_no, e, extractor
        )

    return finalize_checking_cartola(
        source_file,
        period_month,
        period_from,
        period_to,
        flat,
        saldo_inicial,
        saldo_final,
        cartola_no,
        movements,
        table_rows,
        extractor,
    )


def parse_pdf_file(pdf_path: Path) -> ParsedCartola:
    text = extract_pdf_text_pdftotext(pdf_path)
    if text and is_readable_cartola_text(text):
        try:
            table_rows = checking_table_rows(read_pdf_words(pdf_path), pdf_path.name)
        except CartolaColumnError as e:
            return ParsedCartola(
                source_file=pdf_path.name,
                period_month="",
                period_from=None,
                period_to=None,
                saldo_inicial_clp=None,
                saldo_final_clp=None,
                movements=[],
                parse_status="error",
                parse_error=str(e),
                extractor="pdftotext",
            )
        return parse_cartola_text(text, pdf_path.name, "pdftotext", table_rows)
    return ParsedCartola(
        source_file=pdf_path.name,
        period_month="",
        period_from=None,
        period_to=None,
        saldo_inicial_clp=None,
        saldo_final_clp=None,
        movements=[],
        parse_status="unreadable",
        parse_error="no readable cartola text (pdftotext); a scan or an encrypted PDF is not read",
        extractor="",
    )


def parse_foreign_pdf_file(pdf_path: Path) -> dict:
    """A cartola of the foreign-currency account («CUENTA CORRIENTE ME»), as its JSON entry."""
    text = extract_pdf_text_pdftotext(pdf_path)
    if not text or not is_readable_cartola_text(text):
        return {
            **parse_foreign_cartola("", [], pdf_path.name),
            "parse_status": "unreadable",
            "parse_error": "no readable cartola text (pdftotext); a scan or an encrypted PDF is not read",
        }
    return parse_foreign_cartola(text, read_pdf_words(pdf_path), pdf_path.name)


def parse_peso_pdf_file(pdf_path: Path) -> dict:
    return {**cartola_to_dict(parse_pdf_file(pdf_path)), "account_number": account_digits(peek_cartola_pdf_account(pdf_path)) or None}


def cartola_summary_line(c: dict, foreign: bool) -> str:
    """What the run prints of a cartola it read."""
    if foreign:
        return f"to {c['period_to']} ({sum(len(d['movements']) for d in c['days'])} movements)"
    return f"{c['period_month']} [{c['extractor']}] ({len(c['movements'])} movements, saldo final {c['saldo_final_clp']})"


def cartola_to_dict(c: ParsedCartola) -> dict:
    d = asdict(c)
    d["movements"] = [asdict(m) for m in c.movements]
    return d


def parse_only_basenames(argv: list[str]) -> set[str] | None:
    for arg in argv:
        if arg.startswith("--only="):
            names = [n.strip() for n in arg.split("=", 1)[1].split(",") if n.strip()]
            return set(names) if names else None
    return None


def main() -> int:
    only = parse_only_basenames(sys.argv)
    foreign = "--foreign" in sys.argv
    pdfs_dir = resolve_pdfs_dir(foreign)
    reparse = cartola_reparse_names(sys.argv)
    json_path = CFRASER_DIR / ("foreign-checking-cartolas-from-pdf.json" if foreign else "checking-cartolas-from-pdf.json")
    if not pdfs_dir.is_dir():
        print(f"No PDF directory: {pdfs_dir}", file=sys.stderr)
        return 1

    all_pdfs = pdf_files(pdfs_dir)
    if only is not None:
        pdfs = [p for p in all_pdfs if p.name in only]
        missing = sorted(only - {p.name for p in pdfs})
        for name in missing:
            print(f"  WARN --only missing PDF: {name}", file=sys.stderr)
    else:
        pdfs = all_pdfs
    unknown = unknown_reparse_names(reparse, pdfs)
    if unknown:
        print(f"--reparse names no PDF this run reads: {', '.join(unknown)}", file=sys.stderr)
        return 2
    if not pdfs:
        print(f"No PDFs to parse in {pdfs_dir}")
        return 0

    stored = stored_cartola_entries(json_path)
    try:
        entries, parsed, refused = read_cartolas(
            pdfs, stored, parse_foreign_pdf_file if foreign else parse_peso_pdf_file, reparse=reparse
        )
    except PdfDependencyError as e:
        print(str(e), file=sys.stderr)
        return 2
    errors = 0
    for c in parsed:
        if c["parse_status"] != "ok":
            errors += 1
            print(f"  {c['source_file']}: {c['parse_status']} — {c['parse_error']}", file=sys.stderr)
        else:
            print(f"  {c['source_file']}: {cartola_summary_line(c, foreign)}")
    for c in refused:
        print(
            f"  {c['source_file']}: --reparse read {c['parse_status']} — {c['parse_error']}; its stored reading stays",
            file=sys.stderr,
        )
    if len(entries) > len(parsed):
        print(f"  {len(entries) - len(parsed)} cartola(s) kept as read before")

    merged_cartolas = merge_cartola_entries(stored, entries, only_mode=only is not None)
    payload = {
        "generated_at": datetime.utcnow().strftime("%Y-%m-%dT%H:%M:%SZ"),
        "pdfs_dir": str(pdfs_dir),
        "cartolas": merged_cartolas,
    }
    write_cartola_json(json_path, payload)
    print(f"Wrote {json_path} ({len(parsed)} parsed, {len(merged_cartolas)} total cartola(s))")
    if errors:
        print(f"  {errors} cartola(s) not read; each is in the JSON with its reason", file=sys.stderr)
    # A cartola that does not parse fails only itself: its status is in the JSON, which the import
    # reports as unreadable. A non-zero exit means the run itself did not finish.
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
