#!/usr/bin/env python3
"""Payslip PDFs read where they are, nothing written: `{"readings": [...]}` on stdout, one per argument.

Each: `columns`, what `payslip_columns.py` reads by position, and `known`, the row of the layout's own reader
(`parse-payroll-liquidaciones.py`), which wins, or null. A file no reader opens is `{"error": …}`.
"""
from __future__ import annotations

import importlib.util
import json
import sys
from pathlib import Path
from typing import Any, Dict, Sequence

SCRIPT_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPT_DIR))

import payslip_columns  # noqa: E402


def _own_layouts():
    spec = importlib.util.spec_from_file_location("parse_payroll_liquidaciones", SCRIPT_DIR / "parse-payroll-liquidaciones.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def read(path: Path, own) -> Dict[str, Any]:
    columns = payslip_columns.read_columns(path)
    known = None
    if columns["period_month"]:
        try:
            known = own.parse_payroll_pdf(path, columns["period_month"])
        except (ValueError, own.PayslipUnread):
            known = None  # No layout of its own, or one that does not hold: the columns say what was read.
    return {"version": own.parser_version_hash(), "columns": columns, "known": known}


def main(argv: Sequence[str]) -> int:
    own = _own_layouts()
    out = []
    for arg in argv:
        try:
            out.append(read(Path(arg), own))
        except own.ToolMissing:
            raise
        except Exception as e:
            out.append({"error": f"{e.__class__.__name__}: {e}"})
    print(json.dumps({"readings": out}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
