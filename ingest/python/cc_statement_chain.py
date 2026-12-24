"""The successor-opening check of a card statement that prints no total its lines can be held to:
the statement's printed opening balance plus what its lines bill must equal, to the coin, the opening
balance its successor prints. The import makes the same comparison (`server/src/cards/statementChain.ts`),
and both suites assert `server/contracts/data/ccStatementChainCases.json`: change the rule and its
cases together.

Only an international statement (saldo + abono + compras = deuda) is chained. A national one prints
what was billed before, not a running balance: its lines and its payments do not add up to the next
one's opening, so the check would refuse good statements.

A successor is proved by printed periods only, never by being the next statement of the corpus: a
month missing between two statements would otherwise read as a chain that does not close.
"""
from __future__ import annotations

from datetime import date, timedelta
from typing import Any, Dict, List, Optional

from cc_statement_reconcile import INTERNATIONAL


def _day_after(iso: str) -> str:
    return (date.fromisoformat(iso) + timedelta(days=1)).isoformat()


def is_chain_successor(s: Dict[str, Any], t: Dict[str, Any]) -> bool:
    """Whether `t` is the statement that follows `s`: it starts on the day `s` ends or the day after
    (an issuer starts its next cycle on one or the other), or on the day `s` announces. Days ISO."""
    start = t.get("period_from")
    if not start:
        return False
    end = s.get("period_to") or s["close"]
    return start == end or start == _day_after(end) or (bool(s.get("next_period_from")) and start == s["next_period_from"])


def chain_verdict(s: Dict[str, Any], t: Dict[str, Any]) -> str:
    """`no_running_balance`, `closes`, `breaks`, `not_successor` or `opening_not_printed`; amounts in the
    currency's coins."""
    if s["family"] != INTERNATIONAL:
        return "no_running_balance"
    if not is_chain_successor(s, t):
        return "not_successor"
    if s.get("opening_minor") is None or t.get("opening_minor") is None:
        return "opening_not_printed"
    return "closes" if s["opening_minor"] + s["lines_minor"] == t["opening_minor"] else "breaks"


def _ddmmyyyy_iso(raw: Any) -> Optional[str]:
    """A statement's printed `DD/MM/YYYY` as ISO; None when the cell is empty."""
    text = str(raw or "").strip()
    if not text:
        return None
    d, m, y = text.split("/")
    return date(int(y), int(m), int(d)).isoformat()


def chain_statement(meta: Dict[str, Any], *, card_group: str, family: Optional[str], opening_minor: Optional[int], lines_minor: int) -> Dict[str, Any]:
    """A parsed statement as the check reads it, from its header `meta` (printed dates). `family` is
    None for one that is only a successor (its lines are not read)."""
    close = _ddmmyyyy_iso(meta.get("statement_date"))
    if close is None:
        raise ValueError(f"{meta.get('source_pdf')}: a statement with no close date")
    return {
        "source_pdf": str(meta.get("source_pdf") or ""),
        "card_group": card_group,
        "family": family,
        "currency": str(meta.get("currency") or "clp").lower(),
        "close": close,
        "period_from": _ddmmyyyy_iso(meta.get("period_from")),
        "period_to": _ddmmyyyy_iso(meta.get("period_to")),
        "next_period_from": _ddmmyyyy_iso(meta.get("statement_next_period_from")),
        "opening_minor": opening_minor,
        "lines_minor": lines_minor,
    }


def broken_chains(waiting: List[Dict[str, Any]], statements: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """Of the statements `waiting` for the check (they print no total), those whose successor in
    `statements` (same card group and currency) opens with another balance: one entry each, the
    statement, its successor and the three figures."""
    out: List[Dict[str, Any]] = []
    for s in waiting:
        for t in statements:
            if t["source_pdf"] == s["source_pdf"] or t["card_group"] != s["card_group"] or t["currency"] != s["currency"]:
                continue
            if chain_verdict(s, t) == "breaks":
                out.append(
                    {
                        "statement": s["source_pdf"],
                        "successor": t["source_pdf"],
                        "currency": s["currency"],
                        "opening_minor": s["opening_minor"],
                        "lines_minor": s["lines_minor"],
                        "successor_opening_minor": t["opening_minor"],
                    }
                )
                break
    return out
