#!/usr/bin/env python3
"""
Read Santander's yearly «Certificado sobre intereses u otras rentas por operaciones de captación»
(DJ 1890): one row per period a deposit was paid for in the year, so a deposit that renewed has one
row per renewal, under one document number.

  ingest/python/.venv/bin/python ingest/python/term_deposit_certificate.py <certificate.pdf>…

prints `{"certificates": [...]}` (shared schema `parsed-term-deposit-certificates`). A certificate
that does not read fails only itself (`parse_status` `error`): every line of the table must be a row,
each row's interest must be the difference of its amounts, and the rows must add up to the printed
total and to the positive and negative totals of the summary page. That page is printed upside down.

Only peso rows have been seen. A row in another currency is an error, not a guess at its layout.
"""
from __future__ import annotations

import json
import re
import sys
from pathlib import Path
from typing import Any, Dict, List, NamedTuple, Optional, Tuple

from non_statement_documents import fold_line
from statement_values import parse_chilean_decimal, parse_clp_amount, parse_dd_mm_yy_to_iso

TITLE = "CERTIFICADO SOBRE INTERESES U OTRAS RENTAS POR OPERACIONES DE CAPTACION"
ISSUER = "EL BANCO SANTANDER CHILE, CERTIFICA"
RE_YEAR = re.compile(r"DURANTE EL ANO (\d{4}),")
RE_NUMBER = re.compile(r"CERTIFICADO N\S? ?(\d+)")
RE_DOCUMENT_NUMBER = re.compile(r"\d{6,}")
RE_ORIGIN = re.compile(r"\d{2}")
CURRENCY_OF_SYMBOL = {"$": "clp"}

# A word as the PDF places it: (x0, y0, x1, y1, text).
Word = Tuple[float, float, float, float, str]
LINE_Y_TOLERANCE = 2.5
# «POSITIVO», «NEGATIVO» of: deposits, checking balances, other captaciones; then the three updated by the IPC.
SUMMARY_COLUMNS = 12


class CertificateError(ValueError):
    """A certificate that cannot be read as its layout prints it."""


class CertificateHeader(NamedTuple):
    year: int
    number: str


def is_deposit_certificate_text(text: str) -> bool:
    """Santander's DJ 1890 certificate. Every bank prints the title, so the issuer is asked for too."""
    folded = fold_line(text)
    return TITLE in folded and ISSUER in folded


def certificate_header(text: str) -> CertificateHeader:
    folded = fold_line(text)
    year, number = RE_YEAR.search(folded), RE_NUMBER.search(folded)
    if not year or not number:
        raise CertificateError(f"deposit certificate without its {'year' if not year else 'number'}")
    return CertificateHeader(int(year.group(1)), number.group(1))


def certificate_file_name(header: CertificateHeader) -> str:
    """The name a certificate is filed under. A rectified one has a number of its own, so both are kept."""
    return f"{header.year} certificado 1890 {header.number}.pdf"


def _lines(words: List[Word]) -> List[List[Word]]:
    """The words by printed line, top to bottom, each left to right."""
    lines: List[List[Word]] = []
    for w in sorted(words, key=lambda w: w[1] + w[3]):
        mid = (w[1] + w[3]) / 2
        if lines and abs(mid - (lines[-1][0][1] + lines[-1][0][3]) / 2) <= LINE_Y_TOLERANCE:
            lines[-1].append(w)
        else:
            lines.append([w])
    return [sorted(line) for line in lines]


def _pesos(raw: str, what: str) -> int:
    value = parse_chilean_decimal(raw)
    if value is None or not float(value).is_integer():
        raise CertificateError(f"{what}: «{raw}» is not whole pesos")
    return int(value)


def _row(cells: List[str]) -> Dict[str, Any]:
    line = " ".join(cells)
    if len(cells) != 9 or not RE_DOCUMENT_NUMBER.fullmatch(cells[1]) or not RE_ORIGIN.fullmatch(cells[8]):
        raise CertificateError(f"a line of the table is no row ({len(cells)} cells): {line}")
    symbol, number, start, end, principal, payout, interest, real, origin = cells
    currency = CURRENCY_OF_SYMBOL.get(symbol)
    if currency is None:
        raise CertificateError(f"deposit {number}: a row in «{symbol}» is not read yet (pesos only)")
    start_on, end_on = parse_dd_mm_yy_to_iso(start), parse_dd_mm_yy_to_iso(end)
    if start_on is None or end_on is None or end_on <= start_on:
        raise CertificateError(f"deposit {number}: dates {start} and {end}")
    real_interest = parse_clp_amount(real)
    if real_interest is None:
        raise CertificateError(f"deposit {number}: real interest «{real}»")
    row = {
        "currency": currency,
        "document_number": number,
        "start_on": start_on,
        "end_on": end_on,
        "principal": _pesos(principal, f"deposit {number}"),
        "payout": _pesos(payout, f"deposit {number}"),
        "interest": _pesos(interest, f"deposit {number}"),
        "real_interest": real_interest,
        "origin": origin,
    }
    if row["payout"] - row["principal"] != row["interest"]:
        raise CertificateError(f"deposit {number} from {start_on}: its interest is not the difference of its amounts")
    return row


def _table(words: List[Word]) -> Optional[Tuple[List[Dict[str, Any]], Optional[int]]]:
    """A page's rows and, on the page that ends the table, the printed total; None for a page without the table."""
    rows: List[Dict[str, Any]] = []
    started = False
    for line in _lines(words):
        cells = [w[4] for w in line]
        if not started:
            started = cells[:2] == ["(1)", "(2)"]
            continue
        if cells[0] == "TOTALES":
            total = parse_clp_amount(cells[1]) if len(cells) == 2 else None
            if total is None:
                raise CertificateError(f"the total of the real interest is not read: {' '.join(cells)}")
            return rows, total
        if cells[0] == "(*)":
            return rows, None
        rows.append(_row(cells))
    return (rows, None) if started else None


def _summary_totals(words: List[Word], width: float, height: float) -> Optional[List[int]]:
    """The summary page's totals by column, in the order the form numbers them; None for another page."""
    at = {w[4]: w for w in words if w[4] in ("CUADRO", "RESUMEN")}
    if len(at) < 2:
        return None
    if at["CUADRO"][0] > at["RESUMEN"][0]:
        words = [(width - w[2], height - w[3], width - w[0], height - w[1], w[4]) for w in words]
    lines = _lines(words)
    heads = next((line for line in lines if len(line) == SUMMARY_COLUMNS and [w[4] for w in line] == ["POSITIVO", "NEGATIVO"] * 6), None)
    totals = next((line for line in lines if line[0][4] == "TOTALES"), None)
    if heads is None or totals is None:
        raise CertificateError("the summary page prints no columns or no totals")
    out = [0] * SUMMARY_COLUMNS
    for w in totals[1:]:
        value = parse_clp_amount(w[4])
        if value is None:
            raise CertificateError(f"a total of the summary page is not read: {w[4]}")
        out[min(range(SUMMARY_COLUMNS), key=lambda i: abs(heads[i][0] + heads[i][2] - w[0] - w[2]))] = abs(value)
    return out


def parse_certificate(pages: List[Tuple[List[Word], float, float]], text: str) -> Dict[str, Any]:
    """A certificate from its pages' words (with each page's width and height) and its plain text."""
    if not is_deposit_certificate_text(text):
        raise CertificateError("not a Santander deposit certificate")
    header = certificate_header(text)
    rows: List[Dict[str, Any]] = []
    total: Optional[int] = None
    summary: Optional[List[int]] = None
    for words, width, height in pages:
        found = _summary_totals(words, width, height)
        if found is not None:
            summary = found
            continue
        table = _table(words)
        if table is None:
            continue
        if total is not None:
            raise CertificateError("rows after the total")
        rows += table[0]
        total = table[1]
    if total is None or summary is None:
        raise CertificateError(f"no {'total of the table' if total is None else 'summary page'}")
    positive = sum(r["real_interest"] for r in rows if r["real_interest"] > 0)
    negative = -sum(r["real_interest"] for r in rows if r["real_interest"] < 0)
    if positive - negative != total:
        raise CertificateError("the rows do not add up to the printed total")
    if (positive, negative) != (sum(summary[0:6:2]), sum(summary[1:6:2])):
        raise CertificateError("the rows do not add up to the totals of the summary page")
    return {"year": header.year, "number": header.number, "rows": rows}


def read_certificate(path: Path) -> Dict[str, Any]:
    import fitz  # type: ignore  # pymupdf, from the uv environment

    with fitz.open(str(path)) as doc:
        pages = [([tuple(w[:5]) for w in p.get_text("words")], p.rect.width, p.rect.height) for p in doc]
        text = "\n".join(p.get_text() for p in doc)
    return parse_certificate(pages, text)


def main(argv: List[str]) -> int:
    out: List[Dict[str, Any]] = []
    for name in argv:
        path = Path(name)
        try:
            out.append({"source_file": path.name, "parse_status": "ok", **read_certificate(path)})
        except Exception as e:  # one unreadable document fails only itself, named
            out.append({"source_file": path.name, "parse_status": "error", "parse_error": f"{e}" or e.__class__.__name__})
    json.dump({"certificates": out}, sys.stdout, ensure_ascii=False)
    print()
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
