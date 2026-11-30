#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Parse Chilean payroll liquidación PDFs under cfraser/liquidaciones/ into JSON cache.

System tools: poppler (`pdftotext`), tesseract + pymupdf for image scans (see `cc_pdf_ocr.py`).

From repo root:
  npm run parse:payroll-liquidaciones
  npm run import:payroll-liquidaciones   (ingest: sends the parse to the server as employment.payslips)

Cache: cfraser/payroll-parsing-output/per-pdf/<sha256>.json
Flags: --no-cache, --force-reparse, --skip=rel/path.pdf (repeatable)
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import subprocess
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parent.parent
CFRASER_DIR = REPO_ROOT / "cfraser"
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
PARSER_VERSION_FILES = (
    SCRIPT_DIR / "parse-payroll-liquidaciones.py",
    SCRIPT_DIR / "cc_pdf_ocr.py",
    SCRIPT_DIR / "statement_values.py",
)
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from statement_values import parse_clp_amount as parse_clp_amount_printed  # noqa: E402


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
        raise RuntimeError("pdftotext not found (install poppler)") from e
    except subprocess.CalledProcessError as e:
        raise RuntimeError(f"pdftotext failed for {path}: {e.stderr.decode()}") from e
    return out.decode("utf-8", errors="replace")


def extract_payroll_pdf_text(path: Path) -> str:
    """pdftotext first; OCR when the PDF is an image scan (no text layer)."""
    text = pdftotext_layout(path)
    if len(text.strip()) >= 40:
        return text
    sys.path.insert(0, str(SCRIPT_DIR))
    from cc_pdf_ocr import extract_cc_pdf_ocr_flat

    ocr = extract_cc_pdf_ocr_flat(path).strip()
    if len(ocr) < 40:
        raise ValueError("empty or unreadable PDF (OCR yielded no text)")
    return ocr


def normalize_ocr_payroll_text(text: str) -> str:
    """Collapse OCR spacing glitches inside CLP amounts (e.g. ``367 ,364``)."""
    return re.sub(
        r"(\d{1,3}(?:[.\s]\d{3})*)\s*,\s*(\d{2,3})\b",
        lambda m: m.group(1).replace(" ", "").replace(".", "") + "," + m.group(2),
        text,
    )


def amount_after_ocr_label(text: str, labels: Tuple[str, ...]) -> Optional[int]:
    for label in labels:
        pat = rf"{re.escape(label)}(.{{0,48}})"
        m = re.search(pat, text, re.IGNORECASE)
        if not m:
            continue
        tail = m.group(1)
        amt_m = re.search(r"([\d]{1,3}(?:[.,\s]\d{3})+)", tail)
        if not amt_m:
            continue
        compact = re.sub(r"\s+", "", amt_m.group(1))
        v = parse_clp_amount(compact)
        if v is not None:
            return v
    return None


PAYROLL_ZERO_TOKENS = frozenset({"-", "0", "0,0", "0,00", "0,0000", "00"})
RE_CHILEAN_DECIMAL_AMOUNT = re.compile(r"\d{1,3}(?:\.\d{3})*,\d{2}")
RE_CHILEAN_AMOUNT = re.compile(r"-?(?:\d{1,3}(?:\.\d{3})+|\d+)(?:,\d+)?")


def parse_clp_amount(raw: str) -> Optional[int]:
    """Payroll amounts through the shared peso parser (`statement_values.parse_clp_amount`).

    Payroll providers print both Chilean amounts (3.062.633, 3.500.000,00) and US-style ones
    (axity's 1,126,500, the OCR'd scans' 1,389,455), so a comma with no dot around it groups
    thousands here; anything else that is not a printed amount keeps just its digits (OCR noise).
    A printed zero reads as absent, so a label search moves on to the next label."""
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


def parse_uf_amount(raw: str) -> Optional[float]:
    s = str(raw or "").strip().replace(" ", "")
    if not s:
        return None
    if "," in s and "." not in s:
        return float(s.replace(".", "").replace(",", "."))
    if "." in s and "," in s:
        return float(s.replace(".", "").replace(",", "."))
    return float(s.replace(",", "."))


def amount_after_label(text: str, labels: Tuple[str, ...]) -> Optional[int]:
    """The amount printed after a label on the label's own line.

    Never the next line: a label that ends its line is a column header, and the number below it
    belongs to whichever column starts that row (Talana's «DESCUENTO APV» header read the days
    worked on the row below as pesos). Header columns go through `amount_in_header_column`. A
    rate printed between the label and the amount («Isapre 7%   12,345») is not the amount."""
    for label in labels:
        pat = rf"{re.escape(label)}(?:[ \t]*\(LQ\))?(?:[ \t]+\d+(?:[.,]\d+)?[ \t]*%)?[ \t]+([\d.,]+)"
        m = re.search(pat, text, re.IGNORECASE)
        if m:
            v = parse_clp_amount(m.group(1))
            if v is not None:
                return v
    return None


def amount_ending_label_line(text: str, labels: Tuple[str, ...]) -> Optional[int]:
    """The amount that ends the line a label starts in the right-hand (DESCUENTOS) column, when the
    label is followed by a description before the amount: Dealsyte prints «Fondo De Pensiones Afp
    Modelo 10.77%   231.332» and «Fondo De Salud Cruz Blanca Plan (3.113 Uf)   150.355», where the
    plan's rate or UF is not the amount. The amount is the last cell, after a run of spaces."""
    for label in labels:
        pat = rf"{re.escape(label)}[^\n]*?\s{{2,}}([\d.]+)[ \t]*$"
        m = re.search(pat, text, re.IGNORECASE | re.MULTILINE)
        if m:
            v = parse_clp_amount(m.group(1))
            if v is not None:
                return v
    return None


def amount_in_header_column(text: str, header: str) -> Optional[int]:
    """The amount printed under a column header, on the row below it (pdftotext -layout keeps the
    columns aligned): the cell whose span overlaps the header's. None when no line carries the
    header; 0 when the header's column is blank on the row below. A printed zero is 0."""
    lines = text.splitlines()
    for i, line in enumerate(lines):
        h = re.search(header, line, re.IGNORECASE)
        if not h:
            continue
        row = lines[i + 1] if i + 1 < len(lines) else ""
        cells = [c for c in re.finditer(r"\S+", row)]
        if not cells:
            raise ValueError(f"no value row under the {h.group(0)!r} header")
        under = [c.group(0) for c in cells if c.start() < h.end() and c.end() > h.start()]
        if len(under) > 1:
            raise ValueError(f"several cells under the {h.group(0)!r} header: {under}")
        if not under:
            return 0
        v = parse_clp_amount_printed(under[0])
        if v is None:
            raise ValueError(f"not an amount under the {h.group(0)!r} header: {under[0]!r}")
        return v
    return None


def extract_liquido_a_pagar(text: str) -> int:
    """Líquido is often on the line after the LIQUIDO A PAGAR header row."""
    lines = text.splitlines()
    for i, line in enumerate(lines):
        if not re.search(r"L[IÍ]QUIDO A PAGAR", line, re.IGNORECASE):
            continue
        same_line = re.findall(r"([\d]{1,3}(?:\.[\d]{3})+)", line)
        if same_line:
            v = parse_clp_amount(same_line[-1])
            if v is not None and v > 0:
                return v
        for j in range(i + 1, min(i + 4, len(lines))):
            amounts = re.findall(r"([\d]{1,3}(?:\.[\d]{3})+)", lines[j])
            parsed = [parse_clp_amount(a) for a in amounts]
            parsed = [p for p in parsed if p is not None and p > 0]
            if parsed:
                return parsed[-1]
    m = re.search(
        r"L[IÍ]QUIDO A PAGAR\s+([\d,]+)",
        text,
        re.IGNORECASE,
    )
    if m:
        v = parse_clp_amount(m.group(1))
        if v is not None and v > 0:
            return v
    raise ValueError("missing LIQUIDO A PAGAR")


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
    if "FINIQUITO DE CONTRATO DE TRABAJO" in normalized:
        return "finiquito_scan"
    if "LIQUIDACION DE SUELDO" in normalized and "LIQUIDO A RECIBIR" in normalized and "BUK.CL" in normalized:
        return "buk"
    if "LIQUIDACION DE REMUNERACIONES" in normalized and (
        "SUELDO GANADO" in normalized or "DETALLE DE HABERES" in normalized
    ):
        return "talana_buk"
    if "RAZON SOCIAL" in normalized and "LIQUIDACION DE SUELDO" in normalized:
        if re.search(r"TOTAL\s*A\s*PAGAR|TOTALAPAGAR", normalized, re.IGNORECASE):
            return "unholster_scan"
        return "axity"
    if "LIQUIDACION DE SUELDO" in normalized:
        if re.search(r"Empresa\s*:", text, re.IGNORECASE):
            return "dealsy"
        return "dealsy"
    if "LIQUIDACION DE REMUNERACIONES" in normalized:
        if "ALCANCE L" in normalized or "NUEVO CHILE" in normalized:
            return "nuevo_chile"
    if "ALCANCE L" in normalized and "TOTAL HABERES" in normalized:
        return "nuevo_chile"
    raise ValueError("unknown payroll PDF layout")


def parse_talana_buk(text: str, period_month: str) -> Dict[str, Any]:
    employer_m = re.search(
        r"^([A-ZÁÉÍÓÚÑ0-9][A-ZÁÉÍÓÚÚÑ0-9 .&-]+(?:SPA|S\.A\.|LTDA))\s*$",
        text,
        re.MULTILINE | re.IGNORECASE,
    )
    employer_name = employer_m.group(1).strip() if employer_m else "UNKNOWN"
    rut_m = re.search(r"RUT:\s*([\d.\s-]+)", text, re.IGNORECASE)
    employer_rut = rut_m.group(1).strip() if rut_m else None

    period_m = re.search(
        r"REMUNERACION DEL MES\s*\n\s*([A-ZÁÉÍÓÚÑ]+/\d{4})",
        text,
        re.IGNORECASE,
    )
    pay_period_label = period_m.group(1).strip() if period_m else period_month

    liquido_clp = extract_liquido_a_pagar(text)

    base_salary = amount_after_label(
        text, ("Sueldo Ganado", "Sueldo del Mes", "SUELDO BASE S/CONTRATO")
    )
    gratificacion = amount_after_label(text, ("Gratificacion", "Gratificación"))
    colacion = amount_after_label(
        text, ("Asig. Colación", "Asignacion de Colacion", "Asignación de Colación")
    )
    movilizacion = amount_after_label(
        text, ("Asig. Movilización", "Asignacion de Movilizacion", "Asignación de Movilización")
    )

    # Talana prints the two totals as columns of the «DIAS TR. … TOTAL IMPONIBLE  TOTAL NO
    # IMPONIBLE …» header table, the values on the row below; older layouts print them inline.
    total_imponible = amount_after_label(text, ("TOTAL IMPONIBLE",))
    if total_imponible is None:
        total_imponible = amount_in_header_column(text, r"TOTAL IMPONIBLE")
    total_no_imponible = amount_after_label(text, ("TOTAL NO IMPONIBLE",))
    if total_no_imponible is None:
        total_no_imponible = amount_in_header_column(text, r"TOTAL NO IMPONIBLE")
    total_haberes = amount_after_label(text, ("TOTAL HABERES",))
    total_descuentos = amount_after_label(text, ("TOTAL DESCUENTOS",))

    desc_afp = amount_after_label(text, ("Descuento AFP", "COTIZACION OBLIGATORIA AFP"))
    desc_health = amount_after_label(text, ("Cotizacion Salud", "Cotización Salud", "7 % ISAPRE"))
    desc_tax = amount_after_label(
        text, ("Impuesto Unico", "Impuesto Único", "IMPUESTO UNICO TRABAJADORES")
    )
    desc_cesantia = amount_after_label(
        text, ("Seguro de Desempleo", "SEG CESANTIA TRABAJADOR", "Seguro De Cesantía")
    )
    # A column of the DIAS TR. … TOTAL IMPONIBLE header table (later liquidaciones spell it
    # «DESCUENTO A.P.V.»).
    desc_apv = amount_in_header_column(text, r"DESCUENTO A\.?P\.?V\.?")

    uf_m = re.search(r"VALOR UF\s+([\d.,]+)", text, re.IGNORECASE)
    uf_mes = parse_uf_amount(uf_m.group(1)) if uf_m else None

    tope_prev_m = re.search(r"Tope Imponible\s+([\d.,]+)\s*UF", text, re.IGNORECASE)
    tope_ces_m = re.search(r"Tope de Cesant[ií]a\s+([\d.,]+)\s*UF", text, re.IGNORECASE)

    return {
        "format": "talana_buk",
        "period_month": period_month,
        "employer_name": employer_name,
        "employer_rut": employer_rut,
        "pay_period_label": pay_period_label,
        "earning_type": "salary",
        "base_salary_clp": base_salary,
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
        "desc_other_clp": None,
        "total_descuentos_clp": total_descuentos,
        "liquido_clp": liquido_clp,
        "uf_mes": uf_mes,
        "utm_mes": None,
        "tope_previsional_uf": parse_uf_amount(tope_prev_m.group(1)) if tope_prev_m else None,
        "tope_cesantia_uf": parse_uf_amount(tope_ces_m.group(1)) if tope_ces_m else None,
    }


def parse_dealsy(text: str, period_month: str) -> Dict[str, Any]:
    emp_m = re.search(r"Empresa\s*:\s*([^\n]+)", text, re.IGNORECASE)
    employer_name = emp_m.group(1).strip() if emp_m else "UNKNOWN"
    rut_m = re.search(r"RUT\s*:\s*([\d.\s-]+)", text, re.IGNORECASE)
    employer_rut = rut_m.group(1).strip() if rut_m else None

    period_m = re.search(
        r"LIQUIDACI[OÓ]N DE SUELDO\s*\(([^)]+)\)",
        text,
        re.IGNORECASE,
    )
    pay_period_label = period_m.group(1).strip() if period_m else period_month

    liquido = amount_after_label(text, ("Sueldo Líquido", "Sueldo Liquido"))
    if liquido is None or liquido <= 0:
        m = re.search(r"\$\s*([\d.]+)", text)
        if m:
            liquido = parse_clp_amount(m.group(1))
    if liquido is None or liquido <= 0:
        raise ValueError("missing Sueldo Líquido")

    base_salary = amount_after_label(text, ("Sueldo Base",))
    gratificacion = amount_after_label(text, ("Gratificación", "Gratificacion"))
    colacion = amount_after_label(text, ("Colación", "Colacion"))
    movilizacion = amount_after_label(text, ("Movilización", "Movilizacion"))
    total_imponible = amount_after_label(
        text, ("Sub Total Haberes Imponibles", "Sub total haberes imponibles")
    )
    total_haberes = amount_after_label(text, ("Total Haberes",))
    total_descuentos = amount_after_label(text, ("Total Descuentos",))

    desc_afp = amount_ending_label_line(text, ("Fondo De Pensiones",))
    desc_health = amount_ending_label_line(text, ("Fondo De Salud",))
    desc_cesantia = amount_after_label(text, ("Seguro De Cesantía", "Seguro de Cesantía"))
    desc_tax = amount_after_label(text, ("Impuesto Único", "Impuesto Unico"))

    # The slip prints the taxable base itself («Afecto impuesto único : 1.782.251»): the taxable
    # haberes less AFP, health up to 7% of them and cesantía. Checking it proves the three
    # deductions were read as printed.
    afecto_m = re.search(r"Afecto impuesto [úu]nico\s*:\s*([\d.]+)", text, re.IGNORECASE)
    if afecto_m and total_imponible is not None:
        afecto = parse_clp_amount(afecto_m.group(1))
        if None in (desc_afp, desc_health, desc_cesantia):
            raise ValueError("Dealsyte slip: AFP, health or cesantía not read")
        health = min(desc_health, round(0.07 * total_imponible))
        derived = total_imponible - desc_afp - health - desc_cesantia
        if afecto is not None and abs(derived - afecto) > 1:
            raise ValueError(f"Dealsyte slip: taxable base {derived} from the deductions, printed {afecto}")

    uf_m = re.search(r"UF del mes\s*:\s*([\d.,]+)", text, re.IGNORECASE)
    utm_m = re.search(r"UTM de mes\s*:\s*([\d.,]+)", text, re.IGNORECASE)

    no_imponible = None
    if total_haberes is not None and total_imponible is not None:
        extra = (colacion or 0) + (movilizacion or 0)
        if extra > 0:
            no_imponible = extra

    return {
        "format": "dealsy",
        "period_month": period_month,
        "employer_name": employer_name,
        "employer_rut": employer_rut,
        "pay_period_label": pay_period_label,
        "earning_type": "salary",
        "base_salary_clp": base_salary,
        "colacion_clp": colacion,
        "movilizacion_clp": movilizacion,
        "gratificacion_clp": gratificacion,
        "total_imponible_clp": total_imponible,
        "total_no_imponible_clp": no_imponible,
        "total_haberes_clp": total_haberes,
        "desc_afp_clp": desc_afp,
        "desc_health_clp": desc_health,
        "desc_tax_clp": desc_tax,
        "desc_cesantia_clp": desc_cesantia,
        "desc_apv_clp": None,
        "desc_other_clp": None,
        "total_descuentos_clp": total_descuentos,
        "liquido_clp": liquido,
        "uf_mes": parse_uf_amount(uf_m.group(1)) if uf_m else None,
        "utm_mes": parse_uf_amount(utm_m.group(1)) if utm_m else None,
        "tope_previsional_uf": None,
        "tope_cesantia_uf": None,
    }


def parse_nuevo_chile(text: str, period_month: str) -> Dict[str, Any]:
    emp_m = re.search(
        r"EMPRESA\s+([A-ZÁÉÍÓÚÑ0-9][^\n]+(?:SPA|S\.A\.|LTDA))",
        text,
        re.IGNORECASE,
    )
    employer_name = emp_m.group(1).strip() if emp_m else "UNKNOWN"
    rut_m = re.search(r"RUT\s+([\d.\s-]+)", text, re.IGNORECASE)
    employer_rut = rut_m.group(1).strip() if rut_m else None

    month_m = re.search(
        r"(enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|octubre|noviembre|diciembre)\s+(\d{4})",
        text,
        re.IGNORECASE,
    )
    pay_period_label = (
        f"{month_m.group(1).title()} {month_m.group(2)}" if month_m else period_month
    )

    liquido = amount_after_label(
        text, ("Alcance Líquido", "Alcance Liquido", "Líquido a Pago", "Liquido a Pago")
    )
    if liquido is None or liquido <= 0:
        raise ValueError("missing Alcance Líquido / Líquido a Pago")

    base_salary = amount_after_label(text, ("Sueldo del Mes",))
    gratificacion = amount_after_label(
        text, ("Gratificación Mensual", "Gratificacion Mensual")
    )
    colacion = amount_after_label(text, ("Colación", "Colacion"))
    movilizacion = amount_after_label(text, ("Movilización", "Movilizacion"))
    total_imponible = amount_after_label(text, ("Total Haberes Imponibles",))
    total_no_imponible = amount_after_label(text, ("Total Haberes No Imponibles",))
    total_haberes = amount_after_label(text, ("Total Haberes",))
    total_descuentos = amount_after_label(text, ("Total Descuentos",))

    desc_afp = amount_after_label(text, ("AFP",))
    desc_health = amount_after_label(text, ("FONASA INP", "Isapre"))
    desc_cesantia = amount_after_label(text, ("Seguro de cesantía", "Seguro de Cesantía"))
    desc_tax = amount_after_label(text, ("Impuesto Unico", "Impuesto Único"))

    uf_m = re.search(r"VALOR UF\s+([\d.,]+)", text, re.IGNORECASE)

    return {
        "format": "nuevo_chile",
        "period_month": period_month,
        "employer_name": employer_name,
        "employer_rut": employer_rut,
        "pay_period_label": pay_period_label,
        "earning_type": "salary",
        "base_salary_clp": base_salary,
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
        "desc_apv_clp": None,
        "desc_other_clp": None,
        "total_descuentos_clp": total_descuentos,
        "liquido_clp": liquido,
        "uf_mes": parse_uf_amount(uf_m.group(1)) if uf_m else None,
        "utm_mes": None,
        "tope_previsional_uf": None,
        "tope_cesantia_uf": None,
    }


def parse_axity(text: str, period_month: str) -> Dict[str, Any]:
    emp_m = re.search(r"RAZON SOCIAL\s+([^\n]+)", text, re.IGNORECASE)
    employer_name = emp_m.group(1).strip() if emp_m else "UNKNOWN"
    rut_m = re.search(r"RUT\s+'?([\d.\s-]+)", text, re.IGNORECASE)
    employer_rut = rut_m.group(1).strip() if rut_m else None

    period_m = re.search(r"MES\s*:\s*([^\n]+)", text, re.IGNORECASE)
    pay_period_label = period_m.group(1).strip() if period_m else period_month

    liquido_m = re.search(
        r"LIQUIDO A PAGAR\s+([\d,]+)",
        text,
        re.IGNORECASE,
    )
    if not liquido_m:
        raise ValueError("missing LIQUIDO A PAGAR")
    liquido_clp = parse_clp_amount(liquido_m.group(1))
    if liquido_clp is None or liquido_clp <= 0:
        raise ValueError(f"invalid liquido_clp: {liquido_m.group(1)!r}")

    base_salary = amount_after_label(text, ("SUELDO BASE", "Sueldo Base"))
    gratificacion = amount_after_label(
        text, ("GRATIFICACION LEGAL", "Gratificacion Legal", "Gratificación Legal")
    )
    colacion = amount_after_label(
        text, ("ASIGNACION DE COLACION", "Asignacion de Colacion")
    )
    movilizacion = amount_after_label(
        text, ("ASIGNACION DE MOVILIZACION", "Asignacion de Movilizacion")
    )
    total_imponible = amount_after_label(text, ("TOTAL IMPONIBLE",))
    total_haberes = None
    total_desc_m = re.search(r"TOTAL DESCUENTOS LEGALES\s+([\d,]+)", text, re.IGNORECASE)
    total_descuentos = (
        parse_clp_amount(total_desc_m.group(1)) if total_desc_m else None
    )

    desc_afp = amount_after_label(text, ("COTIZACION OBLIGATORIA AFP",))
    desc_health = amount_after_label(text, ("7 % ISAPRE", "7% ISAPRE"))
    desc_cesantia = amount_after_label(text, ("SEG CESANTIA TRABAJADOR",))
    desc_tax = amount_after_label(text, ("IMPUESTO UNICO TRABAJADORES",))

    no_imponible = None
    if colacion is not None or movilizacion is not None:
        no_imponible = (colacion or 0) + (movilizacion or 0)
    if total_imponible is not None and no_imponible is not None:
        total_haberes = total_imponible + no_imponible

    return {
        "format": "axity",
        "period_month": period_month,
        "employer_name": employer_name,
        "employer_rut": employer_rut,
        "pay_period_label": pay_period_label,
        "earning_type": "salary",
        "base_salary_clp": base_salary,
        "colacion_clp": colacion,
        "movilizacion_clp": movilizacion,
        "gratificacion_clp": gratificacion,
        "total_imponible_clp": total_imponible,
        "total_no_imponible_clp": no_imponible,
        "total_haberes_clp": total_haberes,
        "desc_afp_clp": desc_afp,
        "desc_health_clp": desc_health,
        "desc_tax_clp": desc_tax,
        "desc_cesantia_clp": desc_cesantia,
        "desc_apv_clp": None,
        "desc_other_clp": None,
        "total_descuentos_clp": total_descuentos,
        "liquido_clp": liquido_clp,
        "uf_mes": None,
        "utm_mes": None,
        "tope_previsional_uf": None,
        "tope_cesantia_uf": None,
    }


def parse_unholster_scan(text: str, period_month: str) -> Dict[str, Any]:
    """UNHOLSTER S.A. flat OCR liquidaciones (Apr–Sep 2018 scans)."""
    flat = normalize_ocr_payroll_text(text)
    emp_m = re.search(r"Razon Social:\s*([^\n]+)", flat, re.IGNORECASE)
    employer_name = emp_m.group(1).strip() if emp_m else "UNKNOWN"
    employer_name = re.sub(
        r"\s+(enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|octubre|noviembre|diciembre)\b.*$",
        "",
        employer_name,
        flags=re.IGNORECASE,
    ).strip()
    rut_m = re.search(r"R\.?U\.?T\.?\s*:?\s*'?([\d.\s-]+)", flat, re.IGNORECASE)
    employer_rut = rut_m.group(1).strip() if rut_m else None

    month_m = re.search(
        r"(enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|octubre|noviembre|diciembre)\s+de\s+(\d{4})",
        flat,
        re.IGNORECASE,
    )
    pay_period_label = (
        f"{month_m.group(1).title()} de {month_m.group(2)}" if month_m else period_month
    )

    liquido_clp = amount_after_ocr_label(
        flat, ("TOTAL APAGAR", "TOTAL A PAGAR", "TOTALAPAGAR")
    )
    if liquido_clp is None or liquido_clp <= 0:
        raise ValueError("missing TOTAL A PAGAR")

    base_salary = amount_after_ocr_label(flat, ("Sueldo Base",))
    gratificacion = amount_after_ocr_label(
        flat,
        (
            "GRATIFICACION 25% DE REMUNERACIONES",
            "GRATIFICACION 25% CON TOPE LEGAL",
            "Gratificacion 25%",
        ),
    )
    colacion = amount_after_ocr_label(flat, ("COLACION", "Colación", "Colacion"))
    movilizacion = amount_after_ocr_label(
        flat, ("MOVILIZACION", "Movilización", "Movilizacion")
    )
    total_imponible = amount_after_ocr_label(
        flat, ("TOTALIMPONIBLES", "TOTAL IMPONIBLES")
    )
    total_no_imponible = amount_after_ocr_label(
        flat, ("TOTAL NO IMPONIBLES",)
    )
    total_haberes = amount_after_ocr_label(flat, ("TOTAL HABERES",))
    total_descuentos = amount_after_ocr_label(flat, ("TOTAL DESCUENTOS",))

    desc_cesantia = amount_after_ocr_label(
        flat, ("SEGURO CESANTIA", "Seguro de Cesantía", "Seguro De Cesantía")
    )
    desc_afp = amount_after_ocr_label(
        flat,
        (
            "A.F.P. PLANVITAL",
            "A.F.P.",
            "Fondo De Pensiones",
            "COTIZACION OBLIGATORIA AFP",
        ),
    )
    desc_health = amount_after_ocr_label(
        flat, ("Isapre CRUZ BLANCA", "Isapre", "Fondo De Salud", "7 % ISAPRE")
    )
    # The scans list four deductions (cesantía, AFP, isapre, «IMPUESTO $ 23,481»), so the tax is
    # TOTAL DESCUENTOS less the other three. The OCR garbles the tax cell some months («20,1eo»,
    # 2018-07), so the balance is the value; a tax read cleanly must equal it.
    desc_tax = None
    if None not in (total_descuentos, desc_cesantia, desc_afp, desc_health):
        desc_tax = total_descuentos - desc_cesantia - desc_afp - desc_health
        read_m = re.search(r"IMPUESTO\s*\$\s*(\d{1,3}(?:,\d{3})+)(?=\s)", flat)
        if read_m:
            read = parse_clp_amount(read_m.group(1).replace(",", "."))
            if read is not None and read != desc_tax:
                raise ValueError(f"Unholster slip: tax printed {read}, deductions give {desc_tax}")

    uf_m = re.search(r"Valor UF:\s*([\d.,]+)", flat, re.IGNORECASE)

    return {
        "format": "unholster_scan",
        "period_month": period_month,
        "employer_name": employer_name,
        "employer_rut": employer_rut,
        "pay_period_label": pay_period_label,
        "earning_type": "salary",
        "base_salary_clp": base_salary,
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
        "desc_apv_clp": None,
        "desc_other_clp": None,
        "total_descuentos_clp": total_descuentos,
        "liquido_clp": liquido_clp,
        "uf_mes": parse_uf_amount(uf_m.group(1)) if uf_m else None,
        "utm_mes": None,
        "tope_previsional_uf": None,
        "tope_cesantia_uf": None,
    }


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
    """Buk's «Liquidación de Sueldo» (Webdox, 2026-09 →): two columns, HABERES on the left (imponibles,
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
    """A printed line amount; «(46,639)» (a deduction printed among the haberes) is negative."""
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
    """Lines of the two-column layouts (Nuevo Chile, Dealsyte, Axity, Talana/Buk, Buk): the block
    from the first row that carries both HABERES and DESCUENTOS to the row carrying both totals.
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
    # A layout that closes the taxable section but prints no non-taxable subtotal (Dealsyte):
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


def assign_talana_sections(lines: List[Dict[str, Any]], parsed: Dict[str, Any]) -> None:
    """Talana prints no section subtotal among the lines; TOTAL NO IMPONIBLE is a header cell. The
    non-taxable lines are the trailing haberes adding up to it; the rest are taxable."""
    hab = [l for l in lines if l["side"] == "haber"]
    target = parsed.get("total_no_imponible_clp") or 0
    acc, k = 0, len(hab)
    while acc < target and k > 0:
        k -= 1
        acc += hab[k]["amount"]
    if acc != target:
        raise ValueError(f"payslip lines: no trailing haberes add up to TOTAL NO IMPONIBLE {target:,}")
    for i, l in enumerate(hab):
        l["section"] = "no_imponible" if i >= k else "imponible"


def extract_unholster_lines(flat: str, parsed: Dict[str, Any]) -> List[Dict[str, Any]]:
    """The OCR'd Unholster scans: «LABEL [rate%] $ amount» runs between the section headers. The tax
    cell is sometimes garbled, so its amount is the balance the parser already derived."""
    def items(segment: str) -> List[Tuple[str, str]]:
        return [
            (m.group(1).strip(), m.group(2))
            for m in re.finditer(r"((?:\d+\s+)?[A-Z][^$§]*?)\s*[$§]\s*(\([\d,]+\)|[\d,]+[a-z]*\d*)", segment)
        ]

    def between(a: str, b: str) -> str:
        m = re.search(rf"{a}(.*?){b}", flat, re.IGNORECASE | re.DOTALL)
        if not m:
            raise ValueError(f"Unholster lines: no {a} … {b} section")
        return m.group(1)

    lines: List[Dict[str, Any]] = []
    for label, raw in items(between(r"HABERES IMPONIBLES", r"TOTAL\s*IMPONIBLES")):
        lines.append({"side": "haber", "section": "imponible", "label": label, "amount": _line_amount(raw)})
    for label, raw in items(between(r"\bNO IMPONIBLES", r"TOTAL NO IMPONIBLES")):
        lines.append({"side": "haber", "section": "no_imponible", "label": label, "amount": _line_amount(raw)})
    for label, raw in items(between(r"\bDESCUENTOS", r"TOTAL DESCUENTOS")):
        if re.match(r"IMPUESTO", label, re.IGNORECASE):
            amount = parsed["desc_tax_clp"]
        else:
            amount = _line_amount(raw)
        lines.append({"side": "descuento", "section": None, "label": label, "amount": amount})
    # The scan's TOTAL HABERES cell is sometimes unreadable (2018-08); it is the two subtotals.
    haberes = parsed["total_haberes_clp"]
    if haberes is None and None not in (parsed["total_imponible_clp"], parsed["total_no_imponible_clp"]):
        haberes = parsed["total_imponible_clp"] + parsed["total_no_imponible_clp"]
    totals = {
        "haberes": haberes,
        "descuentos": parsed["total_descuentos_clp"],
        "imponible": parsed["total_imponible_clp"],
        "no_imponible": parsed["total_no_imponible_clp"],
    }
    _check_lines(lines, totals, parsed)
    return lines


def extract_payslip_lines(text: str, fmt: str, parsed: Dict[str, Any]) -> List[Dict[str, Any]]:
    if fmt == "unholster_scan":
        lines = extract_unholster_lines(normalize_ocr_payroll_text(text), parsed)
    else:
        lines = extract_column_lines(text, parsed)
        if fmt == "talana_buk":
            assign_talana_sections(lines, parsed)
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


def parse_finiquito_scan(text: str, period_month: str) -> Dict[str, Any]:
    """A notarial finiquito scanned to an image (OCR'd): «entre <EMPLEADOR>, RUT …», a HABERES list
    («Concepto $amount.-») closed by «Total liquido a pagar $amount.-», and DESCUENTOS when printed."""
    flat = re.sub(r"\s+", " ", text)
    emp_m = re.search(r"entre ([A-ZÁÉÍÓÚÑ][A-ZÁÉÍÓÚÑ0-9 .&-]+?(?:SPA|S\.A\.|LTDA))\s*,\s*RUT\s*N?\S*?\s*([\d.]+-[\dkK])", flat)
    if not emp_m:
        raise ValueError("finiquito scan: no «entre EMPLEADOR, RUT …»")
    date_m = re.search(r"En Santiago, a (\d{1,2} de [A-Za-z]+ de \d{4})", flat)
    body = re.search(r"HABERES(.*?)Total l[ií]quido a pagar\s*\$\s*([\d.]+)", flat, re.IGNORECASE)
    if not body:
        raise ValueError("finiquito scan: no HABERES … Total líquido a pagar")
    lines: List[Dict[str, Any]] = []
    for side_block, side in ((body.group(1), "haber"),):
        # A label starts at a capitalised word of three letters or more (OCR leaves stray marks).
        for m in re.finditer(r"\b([A-ZÁÉÍÓÚÑ][a-záéíóúñ]{2,}(?: [A-Za-záéíóúñ]+)*)\s*\$\s*([\d.]+)", side_block):
            amount = parse_clp_amount_printed(m.group(2).rstrip("."))
            lines.append({"side": side, "section": None, "label": m.group(1).strip(), "amount": amount})
    liquido = parse_clp_amount_printed(body.group(2).rstrip("."))
    if not lines or liquido is None:
        raise ValueError("finiquito scan: no lines or no total")
    haberes = sum(l["amount"] for l in lines)
    _check("haberes − descuentos (líquido)", haberes, liquido)
    row = finiquito_row("finiquito_scan", period_month, emp_m.group(1).strip(), emp_m.group(2).upper(),
                        f"Finiquito {date_m.group(1)}" if date_m else f"Finiquito {period_month}",
                        haberes, 0, None, liquido)
    row["lines"] = lines
    return row


AFP_NAMES = ("planvital", "modelo", "uno", "capital", "cuprum", "habitat", "provida")


def detect_pension_fund(text: str, fmt: str) -> Optional[str]:
    """The AFP the payslip's pension contribution went to, as each layout names it; None for a
    finiquito (it names none). A salary payslip that names none fails."""
    if fmt in ("dt_finiquito", "finiquito_scan"):
        return None
    names = "|".join(AFP_NAMES)
    patterns = (
        rf"A\.F\.P\.\s*({names})\b",  # Nuevo Chile, Unholster scans, Axity
        rf"Fondo De Pensiones Afp ({names})\b",  # Dealsyte
        rf"Previsi[oó]n:\s*({names})\b",  # Buk
        rf"^\s*AFP\s+COTIZACI[OÓ]N[^\n]*\n\s*({names})\b",  # Talana: the cell under the AFP header
    )
    for pat in patterns:
        m = re.search(pat, text, re.IGNORECASE | re.MULTILINE)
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
    elif fmt == "talana_buk":
        parsed = parse_talana_buk(text, period_month)
    elif fmt == "dealsy":
        parsed = parse_dealsy(text, period_month)
    elif fmt == "nuevo_chile":
        parsed = parse_nuevo_chile(text, period_month)
    elif fmt == "axity":
        parsed = parse_axity(text, period_month)
    elif fmt == "unholster_scan":
        parsed = parse_unholster_scan(text, period_month)
    elif fmt == "dt_finiquito":
        parsed = parse_dt_finiquito(text, period_month)
    elif fmt == "finiquito_scan":
        parsed = parse_finiquito_scan(text, period_month)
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


def load_cache(path: Path, version: str) -> Optional[Dict[str, Any]]:
    cache_file = cache_path_for_pdf(path)
    if not cache_file.is_file():
        return None
    try:
        data = json.loads(cache_file.read_text(encoding="utf-8"))
    except json.JSONDecodeError:
        return None
    if data.get("parser_version") != version:
        return None
    if data.get("source_pdf") != rel_source_pdf(path):
        return None
    return data.get("parsed")


def write_cache(path: Path, version: str, parsed: Dict[str, Any]) -> None:
    PARSE_CACHE_PER_PDF_DIR.mkdir(parents=True, exist_ok=True)
    cache_file = cache_path_for_pdf(path)
    payload = {
        "parser_version": version,
        "source_pdf": rel_source_pdf(path),
        "pdf_sha256": pdf_bytes_sha256(path),
        "parsed": parsed,
    }
    cache_file.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")


# A month's payslip may reach us from more than one source (the employer's mail, its portal): each
# source keeps its copy as `<YYYY>/sources/<name>.<source>.pdf` beside the month's payslip
# `<YYYY>/<name>.pdf` (ingest/src/buk/payslipCopies.ts). The copies are not payslips of their own:
# each must read exactly as the payslip does, or the month fails.
COPIES_DIRNAME = "sources"


def is_copy_path(path: Path) -> bool:
    return COPIES_DIRNAME in path.relative_to(LIQUIDACIONES_DIR).parts[:-1]


def list_pdf_paths() -> List[Path]:
    if not LIQUIDACIONES_DIR.is_dir():
        raise RuntimeError(f"liquidaciones dir not found: {LIQUIDACIONES_DIR}")
    return sorted(p for p in LIQUIDACIONES_DIR.rglob("*.pdf") if not is_copy_path(p))


def copy_paths_for(payslip: Path) -> List[Path]:
    """The sources' copies of one payslip («2026-11.pdf» → sources/2026-11.mail.pdf, …)."""
    folder = payslip.parent / COPIES_DIRNAME
    if not folder.is_dir():
        return []
    return sorted(folder.glob(f"{payslip.stem}.*.pdf"))


def orphan_copy_paths() -> List[Path]:
    """Copies whose payslip is not on file (a writer always keeps the payslip with its first copy)."""
    orphans = []
    for p in sorted(LIQUIDACIONES_DIR.rglob("*.pdf")):
        if not is_copy_path(p):
            continue
        payslip = p.parent.parent / f"{p.name.split('.', 1)[0]}.pdf"
        if not payslip.is_file():
            orphans.append(p)
    return orphans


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


def check_copies(payslip_path: Path, parsed: Dict[str, Any]) -> None:
    """Throws naming every difference when a source's copy does not read as the payslip does."""
    for copy in copy_paths_for(payslip_path):
        reading = parse_payroll_pdf(copy, parsed["period_month"])
        diffs = reading_differences(parsed, reading)
        if diffs:
            raise ValueError(f"its copy {rel_source_pdf(copy)} reads differently: " + "; ".join(diffs))


def main() -> int:
    ap = argparse.ArgumentParser(description="Parse Chilean payroll liquidación PDFs")
    ap.add_argument("--no-cache", action="store_true")
    ap.add_argument("--force-reparse", action="store_true")
    ap.add_argument("--skip", action="append", default=[], help="relative path under cfraser/")
    args = ap.parse_args()

    skip_set = {s.replace("\\", "/") for s in args.skip}
    version = parser_version_hash()
    pdfs = list_pdf_paths()
    print(f"Found {len(pdfs)} PDF(s) under {LIQUIDACIONES_DIR}")

    parsed_rows: List[Dict[str, Any]] = []
    failures: List[str] = []
    skipped: List[str] = []

    for path in pdfs:
        rel = rel_source_pdf(path)
        if rel in skip_set:
            skipped.append(rel)
            continue
        use_cache = not args.no_cache and not args.force_reparse
        try:
            parsed = load_cache(path, version) if use_cache else None
            fresh = parsed is None
            if parsed is None:
                parsed = parse_payroll_pdf(path)
                write_cache(path, version, parsed)
            # Copies are read every run (a new one arrives after its payslip was cached).
            check_copies(path, parsed)
            parsed_rows.append(parsed)
            if fresh:
                print(f"  ok {rel} liquido={parsed['liquido_clp']:,} ({parsed['format']})")
        except Exception as e:
            failures.append(f"{rel}: {e}")
            print(f"  FAIL {rel}: {e}", file=sys.stderr)

    for orphan in orphan_copy_paths():
        failures.append(f"{rel_source_pdf(orphan)}: a copy whose payslip is not on file")
        print(f"  FAIL {rel_source_pdf(orphan)}: a copy whose payslip is not on file", file=sys.stderr)

    index_path = PARSE_CACHE_DIR / "all.json"
    PARSE_CACHE_DIR.mkdir(parents=True, exist_ok=True)
    index_path.write_text(
        json.dumps(
            {
                "parser_version": version,
                "count": len(parsed_rows),
                "skipped": skipped,
                "failures": failures,
                "rows": parsed_rows,
            },
            ensure_ascii=False,
            indent=2,
        ),
        encoding="utf-8",
    )
    print(f"\nWrote {index_path} ({len(parsed_rows)} parsed, {len(failures)} failed, {len(skipped)} skipped)")

    if failures:
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
