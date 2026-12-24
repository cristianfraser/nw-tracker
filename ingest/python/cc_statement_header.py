"""
What a card statement's header says about itself — its close, period, pay-by and card — and the file
name that follows from it. The inbox organizer and the statement parser both read the header here and
both name the file with `cc_statement_file_name`, so the name a statement is filed under is the one the
parser records as its `source_pdf`.
"""
from __future__ import annotations

import re
import subprocess
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from pypdf import PdfReader  # type: ignore

from cc_pdf_qpdf import peek_pdf_text
from statement_values import parse_dd_mm_yy_to_iso

PARSER_INTERNATIONAL_USD = "international_usd"
PARSER_COMPACT = "compact"
#: `card_product` of a Lider BCI statement, whose file is dated by its period's last day.
CARD_PRODUCT_LIDER_BCI = "LIDER_BCI"


def is_international_statement_text(text: str) -> bool:
    """Santander's international (dollar) statement, by its text: no other issuer prints one."""
    upper = str(text or "").upper()
    return "ESTADO DE CUENTA INTERNACIONAL" in upper or (
        "INTERNACIONAL" in upper and "MONTO US$" in upper
    )


def extract_pdf_text(path: Path, parser: str) -> Tuple[List[str], str]:
    """International USD: pdftotext. CLP: the pypdf body. A PDF with no text layer (an image scan)
    is an error: nothing reads scans."""
    if parser == PARSER_INTERNATIONAL_USD:
        full = peek_pdf_text(path).strip()
        if full:
            return [], full
        raise ValueError(f"{path.name}: no text layer (an image scan is not read)")
    reader = PdfReader(str(path))
    pages: List[str] = []
    for p in reader.pages:
        pages.append(p.extract_text() or "")
    joined = "\n".join(pages)
    if joined.strip():
        return pages, joined
    raise ValueError(f"{path.name}: no text layer (an image scan is not read)")


def pdftotext_layout_full(pdf_path: Path) -> str:
    try:
        return subprocess.check_output(
            ["pdftotext", "-layout", str(pdf_path), "-"],
            text=True,
            stderr=subprocess.DEVNULL,
        )
    except (FileNotFoundError, subprocess.CalledProcessError, OSError):
        return ""


RE_STMT_DATE_CELL = re.compile(r"^(\d{1,2})\s*/\s*(\d{1,2})\s*/\s*(\d{4})$")


def normalize_statement_date(raw: str) -> str:
    s = str(raw or "").strip()
    if not s or "XXXX" in s.upper():
        return ""
    m = RE_STMT_DATE_CELL.match(s)
    if m:
        return f"{int(m.group(1)):02d}/{int(m.group(2)):02d}/{m.group(3)}"
    m2 = re.match(r"^(\d{2}/\d{2}/\d{4})$", s)
    return m2.group(1) if m2 else ""


def statement_date_from_source_pdf(source_pdf: str) -> str:
    m = re.match(r"^(\d{4})-(\d{2})-(\d{2})\s", str(source_pdf or "").strip())
    if not m:
        return ""
    return f"{int(m.group(3)):02d}/{int(m.group(2)):02d}/{m.group(1)}"


def _date_after_header(full: str, header: str, within: int = 14) -> str:
    lines = [ln.strip() for ln in full.splitlines()]
    for i, ln in enumerate(lines):
        if header.upper() in ln.upper():
            for j in range(i + 1, min(i + 1 + within, len(lines))):
                cand = normalize_statement_date(lines[j])
                if cand:
                    return cand
    return ""


def _fill_period_and_pay_by(meta: Dict[str, Any], full: str) -> None:
    if (
        str(meta.get("period_from") or "").strip()
        and str(meta.get("period_to") or "").strip()
        and str(meta.get("pay_by") or "").strip()
    ):
        return
    lines = [ln.strip() for ln in full.splitlines() if ln.strip()]
    period_dates: List[str] = []
    for i, ln in enumerate(lines):
        if re.search(r"PER[IÍ]ODO\s+FACTURADO\s+DESDE", ln, re.I):
            inline = re.findall(r"(\d{2}/\d{2}/\d{4})", ln)
            period_dates.extend(inline)
            for j in range(i + 1, min(i + 8, len(lines))):
                if re.search(r"PER[IÍ]ODO\s+FACTURADO\s+HASTA", lines[j], re.I):
                    period_dates.extend(re.findall(r"(\d{2}/\d{2}/\d{4})", lines[j]))
                    break
                if re.search(r"PAGAR\s+HASTA", lines[j], re.I):
                    period_dates.extend(re.findall(r"(\d{2}/\d{2}/\d{4})", lines[j]))
                    break
                m = re.match(r"^(\d{2}/\d{2}/\d{4})$", lines[j])
                if m:
                    period_dates.append(m.group(1))
            break
    if len(period_dates) >= 2:
        if not str(meta.get("period_from") or "").strip():
            meta["period_from"] = period_dates[0]
        if not str(meta.get("period_to") or "").strip():
            meta["period_to"] = period_dates[1]
    if len(period_dates) >= 3 and not str(meta.get("pay_by") or "").strip():
        meta["pay_by"] = period_dates[2]
    if not meta.get("pay_by"):
        m = re.search(r"PAGAR\s+HASTA\s+(\d{2}/\d{2}/\d{4})", full, re.I)
        if m:
            meta["pay_by"] = m.group(1)


def extract_card_last4(full: str) -> str:
    """Last four digits from statement header: masked XXXX…, or the card printed in full (after
    its label on international PDFs, on a line of its own in 2018–2020)."""
    m = re.search(r"X{4}\s*X{4}\s*X{4}\s*(\d{4})", full, re.I)
    if m:
        return m.group(1)
    m = re.search(r"XXXXXXXXXXXX(\d{4})", full, re.I)
    if m:
        return m.group(1)
    # International USD: pdftotext often breaks the 16-digit PAN across lines after TARJETA DE CRÉDITO.
    m = re.search(
        r"TARJETA(?:\s+DE\s+CR[EÉ]DITO)?.*?(?=FECHA\s+ESTADO|\n\s*Consideramos)",
        full,
        re.I | re.S,
    )
    if m:
        quads = re.findall(r"\b\d{4}\b", m.group(0))
        if len(quads) >= 4:
            return quads[-1]
    m = re.search(r"^(?:\d{4} ){3}(\d{4})$", full, re.M)
    return m.group(1) if m else ""


RE_PERIOD_PAIR = re.compile(
    r"PER[IÍ]ODO\s+FACTURADO[^\d]*(\d{2}/\d{2}/\d{4})[^\d]*(\d{2}/\d{2}/\d{4})",
    re.I,
)
RE_PERIOD_DESDE_HASTA = re.compile(
    r"PER[IÍ]ODO\s+FACTURADO\s+DESDE\s+(\d{2}/\d{2}/\d{4}).*?"
    r"PER[IÍ]ODO\s+FACTURADO\s+HASTA\s+(\d{2}/\d{2}/\d{4})",
    re.I | re.S,
)


def _fill_period_from_glued_text(meta: Dict[str, Any], text: str) -> None:
    """Fill period_from / period_to / pay_by still missing when the labels and dates are glued
    across lines (DESDE … HASTA in one span)."""
    if not str(meta.get("period_from") or "").strip() or not str(meta.get("period_to") or "").strip():
        m = RE_PERIOD_PAIR.search(text)
        if m:
            if not str(meta.get("period_from") or "").strip():
                meta["period_from"] = m.group(1)
            if not str(meta.get("period_to") or "").strip():
                meta["period_to"] = m.group(2)
    if not str(meta.get("period_from") or "").strip() or not str(meta.get("period_to") or "").strip():
        m2 = RE_PERIOD_DESDE_HASTA.search(text)
        if m2:
            if not str(meta.get("period_from") or "").strip():
                meta["period_from"] = m2.group(1)
            if not str(meta.get("period_to") or "").strip():
                meta["period_to"] = m2.group(2)
    if not str(meta.get("pay_by") or "").strip():
        m3 = re.search(r"PAGAR\s+HASTA\s+(\d{2}/\d{2}/\d{4})", text, re.I)
        if m3:
            meta["pay_by"] = m3.group(1)


def read_statement_header(full: str, source_pdf: str) -> Dict[str, str]:
    """
    The header fields one rendering of the text states: `statement_date`, `period_from`, `period_to`,
    `pay_by` (DD/MM/YYYY) and `card_last4`, each empty when not read. The pay-by is never taken for
    the close. A file already named `YYYY-MM-DD …` dates a statement whose text prints no close.
    """
    meta: Dict[str, str] = {
        "statement_date": "",
        "period_from": "",
        "period_to": "",
        "pay_by": "",
        "card_last4": extract_card_last4(full),
    }
    m = re.search(
        r"FECHA\s+ESTADO\s+DE\s+CUENTA[^\d]*(\d{2}/\d{2}/\d{4})",
        full,
        re.I,
    ) or re.search(r"FECHA\s+ESTADO\s+DE\s+CUENTA\s*(\d{2}/\d{2}/\d{4})", full, re.I)
    if m:
        meta["statement_date"] = normalize_statement_date(m.group(1))
    if not meta["statement_date"]:
        m = re.search(
            r"(\d{1,2}\s*/\s*\d{1,2}\s*/\s*\d{4})\s*FECHA\s+ESTADO\s+DE\s+CUENTA",
            full,
            re.I,
        )
        if m:
            meta["statement_date"] = normalize_statement_date(m.group(1))
    if not meta["statement_date"]:
        m = re.search(
            r"FECHA\s+ESTADO\s+DE\s+CUENTA[\s\n]+(\d{1,2}\s*/\s*\d{1,2}\s*/\s*\d{4})",
            full,
            re.I,
        )
        if m:
            meta["statement_date"] = normalize_statement_date(m.group(1))
    m = RE_PERIOD_PAIR.search(full)
    if m:
        meta["period_from"], meta["period_to"] = m.group(1), m.group(2)
    m_desde = re.search(r"PER[IÍ]ODO\s+FACTURADO\s+DESDE\s+(\d{2}/\d{2}/\d{4})", full, re.I)
    m_hasta = re.search(r"PER[IÍ]ODO\s+FACTURADO\s+HASTA\s+(\d{2}/\d{2}/\d{4})", full, re.I)
    if m_desde and not meta["period_from"].strip():
        meta["period_from"] = normalize_statement_date(m_desde.group(1))
    if m_hasta and not meta["period_to"].strip():
        meta["period_to"] = normalize_statement_date(m_hasta.group(1))
    m = re.search(r"PAGAR\s+HASTA\s+(\d{2}/\d{2}/\d{4})", full, re.I)
    if m:
        meta["pay_by"] = m.group(1)
    if not meta["statement_date"]:
        meta["statement_date"] = _date_after_header(full, "FECHA ESTADO DE CUENTA")
    if not meta["statement_date"]:
        meta["statement_date"] = statement_date_from_source_pdf(source_pdf)
    _fill_period_and_pay_by(meta, full)
    _fill_period_from_glued_text(meta, full)
    return meta


def infer_period_from_statement_close_santander(meta: Dict[str, Any]) -> None:
    """21→20 cycle when the PDF has a close date but no PERÍODO FACTURADO block (legacy/damaged)."""
    if str(meta.get("period_from") or "").strip() and str(meta.get("period_to") or "").strip():
        return
    sd = normalize_statement_date(str(meta.get("statement_date") or ""))
    if not sd:
        return
    m = re.match(r"^(\d{2})/(\d{2})/(\d{4})$", sd)
    if not m:
        return
    _d, mo, y = int(m.group(1)), int(m.group(2)), int(m.group(3))
    if not str(meta.get("period_to") or "").strip():
        meta["period_to"] = sd
    if not str(meta.get("period_from") or "").strip():
        prev_mo = 12 if mo == 1 else mo - 1
        prev_y = y - 1 if mo == 1 else y
        meta["period_from"] = f"21/{prev_mo:02d}/{prev_y}"


def reconcile_statement_date_with_period_to(meta: Dict[str, Any]) -> None:
    """Santander statement close = period_to; FECHA lines can pick noise from other pages."""
    pt = normalize_statement_date(str(meta.get("period_to") or ""))
    if not pt:
        return
    sd = normalize_statement_date(str(meta.get("statement_date") or ""))
    if not sd or sd != pt:
        meta["statement_date"] = pt


def settle_statement_header(meta: Dict[str, Any], layout_text: str, source_pdf: str) -> None:
    """
    Finish a header read from the body text: what `pdftotext -layout` states replaces it (the body
    text often drops or scrambles the inline dates), a missing period follows from the close, and the
    close is the period's last day.
    """
    if str(layout_text or "").strip():
        for key, value in read_statement_header(layout_text, source_pdf).items():
            if value.strip():
                meta[key] = value
    infer_period_from_statement_close_santander(meta)
    reconcile_statement_date_with_period_to(meta)


def statement_close_iso(meta: Dict[str, Any]) -> Optional[str]:
    """The one date a statement's file is named by: its close. Lider BCI's is its period's last
    day; any other statement's is its statement date, which `settle_statement_header` made that."""
    if str(meta.get("card_product") or "") == CARD_PRODUCT_LIDER_BCI:
        pt = parse_dd_mm_yy_to_iso(meta.get("period_to"))
        if pt:
            return pt
    sd = parse_dd_mm_yy_to_iso(meta.get("statement_date"))
    if sd:
        return sd
    return parse_dd_mm_yy_to_iso(meta.get("period_to"))


def cc_statement_file_name(meta: Dict[str, Any], usd: bool) -> str:
    """
    The file name of a card statement, peso or dollar: `<close> estado de cuenta tarjeta[ usd]
    <last4>.pdf`. The only place that builds it. Raises when the header has no close; a header with
    no card names the file without one, as a statement not yet in a card folder may be.
    """
    iso = statement_close_iso(meta)
    if not iso:
        raise ValueError("a card statement with no close date has no file name")
    last4 = str(meta.get("card_last4") or "").strip()
    if last4 and not re.fullmatch(r"\d{4}", last4):
        raise ValueError(f"a card statement's card must be four digits, not {last4!r}")
    kind = "estado de cuenta tarjeta usd" if usd else "estado de cuenta tarjeta"
    return f"{iso} {kind}{' ' + last4 if last4 else ''}.pdf"
