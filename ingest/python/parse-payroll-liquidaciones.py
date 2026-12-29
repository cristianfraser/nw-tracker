#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Parse Chilean payroll liquidación PDFs under cfraser/liquidaciones/ into JSON cache.

System tools: poppler (`pdftotext`). Layouts with a reader of their own: Buk's liquidación (`buk`) and the
Dirección del Trabajo's electronic finiquito (`dt_finiquito`). A PDF with no text layer (a scan) or of any
other layout is named in the index (`failures`): the importer reads it by its columns (`payslip_columns.py`)
or asks the person, and either leaves a stored reading here. So does a payslip corrected in the app; one
typed with no PDF is its own file, `<YYYY>/<YYYY-MM>-<employer>.typed.json`.

From repo root:
  npm run parse:payroll-liquidaciones
  npm run import:payroll-liquidaciones   (ingest: sends the parse to the server as employment.payslips)

Cache: cfraser/payroll-parsing-output/per-pdf/<sha256>.json (records: back them up). A payslip
with a stored reading keeps it whatever the parser version is now (the reading is its record): only
PDFs with none are parsed; a stored reading that does not load fails its payslip.
Flags: --reparse=rel/path.pdf (repeatable: read that payslip and its sources' copies again — a new
payslip a parser misread, after the parser fix, or a copy read by a newer parser that now differs
from the payslip's stored reading),
--skip=rel/path.pdf (repeatable)
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from cfraser_dir import cfraser_dir

SCRIPT_DIR = Path(__file__).resolve().parent
CFRASER_DIR = cfraser_dir()
LIQUIDACIONES_DIR = Path(
    os.environ.get("CFRASER_LIQUIDACIONES_DIR", str(CFRASER_DIR / "liquidaciones"))
)
PARSE_CACHE_DIR = Path(
    os.environ.get(
        "PAYROLL_PARSE_CACHE_DIR",
        str(CFRASER_DIR / "payroll-parsing-output"),
    )
)
PARSE_CACHE_PER_PDF_DIR = PARSE_CACHE_DIR / "per-pdf"
# Recorded on each reading (provenance); a stored reading is served whatever version made it.
PARSER_VERSION_FILES = (
    SCRIPT_DIR / "parse-payroll-liquidaciones.py",
    SCRIPT_DIR / "statement_values.py",
)
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from statement_values import parse_clp_amount as parse_clp_amount_printed  # noqa: E402
from pdf_files import pdf_files  # noqa: E402


class ToolMissing(RuntimeError):
    """A program the parser needs is not installed: no payslip's own fault, so the run fails."""


class PayslipUnread(ValueError):
    """A payslip that is not read, with the kind of fault the importer sorts its notice by."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


def parser_version_hash() -> str:
    h = hashlib.sha256()
    for p in PARSER_VERSION_FILES:
        h.update(p.read_bytes())
    return h.hexdigest()[:16]


def pdf_bytes_sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def pdftotext_layout(path: Path) -> str:
    try:
        out = subprocess.check_output(
            ["pdftotext", "-layout", str(path), "-"],
            stderr=subprocess.PIPE,
        )
    except FileNotFoundError as e:
        raise ToolMissing("pdftotext not found (install poppler)") from e
    except subprocess.CalledProcessError as e:
        raise RuntimeError(f"pdftotext failed for {path}: {e.stderr.decode()}") from e
    return out.decode("utf-8", errors="replace")


def extract_payroll_pdf_text(path: Path) -> str:
    """The PDF's text layer; a PDF without one (an image scan) is not read."""
    text = pdftotext_layout(path)
    if len(text.strip()) < 40:
        raise PayslipUnread("no_text", "no text layer (an image scan is not read)")
    return text


PAYROLL_ZERO_TOKENS = frozenset({"-", "0", "0,0", "0,00", "0,0000", "00"})
RE_CHILEAN_DECIMAL_AMOUNT = re.compile(r"\d{1,3}(?:\.\d{3})*,\d{2}")
RE_CHILEAN_AMOUNT = re.compile(r"-?(?:\d{1,3}(?:\.\d{3})+|\d+)(?:,\d+)?")


def parse_clp_amount(raw: str) -> Optional[int]:
    """Payroll amounts through the shared peso parser (`statement_values.parse_clp_amount`): a
    comma with no dot around it groups thousands; anything else that is not a printed amount keeps
    just its digits. A printed zero reads as absent."""
    s = str(raw or "").strip()
    if not s or s in PAYROLL_ZERO_TOKENS:
        return None
    if "," in s and "." not in s and not RE_CHILEAN_DECIMAL_AMOUNT.fullmatch(s):
        s = s.replace(",", "")
    elif not RE_CHILEAN_AMOUNT.fullmatch(s):
        s = re.sub(r"[^\d]", "", s)
        if not s:
            return None
    return parse_clp_amount_printed(s)


# A printed UF: «40.000,50» (thousands dots, decimal comma), «40000,50» or «40000.50».
RE_UF_COMMA_DECIMAL = re.compile(r"\d+,\d+|\d{1,3}(?:\.\d{3})+,\d+")
RE_UF_DOT_DECIMAL = re.compile(r"\d+(?:\.\d+)?")


def parse_uf_amount(raw: str) -> Optional[float]:
    s = str(raw or "").strip().replace(" ", "")
    if not s:
        return None
    if RE_UF_COMMA_DECIMAL.fullmatch(s):
        return float(s.replace(".", "").replace(",", "."))
    if RE_UF_DOT_DECIMAL.fullmatch(s):
        return float(s)
    raise ValueError(f"payslip UF: not an amount: {raw!r}")


def period_month_from_path(path: Path) -> str:
    """«2018-03.pdf», or «2026-04-finiquito.pdf» for a second document of the month."""
    m = re.search(r"(\d{4})-(\d{2})(?:-[a-z0-9-]+)?\.pdf$", path.name, re.IGNORECASE)
    if not m:
        raise ValueError(f"cannot infer period_month from filename: {path.name}")
    return f"{m.group(1)}-{m.group(2)}"


def rel_source_pdf(path: Path) -> str:
    try:
        return path.relative_to(CFRASER_DIR).as_posix()
    except ValueError:
        return path.as_posix()


def detect_format(text: str) -> str:
    upper = text.upper()
    normalized = (
        upper.replace("Ó", "O")
        .replace("Í", "I")
        .replace("Á", "A")
        .replace("É", "E")
        .replace("Ú", "U")
        .replace("Ñ", "N")
    )
    if "FINIQUITO LABORAL" in normalized and "TOTAL PAGOS BRUTOS" in normalized:
        return "dt_finiquito"
    if "LIQUIDACION DE SUELDO" in normalized and "LIQUIDO A RECIBIR" in normalized and "BUK.CL" in normalized:
        return "buk"
    raise PayslipUnread("unknown_layout", "unknown payroll PDF layout")


def buk_amount(text: str, label: str, required: bool = True) -> Optional[int]:
    """«Label   $ 1.234.567» on the label's own line (Buk prints «$0» for an empty section).
    A printed zero is 0 here, not absent: every label read is one the layout always prints."""
    m = re.search(rf"{label}:?[ \t]+\$[ \t]*(\d{{1,3}}(?:\.\d{{3}})*|0)\b", text, re.IGNORECASE | re.MULTILINE)
    if not m:
        if required:
            raise ValueError(f"Buk liquidación: no amount after {label!r}")
        return None
    v = parse_clp_amount_printed(m.group(1))
    if v is None:
        raise ValueError(f"Buk liquidación: not an amount after {label!r}: {m.group(1)!r}")
    return v


def parse_buk(text: str, period_month: str) -> Dict[str, Any]:
    """Buk's «Liquidación de Sueldo» (2026-09 →): two columns, HABERES on the left (imponibles,
    then no imponibles) and DESCUENTOS on the right, every amount as «$ 1.234.567». The section
    totals must equal their lines and haberes − descuentos the líquido, or the parse fails."""
    emp_m = re.search(r"Empleador:\s*(.+?)\s*\(([\d.]+-[\dkK])\)", text)
    if not emp_m:
        raise ValueError("Buk liquidación: no «Empleador: name (RUT)» line")
    mes_m = re.search(r"^\s*Mes:\s*(\S+ \d{4})", text, re.MULTILINE)

    base = buk_amount(text, r"^[ \t]+Sueldo Base")  # the month's prorated base; the header's is the contract's
    gratificacion = buk_amount(text, r"Gratificaci[oó]n", required=False) or 0
    colacion = buk_amount(text, r"Colaci[oó]n", required=False) or 0
    movilizacion = buk_amount(text, r"Movilizaci[oó]n", required=False) or 0
    conectividad = buk_amount(text, r"Conectividad", required=False) or 0
    total_imponible = buk_amount(text, r"HABERES IMPONIBLES")
    total_no_imponible = buk_amount(text, r"HABERES NO IMPONIBLES")
    total_haberes = buk_amount(text, r"TOTAL HABERES")

    desc_afp = buk_amount(text, r"Cotiz\. Previ\. Obligatoria")
    # Health = the legal 7% plus the Isapre plan's excess («Adicional Salud»): what was paid.
    desc_health = buk_amount(text, r"Cotiz\. Salud Obligatoria") + (buk_amount(text, r"Adicional Salud", required=False) or 0)
    desc_tax = buk_amount(text, r"Impuesto [UÚ]nico", required=False) or 0
    desc_cesantia = buk_amount(text, r"Seguro (?:de )?Cesant[ií]a", required=False) or 0
    desc_apv = buk_amount(text, r"A\.?P\.?V\.?", required=False) or 0
    legales = buk_amount(text, r"DESCUENTOS LEGALES")
    otros = buk_amount(text, r"OTROS DESCUENTOS")
    total_descuentos = buk_amount(text, r"TOTAL DESCUENTOS")
    liquido = buk_amount(text, r"L[IÍ]QUIDO A RECIBIR")

    checks = [
        ("imponibles", base + gratificacion, total_imponible),
        ("no imponibles", colacion + movilizacion + conectividad, total_no_imponible),
        ("haberes", total_imponible + total_no_imponible, total_haberes),
        ("descuentos legales", desc_afp + desc_health + desc_tax + desc_cesantia + desc_apv, legales),
        ("descuentos", legales + otros, total_descuentos),
        ("líquido", total_haberes - total_descuentos, liquido),
    ]
    for name, parts, printed in checks:
        if parts != printed:
            raise ValueError(f"Buk liquidación: {name} lines add to {parts:,}, printed {printed:,}")

    uf_m = re.search(r"UF:\s*\$\s*([\d.,]+)", text)
    return {
        "format": "buk",
        "period_month": period_month,
        "employer_name": emp_m.group(1).strip(),
        "employer_rut": emp_m.group(2).upper(),
        "pay_period_label": mes_m.group(1) if mes_m else period_month,
        "earning_type": "salary",
        "base_salary_clp": base,
        "colacion_clp": colacion,
        "movilizacion_clp": movilizacion,
        "gratificacion_clp": gratificacion,
        "total_imponible_clp": total_imponible,
        "total_no_imponible_clp": total_no_imponible,
        "total_haberes_clp": total_haberes,
        "desc_afp_clp": desc_afp,
        "desc_health_clp": desc_health,
        "desc_tax_clp": desc_tax,
        "desc_cesantia_clp": desc_cesantia,
        "desc_apv_clp": desc_apv,
        "desc_other_clp": otros,
        "total_descuentos_clp": total_descuentos,
        "liquido_clp": liquido,
        "uf_mes": parse_uf_amount(uf_m.group(1)) if uf_m else None,
        "utm_mes": None,
        "tope_previsional_uf": None,
        "tope_cesantia_uf": None,
    }


# ---------------------------------------------------------------------------------------------
# Every printed line
# ---------------------------------------------------------------------------------------------
#
# A payslip's HABERES and DESCUENTOS are read line by line, as printed: `{side, section, label,
# amount}`. The parse fails unless the lines add up to every total the payslip prints and haberes −
# descuentos = líquido, since a line that is missed or misread breaks one of those sums.

AMOUNT_TOKEN = r"(?:\d{1,3}(?:[.,]\d{3})+(?:,\d{2})?|\d+(?:,\d{2})?)"
RE_LINE_AMOUNT = re.compile(rf"^\$?\s*({AMOUNT_TOKEN})$")
RE_LINE_LABEL_AMOUNT = re.compile(rf"^(.*?\S)\s*:?\s+\$\s*({AMOUNT_TOKEN})$")

# Totals and subtotals are read as checks, never as lines. Each maps to what it closes.
HABER_TOTAL_LABELS: Tuple[Tuple[str, str], ...] = (
    (r"(?:sub\s*)?total\s+haberes\s+no\s+imponibles?", "no_imponible"),
    (r"haberes\s+no\s+imponibles?", "no_imponible_header"),
    (r"(?:sub\s*)?total\s+(?:haberes\s+)?imponibles?", "imponible"),
    (r"haberes\s+imponibles?", "imponible_header"),
    (r"total\s+haberes", "total"),
)
DESCUENTO_TOTAL_LABELS: Tuple[Tuple[str, str], ...] = (
    (r"total\s+descuentos\s+legales", "legal"),
    (r"descuentos\s+legales", "legal_header"),
    (r"total\s+otros\s+descuentos", "other"),
    (r"otros\s+descuentos", "other_header"),
    (r"total\s+descuentos", "total"),
    (r"alcance\s+l[ií]quido|l[ií]quido\s+a\s+pag(?:o|ar)|sueldo\s+l[ií]quido|l[ií]quido\s+a\s+recibir", "net"),
)


def _total_kind(label: str, table: Tuple[Tuple[str, str], ...]) -> Optional[str]:
    for pat, kind in table:
        if re.fullmatch(pat, label.strip(), re.IGNORECASE):
            return kind
    return None


def _line_amount(raw: str) -> int:
    """A printed line amount; «(52,715)» (a deduction printed among the haberes) is negative."""
    tok = raw.replace("$", "").strip()
    sign = 1
    if tok.startswith("(") and tok.endswith(")"):
        sign, tok = -1, tok[1:-1].strip()
    if tok == "0":
        return 0
    v = parse_clp_amount(tok)
    if v is None:
        raise ValueError(f"payslip line: not an amount: {raw!r}")
    return sign * v


def _row_cells(line: str) -> List[Tuple[int, str, int, int]]:
    """(column, label, amount, end column) cells of one printed row: chunks separated by 2+ spaces,
    a label chunk followed by an amount chunk, or one chunk ending in «$ amount»."""
    chunks = [(m.start(), m.group(0)) for m in re.finditer(r"\S+(?: \S+)*", line)]
    cells: List[Tuple[int, str, int, int]] = []
    pending: Optional[Tuple[int, str]] = None
    for col, chunk in chunks:
        if RE_LINE_AMOUNT.match(chunk):
            if pending is not None:
                cells.append((pending[0], pending[1], _line_amount(chunk), col + len(chunk)))
                pending = None
            continue
        m = RE_LINE_LABEL_AMOUNT.match(chunk)
        if m and re.search(r"[A-Za-zÁÉÍÓÚÑáéíóúñ]", m.group(1)):
            cells.append((col, m.group(1).rstrip(":").strip(), _line_amount(m.group(2)), col + len(chunk)))
            pending = None
            continue
        if chunk.strip("-– ") == "":
            continue
        pending = (col, chunk.rstrip(":").strip())
    return cells


def _check(name: str, parts: int, printed: Optional[int]) -> None:
    if printed is not None and parts != printed:
        raise ValueError(f"payslip lines: {name} lines add up to {parts:,}, printed {printed:,}")


def extract_column_lines(text: str, parsed: Dict[str, Any]) -> List[Dict[str, Any]]:
    """Lines of Buk's two-column layout: the block from the first row that carries both HABERES and
    DESCUENTOS to the row carrying both totals.
    The right column starts after the first two-cell row's left amount (a right-hand header can
    sit further right than its own lines: Buk)."""
    rows = text.splitlines()
    start = next(
        (i for i, r in enumerate(rows) if re.search(r"HABERES", r, re.IGNORECASE) and re.search(r"DESCUENTOS", r, re.IGNORECASE)),
        None,
    )
    if start is None:
        raise ValueError("payslip lines: no HABERES / DESCUENTOS header row")
    split_x: Optional[int] = None
    haberes: List[Dict[str, Any]] = []
    descuentos: List[Dict[str, Any]] = []
    totals: Dict[str, int] = {}
    haber_section: Optional[str] = None
    desc_section: Optional[str] = None
    pending_haber: List[Dict[str, Any]] = []
    pending_desc: List[Dict[str, Any]] = []
    ended = False
    for row in rows[start:]:
        cells = _row_cells(row)
        if not cells:
            continue
        if split_x is None:
            if len(cells) < 2:
                continue
            split_x = cells[0][3] + 1
        for col, label, amount, _end in cells:
            right = col >= split_x
            if not right:
                kind = _total_kind(label, HABER_TOTAL_LABELS)
                if kind is None:
                    line = {"side": "haber", "section": haber_section, "label": label, "amount": amount}
                    haberes.append(line)
                    if haber_section is None:
                        pending_haber.append(line)
                elif kind.endswith("_header"):
                    haber_section = kind[: -len("_header")]
                    totals[haber_section] = amount
                elif kind in ("imponible", "no_imponible"):
                    for line in pending_haber:
                        line["section"] = kind
                    pending_haber = []
                    totals[kind] = amount
                    if kind == "imponible":
                        haber_section = None
                else:
                    totals["haberes"] = amount
            else:
                kind = _total_kind(label, DESCUENTO_TOTAL_LABELS)
                if kind is None:
                    line = {"side": "descuento", "section": desc_section, "label": label, "amount": amount}
                    descuentos.append(line)
                    if desc_section is None:
                        pending_desc.append(line)
                elif kind.endswith("_header"):
                    desc_section = kind[: -len("_header")]
                    totals[desc_section] = amount
                elif kind in ("legal", "other"):
                    for line in pending_desc:
                        line["section"] = kind
                    pending_desc = []
                    totals[kind] = amount
                elif kind == "total":
                    totals["descuentos"] = amount
                    ended = True
        if ended and "haberes" in totals:
            break
    if "haberes" not in totals or "descuentos" not in totals:
        raise ValueError("payslip lines: no TOTAL HABERES / TOTAL DESCUENTOS row")
    # A layout that closes the taxable section but prints no non-taxable subtotal:
    # what follows the taxable subtotal is non-taxable.
    if pending_haber and "imponible" in totals:
        for line in pending_haber:
            line["section"] = "no_imponible"
    lines = haberes + descuentos
    _check_lines(lines, totals, parsed)
    return lines


def _check_lines(lines: List[Dict[str, Any]], totals: Dict[str, int], parsed: Dict[str, Any]) -> None:
    hab = [l for l in lines if l["side"] == "haber"]
    des = [l for l in lines if l["side"] == "descuento"]
    _check("haberes", sum(l["amount"] for l in hab), totals.get("haberes"))
    _check("descuentos", sum(l["amount"] for l in des), totals.get("descuentos"))
    _check("haberes − descuentos (líquido)", totals["haberes"] - totals["descuentos"], parsed["liquido_clp"])
    for section in ("no_imponible", "legal", "other"):
        if section in totals:
            _check(section, sum(l["amount"] for l in lines if l["section"] == section), totals[section])
    # The taxable total can be capped (a payslip above the cap prints the capped base), so only a
    # taxable total above the lines' sum is an error.
    if "imponible" in totals:
        parts = sum(l["amount"] for l in hab if l["section"] == "imponible")
        if parts < totals["imponible"]:
            raise ValueError(f"payslip lines: taxable lines add up to {parts:,}, printed {totals['imponible']:,}")


def extract_payslip_lines(text: str, fmt: str, parsed: Dict[str, Any]) -> List[Dict[str, Any]]:
    lines = extract_column_lines(text, parsed)
    for i, line in enumerate(lines):
        line["position"] = i
    return lines


def finiquito_row(fmt: str, period_month: str, employer_name: str, employer_rut: Optional[str], label: str,
                  haberes: int, descuentos: int, tax: Optional[int], liquido: int) -> Dict[str, Any]:
    """A finiquito as a payslip of kind severance: its totals; every line is in `lines`."""
    return {
        "format": fmt,
        "period_month": period_month,
        "employer_name": employer_name,
        "employer_rut": employer_rut,
        "pay_period_label": label,
        "earning_type": "severance",
        "base_salary_clp": None,
        "colacion_clp": None,
        "movilizacion_clp": None,
        "gratificacion_clp": None,
        "total_imponible_clp": None,
        "total_no_imponible_clp": None,
        "total_haberes_clp": haberes,
        "desc_afp_clp": None,
        "desc_health_clp": None,
        "desc_tax_clp": tax,
        "desc_cesantia_clp": None,
        "desc_apv_clp": None,
        "desc_other_clp": None,
        "total_descuentos_clp": descuentos,
        "liquido_clp": liquido,
        "uf_mes": None,
        "utm_mes": None,
        "tope_previsional_uf": None,
        "tope_cesantia_uf": None,
    }


def _finiquito_items(block: str, side: str) -> List[Dict[str, Any]]:
    """«- Label $ 1.234.567» rows (a «$ 0» concept is printed for every item the form lists, and
    is not a line)."""
    lines: List[Dict[str, Any]] = []
    for m in re.finditer(r"^\s*-\s*(.+?)\s*\$\s*([\d.]+)\s*$", block, re.MULTILINE):
        amount = parse_clp_amount_printed(m.group(2))
        if amount is None:
            raise ValueError(f"finiquito: not an amount: {m.group(0)!r}")
        if amount != 0:
            lines.append({"side": side, "section": None, "label": m.group(1).strip(), "amount": amount})
    return lines


def parse_dt_finiquito(text: str, period_month: str) -> Dict[str, Any]:
    """The Dirección del Trabajo's electronic finiquito: PAGOS and DESCUENTOS lists («- Concepto $
    amount»), TOTAL PAGOS BRUTOS, TOTAL DESCUENTOS, SUBTOTAL LIQUIDO, REAJUSTES E INTERESES and SUMA
    LÍQUIDA A PAGAR. Every sum must hold."""
    emp_m = re.search(r"Empleador\(a\):\s*(.+?)\s+RUT:\s*([\d.]+-[\dkK])", text)
    if not emp_m:
        raise ValueError("finiquito: no «Empleador(a): name RUT: …» line")
    date_m = re.search(r"Con fecha (\d{2}/\d{2}/\d{4})", text)

    def total(label: str) -> int:
        m = re.search(rf"{label}:?\s*\$\s*([\d.]+)", text, re.IGNORECASE)
        if not m:
            raise ValueError(f"finiquito: no {label}")
        v = parse_clp_amount_printed(m.group(1))
        return 0 if v is None else v

    pagos_m = re.search(r"PAGOS:(.*?)TOTAL PAGOS BRUTOS", text, re.DOTALL)
    desc_m = re.search(r"DESCUENTOS:(.*?)TOTAL DESCUENTOS", text, re.DOTALL)
    if not pagos_m or not desc_m:
        raise ValueError("finiquito: no PAGOS / DESCUENTOS lists")
    haberes = _finiquito_items(pagos_m.group(1), "haber")
    descuentos = _finiquito_items(desc_m.group(1), "descuento")
    pagos, desc_total = total("TOTAL PAGOS BRUTOS"), total("TOTAL DESCUENTOS")
    subtotal, reajustes, liquido = total("SUBTOTAL L[IÍ]QUIDO"), total("REAJUSTES E INTERESES"), total("SUMA L[IÍ]QUIDA A PAGAR")
    if reajustes:
        haberes.append({"side": "haber", "section": None, "label": "Reajustes e intereses", "amount": reajustes})
        pagos += reajustes
    _check("pagos", sum(l["amount"] for l in haberes), pagos)
    _check("descuentos", sum(l["amount"] for l in descuentos), desc_total)
    _check("subtotal líquido", pagos - reajustes - desc_total, subtotal)
    _check("suma líquida", pagos - desc_total, liquido)
    tax = sum(l["amount"] for l in descuentos if re.match(r"impuesto", l["label"], re.IGNORECASE)) or None
    row = finiquito_row("dt_finiquito", period_month, emp_m.group(1).strip(), emp_m.group(2).upper(),
                        f"Finiquito {date_m.group(1)}" if date_m else f"Finiquito {period_month}",
                        pagos, desc_total, tax, liquido)
    row["lines"] = haberes + descuentos
    return row


AFP_NAMES = ("planvital", "modelo", "uno", "capital", "cuprum", "habitat", "provida")


def detect_pension_fund(text: str, fmt: str) -> Optional[str]:
    """The AFP the payslip's pension contribution went to, as each layout names it; None for a
    finiquito (it names none). A salary payslip that names none fails."""
    if fmt == "dt_finiquito":
        return None
    names = "|".join(AFP_NAMES)
    m = re.search(rf"Previsi[oó]n:\s*({names})\b", text, re.IGNORECASE | re.MULTILINE)  # Buk
    if m:
        return m.group(1).lower()
    raise ValueError("payslip: no AFP named")


def parse_payroll_pdf(path: Path, period_month: Optional[str] = None) -> Dict[str, Any]:
    """`period_month` defaults to the one the file name gives (a copy under `sources/` passes its payslip's)."""
    text = extract_payroll_pdf_text(path)
    period_month = period_month or period_month_from_path(path)
    fmt = detect_format(text)
    if fmt == "buk":
        parsed = parse_buk(text, period_month)
    elif fmt == "dt_finiquito":
        parsed = parse_dt_finiquito(text, period_month)
    else:
        raise ValueError(f"unsupported format: {fmt}")
    if "lines" not in parsed:
        parsed["lines"] = extract_payslip_lines(text, fmt, parsed)
    parsed["pension_fund"] = detect_pension_fund(text, fmt)
    for i, line in enumerate(parsed["lines"]):
        line["position"] = i
    parsed["source_pdf"] = rel_source_pdf(path)
    return parsed


def cache_path_for_pdf(path: Path) -> Path:
    digest = pdf_bytes_sha256(path)
    return PARSE_CACHE_PER_PDF_DIR / f"{digest}.json"


def write_json_whole(path: Path, value: Any) -> None:
    """A record written whole or not at all (temp file + rename): a stored reading, the index."""
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    tmp.write_text(json.dumps(value, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(path)


def load_cache(path: Path) -> Optional[Dict[str, Any]]:
    """The stored reading of this PDF (its bytes, at this path), whatever parser version made it:
    a payslip read once is never read again by a newer parser. A stored reading that does not load
    fails the payslip naming it (restore it from a backup), never a silent re-read."""
    cache_file = cache_path_for_pdf(path)
    if not cache_file.is_file():
        return None
    try:
        data = json.loads(cache_file.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as e:
        raise RuntimeError(
            f"its stored reading {cache_file} is unreadable ({e.__class__.__name__}: {e}); "
            "restore it from a backup of payroll-parsing-output (or --reparse the payslip)"
        ) from None
    if data.get("pdf_sha256") != cache_file.stem:
        raise RuntimeError(f"its stored reading {cache_file.name} is of another PDF; restore it from a backup of payroll-parsing-output")
    if data.get("source_pdf") != rel_source_pdf(path):
        return None
    return data.get("parsed")


def write_cache(path: Path, version: str, parsed: Dict[str, Any]) -> None:
    payload = {
        "parser_version": version,
        "source_pdf": rel_source_pdf(path),
        "pdf_sha256": pdf_bytes_sha256(path),
        "parsed": parsed,
    }
    write_json_whole(cache_path_for_pdf(path), payload)


# A month's payslip may reach us from more than one source (the employer's mail, its portal): each
# source keeps its copy as `<YYYY>/sources/<name>.<source>.pdf` beside the month's payslip
# `<YYYY>/<name>.pdf` (ingest/src/buk/payslipCopies.ts). The copies are not payslips of their own:
# each must read exactly as the payslip does, or the month fails.
COPIES_DIRNAME = "sources"
# What a corrected payslip replaced (`ingest/src/payroll/payslipFiles.ts`): kept, never read.
KEPT_DIRNAME = "kept"
TYPED_SUFFIX = ".typed.json"


def is_copy_path(path: Path) -> bool:
    return COPIES_DIRNAME in path.relative_to(LIQUIDACIONES_DIR).parts[:-1]


def is_kept_path(path: Path) -> bool:
    return KEPT_DIRNAME in path.relative_to(LIQUIDACIONES_DIR).parts[:-1]


def list_typed_paths() -> List[Path]:
    return sorted(p for p in LIQUIDACIONES_DIR.rglob(f"*{TYPED_SUFFIX}") if not is_kept_path(p))


def load_typed(path: Path) -> Dict[str, Any]:
    """A payslip a person typed: the row as the app wrote it, whose document is this file."""
    parsed = json.loads(path.read_text(encoding="utf-8")).get("parsed")
    if not isinstance(parsed, dict) or parsed.get("source_pdf") != rel_source_pdf(path):
        raise ValueError("it does not name itself as its document")
    return parsed


def list_pdf_paths() -> List[Path]:
    if not LIQUIDACIONES_DIR.is_dir():
        raise RuntimeError(f"liquidaciones dir not found: {LIQUIDACIONES_DIR}")
    return [p for p in pdf_files(LIQUIDACIONES_DIR, recursive=True) if not is_copy_path(p) and not is_kept_path(p)]


def copy_paths_for(payslip: Path) -> List[Path]:
    """The sources' copies of one payslip («2026-11.pdf» → sources/2026-11.mail.pdf, …)."""
    folder = payslip.parent / COPIES_DIRNAME
    if not folder.is_dir():
        return []
    return sorted(folder.glob(f"{payslip.stem}.*.pdf"))


def orphan_copy_paths() -> List[Path]:
    """Copies whose payslip is not on file (a writer always keeps the payslip with its first copy)."""
    orphans = []
    for p in pdf_files(LIQUIDACIONES_DIR, recursive=True):
        if not is_copy_path(p):
            continue
        payslip = p.parent.parent / f"{p.name.split('.', 1)[0]}.pdf"
        if not payslip.is_file():
            orphans.append(p)
    return orphans


def filed_at(copy: Path) -> str:
    """When a copy was put in its folder (ISO instant). Its payslip may arrive after it: how long it may wait is the
    importer's to judge (`readPayrollParseIndex`), by the limit every waiting document has."""
    return datetime.fromtimestamp(copy.stat().st_ctime, timezone.utc).isoformat()


def reading_differences(payslip: Dict[str, Any], copy: Dict[str, Any]) -> List[str]:
    """Every field (and printed line) where a copy's reading differs from the payslip's; [] = same."""
    diffs: List[str] = []
    for key in sorted((set(payslip) | set(copy)) - {"source_pdf", "lines"}):
        if payslip.get(key) != copy.get(key):
            diffs.append(f"{key}: {payslip.get(key)!r} ≠ {copy.get(key)!r}")
    a_lines, b_lines = payslip.get("lines") or [], copy.get("lines") or []
    if len(a_lines) != len(b_lines):
        diffs.append(f"lines: {len(a_lines)} ≠ {len(b_lines)}")
    for i, (a, b) in enumerate(zip(a_lines, b_lines)):
        if a != b:
            diffs.append(f"lines[{i}]: {a!r} ≠ {b!r}")
    return diffs


def stored_or_parsed(path: Path, version: str, period_month: Optional[str] = None, *, reparse: bool = False) -> Tuple[Dict[str, Any], bool]:
    """(reading, fresh): the stored reading of the PDF, else a new one, stored."""
    parsed = None if reparse else load_cache(path)
    if parsed is not None:
        return parsed, False
    parsed = parse_payroll_pdf(path, period_month)
    write_cache(path, version, parsed)
    return parsed, True


def check_copies(payslip_path: Path, parsed: Dict[str, Any], version: str, *, reparse: bool = False) -> None:
    """Throws naming every difference when a source's copy does not read as the payslip does. A
    copy is read once, like a payslip (a new one arrives after its payslip was stored). A copy of the
    payslip's own bytes is its reading (and would share its stored entry): nothing to compare."""
    payslip_sha = pdf_bytes_sha256(payslip_path)
    for copy in copy_paths_for(payslip_path):
        if pdf_bytes_sha256(copy) == payslip_sha:
            continue
        reading, _fresh = stored_or_parsed(copy, version, parsed["period_month"], reparse=reparse)
        diffs = reading_differences(parsed, reading)
        if diffs:
            raise ValueError(f"its copy {rel_source_pdf(copy)} reads differently: " + "; ".join(diffs))


def main() -> int:
    ap = argparse.ArgumentParser(description="Parse Chilean payroll liquidación PDFs")
    ap.add_argument("--reparse", action="append", default=[], help="relative path under cfraser/: read it again")
    ap.add_argument("--skip", action="append", default=[], help="relative path under cfraser/")
    args = ap.parse_args()

    skip_set = {s.replace("\\", "/") for s in args.skip}
    reparse_set = {s.replace("\\", "/") for s in args.reparse}
    version = parser_version_hash()
    pdfs = list_pdf_paths()
    print(f"Found {len(pdfs)} PDF(s) under {LIQUIDACIONES_DIR}")

    parsed_rows: List[Dict[str, Any]] = []
    failures: List[Dict[str, str]] = []
    skipped: List[str] = []
    waiting: List[Dict[str, str]] = []

    for path in pdfs:
        rel = rel_source_pdf(path)
        if rel in skip_set:
            skipped.append(rel)
            continue
        try:
            parsed, fresh = stored_or_parsed(path, version, reparse=rel in reparse_set)
            check_copies(path, parsed, version, reparse=rel in reparse_set)
            parsed_rows.append(parsed)
            if fresh:
                print(f"  ok {rel} liquido={parsed['liquido_clp']:,} ({parsed['format']})")
        except ToolMissing:
            raise
        except Exception as e:
            failures.append({"document": rel, "code": e.code if isinstance(e, PayslipUnread) else "unread", "reason": str(e) or e.__class__.__name__})
            print(f"  FAIL {rel}: {e}", file=sys.stderr)

    for path in list_typed_paths():
        try:
            parsed_rows.append(load_typed(path))
        except Exception as e:
            failures.append({"document": rel_source_pdf(path), "code": "unread", "reason": str(e) or e.__class__.__name__})
            print(f"  FAIL {rel_source_pdf(path)}: {e}", file=sys.stderr)

    for orphan in orphan_copy_paths():
        waiting.append({"document": rel_source_pdf(orphan), "since": filed_at(orphan)})
        print(f"  waits {rel_source_pdf(orphan)}: a copy whose payslip is not on file")

    index_path = PARSE_CACHE_DIR / "all.json"
    write_json_whole(
        index_path,
        {
            "parser_version": version,
            "count": len(parsed_rows),
            "skipped": skipped,
            "failures": failures,
            "waiting": waiting,
            "rows": parsed_rows,
        },
    )
    print(f"\nWrote {index_path} ({len(parsed_rows)} parsed, {len(failures)} failed, {len(skipped)} skipped)")
    # One that does not read is the importer's to report: the others are booked.
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
