"""Layout helpers for `cfraser/credit-card-statements/<card>/clp|usd/`."""
from __future__ import annotations

import re
from pathlib import Path

from cc_cards import IMPORT_REDIRECT_LAST4

CLP_SLOT = "clp"
USD_SLOT = "usd"
UNREADABLE_DIR = "unreadable"
#: Readable statements withheld from organize + parse + import pending a human decision — their
#: parse does not reconcile against the printed header and the paper statement has to settle it.
#: Without this the nightly run fails on the same statement every night; rows already imported
#: for it stay untouched. See credit-card-statements/pending-review/README.txt.
PENDING_REVIEW_DIR = "pending-review"
#: Exact duplicate downloads of a statement already in its slot under another filename (row-for-row
#: identical parse, same close). Two copies of one close make the incremental import ping-pong the
#: statement row between the two source names on every run — one copy stays filed, the other lives
#: here.
DUPLICATES_DIR = "duplicates"
# Folder under credit-card-statements/ (successor master); PDF stem may keep predecessor
# last4. Real card last4s live in gitignored cfraser/cc-cards.json (see cc_cards.py).
SANTANDER_CC_SLOT_REDIRECT = IMPORT_REDIRECT_LAST4


def cc_slot_name(usd: bool) -> str:
    return USD_SLOT if usd else CLP_SLOT


def cc_slot_key(card_key: str) -> str:
    return SANTANDER_CC_SLOT_REDIRECT.get(str(card_key).strip(), str(card_key).strip())


def cc_slot_dir(cc_root: Path, card_key: str, usd: bool) -> Path:
    return cc_root / cc_slot_key(card_key) / cc_slot_name(usd)


def cc_dest_path(cc_root: Path, card_key: str, usd: bool, stem: str) -> Path:
    folder = cc_slot_dir(cc_root, card_key, usd)
    clean_stem = re.sub(r"\s*\(\d+\)$", "", stem).strip()
    return folder / f"{clean_stem}.pdf"


def pdf_already_in_card_slot(cc_root: Path, pdf: Path) -> bool:
    try:
        rel = pdf.relative_to(cc_root)
    except ValueError:
        return False
    parts = rel.parts
    if len(parts) != 3:
        return False
    _card, slot, _name = parts
    return slot in (CLP_SLOT, USD_SLOT)


def is_excluded_cc_pdf_path(path: Path) -> bool:
    """Quarantined by folder: unreadable scans, pending human review, or duplicate downloads."""
    return (
        UNREADABLE_DIR in path.parts
        or PENDING_REVIEW_DIR in path.parts
        or DUPLICATES_DIR in path.parts
    )
