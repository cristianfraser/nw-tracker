"""Shared shapes for grocery receipt parsers (one module per chain, dispatched by
`grocery_receipt_parse.py`). Chain parsers return a `Parsed`; the CLI serialises it to the
staged dir's parsed.json, which `ingest/src/grocery/stagedReceipts.ts` reads."""
from __future__ import annotations

import re
from dataclasses import dataclass, field


# Why a receipt could not be read, as the contracts list it (`GROCERY_RECEIPT_FAILURE_CODES`, both
# assert `server/contracts/data/groceryReceiptFailureCodes.json`). The code is the only thing the
# server reads about a failure; the message is for people.
FAILURE_CODES = ("impossible_date", "no_total", "no_items", "unknown_layout", "text_missing", "other")


class ReceiptParseError(Exception):
    """This receipt cannot be read (its text, its totals, its chain): recorded beside it, the run goes on.

    `code` says why in one word of `FAILURE_CODES`; a failure no code names is `other`.
    """

    def __init__(self, message: str, code: str = "other") -> None:
        super().__init__(message)
        if code not in FAILURE_CODES:
            raise ValueError(f"unknown receipt failure code {code!r}")
        self.code = code


def real_purchased_at(text: str, template: str) -> str:
    """`YYYY-MM-DD HH:MM:SS` as printed, or a ReceiptParseError when it names no real day or time.

    An OCR misread («04/71/37») must fail the receipt, never reach the import as month 71.
    """
    from datetime import datetime

    try:
        datetime.strptime(text, "%Y-%m-%d %H:%M:%S")
    except ValueError as e:
        raise ReceiptParseError(f"{template}: purchase date {text!r} is not a real date and time", "impossible_date") from e
    return text


class ReceiptToolError(Exception):
    """The machine cannot read any receipt (the OCR helper does not build): the run stops."""


def clp(raw: str) -> int:
    """Peso amount as printed (`14.320`). Receipts never print decimals, so every separator is a
    thousands separator — an OCR that reads `.` as `,` must not change the value."""
    digits = re.sub(r"[.,]", "", raw)
    if not digits.isdigit():
        raise ReceiptParseError(f"not a peso amount: {raw!r}")
    return int(digits)


@dataclass
class Item:
    position: int
    barcode: str | None
    description: str
    # Decimal string: "3" for unit items, "1.744" for weighted (kg) ones.
    qty: str
    qty_unit: str  # "un" | "kg"
    # For kg items this is the derived per-kg price (total / weight, rounded).
    unit_price_clp: int
    total_clp: int
    discount_clp: int = 0
    discount_labels: list[str] = field(default_factory=list)


@dataclass
class Parsed:
    # None when the photo lost it (a torn top): the import then keys the receipt on the photo.
    boleta_number: str | None
    caja: str
    sucursal: str
    city: str | None
    # 'YYYY-MM-DD HH:MM:SS' printed (or declared in a correction file, time 00:00:00); None when
    # the receipt prints no date — the import resolves it (the card line, else the photo date).
    purchased_at: str | None
    template: str
    items: list[Item]
    receipt_discounts: list[dict]
    payments: list[dict]
    total_printed_clp: int | None
    articles_declared: int | None
    mi_club_points: int | None
    # Set by the dispatcher (`parse_receipt_text`), never by a chain parser.
    chain: str = ""
    # 'printed' | 'declared' (a `#! purchase_date:` line in the correction file) | None.
    purchase_date_source: str | None = None
    # Digit-less lines met inside the item section and skipped (pre-printed marketing text
    # that OCR picks up on a paper receipt). Provenance for the report — never silent.
    ignored_lines: list[str] = field(default_factory=list)
