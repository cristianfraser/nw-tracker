#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Reconcile parsed CC statement rows against PDF header and section totals."""

from __future__ import annotations

import json
import re

import cc_cards
from cc_statement_line_rules import (
    classify_statement_line,
    is_clp_section3_merchant,
    is_traspaso_deuda_merchant,
    is_usd_section3_merchant,
)
from dataclasses import asdict, dataclass, field
from statement_values import parse_dd_mm_yy_to_iso
from typing import Any, Callable, Dict, List, Optional, Tuple

# Every identity holds to the statement currency's coin — a peso, a cent — never within a band: the
# same comparisons the import makes (`server/src/ccStatementImportReconcile.ts`), so a statement the
# import would refuse is withheld here, at parse time, and fails only itself. Replayed 2026-12-01 over
# the corpus: no reconciled statement needed a band.
_MINOR_DIGITS = {"clp": 0, "usd": 2}


def _minor(amount: float, currency: str) -> int:
    """An amount in the currency's smallest coin (whole pesos, cents)."""
    return int(round(float(amount) * 10 ** _MINOR_DIGITS[currency]))


def _same_coin(a: Optional[float], b: Optional[float], currency: str) -> bool:
    """`a` and `b` agree to the currency's smallest coin."""
    if a is None or b is None:
        return False
    return _minor(a, currency) == _minor(b, currency)


# The two Chilean statement documents, a fact of the document and never of its currency:
# `statementLayoutFamily` in `server/contracts/src/cards/canonicalLine.ts`. The national document
# prints TOTAL OPERACIONES, «Monto Total Facturado» and the cuota sections (its DEUDA TOTAL holds the
# installment debt); the international one prints saldo + abono + compras = deuda.
NATIONAL = "national"
INTERNATIONAL = "international"

# The issuers whose statements the parser reads (the server's issuer slugs). A statement's issuer is
# known from where it came from — the card group of its filed path, or the account it was uploaded
# to — never read from its text.
ISSUER_SANTANDER = "santander"
ISSUER_BCI = "bci"

# The document family of the text each card parser reads (`choose_parser` in
# parse-cc-statement-pdfs.py): the family of the rows it emits.
_PARSER_FAMILY = {"international_usd": INTERNATIONAL, "compact": NATIONAL}

# The rule set of `ccStatementLineRules.json` each family classifies its one-shot lines by: the file
# keys its two sets by the printed currency of the issuers' two documents (its own keys).
_LINE_RULE_SET = {NATIONAL: "clp", INTERNATIONAL: "usd"}

# The amount readers of the header figures, by the number format each document prints: the national
# one in whole pesos («$ 1.234»), the international one with cents («US$ 1.234,56»).
_PRINTED_NUMBER_FORMAT = {NATIONAL: "clp", INTERNATIONAL: "usd"}


def card_statement_layout(parser_layout: str) -> str:
    """The ledger's statement layout for a parser layout (`cardStatementLayout`)."""
    layout = str(parser_layout or "").strip()
    if layout == "international_usd":
        return "international_usd"
    if layout.startswith("wide"):
        return "wide"
    return "compact"


def statement_layout_family(layout: str) -> str:
    """The document family of a statement layout (`statementLayoutFamily`); an unknown layout raises."""
    if layout == "international_usd":
        return INTERNATIONAL
    if layout in ("compact", "wide"):
        return NATIONAL
    raise ValueError(f"card statement layout {layout!r}: no document family (compact, wide, international_usd)")


def rows_layout_family(rows: List[Dict[str, Any]]) -> str:
    """The family of the document a statement's parsed rows were read from: the family every row's
    parser layout names (`documentLayoutFamily` in `server/contracts/src/cards/canonicalLine.ts`; both
    assert `server/contracts/data/ccDocumentLayoutFamilyCases.json`). A row with no parser layout, or
    rows naming two families, raises: the statement is withheld (the import would refuse it)."""
    return document_layout_family([str(r.get("parser_layout") or r.get("layout") or "") for r in rows])


def document_layout_family(parser_layouts: List[str]) -> str:
    """`documentLayoutFamily`: the one family the layouts name; an empty layout or two families raise."""
    families = set()
    for raw in parser_layouts:
        layout = raw.strip()
        if layout == "":
            raise ValueError("card statement row: no parser layout (every parser row states one)")
        families.add(statement_layout_family(card_statement_layout(layout)))
    if len(families) != 1:
        raise ValueError(f"card statement rows name {len(families)} document families ({', '.join(sorted(families))})")
    return next(iter(families))


def _installment_cuota_counts_toward_operaciones(row: Dict[str, Any]) -> bool:
    """Section 1 includes continuing cuotas (1/N or later); new plans (a 00/N row of section 4,
    whatever layout read it, TCOM / periodic summaries) do not — `installmentCuotaCountsTowardOperaciones`."""
    layout = str(row.get("parser_layout") or row.get("layout") or "")
    if "wide_master_tcom_cuotas_tasa" in layout:
        return False
    if "wide_master_periodic_summary" in layout:
        return False
    try:
        cur = int(row.get("nro_cuota_current") or 0)
    except (TypeError, ValueError):
        cur = 0
    return cur >= 1


def _is_new_plan_row(row: Dict[str, Any]) -> bool:
    """A 00/N row: a plan bought in the period, printed in section 4 (no cuota billed yet)."""
    if str(row.get("installment_flag") or "").lower() != "true":
        return False
    return not _installment_cuota_counts_toward_operaciones(row)


def _is_installment_contract_summary(merchant: str, layout: str) -> bool:
    u = str(merchant or "").upper()
    if not u:
        return False
    if "wide_master_periodic_summary" in str(layout or ""):
        return True
    return (
        "N/CUOTAS PRECIO" in u
        or "TRES CUOTAS PREC" in u
        or bool(re.search(r"\d{2}\s+CUOTAS\s+COMERC", u))
        or "CUOTA FIJA" in u
        or "CUOTA VARIABLE" in u
    )


def _raw_row_amount(row: Dict[str, Any]) -> float:
    """A row's amount as the parser stored it, in the CSV column of the row's own currency (the
    parsed CSV's two slots, native to the parser), read loosely (a decimal comma or point)."""
    cell = row.get(f"amount_{str(row.get('currency') or 'clp').lower()}")
    try:
        return float(str(cell or "0").replace(",", "."))
    except ValueError:
        return 0.0


def _is_section3_merchant(row: Dict[str, Any], family: str) -> bool:
    """A section-3 line by its family's merchant rules."""
    merchant = str(row.get("merchant") or "")
    if family == INTERNATIONAL:
        return is_usd_section3_merchant(merchant, _raw_row_amount(row))
    return is_clp_section3_merchant(merchant)


def _row_counts_for_reconcile(row: Dict[str, Any], family: str) -> bool:
    """Include cross-statement duplicates when they are section-3 lines on this PDF."""
    if str(row.get("is_duplicate_across_statements") or "").lower() != "true":
        return True
    return _is_section3_merchant(row, family)


def _iter_reconcile_rows(rows: List[Dict[str, Any]], family: str) -> List[Dict[str, Any]]:
    """The rows the reconcile counts: one per row id, as the import's reconcile counts them
    (`reconcileMovementDedupeKey`, row id first), so two rows sharing a dedupe key — or a day and
    an amount — are two lines here too. The international document's two text renderings are
    merged into one row per printed line by the parser (`_merge_intl_parsed_rows`), never here:
    rows of the same day and amount that reach the reconcile are lines the statement prints
    (twin subscriptions, two tickets of one fare), whichever of them carries a `#dupN` key."""
    seen_dk: set[str] = set()
    out: List[Dict[str, Any]] = []
    for row in rows:
        if not _row_counts_for_reconcile(row, family):
            continue
        rid = str(row.get("row_id") or row.get("dedupe_key") or "").strip()
        if rid:
            if rid in seen_dk:
                continue
            seen_dk.add(rid)
        out.append(row)
    return out


def _row_cell_reader(
    row: Dict[str, Any],
    parse_clp: Callable[[str], Optional[int]],
    parse_usd: Callable[[str], Optional[float]],
) -> Tuple[str, Callable[[str], Optional[float]]]:
    """The CSV column suffix of the row's own currency and the reader of that column's number format
    (the parsed CSV's peso and dollar slots, native to the parser: whole pesos, dollars with cents)."""
    slot = "usd" if str(row.get("currency") or "clp").lower() == "usd" else "clp"  # the parser's two CSV slots
    return slot, (parse_usd if slot == "usd" else parse_clp)


def _parse_amount_from_row(
    row: Dict[str, Any],
    parse_clp: Callable[[str], Optional[int]],
    parse_usd: Callable[[str], Optional[float]],
) -> float:
    slot, read = _row_cell_reader(row, parse_clp, parse_usd)
    v = read(str(row.get(f"amount_{slot}") or ""))
    return float(v if v is not None else 0.0)


def _parse_cuota_from_row(
    row: Dict[str, Any],
    parse_clp: Callable[[str], Optional[int]],
    parse_usd: Callable[[str], Optional[float]],
) -> float:
    """A cuota line's billed cuota as printed; a row that prints no cuota of its own bills its amount."""
    slot, read = _row_cell_reader(row, parse_clp, parse_usd)
    v = read(str(row.get(f"valor_cuota_mensual_{slot}") or ""))
    if v is not None and v != 0:
        return float(v)
    return _parse_amount_from_row(row, parse_clp, parse_usd)


def chain_lines_minor(
    rows: List[Dict[str, Any]],
    currency: str,
    parse_clp: Callable[[str], Optional[int]],
    parse_usd: Callable[[str], Optional[float]],
) -> int:
    """What a statement's lines bill, signed, in its currency's coins (`statementChainLinesSum` in
    `ccStatementImportReconcile.ts`): every counted row once, a one-shot line at its amount whatever
    its section, a cuota line at the cuota it bills (a 00/N row and a contract summary bill nothing).
    The successor check's operand (`cc_statement_chain.py`)."""
    billed = 0.0
    for row in _iter_reconcile_rows(rows, rows_layout_family(rows)):
        if str(row.get("installment_flag") or "").lower() == "true":
            layout = str(row.get("parser_layout") or row.get("layout") or "")
            if _is_installment_contract_summary(str(row.get("merchant") or ""), layout):
                continue
            if _installment_cuota_counts_toward_operaciones(row):
                billed += _parse_cuota_from_row(row, parse_clp, parse_usd)
            continue
        billed += _parse_amount_from_row(row, parse_clp, parse_usd)
    return _minor(billed, currency)


def sum_parsed_sections(
    rows: List[Dict[str, Any]],
    parse_clp: Callable[[str], Optional[int]],
    parse_usd: Callable[[str], Optional[float]],
    family: Optional[str] = None,
) -> Dict[str, float]:
    """Sum parsed rows by statement section (deduped within statement), one rule for every
    statement (`sumParsedSections` in `ccStatementImportReconcile.ts`): a cuota line counts its
    billed cuota in the cuotas, and in the operaciones only when it bills one (1/N or later — never a
    00/N row, TCOM or periodic summary); a one-shot line goes where `classify_statement_line` places
    it under its document family's rule set; a traspaso de deuda in section 3 is tallied apart.
    `family` defaults to the one the rows' parser layouts name."""
    if not rows:
        return {
            "parsed_operaciones": 0.0,
            "parsed_operaciones_credits": 0.0,
            "parsed_cargos_abonos": 0.0,
            "parsed_cuotas": 0.0,
            "parsed_traspaso_nacional": 0.0,
            "parsed_mid_period_payments": 0.0,
        }
    fam = family or rows_layout_family(rows)
    operaciones = 0.0
    cargos_abonos = 0.0
    cuotas = 0.0
    traspaso_nacional = 0.0
    mid_period_payments = 0.0
    # Peso credits outside section 3 that are no payment (`operaciones_credit`, a refund): the
    # bank nets them into «TOTAL OPERACIONES».
    operaciones_credits = 0.0

    for row in _iter_reconcile_rows(rows, fam):
        amount = _parse_amount_from_row(row, parse_clp, parse_usd)
        merchant = str(row.get("merchant") or "")
        layout = str(row.get("parser_layout") or row.get("layout") or "")
        inst = str(row.get("installment_flag") or "").lower() == "true"

        if inst:
            if _is_installment_contract_summary(merchant, layout):
                continue
            cuota = _parse_cuota_from_row(row, parse_clp, parse_usd)
            if cuota != 0:
                cuotas += cuota
                if _installment_cuota_counts_toward_operaciones(row):
                    operaciones += cuota
            continue

        section = classify_statement_line(_LINE_RULE_SET[fam], merchant, layout, amount)
        if section == "operaciones":
            operaciones += amount
        elif section == "cargos_abonos":
            cargos_abonos += amount
            if is_traspaso_deuda_merchant(merchant):
                traspaso_nacional += amount
        elif section == "mid_period_payments":
            mid_period_payments += amount
        elif section == "operaciones_credit":
            operaciones_credits += amount

    return {
        "parsed_operaciones": operaciones,
        "parsed_operaciones_credits": operaciones_credits,
        "parsed_cargos_abonos": cargos_abonos,
        "parsed_cuotas": cuotas,
        "parsed_traspaso_nacional": traspaso_nacional,
        "parsed_mid_period_payments": mid_period_payments,
    }


def _parse_lone_amount_token(
    token: str, parse_clp: Callable, parse_usd: Callable, number_format: str
) -> Optional[float]:
    t = token.strip()
    if not t or not re.match(r"^-?[\d.,]+$", t):
        return None
    if number_format == "usd":
        return parse_usd(t)
    v = parse_clp(t)
    return float(v) if v is not None else None


def _last_amount_on_line(line: str, parse_clp: Callable, parse_usd: Callable, number_format: str) -> Optional[float]:
    """Extract trailing monetary amount from a section summary line, printed in `number_format`
    (`_PRINTED_NUMBER_FORMAT`: «$ 1.234» or «US$ 1.234,56»)."""
    s = line.strip()
    if number_format == "usd":
        m = re.search(r"US\$\s*(-?[\d.,\-]+)\s*$", s, re.I)
        if m:
            return parse_usd(m.group(1))
        m2 = re.search(
            r"(-?[\d]{1,3}(?:\.\d{3})*,\d{2}|-?[\d]+,\d{2})\s*$",
            s,
        )
        if m2:
            return parse_usd(m2.group(1))
    else:
        m = re.search(r"\$\s*([\d.\-]+)\s*$", s)
        if m:
            v = parse_clp(m.group(1))
            return float(v) if v is not None else None
    return None


def _amount_near_section_header(
    lines: List[str],
    idx: int,
    parse_clp: Callable,
    parse_usd: Callable,
    number_format: str,
) -> Optional[float]:
    v = _last_amount_on_line(lines[idx], parse_clp, parse_usd, number_format)
    if v is not None:
        return v
    candidates: List[float] = []
    for j in range(idx + 1, min(idx + 12, len(lines))):
        cand = lines[j].strip()
        if not cand:
            continue
        if re.search(r"MOVIMIENTOS|LUGAR\s+DE|FECHA\s+DE|DESCRIPCI", cand, re.I):
            break
        if cand.upper() in ("MONTO US$", "MONTO $", "US$"):
            continue
        v2 = _last_amount_on_line(cand, parse_clp, parse_usd, number_format)
        if v2 is not None:
            candidates.append(v2)
            continue
        v3 = _parse_lone_amount_token(cand, parse_clp, parse_usd, number_format)
        if v3 is not None:
            candidates.append(v3)
    if not candidates:
        return None
    return candidates[-1]


def _bci_subsection_totals_clp(
    full: str,
    parse_clp: Callable[[str], Optional[int]],
    parse_usd: Callable[[str], Optional[float]],
) -> Tuple[Optional[float], Optional[float], Optional[float]]:
    """
    BCI/Líder EECC: subsection totals under 1. Total Operaciones and 3. Cargos (pdftotext).
    Returns (operaciones_sum, cargos_sum, monto_facturado).
    """
    lines = full.splitlines()
    operaciones_sum = 0.0
    cargos_sum = 0.0
    in_operaciones = False
    in_cargos = False
    saw_operaciones_header = False
    lone_amount = re.compile(r"^\$\s*([\d.\-]+)\s*$")

    for line in lines:
        up = line.upper()
        if re.search(r"1\.\s*TOTAL\s+OPERACIONES", up):
            in_operaciones = True
            in_cargos = False
            saw_operaciones_header = True
            continue
        if re.search(r"2\.\s*PRODUCTOS", up):
            in_operaciones = False
            in_cargos = False
            continue
        if re.search(r"3\.\s*CARGOS", up) and "COMISIONES" in up:
            in_operaciones = False
            in_cargos = True
            continue
        if re.search(r"III\.\s*INFORMACI", up) or "MONTO TOTAL FACTURADO" in up:
            in_operaciones = False
            in_cargos = False
        m = lone_amount.match(line.strip())
        if not m:
            continue
        v = parse_clp(m.group(1))
        if v is None:
            continue
        if in_operaciones and v > 0:
            operaciones_sum += float(v)
        elif in_cargos and v > 0:
            cargos_sum += float(v)

    monto_facturado: Optional[float] = None
    for i, line in enumerate(lines):
        if "MONTO TOTAL FACTURADO" not in line.upper():
            continue
        inline = _last_amount_on_line(line, parse_clp, parse_usd, "clp")
        if inline is not None and inline > 0:
            monto_facturado = inline
            break
        for j in range(i + 1, min(i + 6, len(lines))):
            cand = lines[j].strip()
            if not cand or cand.upper().startswith("MONTO "):
                continue
            v2 = _last_amount_on_line(cand, parse_clp, parse_usd, "clp")
            if v2 is not None and v2 > 0:
                monto_facturado = v2
                break
        if monto_facturado is not None:
            break

    op_out = operaciones_sum if saw_operaciones_header and operaciones_sum > 0 else None
    cargos_out = cargos_sum if cargos_sum != 0 else None
    return op_out, cargos_out, monto_facturado


def _clp_labeled_header_amount(
    full: str,
    label_pattern: str,
    parse_clp: Callable[[str], Optional[int]],
    parse_usd: Callable[[str], Optional[float]],
    *,
    lookahead: int = 4,
) -> Optional[float]:
    """Amount on the same line as a período-anterior label, or the next few lines."""
    lines = full.splitlines()
    end = len(lines)
    for i, line in enumerate(lines):
        if re.search(r"2\.\s*PER[IÍ]ODO\s+ACTUAL", line, re.I):
            end = i
            break
    amounts: List[float] = []
    for line in lines:
        if not re.search(label_pattern, line, re.I):
            continue
        v = _last_amount_on_line(line, parse_clp, parse_usd, "clp")
        if v is not None:
            amounts.append(float(v))
    for i, line in enumerate(lines[:end]):
        if not re.search(label_pattern, line, re.I):
            continue
        if _last_amount_on_line(line, parse_clp, parse_usd, "clp") is not None:
            continue
        if "$" in line:
            continue
        for j in range(i + 1, min(i + 1 + lookahead, end)):
            cand = lines[j].strip()
            if not cand:
                continue
            if re.search(
                r"EVOLUCI|FACTURADOS\s+Y\s+PAGADOS|VENCIMIENTO|DE\s+\d+\s+DE\s+\d",
                cand,
                re.I,
            ):
                continue
            if len(cand) > 72:
                continue
            v2 = _last_amount_on_line(lines[j], parse_clp, parse_usd, "clp")
            if v2 is not None:
                amounts.append(float(v2))
    if not amounts:
        return None
    label_u = label_pattern.upper()
    if "PAGADO" in label_u:
        negs = [a for a in amounts if a < 0]
        if negs:
            return min(negs)
    pos = [a for a in amounts if a > 0]
    if pos:
        return max(pos)
    return amounts[0]


def _parse_usd_ocr_flat_header_amount(
    raw: str,
    parse_usd: Callable[[str], Optional[float]],
) -> Optional[float]:
    """OCR on image scans often glues an extra digit after cents (10,711 -> 10,71)."""
    t = str(raw or "").strip().replace(" ", "")
    if not t:
        return None
    m = re.match(r"^\-?(\d+),(\d{2})\d+$", t)
    if m:
        sign = -1.0 if t.startswith("-") else 1.0
        return sign * float(f"{m.group(1)}.{m.group(2)}")
    return parse_usd(raw)


USD_PERIOD_LABELS = (
    "SALDO ANTERIOR FACTURADO",
    "ABONO REALIZADO",
    "TOTAL DE COMPRAS Y CARGOS",
    "TRASPASO DEUDA NACIONAL",
    "DEUDA TOTAL",
)
_RE_USD_VALUE_LINE = re.compile(r"^US\$\s*(-?[\d.,]+)$", re.I)


def usd_period_block_amounts(text: str, parse_usd: Callable[[str], Optional[float]]) -> Dict[str, float]:
    """
    The international statement's «1. INFORMACIÓN DEL PERÍODO» figures when the plain rendering
    prints the block column by column: every label on its own line, then every «US$ …» value in
    the same order (the October 2026 template). A «label … US$» regex reads the first value after
    DEUDA TOTAL there, which is the SALDO ANTERIOR. Pairs by position only when the run of label
    lines is followed by exactly as many value lines; else returns {} and the label regexes apply.
    """
    lines = [ln.strip() for ln in str(text or "").splitlines() if ln.strip()]
    is_label = [ln.upper() in USD_PERIOD_LABELS for ln in lines]
    for i in range(len(lines)):
        # Only a maximal run: never a tail of a longer run, which would pair shifted values.
        if not is_label[i] or (i > 0 and is_label[i - 1]):
            continue
        j = i
        while j < len(lines) and is_label[j]:
            j += 1
        run = [ln.upper() for ln in lines[i:j]]
        if len(run) < 2 or len(set(run)) != len(run):
            continue
        k = j
        while k < len(lines) and _RE_USD_VALUE_LINE.match(lines[k]):
            k += 1
        if k - j != len(run):
            continue
        matches = [_RE_USD_VALUE_LINE.match(v) for v in lines[j:k]]
        out: Dict[str, float] = {}
        for label, m in zip(run, matches):
            v = parse_usd(m.group(1))
            if v is None:
                return {}
            out[label] = v
        return out
    return {}


def extract_pdf_section_totals(
    full: str,
    family: str,
    parse_clp: Callable[[str], Optional[int]],
    parse_usd: Callable[[str], Optional[float]],
    *,
    issuer: str,
    layout_text: str = "",
) -> Dict[str, Optional[float]]:
    """Read section/header totals from statement text of `issuer` (Santander + BCI/Líder).

    ``full`` may be BOTH extractions concatenated (pypdf + pdftotext-layout — the parse
    flow passes ``f"{full}\n{full_layout}"``). The scalar regex reads below are idempotent
    over that, but anything that SUMS matching lines is not; pass the layout text
    separately (``layout_text``) so such collectors can work on a single rendering. ``family`` is
    the document's (`statement_layout_family`): it decides which template's figures are read."""
    if family not in _PRINTED_NUMBER_FORMAT:
        raise ValueError(f"extract_pdf_section_totals: unknown document family {family!r}")
    fmt = _PRINTED_NUMBER_FORMAT[family]
    out: Dict[str, Optional[float]] = {
        "pdf_total_operaciones": None,
        "pdf_total_cargos_abonos": None,
        "pdf_total_cuotas": None,
        "pdf_monto_facturado": None,
        "pdf_monto_facturado_anterior": None,
        "pdf_monto_pagado_anterior": None,
        "pdf_monto_pagado_anterior_date": None,
        "pdf_next_period_from": None,
        "pdf_next_period_to": None,
        "pdf_saldo_anterior": None,
        "pdf_abono": None,
        "pdf_compras_cargos": None,
        "pdf_deuda_total": None,
    }

    lines = full.splitlines()
    in_periodo_actual = False
    for i, line in enumerate(lines):
        up = line.upper()
        if re.search(r"2\.\s*PER[IÍ]ODO\s+ACTUAL", up):
            in_periodo_actual = True
        if re.search(r"1\.\s*PER[IÍ]ODO\s+ANTERIOR", up):
            in_periodo_actual = False
        if "1." in line and "TOTAL OPERACIONES" in up:
            if family == NATIONAL and not in_periodo_actual:
                continue
            v = _amount_near_section_header(lines, i, parse_clp, parse_usd, fmt)
            if v is not None:
                out["pdf_total_operaciones"] = v
        elif "3." in line and "CARGOS" in up and "COMISIONES" in up:
            if family == NATIONAL and not in_periodo_actual:
                continue
            v_inline = _last_amount_on_line(lines[i], parse_clp, parse_usd, fmt)
            if v_inline is not None:
                out["pdf_total_cargos_abonos"] = v_inline
            elif family != NATIONAL:
                v = _amount_near_section_header(lines, i, parse_clp, parse_usd, fmt)
                if v is not None:
                    out["pdf_total_cargos_abonos"] = v
        elif "4." in line and "INFORMACION COMPRAS EN CUOTAS" in up and in_periodo_actual:
            v = _amount_near_section_header(lines, i, parse_clp, parse_usd, fmt)
            if v is not None:
                out["pdf_total_cuotas"] = v

    if family == INTERNATIONAL:
        block = usd_period_block_amounts(full, parse_usd)
        m = re.search(
            r"SALDO\s+ANTERIOR\s+FACTURADO[^\dUS$]*US\$\s*([\d.,\-]+)",
            full,
            re.I | re.S,
        )
        if m:
            out["pdf_saldo_anterior"] = parse_usd(m.group(1))
        m = re.search(r"ABONO\s+REALIZADO[^\dUS$]*US\$\s*([\d.,\-]+)", full, re.I | re.S)
        if m:
            out["pdf_abono"] = parse_usd(m.group(1))
        m = re.search(
            r"TOTAL\s+DE\s+COMPRAS\s+Y\s+CARGOS[^\dUS$]*US\$\s*([\d.,\-]+)",
            full,
            re.I | re.S,
        )
        if m:
            out["pdf_compras_cargos"] = parse_usd(m.group(1))
        m = re.search(r"DEUDA\s+TOTAL[^\dUS$]*US\$\s*([\d.,\-]+)", full, re.I | re.S)
        if m:
            out["pdf_deuda_total"] = parse_usd(m.group(1))
        for label, key in (
            ("SALDO ANTERIOR FACTURADO", "pdf_saldo_anterior"),
            ("ABONO REALIZADO", "pdf_abono"),
            ("TOTAL DE COMPRAS Y CARGOS", "pdf_compras_cargos"),
            ("DEUDA TOTAL", "pdf_deuda_total"),
        ):
            if label in block:
                out[key] = block[label]
        m = re.search(
            r"MONTO\s+TOTAL\s+FACTURADO\s+A\s+PAGAR\s+US\$\s*([\d.,\-]+)",
            full,
            re.I,
        )
        if m:
            out["pdf_monto_facturado"] = parse_usd(m.group(1))
    else:
        monto_prev_v = _clp_labeled_header_amount(
            full,
            r"MONTO\s+FACTURADO\s+A\s+PAGAR\s*\(PER[IÍ]ODO\s+ANTERIOR\)",
            parse_clp,
            parse_usd,
        )
        if monto_prev_v is not None:
            out["pdf_monto_facturado_anterior"] = float(monto_prev_v)
        saldo_v = _clp_labeled_header_amount(
            full,
            r"SALDO\s+ADEUDADO\s+FINAL\s+PER[IÍ]ODO\s+ANTERIOR",
            parse_clp,
            parse_usd,
        )
        if saldo_v is not None:
            out["pdf_saldo_anterior"] = float(saldo_v)
        elif monto_prev_v is not None:
            out["pdf_saldo_anterior"] = float(monto_prev_v)
        for m_pagado in re.finditer(
            r"MONTO\s+PAGADO\s+PER[IÍ]ODO\s+ANTERIOR\s*[\$§]\s*([\d.\-]+)",
            full,
            re.I,
        ):
            out["pdf_monto_pagado_anterior"] = float(
                parse_clp(m_pagado.group(1)) or 0
            )
        if out["pdf_monto_pagado_anterior"] is None:
            pagado_v = _clp_labeled_header_amount(
                full,
                r"MONTO\s+PAGADO\s+PER[IÍ]ODO\s+ANTERIOR",
                parse_clp,
                parse_usd,
            )
            if pagado_v is not None:
                out["pdf_monto_pagado_anterior"] = float(pagado_v)
        # Printed payment date: the movement-section "dd/mm/yy MONTO CANCELADO $ -amount"
        # row whose amount equals the header. That row is dropped from parsed lines by
        # design (the header carries the amount), but the DATE only exists here — the
        # daily owed walk synthesizes the PAGO event from (amount, date). Ambiguous
        # (multiple distinct dates) or absent -> None; single date (dupes collapse) wins.
        if out["pdf_monto_pagado_anterior"] is not None:
            pagado_abs = abs(float(out["pdf_monto_pagado_anterior"]))
            cancel_dates = set()
            for m_c in re.finditer(
                r"(\d{2}/\d{2}/\d{2,4})\s+MONTO\s+CANCELADO[^\n\d]*\$\s*-?\s?([\d.]+)",
                full,
                re.I,
            ):
                amt_c = parse_clp(m_c.group(2))
                if amt_c is not None and abs(float(amt_c)) == pagado_abs:
                    cancel_dates.add(m_c.group(1))
            if len(cancel_dates) == 1:
                iso = parse_dd_mm_yy_to_iso(next(iter(cancel_dates)))
                if iso is not None:
                    out["pdf_monto_pagado_anterior_date"] = iso
        for m_total in re.finditer(
            r"MONTO\s+TOTAL\s+FACTURADO(?:\s+A\s+PAGAR)?[^\$]*\$\s*([\d.\-]+)",
            full,
            re.I,
        ):
            out["pdf_monto_facturado"] = float(parse_clp(m_total.group(1)) or 0)
        m = re.search(r"DEUDA\s+TOTAL[^\$]*\$\s*([\d.\-]+)", full, re.I)
        if m:
            out["pdf_deuda_total"] = float(parse_clp(m.group(1)) or 0)

    if family == NATIONAL and issuer == ISSUER_BCI:
        # This collector SUMS lone `$ amount` subtotal lines, so it must never run over the
        # concatenated dual text: both renderings print the group subtotals, and summing the
        # concat doubled pdf_total_operaciones (2026-08 ·6666: 3.xxx.xxx = 2 x 1.xxx.xxx),
        # which disarmed the import-level monto_facturado check via its >8% hatch. Collect
        # from one rendering — layout when present, else `full` (single-extraction callers).
        bci_text = layout_text if layout_text.strip() else full
        bci_op, bci_cargos, bci_monto = _bci_subsection_totals_clp(bci_text, parse_clp, parse_usd)
        if bci_op is None and bci_text is not full:
            # Degenerate layout without subtotal lines: keep the legacy full-text collection.
            bci_op, bci_cargos, bci_monto = _bci_subsection_totals_clp(full, parse_clp, parse_usd)
        if bci_op is not None:
            out["pdf_total_operaciones"] = bci_op
        if bci_cargos is not None:
            out["pdf_total_cargos_abonos"] = bci_cargos
        if bci_monto is not None:
            out["pdf_monto_facturado"] = bci_monto

    # Image-scan OCR glues section headers and amounts on one line (no newlines).
    if family == NATIONAL and out["pdf_total_operaciones"] is None:
        m_op = re.search(
            r"(?:1\.\s*)?TOTAL\s+OPERACIONES\s*\$\s*([\d.\-]+)",
            full,
            re.I,
        )
        if m_op:
            out["pdf_total_operaciones"] = float(parse_clp(m_op.group(1)) or 0)
    if family == NATIONAL and out["pdf_total_cargos_abonos"] is None:
        m_car = re.search(
            r"3\.\s*CARGOS[^\$]*(?:COMISIONES|ABONOS)[^\$]*\$\s*([\d.\-]+)",
            full,
            re.I,
        )
        if m_car:
            out["pdf_total_cargos_abonos"] = float(parse_clp(m_car.group(1)) or 0)

    # Image-scan OCR: glued headers (YCARGOS, CUS $) and extra cents digit (10,711).
    if family == INTERNATIONAL:
        if out["pdf_compras_cargos"] is None:
            m = re.search(
                r"TOTAL\s+DE\s+COMPRAS\s+Y\s*CARGOS?[^\d$]*(?:US|CU)[S$]?\s*\$?\s*([\d.,]+)",
                full,
                re.I,
            )
            if m:
                out["pdf_compras_cargos"] = _parse_usd_ocr_flat_header_amount(
                    m.group(1), parse_usd
                )
        if out["pdf_abono"] is None:
            m = re.search(
                r"ABONO\s+REALIZADO[^\dUS$]*US\$\s*([\d.,\-]+)",
                full,
                re.I | re.S,
            )
            if m:
                out["pdf_abono"] = parse_usd(m.group(1))
            else:
                m3 = re.search(
                    r"3\.\s*CARGOS,\s*COMISIONES,\s*IMPUESTOS\s+Y\s+ABONOS\s+(-?[\d.,]+)",
                    full,
                    re.I,
                )
                if m3:
                    out["pdf_abono"] = parse_usd(m3.group(1))

    # The following cycle, printed by current statements of both issuers: Santander «PRÓXIMO
    # PERÍODO DE FACTURACIÓN 25/08/2026 24/09/2026» (since June 2026), BCI Lider «Próximo Período
    # de Facturación 27/08/2026 26/09/2026 <amount>». The end is the next close; the start tells
    # the issuer's close-day rule (Santander starts ON this close, BCI the day after). Read from
    # the layout rendering first — pypdf can split the label from its dates. Kept DD/MM/YYYY like
    # period_from / period_to; a start after the end is not a period and is dropped.
    for text in (layout_text, full):
        if not text or not text.strip():
            continue
        m_next = re.search(
            r"PR[OÓ]XIMO\s+PER[IÍ]ODO\s+DE\s+FACTURACI[OÓ]N\s*:?\s*(\d{2}/\d{2}/\d{4})\s+(\d{2}/\d{2}/\d{4})",
            text,
            re.I,
        )
        if not m_next:
            continue
        iso_from = parse_dd_mm_yy_to_iso(m_next.group(1))
        iso_to = parse_dd_mm_yy_to_iso(m_next.group(2))
        if iso_from and iso_to and iso_from < iso_to:
            out["pdf_next_period_from"] = m_next.group(1)
            out["pdf_next_period_to"] = m_next.group(2)
        break

    return out


def merge_section_totals_into_meta(
    meta: Dict[str, Any],
    full: str,
    parse_clp: Callable[[str], Optional[int]],
    parse_usd: Callable[[str], Optional[float]],
    family: str,
    *,
    issuer: str,
    layout_text: str = "",
) -> Dict[str, Any]:
    """The printed section and header totals of a document of `family` into its meta."""
    totals = extract_pdf_section_totals(full, family, parse_clp, parse_usd, issuer=issuer, layout_text=layout_text)
    meta.update(totals)
    return meta


def _same_cargos(actual: Optional[float], expected: Optional[float], currency: str, family: str) -> bool:
    if _same_coin(actual, expected, currency):
        return True
    # The international document prints its section-3 total negative; occasional line-sign inversion in parse.
    return family == INTERNATIONAL and actual is not None and _same_coin(-actual, expected, currency)


@dataclass
class ReconcileCheck:
    code: str
    ok: bool
    expected: Optional[float] = None
    actual: Optional[float] = None
    delta: Optional[float] = None
    detail: str = ""


@dataclass
class ReconcileResult:
    source_pdf: str
    currency: str
    ok: bool
    skip_reason: str = ""
    checks: List[ReconcileCheck] = field(default_factory=list)
    parsed_sums: Dict[str, float] = field(default_factory=dict)
    pdf_totals: Dict[str, Optional[float]] = field(default_factory=dict)
    row_count: int = 0
    issue_codes: List[str] = field(default_factory=list)
    # Left out of the parsed CSV by the corpus run (`parse-cc-statement-pdfs.py`): the import
    # never sees it, and the inbox pipeline reports it.
    withheld: bool = False
    # The reconcile itself raised on this statement (`reconcile_statement_or_withhold`): withheld,
    # this its problem.
    error: str = ""

    def mismatch_summary(self) -> str:
        if self.ok:
            return ""
        parts = [f"reconcile:{c}" for c in self.issue_codes]
        for ch in self.checks:
            if not ch.ok and ch.delta is not None:
                parts.append(f"{ch.code}:delta={ch.delta:.2f}")
        return ";".join(parts)


def _cargos_for_clp_billing(
    parsed: Dict[str, float], pdf_totals: Dict[str, Optional[float]]
) -> float:
    """Section-3 charges only (mid-period MONTO CANCELADO is billed separately), as parsed.

    No «cargos equal the previous payment» adjustment: it was never met over the corpus (no stored or
    parsed statement's section 3 equals its MONTO PAGADO PERÍODO ANTERIOR, exactly or within 1 %;
    2026-12-01), and the import has none.
    """
    return float(parsed.get("parsed_cargos_abonos") or 0)


def _clp_rolling_billed(
    pdf_totals: Dict[str, Optional[float]], operaciones: float, cargos: float
) -> Optional[float]:
    """Santander CLP: monto_anterior + operaciones + cargos + pagado_anterior."""
    monto_prev = pdf_totals.get("pdf_monto_facturado_anterior")
    pagado = pdf_totals.get("pdf_monto_pagado_anterior")
    if monto_prev is None or pagado is None:
        return None
    return float(monto_prev) + float(operaciones) + float(cargos) + float(pagado)


def _clp_billed_candidates_from_parsed_and_pdf(
    parsed: Dict[str, float], pdf_totals: Dict[str, Optional[float]]
) -> Tuple[float, float]:
    """Pick best of Santander billing layouts (rolling vs saldo carry vs mid-period abonos)."""
    saldo = float(pdf_totals.get("pdf_saldo_anterior") or 0)
    cargos = _cargos_for_clp_billing(parsed, pdf_totals)
    op = float(parsed.get("parsed_operaciones") or 0)
    op_pdf = pdf_totals.get("pdf_total_operaciones")
    pay = float(parsed.get("parsed_mid_period_payments") or 0)
    candidates: List[float] = []

    roll_parsed = _clp_rolling_billed(pdf_totals, op, cargos)
    if roll_parsed is not None:
        candidates.append(roll_parsed)
    if op_pdf is not None:
        roll_pdf = _clp_rolling_billed(pdf_totals, float(op_pdf), cargos)
        if roll_pdf is not None:
            candidates.append(roll_pdf)

    candidates.extend([op + cargos + saldo, op + cargos])
    if op_pdf is not None:
        op_f = float(op_pdf)
        candidates.extend([op_f + cargos + saldo, op_f + cargos])
    if pay != 0:
        candidates.append(op + cargos + pay)
        if op_pdf is not None:
            candidates.append(float(op_pdf) + cargos + pay)
    monto = pdf_totals.get("pdf_monto_facturado")
    if monto is None or float(monto) <= 0:
        return candidates[0], candidates[1]
    target = float(monto)
    best = min(candidates, key=lambda c: abs(c - target))
    second = min((c for c in candidates if c != best), key=lambda c: abs(c - target), default=best)
    return best, second


def _clp_billed_from_parsed_and_pdf(
    parsed: Dict[str, float], pdf_totals: Dict[str, Optional[float]]
) -> float:
    best, _second = _clp_billed_candidates_from_parsed_and_pdf(parsed, pdf_totals)
    return best


def reconcile_statement_required(source_pdf: str, issuer: str) -> bool:
    """Primary import cards; skip superseded Santander cards and known-bad exports."""
    lower = source_pdf.lower()
    if "legacy.pdf" in lower or re.search(r"\(\d+\)\.pdf$", lower):
        return False
    if any(re.search(rf"\b{re.escape(l4)}\b", source_pdf) for l4 in cc_cards.RECONCILE_SKIP_LAST4S):
        return False
    if issuer == ISSUER_BCI:
        return True
    # No primary cards named (a new install): every card's statements are held to their totals.
    primary = cc_cards.RECONCILE_PRIMARY_LAST4S
    return not primary or any(l4 in source_pdf for l4 in primary)


def reconcile_statement(
    source_pdf: str,
    meta: Dict[str, Any],
    rows: List[Dict[str, Any]],
    full: str,
    parse_clp: Callable[[str], Optional[int]],
    parse_usd: Callable[[str], Optional[float]],
    *,
    issuer: str,
    layout_text: str = "",
    parser: str = "",
) -> ReconcileResult:
    """`parser` is the card parser that read the text (`choose_parser`), whose family a statement
    with no rows is read by: with rows, their parser layouts name the family. A statement with no
    rows is held to its printed totals like any other, so one printing operaciones, compras or a
    billed total its lines are missing from is refused."""
    currency = str(meta.get("currency") or "clp").lower()
    bci = issuer == ISSUER_BCI

    if not reconcile_statement_required(source_pdf, issuer):
        return ReconcileResult(
            source_pdf=source_pdf,
            currency=currency,
            ok=True,
            skip_reason="excluded_pdf",
            row_count=len(rows),
        )

    # The rule set is the document's family, read from its rows' parser layouts — never its currency.
    if rows:
        family = rows_layout_family(rows)
    elif parser in _PARSER_FAMILY:
        family = _PARSER_FAMILY[parser]
    else:
        raise ValueError(f"{source_pdf}: a statement with no rows read by parser {parser!r}: no document family")
    active_rows = _iter_reconcile_rows(rows, family)

    # Re-downloaded statement PDFs: cross-statement dedupe assigns every purchase row
    # to the older canonical PDF, leaving only section-3 lines here. The canonical PDF
    # reconciles the real rows; comparing this copy's ~empty sums to its totals is noise.
    nondup = [
        r
        for r in rows
        if str(r.get("is_duplicate_across_statements") or "").lower() != "true"
    ]
    if len(nondup) < len(rows) and not any(not _is_section3_merchant(r, family) for r in nondup):
        return ReconcileResult(
            source_pdf=source_pdf,
            currency=currency,
            ok=True,
            skip_reason="duplicate_statement",
            row_count=len(active_rows),
        )

    # BCI caches store the same pdftotext output in both full and layout — appending
    # would double the summation-based subsection totals (expected = 2× actual).
    text_for_totals = full
    if layout_text.strip() and layout_text.strip() != full.strip():
        text_for_totals = f"{full}\n{layout_text}"
    pdf_totals = extract_pdf_section_totals(text_for_totals, family, parse_clp, parse_usd, issuer=issuer)
    op_pdf = pdf_totals.get("pdf_total_operaciones")

    parsed = sum_parsed_sections(rows, parse_clp, parse_usd, family)

    # Every statement is checked whatever its row count, as the import's gate checks it: a
    # partial extraction is what the checks exist to refuse.
    checks: List[ReconcileCheck] = []
    issue_codes: List[str] = []

    def add_check(
        code: str,
        expected: Optional[float],
        actual: Optional[float],
        required: bool = True,
    ) -> None:
        if expected is None:
            if required:
                checks.append(
                    ReconcileCheck(
                        code=f"missing_{code}",
                        ok=False,
                        detail="PDF total not extracted",
                    )
                )
                issue_codes.append(f"missing_{code}")
            return
        delta = (actual or 0) - expected
        if code == "cargos_abonos":
            ok = _same_cargos(actual, expected, currency, family)
        else:
            ok = _same_coin(actual, expected, currency)
        checks.append(
            ReconcileCheck(
                code=code,
                ok=ok,
                expected=expected,
                actual=actual,
                delta=delta,
            )
        )
        if not ok:
            issue_codes.append(code)

    monto_pdf = pdf_totals.get("pdf_monto_facturado")
    national = family == NATIONAL
    international = family == INTERNATIONAL
    santander_national = national and not bci
    ocr_flat = "\n" not in full.strip() and len(full) > 400
    if bci and op_pdf is None and active_rows:
        # BCI subtotal lines missing from the extracted text — cannot anchor the
        # operaciones sum, so fail loud instead of passing with zero checks.
        add_check("operaciones", None, parsed.get("parsed_operaciones"), required=True)
    international_operaciones = pdf_totals.get("pdf_compras_cargos")
    if international_operaciones is None:
        international_operaciones = op_pdf
    if international and international_operaciones is not None and float(international_operaciones) >= 0:
        # The parsed operaciones are the printed compras to the coin (the import's
        # `header_compras_vs_operaciones`). A national statement's operaciones are held below, both ways.
        add_check("operaciones", international_operaciones, parsed.get("parsed_operaciones"), required=True)
    # The parsed lines are the printed «TOTAL OPERACIONES» to the coin on a national statement read
    # from its text (Santander, and BCI's operaciones subtotal), refunds the line rules set aside
    # netted back. The check above is off whenever the period had a payment (nearly always) and
    # its 3% band hides whole lines: it let the parser drop 13 ·2222 charges named «PAGO FACIL» /
    # «PAGOS.FLOW.CL …» (2020-12 → 2023-09, `operaciones_shortfall`) and read seven lines of a
    # 2026-10 statement twice (`operaciones_excess`). An OCR'd scan (flat text, no line breaks) is
    # exempt — its known gaps are OCR's. Same rule as the import's `operaciones_lines`.
    if national and op_pdf is not None and not ocr_flat:
        parsed_op = float(parsed.get("parsed_operaciones") or 0) + float(
            parsed.get("parsed_operaciones_credits") or 0
        )
        gap = parsed_op - float(op_pdf)
        gap_coins = _minor(gap, currency)
        for code, ok in (("operaciones_shortfall", gap_coins >= 0), ("operaciones_excess", gap_coins <= 0)):
            checks.append(
                ReconcileCheck(
                    code=code,
                    ok=ok,
                    expected=float(op_pdf),
                    actual=parsed_op,
                    delta=gap,
                )
            )
            if not ok:
                issue_codes.append(code)
    # Section 4 («compras en cuotas en el período») prints the first cuota of each plan bought in
    # the period, and its 00/N rows count nowhere else: on a national statement read from its text the
    # parsed new plans' cuotas equal that total to the coin per row (a doubled announcement row,
    # or one read as a one-shot, fails).
    section4 = pdf_totals.get("pdf_total_cuotas")
    if national and section4 is not None and not ocr_flat and not bci:
        new_plans = [r for r in active_rows if _is_new_plan_row(r)]
        parsed_section4 = sum(_parse_cuota_from_row(r, parse_clp, parse_usd) for r in new_plans)
        gap = parsed_section4 - float(section4)
        # Each 00/N row prints its first cuota as the section does; a peso per row is the import's
        # absence of this check (it has none), never a reason to pass a lost or doubled row.
        ok4 = abs(_minor(gap, currency)) <= max(1, len(new_plans))
        checks.append(
            ReconcileCheck(code="section4_cuotas", ok=ok4, expected=float(section4), actual=parsed_section4, delta=gap)
        )
        if not ok4:
            issue_codes.append("section4_cuotas")
    cargos_required = pdf_totals.get("pdf_total_cargos_abonos") is not None
    if bci:
        # Section-3 PAGO rows ARE emitted since 2026-07 (the walk needs their dates), but the
        # printed section total mixes them with comisiones/impuestos across format variants —
        # keep the row-level cargos check off for BCI; operaciones stays the hard anchor.
        cargos_required = False
    if (
        international
        and cargos_required
        and float(parsed.get("parsed_cargos_abonos") or 0) == 0
        and pdf_totals.get("pdf_abono") is not None
        and abs(
            float(pdf_totals.get("pdf_total_cargos_abonos") or 0)
            - float(pdf_totals.get("pdf_abono") or 0)
        )
        < 0.01
    ):
        # Legacy Santander international document: section 3 is solely the PAGO (never emitted as
        # a row) — the total equals the header abono, nothing row-level to reconcile.
        cargos_required = False
    if santander_national and monto_pdf is not None and float(monto_pdf) > 0:
        cargos_required = False
    if cargos_required:
        add_check(
            "cargos_abonos",
            pdf_totals.get("pdf_total_cargos_abonos"),
            parsed.get("parsed_cargos_abonos"),
            required=True,
        )
    # Section 4 total is only "new installment" charges; parsed rows include all active cuotas.
    # Skip strict cuotas check until section-boundary parsing exists.

    # The parsed operaciones against the printed compras, to the coin (the import's
    # `header_compras_vs_operaciones`): a statement whose lines were all lost still prints its compras.
    compras = pdf_totals.get("pdf_compras_cargos") or meta.get("statement_compras_cargos")
    if compras is not None and float(compras) > 0 and not (national and ocr_flat):
        compras_f = float(compras)
        parsed_op = float(parsed.get("parsed_operaciones") or 0)
        ok = _same_coin(parsed_op, compras_f, currency)
        checks.append(
            ReconcileCheck(
                code="header_compras_vs_operaciones",
                ok=ok,
                expected=compras_f,
                actual=parsed_op,
                delta=compras_f - parsed_op,
            )
        )
        if not ok:
            issue_codes.append("header_compras_vs_operaciones")

    if international:
        saldo = pdf_totals.get("pdf_saldo_anterior") or meta.get("statement_saldo_anterior")
        abono = pdf_totals.get("pdf_abono") or meta.get("statement_abono")
        compras_c = pdf_totals.get("pdf_compras_cargos") or meta.get(
            "statement_compras_cargos"
        )
        deuda = pdf_totals.get("pdf_deuda_total")
        saldo_pdf = pdf_totals.get("pdf_saldo_anterior")
        abono_pdf = pdf_totals.get("pdf_abono")
        compras_pdf = pdf_totals.get("pdf_compras_cargos")
        if (
            deuda is not None
            and saldo_pdf is not None
            and abono_pdf is not None
            and compras_pdf is not None
        ):
            saldo = saldo_pdf
            abono = abono_pdf
            compras_c = compras_pdf
            traspaso = parsed.get("parsed_traspaso_nacional") or 0.0
            if traspaso == 0:
                block = usd_period_block_amounts(full, parse_usd)
                m = re.search(
                    r"TRASPASO\s+DEUDA\s+NACIONAL[^\dUS$]*US\$\s*([\d.,\-]+)",
                    full,
                    re.I | re.S,
                )
                if "TRASPASO DEUDA NACIONAL" in block:
                    traspaso = float(block["TRASPASO DEUDA NACIONAL"])
                elif m:
                    traspaso = float(parse_usd(m.group(1)) or 0)
            expected_deuda = float(saldo) + float(abono) + float(compras_c) + float(traspaso)
            delta = expected_deuda - float(deuda)
            # A card can bill interest and fees (section 3) on top of the purchases.
            cargos = float(parsed.get("parsed_cargos_abonos") or 0)
            ok = _same_coin(expected_deuda, deuda, currency) or _same_coin(expected_deuda + cargos, deuda, currency)
            checks.append(
                ReconcileCheck(
                    code="balance_identity",
                    ok=ok,
                    expected=float(deuda),
                    actual=expected_deuda,
                    delta=delta,
                    detail="saldo+abono+compras+traspaso vs deuda_total",
                )
            )
            if not ok:
                issue_codes.append("balance_identity")

    if national and monto_pdf is not None and float(monto_pdf) > 0 and not ocr_flat:
        if bci:
            # BCI: parsed operaciones + section 3 = Monto Total Facturado.
            expected_billed = float(parsed.get("parsed_operaciones") or 0) + float(
                parsed.get("parsed_cargos_abonos") or 0
            )
            detail = "operaciones+cargos vs Monto Total Facturado"
            ok_billed = _same_coin(expected_billed, monto_pdf, currency)
        else:
            # Santander: one of the bank's identities, built from the parsed lines, equals it.
            expected_billed = _clp_billed_from_parsed_and_pdf(parsed, pdf_totals)
            detail = "operaciones+cargos(+saldo_anterior | +payments | +previous period) vs Monto Total Facturado"
            ok_billed = _same_coin(expected_billed, monto_pdf, currency)
        checks.append(
            ReconcileCheck(
                code="monto_facturado",
                ok=ok_billed,
                expected=float(monto_pdf),
                actual=expected_billed,
                delta=expected_billed - float(monto_pdf),
                detail=detail,
            )
        )
        if not ok_billed:
            issue_codes.append("monto_facturado")

    if international and monto_pdf is not None and float(monto_pdf) > 0:
        # The import's international monto: the period's compras (the parsed operaciones when none is
        # printed), with or without the prior balance and its payment, a traspaso and section 3.
        saldo_m = float(pdf_totals.get("pdf_saldo_anterior") or 0)
        abono_m = float(pdf_totals.get("pdf_abono") or 0)
        compras_pdf_m = pdf_totals.get("pdf_compras_cargos")
        compras_m = float(compras_pdf_m) if compras_pdf_m is not None else float(parsed.get("parsed_operaciones") or 0)
        traspaso_m = float(parsed.get("parsed_traspaso_nacional") or 0)
        cargos_m = float(parsed.get("parsed_cargos_abonos") or 0)
        candidates = [
            compras_m,
            compras_m + saldo_m + abono_m,
            compras_m + traspaso_m,
            compras_m + saldo_m + abono_m + traspaso_m,
            compras_m + cargos_m,
            compras_m + cargos_m + saldo_m + abono_m,
        ]
        best = min(candidates, key=lambda c: abs(c - float(monto_pdf)))
        ok_m = any(_same_coin(c, monto_pdf, currency) for c in candidates)
        checks.append(
            ReconcileCheck(
                code="monto_facturado",
                ok=ok_m,
                expected=float(monto_pdf),
                actual=best,
                delta=best - float(monto_pdf),
                detail="compras, or compras+saldo+abono, vs monto facturado",
            )
        )
        if not ok_m:
            issue_codes.append("monto_facturado")

    if not checks and international:
        # A printed debt of zero that the opening balance plus the lines reach (the import's
        # `zero_debt_lines`): anything else stays unverified, never withheld.
        deuda_zero = pdf_totals.get("pdf_deuda_total")
        opening = pdf_totals.get("pdf_saldo_anterior")
        if deuda_zero is not None and opening is not None and _minor(deuda_zero, currency) == 0 and _minor(opening, currency) != 0:
            closing = _minor(opening, currency) + chain_lines_minor(active_rows, currency, parse_clp, parse_usd)
            if closing == 0:
                checks.append(ReconcileCheck(code="zero_debt_lines", ok=True, expected=0.0, actual=0.0, delta=0.0))

    if not checks:
        # Nothing printed to hold the lines to (the import's `no_header_totals`: imported and
        # listed unverified); a statement with no rows and no printed total is an empty one.
        return ReconcileResult(
            source_pdf=source_pdf,
            currency=currency,
            ok=True,
            skip_reason="no_header_totals" if active_rows else "zero_rows",
            parsed_sums=parsed,
            pdf_totals=pdf_totals,
            row_count=len(active_rows),
        )
    ok = all(c.ok for c in checks)

    return ReconcileResult(
        source_pdf=source_pdf,
        currency=currency,
        ok=ok,
        checks=checks,
        parsed_sums=parsed,
        pdf_totals=pdf_totals,
        row_count=len(active_rows),
        issue_codes=issue_codes,
    )


def withhold_statements(
    rows: List[Dict[str, Any]], manifest_entries: List[Dict[str, Any]], withheld: "set[str]"
) -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]]]:
    """The corpus run without the statements that do not reconcile: their rows leave the parsed
    CSV (the import never sees them, so their rows on file stay as they are) and their cache
    entries the parse manifest (`accept:cc-parses` never accepts them). An entry names its
    statement under `statement`."""
    if not withheld:
        return rows, manifest_entries
    return (
        [r for r in rows if str(r.get("source_pdf") or "") not in withheld],
        [e for e in manifest_entries if e.get("statement") not in withheld],
    )


def reconcile_statement_or_withhold(
    source_pdf: str,
    meta: Dict[str, Any],
    rows: List[Dict[str, Any]],
    full: str,
    parse_clp: Callable[[str], Optional[int]],
    parse_usd: Callable[[str], Optional[float]],
    *,
    issuer: str,
    layout_text: str = "",
    parser: str = "",
) -> ReconcileResult:
    """`reconcile_statement` for one statement of a corpus run: a reconcile that raises on it (a row
    with no parser layout, an amount it cannot read) withholds that statement, the error as its
    problem, instead of ending the run for every other statement."""
    try:
        return reconcile_statement(
            source_pdf, meta, rows, full, parse_clp, parse_usd,
            issuer=issuer, layout_text=layout_text, parser=parser,
        )
    except Exception as e:  # noqa: BLE001 — the statement is withheld and the error reported, never swallowed
        return ReconcileResult(
            source_pdf=source_pdf,
            currency=str(meta.get("currency") or "clp").lower(),
            ok=False,
            skip_reason="reconcile_error",
            row_count=len(rows),
            issue_codes=["reconcile_error"],
            withheld=True,
            error=f"{type(e).__name__}: {e}",
        )


def reconcile_result_to_json(obj: ReconcileResult) -> Dict[str, Any]:
    return {
        "source_pdf": obj.source_pdf,
        "currency": obj.currency,
        "ok": obj.ok,
        "skip_reason": obj.skip_reason,
        "row_count": obj.row_count,
        "issue_codes": obj.issue_codes,
        "parsed_sums": obj.parsed_sums,
        "pdf_totals": {k: v for k, v in obj.pdf_totals.items()},
        "checks": [asdict(c) for c in obj.checks],
        "mismatch_summary": obj.mismatch_summary(),
        "withheld": obj.withheld,
        **({"error": obj.error} if obj.error else {}),
    }


def write_reconciliation_jsonl(path: Any, results: List[ReconcileResult]) -> None:
    with open(path, "w", encoding="utf-8") as f:
        for r in results:
            f.write(json.dumps(reconcile_result_to_json(r), ensure_ascii=False) + "\n")
