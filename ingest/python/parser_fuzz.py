#!/usr/bin/env python3
"""Mutation fuzzer for the statement text parsers — on demand, not part of the gate.

Each case builds a small SYNTHETIC statement text, applies 1-3 random line mutations and runs the
parser the way the pipeline does. The outcome must be one of:

  named       the parser raised its own error (a `raise` in ingest/python) or returned a
              `parse_status` of error / unreadable
  rejected    (credit cards) the parse returned rows but the reconcile (`reconcile_statement`,
              which `main()` of the card parser runs AFTERWARDS, not the parser itself) fails
  reconciles  accepted and every check the statement's own printed totals allow passed
  empty_ok    nothing left to read (no data line survived the mutation) and nothing returned
  no_total    (credit cards) the text prints no total the import's gate holds lines to (its
              `no_header_totals`: imported and listed unverified), by this file's own reading of
              the mutated text; a short reading of such a text cannot be told and is counted here

Anything else is WRONG: an unrelated exception (IndexError, int('') …), a hang, a statement accepted
with fewer rows than the text has data lines (`short`), or one accepted with no check that compared
a printed total (`unverified`).

  ingest/python/.venv/bin/python ingest/python/parser_fuzz.py [--seed N] [--iterations N]
                                                              [--parser NAME] [--timeout SECONDS]

Parsers: cc_santander_national, cc_santander_international, cc_bci, checking_cartola,
cuenta_vista_cartola, payroll_buk, grocery_receipt. Standard library only; nothing touches disk.
Exit status 1 when any case is WRONG.
"""
from __future__ import annotations

import argparse
import collections
import contextlib
import importlib.util
import io
import linecache
import os
import random
import re
import signal
import sys
import time
import traceback
import types
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
# Synthetic card registry — never the personal cfraser/cc-cards.json.
os.environ["NW_TRACKER_CC_CARDS"] = str(HERE.parents[1] / "server" / "src" / "test" / "ccCardsFixture.json")


def load_script(module_name: str, file_name: str):
    spec = importlib.util.spec_from_file_location(module_name, HERE / file_name)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    sys.modules[module_name] = mod
    spec.loader.exec_module(mod)
    return mod


# ---------------------------------------------------------------------------------------------
# Running a case: timeout, classification of an exception
# ---------------------------------------------------------------------------------------------


class Hang(BaseException):
    """BaseException so the parsers' `except Exception` blocks cannot swallow the timeout."""


def _on_alarm(_signum, _frame) -> None:
    raise Hang()


@dataclass
class Outcome:
    status: str  # named | rejected | reconciles | empty_ok | no_total | WRONG
    kind: str = ""  # WRONG: unrelated:<Exc> | hang | short:<status> | unverified:<reason>
    key: Tuple[str, ...] = ()
    where: str = ""  # innermost ingest/python frame: file:line
    detail: str = ""  # one-line message for the report
    rows: int = 0
    expected: int = 0


def innermost_ingest_frame(tb: types.TracebackType) -> Tuple[str, int, str]:
    """(file name, line, source line) of the innermost frame in ingest/python (this file excluded)."""
    found = ("?", 0, "")
    for frame, lineno in traceback.walk_tb(tb):
        path = Path(frame.f_code.co_filename)
        if path.parent == HERE and path.name != Path(__file__).name:
            found = (path.name, lineno, linecache.getline(str(path), lineno).strip())
    return found


def classify_exception(exc: BaseException) -> Outcome:
    if isinstance(exc, SystemExit):
        return Outcome("named", detail=f"SystemExit: {exc}")
    name, lineno, source = innermost_ingest_frame(exc.__traceback__) if exc.__traceback__ else ("?", 0, "")
    where = f"{name}:{lineno}"
    msg = f"{type(exc).__name__}: {str(exc)[:160]}"
    if isinstance(exc, Hang):
        return Outcome("WRONG", kind="hang", key=("hang", where), where=where, detail=f"timeout in `{source}`")
    # Named = the innermost parser frame is itself a `raise` (or `assert`): the parser chose to stop.
    if source.startswith(("raise ", "raise(", "assert ")):
        return Outcome("named", where=where, detail=msg)
    return Outcome(
        "WRONG",
        kind=f"unrelated:{type(exc).__name__}",
        key=("unrelated", type(exc).__name__, where),
        where=where,
        detail=f"{msg}   at {where}: `{source}`",
    )


# ---------------------------------------------------------------------------------------------
# Mutations (each on a list of lines; deterministic given its seed)
# ---------------------------------------------------------------------------------------------

JUNK = ["", "$", "###", "ÑÑÑ ñandú", "12.34.56", "99999999999999999999", "-", "0", "$ -", "1,5,5", "\t\t", "N° 12345678901234567890"]
BAD_DATES = ["31/02/2036", "00/00/0000", "99/99/9999", "32/13/2036", "1/1/1", "00/12/2036", "31/04"]


def _digit_positions(line: str) -> List[int]:
    return [i for i, c in enumerate(line) if c.isdigit()]


def mut_delete(rng, lines, ctx):
    i = rng.randrange(len(lines))
    return lines[:i] + lines[i + 1 :], f"delete line {i}: {lines[i].strip()[:60]!r}"


def mut_duplicate(rng, lines, ctx):
    i = rng.randrange(len(lines))
    return lines[: i + 1] + [lines[i]] + lines[i + 1 :], f"duplicate line {i}: {lines[i].strip()[:60]!r}"


def mut_swap(rng, lines, ctx):
    i = rng.randrange(len(lines))
    j = min(len(lines) - 1, i + rng.choice([1, 1, 2, 5])) if rng.random() < 0.7 else rng.randrange(len(lines))
    out = list(lines)
    out[i], out[j] = out[j], out[i]
    return out, f"swap lines {i} and {j}"


def mut_truncate(rng, lines, ctx):
    i = rng.randrange(len(lines))
    line = lines[i]
    cut = rng.randrange(0, max(1, len(line)))
    out = list(lines)
    out[i] = line[:cut]
    return out, f"truncate line {i} at {cut}: {line[:cut][-40:]!r}"


def mut_digit(rng, lines, ctx):
    cands = [i for i, l in enumerate(lines) if _digit_positions(l)]
    if not cands:
        return mut_delete(rng, lines, ctx)
    i = rng.choice(cands)
    pos = rng.choice(_digit_positions(lines[i]))
    new = rng.choice([d for d in "0123456789" if d != lines[i][pos]])
    out = list(lines)
    out[i] = lines[i][:pos] + new + lines[i][pos + 1 :]
    return out, f"line {i}: digit {lines[i][pos]}->{new} at {pos}: {out[i].strip()[:70]!r}"


def mut_marks(rng, lines, ctx):
    cands = [i for i, l in enumerate(lines) if re.search(r"\d[.,]\d", l)]
    if not cands:
        return mut_delete(rng, lines, ctx)
    i = rng.choice(cands)
    marks = [m.start() for m in re.finditer(r"(?<=\d)[.,](?=\d)", lines[i])]
    pos = rng.choice(marks)
    out = list(lines)
    how = rng.choice(["remove", "swap"])
    other = "," if lines[i][pos] == "." else "."
    out[i] = lines[i][:pos] + ("" if how == "remove" else other) + lines[i][pos + 1 :]
    return out, f"line {i}: {how} mark at {pos}: {out[i].strip()[:70]!r}"


def mut_date(rng, lines, ctx):
    cands = [i for i, l in enumerate(lines) if re.search(r"\d{1,2}/\d{1,2}(/\d{2,4})?", l)]
    if not cands:
        return mut_delete(rng, lines, ctx)
    i = rng.choice(cands)
    bad = rng.choice(BAD_DATES)
    out = list(lines)
    out[i] = re.sub(r"\d{1,2}/\d{1,2}(/\d{2,4})?", bad, lines[i], count=1)
    return out, f"line {i}: date -> {bad}: {out[i].strip()[:70]!r}"


def mut_junk(rng, lines, ctx):
    i = rng.randrange(len(lines) + 1)
    junk = rng.choice(JUNK)
    return lines[:i] + [junk] + lines[i:], f"insert junk {junk!r} at {i}"


def mut_sign(rng, lines, ctx):
    cands = [i for i, l in enumerate(lines) if _digit_positions(l)]
    if not cands:
        return mut_delete(rng, lines, ctx)
    i = rng.choice(cands)
    line = lines[i]
    out = list(lines)
    if re.search(r"-\s*\d", line):
        out[i] = re.sub(r"-(\s*)(\d)", r"\1\2", line, count=1)
    else:
        m = list(re.finditer(r"(?<![\d/])\d[\d.,]*\d|\d", line))[-1]
        out[i] = line[: m.start()] + "-" + line[m.start() :]
    return out, f"line {i}: flip sign: {out[i].strip()[:70]!r}"


def mut_drop_header(rng, lines, ctx):
    cands = [i for i, l in enumerate(lines) if ctx.header_re.search(l)]
    if not cands:
        return mut_delete(rng, lines, ctx)
    i = rng.choice(cands)
    return lines[:i] + lines[i + 1 :], f"drop header line {i}: {lines[i].strip()[:60]!r}"


def mut_drop_totals(rng, lines, ctx):
    cands = [i for i, l in enumerate(lines) if ctx.totals_re.search(l)]
    if not cands:
        return mut_delete(rng, lines, ctx)
    i = rng.choice(cands)
    return lines[:i] + lines[i + 1 :], f"drop totals line {i}: {lines[i].strip()[:60]!r}"


GARBAGE_AMOUNTS = ["$ ,", "$ .", "$ 1.2.3", "$ 0", "$ -0", "$ 99.999.999.999.999.999", "$ 1,2,3", "$", "$ --5", "$ 1e5", "$ ０１２", "US$ 0,00", "0,0,0"]


def mut_garbage_amount(rng, lines, ctx):
    cands = [i for i, l in enumerate(lines) if re.search(r"-?[\d.]*\d[\d.,]*\s*$", l)]
    if not cands:
        return mut_delete(rng, lines, ctx)
    i = rng.choice(cands)
    g = rng.choice(GARBAGE_AMOUNTS)
    out = list(lines)
    out[i] = re.sub(r"(\$\s*)?-?[\d.]*\d[\d.,]*\s*$", g, lines[i], count=1)
    return out, f"line {i}: last amount -> {g!r}: {out[i].strip()[:70]!r}"


def mut_whitespace(rng, lines, ctx):
    i = rng.randrange(len(lines))
    out = list(lines)
    how = rng.choice(["nbsp", "tab", "collapse", "lead"])
    if how == "nbsp":
        out[i] = lines[i].replace(" ", "\u00a0", 1)
    elif how == "tab":
        out[i] = lines[i].replace("  ", "\t", 1)
    elif how == "collapse":
        out[i] = re.sub(r" {2,}", " ", lines[i])
    else:
        out[i] = "      " + lines[i].lstrip()
    return out, f"line {i}: whitespace {how}: {out[i].strip()[:70]!r}"


def mut_cut_tail(rng, lines, ctx):
    k = rng.randrange(0, len(lines))
    return lines[:k], f"cut the text after line {k}"


MUTATIONS: Dict[str, Callable] = {
    "garbage_amount": mut_garbage_amount,
    "whitespace": mut_whitespace,
    "cut_tail": mut_cut_tail,
    "delete": mut_delete,
    "duplicate": mut_duplicate,
    "swap": mut_swap,
    "truncate": mut_truncate,
    "digit": mut_digit,
    "marks": mut_marks,
    "date": mut_date,
    "junk": mut_junk,
    "sign": mut_sign,
    "drop_header": mut_drop_header,
    "drop_totals": mut_drop_totals,
}
# Weighted: the structural drops are what the reconcile exists for.
MUTATION_WEIGHTS = [
    "delete", "delete", "duplicate", "swap", "truncate", "digit", "digit", "marks", "date", "junk",
    "sign", "drop_header", "drop_totals", "drop_totals", "garbage_amount", "garbage_amount", "whitespace", "cut_tail",
]


@dataclass
class Mutation:
    op: str
    component: str
    seed: int


def apply_mutations(texts: Dict[str, List[str]], muts: List[Mutation], spec: "Spec") -> Tuple[Dict[str, List[str]], List[str]]:
    out = {k: list(v) for k, v in texts.items()}
    notes: List[str] = []
    for m in muts:
        lines = out[m.component]
        if not lines:
            continue
        new, note = MUTATIONS[m.op](random.Random(m.seed), lines, spec)
        out[m.component] = new
        notes.append(f"[{m.component}] {note}")
    return out, notes


# ---------------------------------------------------------------------------------------------
# Spec: one fuzzed parser
# ---------------------------------------------------------------------------------------------


@dataclass
class Result:
    status: str  # named | rejected | reconciles | unverified:<reason>
    rows: int = 0
    detail: str = ""


@dataclass
class Spec:
    name: str
    entry: str  # the parser entry point(s) the case drives, for the report
    reconcile: str  # which function holds the reconcile, and who runs it
    gen: Callable[[random.Random], Dict[str, List[str]]]
    run: Callable[[Dict[str, str]], Result]
    expected_rows: Callable[[Dict[str, List[str]]], int]
    header_re: "re.Pattern[str]"
    totals_re: "re.Pattern[str]"
    # Card statements: True when the mutated text prints no total the gate holds the lines to.
    prints_no_total: Optional[Callable[[Dict[str, List[str]]], bool]] = None


def execute(spec: Spec, texts: Dict[str, List[str]], timeout: float) -> Outcome:
    joined = {k: "\n".join(v) for k, v in texts.items()}
    expected = spec.expected_rows(texts)
    sink = io.StringIO()
    old = signal.signal(signal.SIGALRM, _on_alarm)
    signal.setitimer(signal.ITIMER_REAL, timeout)
    try:
        with contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
            result = spec.run(joined)
    except BaseException as exc:  # noqa: BLE001 — classified below, never swallowed
        signal.setitimer(signal.ITIMER_REAL, 0)
        out = classify_exception(exc)
        out.expected = expected
        return out
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)
        signal.signal(signal.SIGALRM, old)
    out = Outcome(result.status if not result.status.startswith("unverified") else "WRONG", detail=result.detail, rows=result.rows, expected=expected)
    if result.status in ("named", "rejected"):
        return out
    if result.status in ("unverified:no_header_totals", "unverified:zero_rows") and not (
        result.status == "unverified:zero_rows" and expected == 0
    ):
        if spec.prints_no_total is not None and spec.prints_no_total(texts):
            out.status = "no_total"
            return out
    if result.status == "reconciles" and result.rows >= expected:
        return out
    if result.status.startswith(("reconciles", "unverified")) and result.rows < expected:
        # A reading of fewer lines than the text has data lines, accepted.
        out.status, out.kind = "WRONG", f"short:{result.status}"
        out.key = ("short", result.status)
        return out
    if result.status.startswith("unverified"):
        if expected == 0 and result.rows == 0:
            out.status = "empty_ok"
            return out
        out.kind = result.status
        out.key = ("unverified", result.status)
        return out
    out.status = "reconciles"
    return out


# ---------------------------------------------------------------------------------------------
# Credit-card statements: the corpus run's text stage, IO seams stubbed
# ---------------------------------------------------------------------------------------------

_cc = None
_rec = None
LAYOUTS: "collections.Counter[str]" = collections.Counter()  # parser_layout of every row a card case produced


def cc_modules():
    global _cc, _rec
    if _cc is None:
        _cc = load_script("parser_fuzz_cc", "parse-cc-statement-pdfs.py")
        import cc_statement_reconcile as rec  # noqa: E402  (on sys.path once the parser module loaded)

        _rec = rec
    return _cc, _rec


def run_cc(card_group: str, source_pdf: str, full: str, layout: str) -> Result:
    """`parse_one_pdf` on stubbed text, then the reconcile as `main()` runs it (rows keyed like
    `_corpus_rows` in parse_cc_statement_intl_test). The reconcile is `reconcile_statement` itself,
    not `reconcile_statement_or_withhold` (which would swallow its exceptions)."""
    cc, rec = cc_modules()

    def fake_run(argv, **_kw):
        return types.SimpleNamespace(returncode=0, stdout=layout, stderr="")

    saved = {n: getattr(cc, n) for n in (
        "load_repo_dotenv", "qpdf_available", "is_readable_cc_statement_text", "peek_pdf_text",
        "extract_pdf_text", "pdftotext_layout_full", "maybe_rename_parsed_cc_pdf", "subprocess")}
    cc.load_repo_dotenv = lambda *a, **k: None
    cc.qpdf_available = lambda: False
    cc.is_readable_cc_statement_text = lambda _t: True
    cc.peek_pdf_text = lambda _p: full
    cc.extract_pdf_text = lambda _p, _parser: ([], full)
    cc.pdftotext_layout_full = lambda _p: layout
    cc.maybe_rename_parsed_cc_pdf = lambda path, *a, **k: path
    cc.subprocess = types.SimpleNamespace(run=fake_run)
    try:
        rows, ctx = cc.parse_one_pdf(card_group, Path(source_pdf))
    except BaseException as exc:  # noqa: BLE001
        if classify_exception(exc).status == "named":
            return Result("named", detail=f"{type(exc).__name__}: {str(exc)[:120]}")
        raise
    finally:
        for n, v in saved.items():
            setattr(cc, n, v)
    seen: Dict[str, int] = {}
    LAYOUTS.update(str(r.get("parser_layout") or "") for r in rows)
    for r in rows:
        dk = cc.row_dedupe_key(ctx["parser"] == "international_usd" and "INTL" or card_group, cc._row_to_pr(r))
        n = seen.get(dk, 0)
        seen[dk] = n + 1
        r["dedupe_key"] = f"{dk}#dup{n}" if n else dk
        r["is_duplicate_across_statements"] = "false"
    res = rec.reconcile_statement(
        ctx["source_pdf"], ctx["meta"], rows, ctx["full"], cc.parse_clp_amount, cc.parse_usd_amount,
        issuer=ctx["issuer"], layout_text=ctx["layout"], parser=ctx["parser"],
    )
    if res.skip_reason:
        return Result(f"unverified:{res.skip_reason}", len(rows), res.mismatch_summary())
    if not res.checks:
        return Result("unverified:no_check_ran", len(rows))
    if not res.ok:
        return Result("rejected", len(rows), res.mismatch_summary())
    return Result("reconciles", len(rows), ",".join(c.code for c in res.checks))


def clp(n: int) -> str:
    return f"{n:,}".replace(",", ".")


# --- Santander national (wide / compact text), one rendering used as both extractions ---------

MERCHANTS = ["TIENDA DEMO", "KIOSCO EJEMPLO", "FARMACIA PRUEBA", "CAFE SINTETICO", "SERVICIO UNO", "LIBRERIA DOS"]
SN_SOURCE = "2036-12-22 estado de cuenta tarjeta 4141.pdf"


def gen_santander_national(rng: random.Random) -> Dict[str, List[str]]:
    n = rng.randint(21, 26)
    amounts = [rng.randrange(1000, 90000, 10) for _ in range(n)]
    extra = [rng.randrange(1000, 20000, 10) for _ in range(3)]
    lines = [
        "ESTADO DE CUENTA NACIONAL DE TARJETA DE CREDITO",
        "N° DE TARJETA XXXX XXXX XXXX 4141",
        "FECHA ESTADO DE CUENTA 22/12/2036",
        "PERIODO FACTURADO DESDE 21/11/2036",
        "PERIODO FACTURADO HASTA 22/12/2036",
        "PAGAR HASTA 10/01/2037",
        "MONTO FACTURADO A PAGAR (PERIODO ANTERIOR)                 $ 30.000",
        "MONTO PAGADO PERIODO ANTERIOR                              $ -30.000",
        "2. PERIODO ACTUAL",
        f"1. TOTAL OPERACIONES                                       $ {clp(sum(amounts) + sum(extra))}",
        "LUGAR DE OPERACION  FECHA  DESCRIPCION   MONTO",
    ]
    for i, a in enumerate(amounts):
        day = 2 + (i % 26)
        month = 11 if day > 21 else 12
        name = f"{MERCHANTS[i % len(MERCHANTS)]} {i:02d}"
        if i % 3 == 2:  # the date-first shape pypdf prints (the compact reader's)
            lines.append(f"{day:02d}/{month:02d}/2036 SANTIAGO {name} $ {clp(a)}")
        else:
            lines.append(f"SANTIAGO        {day:02d}/{month:02d}/2036 {name}      $ {clp(a)}")
    lines.append("01/12/2036 MONTO CANCELADO $ -40.000")  # a mid-period payment (the compact reader's payment row)
    lines.append(f"MOVIMIENTOS TARJETA XXXX-2222                              $ {clp(sum(extra))}")
    for i, a in enumerate(extra):
        lines.append(f"SANTIAGO        {5 + i:02d}/12/2036 ADICIONAL {i:02d}      $ {clp(a)}")
    fee = rng.randrange(1000, 5000, 10)
    lines += [
        f"3. CARGOS, COMISIONES, IMPUESTOS Y ABONOS                  $ {clp(fee)}",
        f"SANTIAGO        20/12/2036 COMISION MANTENCION            $ {clp(fee)}",
        "4. INFORMACION COMPRAS EN CUOTAS EN EL PERIODO                     $ 100.000",
        "12/12/2036 TIENDA DEMO CUOTAS        03 CUOTAS COMERC        0,00 %      $ 300.000       $ 300.000                       $ 100.000",
        f"MONTO TOTAL FACTURADO A PAGAR                              $ {clp(sum(amounts) + sum(extra) + fee)}",
    ]
    return {"text": lines}


def run_santander_national(t: Dict[str, str]) -> Result:
    return run_cc("B", SN_SOURCE, t["text"], t["text"])


RE_SN_DATA = re.compile(r"^\s*(?:[A-Z]+\s+\d{2}/\d{2}/\d{4}|\d{2}/\d{2}/\d{4}\s+[A-Z]+)\s+\S.*\$\s*-?[\d.]+\s*$")


RE_SN_CUOTA = re.compile(r"^\s*\d{2}/\d{2}/\d{4}\s+\S.*\d+ CUOTAS .*\$\s*[\d.]+\s*$")


def expected_santander_national(t: Dict[str, List[str]]) -> int:
    # Purchase and section-3 lines the text still prints.
    return sum(1 for l in t["text"] if RE_SN_DATA.match(l) or RE_SN_CUOTA.match(l)) - sum(1 for l in t["text"] if "MONTO CANCELADO" in l)


RE_SN_PRINTED_TOTAL = re.compile(
    r"TOTAL OPERACIONES.*\$\s*-?\d|MONTO TOTAL FACTURADO.*\$\s*[1-9]|COMPRAS EN CUOTAS EN EL PERIODO.*\$\s*-?\d"
)


def santander_national_prints_no_total(t: Dict[str, List[str]]) -> bool:
    """No TOTAL OPERACIONES (any sign), positive MONTO TOTAL FACTURADO or section-4 total."""
    return not any(RE_SN_PRINTED_TOTAL.search(l) for l in t["text"])


# --- BCI / Lider (one pdftotext rendering) -----------------------------------------------------

BCI_SOURCE = "2036-12-22 estado de cuenta tarjeta 4343.pdf"


def gen_bci(rng: random.Random) -> Dict[str, List[str]]:
    groups = []
    for g in ("LIDER", "OTROS COMERCIOS"):
        rows = []
        for i in range(rng.randint(4, 8)):
            day = rng.randint(1, 28)
            rows.append((day, f"{MERCHANTS[(i + len(g)) % len(MERCHANTS)]} {i:02d} (T)", rng.randrange(1000, 90000, 10)))
        groups.append((g, rows))
    lines = [
        "BANCO DE CREDITO E INVERSIONES",
        "Numero tarjeta XXXXXXXXXXXX4343",
        "FECHA ESTADO DE CUENTA 22/12/2036",
        "PERIODO FACTURADO DESDE 21/11/2036",
        "PERIODO FACTURADO HASTA 22/12/2036",
        "PAGAR HASTA 10/01/2037",
    ]
    total = sum(a for _g, rows in groups for _d, _m, a in rows)
    lines += ["2. PERIODO ACTUAL", f"1. Total Operaciones  $ {clp(total)}"]
    for g, rows in groups:
        lines.append(g)
        for d, m, a in rows:
            lines.append(f"SANTIAGO CL {d:02d}/12/2036 {m} $ {clp(a)}")
        lines.append(f"$ {clp(sum(a for _d, _m, a in rows))}")
    lines += [
        "2. Productos o Servicios Voluntariamente Contratados",
        "3. Cargos / Comisiones, Impuestos / Abonos",
        "30/11/2036 PAGO $ -95.000",
        "$ -95.000",
        f"Monto Total Facturado  $ {clp(total)}",
    ]
    return {"text": lines}


def run_bci(t: Dict[str, str]) -> Result:
    return run_cc("BCI", BCI_SOURCE, t["text"], t["text"])


RE_BCI_DATA = re.compile(r"^\s*[A-Z]+ CL \d{2}/\d{2}/\d{4} \S.*\$\s*-?[\d.]+\s*$|^\s*\d{2}/\d{2}/\d{4} PAGO\s.*\$\s*-[\d.]+\s*$")


RE_BCI_PRINTED_TOTAL = re.compile(r"Total Operaciones.*\$\s*-?\d|Monto Total Facturado.*\$\s*[1-9]", re.I)


def bci_prints_no_total(t: Dict[str, List[str]]) -> bool:
    """No operaciones header with an amount and no positive Monto Total Facturado."""
    return not any(RE_BCI_PRINTED_TOTAL.search(l) for l in t["text"])


def expected_bci(t: Dict[str, List[str]]) -> int:
    return sum(1 for l in t["text"] if RE_BCI_DATA.match(l))


# --- Santander international (USD): the vertical and the -layout renderings --------------------

INTL_SOURCE = "2036-06-23 estado de cuenta tarjeta usd 4141.pdf"


def gen_santander_international(rng: random.Random) -> Dict[str, List[str]]:
    n = rng.randint(4, 9)
    lines = []
    for i in range(n):
        usd = rng.randrange(100, 20000)
        orig = rng.choice([usd, usd + rng.randrange(1, 500)])
        lines.append((f"{rng.randint(1, 28):02d}/06/36", f"TIENDA DEMO {i:02d}", "CIUDAD DEMO", rng.choice(["US", "FR", "GB"]),
                      f"{orig // 100},{orig % 100:02d}", f"{usd // 100},{usd % 100:02d}", usd))
    total = sum(l[6] for l in lines)
    total_s = f"{total // 100},{total % 100:02d}"
    head = ["ESTADO DE CUENTA INTERNACIONAL", "TARJETA DE CREDITO XXXX XXXX XXXX 4141", "FECHA ESTADO DE CUENTA 23/06/2036",
            "PERIODO FACTURADO DESDE 24/05/2036", "PERIODO FACTURADO HASTA 23/06/2036", "PAGAR HASTA 10/07/2036", "MONTO US$ " + total_s]
    vertical = head + ["1. TOTAL OPERACIONES", total_s]
    layout = head + [f"                    1. TOTAL OPERACIONES                                {total_s}"]
    for day, merchant, place, country, orig, usd, _c in lines:
        vertical += [day, merchant, place, country, orig, usd]
        layout.append(f"     {day}   {merchant:<30}  {place:<16}  {country}        {orig:>6}      {usd:>6}")
    tail = f"TOTAL DE COMPRAS Y CARGOS US$ {total_s}"
    vertical.append(tail)
    return {"vertical": vertical, "layout": layout}


def run_santander_international(t: Dict[str, str]) -> Result:
    return run_cc("INTL", INTL_SOURCE, t["vertical"], t["layout"])


RE_INTL_LAYOUT_DATA = re.compile(r"^\s+\d{2}/\d{2}/\d{2}\s+\S.*\s\d+,\d{2}\s+\d+,\d{2}\s*$")
RE_INTL_VERTICAL_DATE = re.compile(r"^\d{2}/\d{2}/\d{2}$")


def _intl_total_operaciones(lines: List[str]) -> Optional[str]:
    """The rendering's last «1. TOTAL OPERACIONES» figure, inline or on the next line."""
    found = None
    for i, l in enumerate(lines):
        if "TOTAL OPERACIONES" not in l:
            continue
        m = re.search(r"TOTAL OPERACIONES\s+(-?\d+,\d{2})\s*$", l)
        if m:
            found = m.group(1)
        elif i + 1 < len(lines) and re.match(r"^\s*-?\d+,\d{2}\s*$", lines[i + 1]):
            found = lines[i + 1].strip()
    return found


def santander_international_prints_no_total(t: Dict[str, List[str]]) -> bool:
    """Compras printed below zero (the import's compras check needs compras > 0), or no compras in
    either rendering and the TOTAL OPERACIONES read (the layout rendering's, which follows the
    vertical one in the text the totals are read from) absent or below zero: the import's checks
    hold the lines to neither."""
    for lines in t.values():
        if any(re.search(r"TOTAL DE COMPRAS Y CARGOS US\$\s*\d", l) for l in lines):
            return False
    for lines in t.values():
        if any(re.search(r"TOTAL DE COMPRAS Y CARGOS US\$\s*-\s*\d", l) for l in lines):
            return True
    op = _intl_total_operaciones(t["layout"]) or _intl_total_operaciones(t["vertical"])
    return op is None or op.startswith("-")


def expected_santander_international(t: Dict[str, List[str]]) -> int:
    # Each rendering reads every line on its own and the merge keeps the union.
    v = t["vertical"]
    chunks = sum(
        1
        for i, l in enumerate(v)
        if RE_INTL_VERTICAL_DATE.match(l)
        and i + 6 <= len(v)
        and not any(RE_INTL_VERTICAL_DATE.match(x) for x in v[i + 1 : i + 6])
    )
    return max(sum(1 for l in t["layout"] if RE_INTL_LAYOUT_DATA.match(l)), chunks)


# ---------------------------------------------------------------------------------------------
# Cuenta corriente cartola: the layout text plus the PDF's word grid (cartola_pdf_fixture.py)
# ---------------------------------------------------------------------------------------------

_fixture = None
_checking = None


def checking_modules():
    global _fixture, _checking
    if _fixture is None:
        import cartola_pdf_fixture as fx

        _fixture, _checking = fx, fx.load_parser()
    return _fixture, _checking


def gen_checking_cartola(rng: random.Random) -> Dict[str, List[str]]:
    fx, _mod = checking_modules()
    n = rng.randint(6, 14)
    rows, day = [], 1
    for i in range(n):
        day = min(28, day + rng.randint(0, 2))
        r = {"date": f"{day:02d}/10", "branch": "Centro", "pdf": f"Transf. Demo {i:02d}"}
        r["abono" if rng.random() < 0.4 else "cargo"] = rng.randrange(1000, 90000, 10)
        if rng.random() < 0.5:
            r["doc"] = str(1000000 + rng.randrange(8999999))
        rows.append(r)
    # An overdrawn closing balance prints with a minus the summary reader refuses (a named error), so keep it positive.
    opening = rng.randrange(10_000, 100_000, 10) + sum(r.get("cargo", 0) for r in rows)
    layout, grid = fx.month_renderings({"rows": rows, "opening": opening, "desde": "30/09/2026", "hasta": "30/10/2026"})
    return {"layout": layout.split("\n"), "grid": grid}


def run_checking_cartola(t: Dict[str, str]) -> Result:
    fx, mod = checking_modules()
    parsed = fx.parse(t["layout"], t["grid"].split("\n"))
    return cartola_result(parsed, mod.parse_checking_summary_totals(re.sub(r"\s+", " ", t["layout"])) is not None)


def cartola_result(parsed, had_summary: bool) -> Result:
    n = len(parsed.movements) + len(getattr(parsed, "skipped", None) or [])  # vista: a skipped row is recorded, not lost
    if parsed.parse_status != "ok":
        return Result("named", n, f"{parsed.parse_status}: {str(parsed.parse_error)[:120]}")
    if not had_summary:
        return Result("unverified:no_summary_totals", n)
    return Result("reconciles", n)


RE_CART_ROW = re.compile(r"^\d{2}/\d{2}\s")


def expected_checking_cartola(t: Dict[str, List[str]]) -> int:
    # The table's rows only: «Resumen de Comisiones» repeats the first one below the table.
    n, in_table = 0, False
    for l in t["layout"]:
        if "Resumen de Comisiones" in l:
            break
        if "DETALLE DE MOVIMIENTOS" in l:
            in_table = True
        elif in_table and RE_CART_ROW.match(l.lstrip()):
            n += 1
    return n


# ---------------------------------------------------------------------------------------------
# Cuenta vista cartola (text only; the parser reconciles its totals itself)
# ---------------------------------------------------------------------------------------------

_vista = None


def vista_module():
    global _vista
    if _vista is None:
        _vista = load_script("parser_fuzz_vista", "parse-cuenta-vista-cartola-pdfs.py")
    return _vista


def _cells(*cells: tuple) -> str:
    line = ""
    for col, text in cells:
        line = line.ljust(col) + text
    return line


def gen_cuenta_vista(rng: random.Random) -> Dict[str, List[str]]:
    n = rng.randint(4, 10)
    opening = rng.randrange(600_000, 900_000, 10)  # above the 10 rows' cargos: never overdrawn, no zero row
    running, cargos, abonos = opening, 0, 0
    body, day = [], 1
    for i in range(n):
        day = min(28, day + rng.randint(1, 3))
        amount = rng.randrange(1000, 50000, 10)
        if rng.random() < 0.5:
            abonos += amount
            running += amount
            body.append(_cells((2, f"{day:02d}/10"), (17, str(1000000 + i)), (36, "401"), (46, f"Transf. de prueba {i:02d}"), (158, clp(amount))))
        else:
            cargos += amount
            running -= amount
            body.append(_cells((2, f"{day:02d}/10"), (17, str(1000000 + i)), (36, "401"), (46, f"Compra de prueba {i:02d}"), (121, clp(amount))))
        body.append(_cells((54, "--- Saldo Dia ---"), (205, clp(running))))
    lines = [
        _cells((3, "ESTADO CUENTAMATICA"), (100, "CARTOLA"), (117, "DESDE"), (133, "HASTA")),
        _cells((16, "0-000-00-00000-0"), (104, "1"), (114, "01/10/2026 31/10/2026"), (145, "1 DE 1")),
        "Saldo Inicial        Cheques o Cargos        Depósitos o Abonos        Saldo Final",
        f"{clp(opening)}               {clp(cargos)}                   {clp(abonos)}                     {clp(running)}",
        "MOVIMIENTO DE SU CUENTA",
        _cells((2, "FECHA"), (17, "NUMERO"), (36, "SUC"), (71, "DESCRIPCION"), (120, "CHEQUES Y"), (156, "DEPOSITOS Y"), (199, "SALDO")),
        _cells((121, "CARGOS"), (158, "ABONOS")),
        *body,
        "Resumen de Comisiones",
    ]
    return {"text": lines}


def run_cuenta_vista(t: Dict[str, str]) -> Result:
    mod = vista_module()
    parsed = mod.parse_cartola_text(t["text"], "sintetica.pdf")
    had = mod.parse_vista_summary_totals(t["text"]) is not None
    return cartola_result(parsed, had)


RE_VISTA_ROW = re.compile(r"^\s{0,4}\d{2}/\d{2}\s+\d+\s+\d+\s+\S.*\s[1-9][\d.]*\s*$")  # a row with a non-zero amount


def expected_cuenta_vista(t: Dict[str, List[str]]) -> int:
    return sum(1 for l in t["text"] if RE_VISTA_ROW.match(l))


# ---------------------------------------------------------------------------------------------
# Payroll: Buk liquidación text (parse_payroll_pdf with the text stage stubbed)
# ---------------------------------------------------------------------------------------------

_payroll = None


def payroll_module():
    global _payroll
    if _payroll is None:
        _payroll = load_script("parser_fuzz_payroll", "parse-payroll-liquidaciones.py")
    return _payroll


def gen_payroll(rng: random.Random) -> Dict[str, List[str]]:
    base = rng.randrange(800_000, 3_000_000, 1000)
    grat = rng.randrange(0, 200_000, 1000)
    colacion = rng.randrange(0, 100_000, 1000)
    movil = rng.randrange(0, 100_000, 1000)
    imponible = base + grat
    noimp = colacion + movil
    afp = imponible // 10
    salud = imponible * 7 // 100
    extra = rng.randrange(0, 20_000, 1000)
    tax = rng.randrange(0, 150_000, 1000)
    legales = afp + salud + extra + tax
    haberes = imponible + noimp
    liquido = haberes - legales
    uf = f"{rng.randrange(35000, 45000)},{rng.randrange(0, 99):02d}"
    lines = [
        "Liquidación de Sueldo",
        "Empleador: Ejemplo Software SpA (76.000.000-k)",
        "Mes: Septiembre 2030",
        "Sr(a): Persona, Ejemplo                Tipo Contrato: Indefinido          Previsión: Uno (10.46%)",
        f"RUT: 11.111.111-1                      Inicio Contrato: 01 enero 2030     UF: $ {uf}",
        f"Sueldo Base: $ {clp(base)}",
        f"               HABERES IMPONIBLES          $ {clp(imponible)}          DESCUENTOS LEGALES      $ {clp(legales)}",
        f"    Sueldo Base                            $ {clp(base)}    Cotiz. Previ. Obligatoria     $ {clp(afp)}",
        f"    Gratificación                            $ {clp(grat)}    Cotiz. Salud Obligatoria      $ {clp(salud)}",
        f"                                                          Adicional Salud                $ {clp(extra)}",
        f"               HABERES NO IMPONIBLES         $ {clp(noimp)}",
        f"                                                          Impuesto Único                 $ {clp(tax)}",
        f"    Colación                                  $ {clp(colacion)}",
        f"    Movilización                               $ {clp(movil)}           OTROS DESCUENTOS          $0",
        f"                      TOTAL HABERES $ {clp(haberes)}                     TOTAL DESCUENTOS $ {clp(legales)}",
        f"                                  LÍQUIDO A RECIBIR: $ {clp(liquido)}",
        "                                                  buk.cl",
    ]
    return {"text": lines}


def run_payroll(t: Dict[str, str]) -> Result:
    mod = payroll_module()
    saved = mod.extract_payroll_pdf_text
    mod.extract_payroll_pdf_text = lambda _p: t["text"]
    try:
        parsed = mod.parse_payroll_pdf(Path("/synthetic/2030-09 liquidacion.pdf"), "2030-09")
    finally:
        mod.extract_payroll_pdf_text = saved
    return Result("reconciles", len(parsed["lines"]))


def expected_payroll(t: Dict[str, List[str]]) -> int:
    return 0  # the parser's own sums (parse_buk checks, extract_column_lines `_check`) are the oracle


# ---------------------------------------------------------------------------------------------
# Grocery receipts: parse_receipt_text on the repo's synthetic receipt texts
# ---------------------------------------------------------------------------------------------


def gen_grocery(rng: random.Random) -> Dict[str, List[str]]:
    import grocery_receipt_parse_test as gt

    return {"text": rng.choice([gt.STORE_PDF_TEXT, gt.JUMBO_TEXT, gt.PAPER_OCR_TEXT]).split("\n")}


def run_grocery(t: Dict[str, str]) -> Result:
    import grocery_receipt_parse as gp
    from grocery_receipt_model import ReceiptParseError

    try:
        parsed = gp.parse_receipt_text(t["text"])
    except ReceiptParseError as e:
        return Result("named", 0, f"ReceiptParseError: {str(e)[:120]}")
    return Result("reconciles", len(parsed.items))


def expected_grocery(t: Dict[str, List[str]]) -> int:
    return 0  # the chain parsers balance items against payments and the printed total themselves


# ---------------------------------------------------------------------------------------------
# Driver: specs, minimizer, report
# ---------------------------------------------------------------------------------------------

SN_HEADER = re.compile(r"PERIODO ACTUAL|TOTAL OPERACIONES|CARGOS, COMISIONES|MOVIMIENTOS TARJETA|PERIODO FACTURADO|FECHA ESTADO")
SN_TOTALS = re.compile(r"MONTO TOTAL FACTURADO|TOTAL OPERACIONES")
SPECS: Dict[str, Spec] = {
    "cc_santander_national": Spec(
        "cc_santander_national", "parse_one_pdf (parse_clp_document: compact + wide, payment filter, origin totals)",
        "cc_statement_reconcile.reconcile_statement — run by main() after parse_one_pdf, NOT by the parser",
        gen_santander_national, run_santander_national, expected_santander_national, SN_HEADER, SN_TOTALS,
        santander_national_prints_no_total),
    "cc_santander_international": Spec(
        "cc_santander_international", "parse_one_pdf (parse_international_usd_document + extract_meta_international)",
        "cc_statement_reconcile.reconcile_statement — run by main() afterwards, NOT by the parser",
        gen_santander_international, run_santander_international, expected_santander_international,
        re.compile(r"1\. TOTAL OPERACIONES|PERIODO FACTURADO|ESTADO DE CUENTA"), re.compile(r"TOTAL DE COMPRAS|MONTO US\$|TOTAL OPERACIONES"),
        santander_international_prints_no_total),
    "cc_bci": Spec(
        "cc_bci", "parse_one_pdf (parse_bci_lider_document)",
        "cc_statement_reconcile.reconcile_statement (BCI: operaciones subtotal hard anchor) — run by main() afterwards",
        gen_bci, run_bci, expected_bci,
        re.compile(r"PERIODO ACTUAL|Total Operaciones|Cargos / Comisiones|LIDER|OTROS COMERCIOS|PERIODO FACTURADO"),
        re.compile(r"Monto Total Facturado|^\s*\$\s*-?[\d.]+\s*$|Total Operaciones"),
        bci_prints_no_total),
    "checking_cartola": Spec(
        "checking_cartola", "parse_cartola_text (+ checking_table_rows on the word grid)",
        "finalize_checking_cartola -> reconcile_cartola_movements — run by the parser itself",
        gen_checking_cartola, run_checking_cartola, expected_checking_cartola,
        re.compile(r"CARTOLA|DETALLE DE MOVIMIENTOS|SUCURSAL|INFORMACION DE CUENTA|DESCRIPCION"),
        re.compile(r"SALDO INICIAL|^\s*[\d.]+\s+0\s+[\d.]+\s+0\s+[\d.]+\s+0\s+[\d.]+\s*$")),
    "cuenta_vista_cartola": Spec(
        "cuenta_vista_cartola", "parse_cartola_text (cuenta vista)",
        "finalize_vista_cartola -> reconcile_cartola_movements — run by the parser itself",
        gen_cuenta_vista, run_cuenta_vista, expected_cuenta_vista,
        re.compile(r"CARTOLA|MOVIMIENTO DE SU CUENTA|FECHA|CARGOS"),
        re.compile(r"Saldo Inicial|^\d[\d. ]+$|Saldo Dia")),
    "payroll_buk": Spec(
        "payroll_buk", "parse_payroll_pdf (text stage stubbed): parse_buk + extract_payslip_lines + detect_pension_fund",
        "parse_buk `checks` and extract_column_lines `_check` — run by the parser itself",
        gen_payroll, run_payroll, expected_payroll,
        re.compile(r"HABERES|DESCUENTOS|Empleador|Liquidación"), re.compile(r"TOTAL HABERES|LÍQUIDO")),
    "grocery_receipt": Spec(
        "grocery_receipt", "parse_receipt_text (Lider, Jumbo, paper-OCR synthetic receipts of the repo's tests)",
        "the chain parsers' items-vs-payments / printed TOTAL checks — run by the parsers themselves",
        gen_grocery, run_grocery, expected_grocery,
        re.compile(r"RUT|SUC|Bol|CENCOSUD"), re.compile(r"TOTAL|SUB TOTAL|VUELTO")),
}


def draw_mutations(rng: random.Random, spec: Spec, texts: Dict[str, List[str]]) -> List[Mutation]:
    comps = [c for c, v in texts.items() if v]
    return [
        Mutation(rng.choice(MUTATION_WEIGHTS), rng.choice(comps), rng.getrandbits(32))
        for _ in range(rng.randint(1, 3))
    ]


def minimize(spec: Spec, base: Dict[str, List[str]], muts: List[Mutation], key: Tuple[str, ...], timeout: float):
    """Smallest mutation subset reproducing `key`, then line-wise reduction of the texts."""

    def reproduces(texts) -> bool:
        out = execute(spec, texts, timeout)
        return out.status == "WRONG" and out.key == key

    subset = list(muts)
    for i in range(len(subset) - 1, -1, -1):
        trial = subset[:i] + subset[i + 1 :]
        if trial and reproduces(apply_mutations(base, trial, spec)[0]):
            subset = trial
    texts, notes = apply_mutations(base, subset, spec)
    deadline = time.monotonic() + 20
    changed = True
    while changed and time.monotonic() < deadline:
        changed = False
        for comp in list(texts):
            i = 0
            while i < len(texts[comp]) and time.monotonic() < deadline:
                if spec.totals_re.search(texts[comp][i]):
                    i += 1  # the printed totals are what an accepted statement ignores: keep them in the repro
                    continue
                trial = {k: list(v) for k, v in texts.items()}
                del trial[comp][i]
                if reproduces(trial):
                    texts, changed = trial, True
                else:
                    i += 1
    return subset, notes, texts


def fuzz_parser(spec: Spec, seed: int, iterations: int, timeout: float) -> Tuple[Dict[str, int], Dict[Tuple[str, ...], Dict[str, Any]]]:
    base_rng = random.Random(f"{seed}:{spec.name}:baseline")
    base = spec.gen(base_rng)
    out = execute(spec, base, timeout)
    if out.status != "reconciles" or out.rows == 0 or out.rows < out.expected:
        raise SystemExit(f"baseline of {spec.name} is not a clean reconcile: {out}")
    counts = {"named": 0, "rejected": 0, "reconciles": 0, "empty_ok": 0, "no_total": 0, "WRONG": 0}
    wrong: Dict[Tuple[str, ...], Dict[str, Any]] = {}
    rng = random.Random(f"{seed}:{spec.name}")
    for _ in range(iterations):
        base = spec.gen(rng)
        muts = draw_mutations(rng, spec, base)
        texts, notes = apply_mutations(base, muts, spec)
        out = execute(spec, texts, timeout)
        counts[out.status] += 1
        if out.status == "WRONG":
            slot = wrong.setdefault(out.key, {"count": 0, "reps": {}, "ops": collections.Counter()})
            slot["count"] += 1
            ops = frozenset(m.op for m in muts)
            slot["ops"].update(m.op for m in muts)
            if ops not in slot["reps"] and len(slot["reps"]) < 3:
                slot["reps"][ops] = (base, muts, notes, out)
    return counts, wrong


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--seed", type=int, default=1)
    ap.add_argument("--iterations", type=int, default=1000)
    ap.add_argument("--parser", choices=sorted(SPECS), action="append", help="repeatable; default all")
    ap.add_argument("--timeout", type=float, default=5.0, help="seconds per case")
    args = ap.parse_args()
    names = args.parser or sorted(SPECS)
    started = time.monotonic()
    any_wrong = False
    for name in names:
        spec = SPECS[name]
        t0 = time.monotonic()
        LAYOUTS.clear()
        counts, wrong = fuzz_parser(spec, args.seed, args.iterations, args.timeout)
        print(f"\n=== {name}  seed={args.seed} iterations={args.iterations}  ({time.monotonic() - t0:.1f}s)")
        print(f"    entry:     {spec.entry}")
        print(f"    reconcile: {spec.reconcile}")
        print("    " + "  ".join(f"{k}={v}" for k, v in counts.items()))
        if LAYOUTS:
            print("    row layouts produced (incl. unmutated-shape rows of every case): " + ", ".join(f"{k or '-'}={v}" for k, v in sorted(LAYOUTS.items())))
        for key, slot in sorted(wrong.items(), key=lambda kv: -kv[1]["count"]):
            any_wrong = True
            print(f"  WRONG x{slot['count']}: [{' / '.join(key)}]   mutation ops over all cases: "
                  + ", ".join(f"{k}x{v}" for k, v in slot["ops"].most_common()))
            for ops, (base, muts, _notes, first) in slot["reps"].items():
                subset, notes, texts = minimize(spec, base, muts, key, args.timeout)
                final = execute(spec, texts, args.timeout)
                print(f"   - representative with ops {{{', '.join(sorted(ops))}}}: {final.detail or first.detail}   (rows={final.rows}, text data lines={final.expected})")
                for n in notes:
                    print(f"       mutation: {n}")
                for comp, lines in texts.items():
                    print(f"       --- minimal {comp} ({len(lines)} lines)")
                    for l in lines[:40]:
                        print(f"       | {l}")
    print(f"\ntotal {time.monotonic() - started:.1f}s; {'WRONG cases found' if any_wrong else 'no WRONG case'}")
    return 1 if any_wrong else 0


if __name__ == "__main__":
    sys.exit(main())
