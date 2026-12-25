#!/usr/bin/env python3
"""
File the statement PDFs the mail fetchers drop in `cfraser/inbox/` under cfraser/:

  credit-card-statements/<card-last4>/clp|usd/YYYY-MM-DD estado de cuenta tarjeta[ usd] <last4>.pdf
  cartolas-cuenta-corriente/YYYY-MM-DD cartola cuenta corriente [n].pdf
  cartolas-cuenta-vista/YYYY-MM-DD cartola cuenta vista [n].pdf
  cartolas-linea-credito/YYYY-MM-DD cartola linea credito [n].pdf
  certificados-depositos-a-plazo/YYYY certificado 1890 <number>.pdf   (the bank's yearly deposit certificate)
  cartolas-otras-cuentas/YYYY-MM-DD cartola <product> <account tail> [n].pdf   (never imported)

Every inbox PDF comes from a fetcher that knows its source. The Lider BCI statement is named by its
fetcher (`lider-<mail date> <number>.pdf`, `fetch:lider-statements`) and filed as a Lider statement.
Everything else is Santander's mail (`fetch:santander-docs`), whose attachment names carry neither
account nor date (`TC_NAC-<n>_<m>.pdf`, `LCA_CTA_CTE_CRONO-<n>_<m>.pdf`, …): encrypted inbox PDFs are
decrypted in place first, then each is classified from its text — a cartola by its product heading
and the account printed in its header, a card statement by its printed close and card
(`cc_statement_header.py`, the reading and the file name the statement parser records).

A known document that is no statement (a contract, a product information sheet, …:
`non_statement_documents.py`, one named rule per template, recognised by its own title lines) is
filed aside under `documents/<kind>/`, kept and never imported. A file a person marked «not a
statement» (`npm run mark:not-a-statement -w nw-tracker-ingest`) stays where it is, unreported.

A PDF no rule places (readable text that is neither a card statement nor a cartola, a scan, one no
configured password opens, a statement or cartola failing its own checks, a statement of a
card the other issuer has) stays in the inbox, named: listed in the manifest's `errors` and, with
the sha256 of its bytes, in `unplaced`, which the inbox pipeline raises as one condition per file.
It does not fail the run (exit 0): everything placeable is filed, and the file is judged again on
every run. Only an error that names no file still in the inbox exits 1. Confirmed duplicates (the
classified slot already on disk) move to `cfraser/inbox/duplicates/` without failing.

Passwords come from the holder's RUT (`cc_pdf_qpdf.py`).

From repo root:
  npm run import:cfraser-inbox          # organize + parse + import (recommended)
  npm run organize:inbox -w nw-tracker-ingest -- --dry-run
  npm run organize:inbox -w nw-tracker-ingest -- --manifest=cfraser/inbox-organize-manifest.json
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parent.parent
sys.path.insert(0, str(SCRIPT_DIR))

from cc_statement_pdf_paths import cc_slot_dir  # noqa: E402
from cc_statement_header import (  # noqa: E402
    PARSER_COMPACT,
    PARSER_INTERNATIONAL_USD,
    cc_statement_file_name,
    extract_pdf_text,
    is_international_statement_text,
    pdftotext_layout_full,
    read_statement_header,
    settle_statement_header,
)
import cc_cards  # noqa: E402
from pdf_files import pdf_files  # noqa: E402
from term_deposit_certificate import (  # noqa: E402
    CertificateError,
    certificate_file_name,
    certificate_header,
    is_deposit_certificate_text,
)

from cartola_pdf_kind import (  # noqa: E402
    CARTOLA_PRODUCT_CHECKING,
    CARTOLA_PRODUCT_CHECKING_FOREIGN,
    CARTOLA_PRODUCT_CUENTA_VISTA,
    CARTOLA_PRODUCT_LINEA_CREDITO,
    account_digits,
    cartola_product,
    incoming_vista_cartola_replaces_dest,
    peek_cartola_account,
    peek_cartola_header,
    peek_cartola_pdf_account,
    is_cuenta_vista_cartola_text,
    peek_cartola_hasta_and_no,
)
from non_statement_documents import file_sha256, load_not_statements, load_templates, match_template  # noqa: E402
from cc_pdf_qpdf import (  # noqa: E402
    ensure_readable_for_parse,
    encrypted_password_hint,
    is_readable_cc_statement_text,
    peek_bci_lider_meta,
    peek_pdf_text,
    pdf_is_encrypted,
    qpdf_available,
    statement_pdf_passwords_to_try,
    try_qpdf_decrypt_with_password,
)

CFRASER = REPO_ROOT / "cfraser"
INBOX_DIR = CFRASER / "inbox"
# Known documents that are no statements, a folder per kind (`non_statement_documents.py`).
DOCUMENTS_DIR = CFRASER / "documents"
# The files a person marked «not a statement», by the sha256 of their bytes.
NOT_STATEMENTS_PATH = CFRASER / "inbox-not-statements.json"


def resolve_inbox_dir() -> Path:
    return INBOX_DIR


CC_DIR = CFRASER / "credit-card-statements"
CART_DIR = CFRASER / "cartolas-cuenta-corriente"
VISTA_DIR = CFRASER / "cartolas-cuenta-vista"
LINEA_DIR = CFRASER / "cartolas-linea-credito"
DEPOSIT_CERTIFICATES_DIR = CFRASER / "certificados-depositos-a-plazo"
# Cartolas for bank accounts this tracker does not model. They are filed out of the way rather
# than dropped, so the inbox stays clear and the documents are still on disk, but no importer
# ever scans this directory.
OTHER_ACCOUNTS_DIR = CFRASER / "cartolas-otras-cuentas"

# The Lider BCI statement as `fetch:lider-statements` saves it (`lider-<mail date> <number>.pdf`):
# its source, known from the name, decides it is a Lider statement.
RE_LIDER_STATEMENT_INBOX_NAME = re.compile(r"^lider-\d{4}-\d{2}-\d{2} .+\.pdf$", re.I)

ISSUER_SANTANDER = "santander"
ISSUER_BCI = "bci"


def inbox_statement_issuer(name: str) -> str:
    """The issuer of an inbox PDF, from the fetcher that named it: Lider's, else Santander's mail."""
    return ISSUER_BCI if RE_LIDER_STATEMENT_INBOX_NAME.match(name) else ISSUER_SANTANDER


_INBOX_MANIFEST: dict[str, list[str]] = {
    "cuenta_vista_pdfs": [],
    "checking_pdfs": [],
    "credit_card_pdfs": [],
}


def reset_inbox_manifest() -> None:
    for bucket in _INBOX_MANIFEST.values():
        bucket.clear()


def record_inbox_filed(category: str, dest: Path, source: Path) -> None:
    inbox = resolve_inbox_dir()
    if not inbox.is_dir() or source.parent.resolve() != inbox.resolve():
        return
    bucket = _INBOX_MANIFEST.get(category)
    if bucket is None:
        return
    rel = str(dest.relative_to(CFRASER))
    if rel not in bucket:
        bucket.append(rel)


def unplaced_files(errors: list[str]) -> list[dict[str, str]]:
    """The inbox PDFs `errors` name (each error starts with its file's name) that are still in the
    inbox: the file, the sha256 of its bytes (the key of its condition, and of its «not a statement»
    mark) and the reason, one entry per file."""
    out: dict[str, dict[str, str]] = {}
    for p in inbox_pdfs():
        for err in errors:
            if err.startswith(f"{p.name}: ") and p.name not in out:
                out[p.name] = {"file": p.name, "sha256": file_sha256(p), "reason": err[len(p.name) + 2 :]}
    return list(out.values())


def errors_beyond_unplaced(errors: list[str], unplaced: list[dict[str, str]]) -> list[str]:
    """The errors that are not about a file left in the inbox: those fail the run, for no condition
    of a file stands for them."""
    return [err for err in errors if not any(err.startswith(f"{u['file']}: ") for u in unplaced)]


def write_inbox_manifest(path: Path | None, errors: list[str], unplaced: list[dict[str, str]]) -> None:
    """The filed lists; `errors`: every error of the run, most of them an inbox PDF left unplaced;
    `unplaced`: those files one by one (`unplaced_files`), each a condition the pipeline raises;
    and `acknowledged`: the files left in the inbox because a person marked them «not a statement»."""
    if path is None:
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    manifest = {**_INBOX_MANIFEST, "errors": errors, "unplaced": unplaced, "acknowledged": sorted(_ACKNOWLEDGED)}
    path.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    print(f"inbox manifest: {path}")


# Personal Santander identifiers (account numbers) live OUTSIDE git in
# cfraser/organize-identifiers.json (cfraser/ is gitignored). Shape:
#   {
#     "santander_checking_cartola_account": "<cuenta corriente account id>",
#     "santander_linea_credito_account": "<línea de crédito account id>",
#     "santander_cuenta_vista_account": "<cuenta vista account id>",
#     "santander_ignored_cartola_accounts": ["0-000-00-00000-0", ...]   // optional
#   }
# All of it is optional: a cartola says which account it is of, and an account not named here is filed
# and imported too, its number in the file names (`account_name_suffix`).
# Account ids are compared by their digits, so `0-000-00-00001-1` (as a cartola prints it) and
# `000000000011` name the same account. Other keys are ignored.
# Tests point NW_TRACKER_ORGANIZE_IDENTIFIERS at a synthetic copy.
ORGANIZE_IDENTIFIERS_PATH = Path(
    os.environ.get("NW_TRACKER_ORGANIZE_IDENTIFIERS", str(CFRASER / "organize-identifiers.json"))
)

# The account whose cartolas are filed without its number in the name, by its key in the identifiers file.
ACCOUNT_KEY_OF_PRODUCT = {
    CARTOLA_PRODUCT_CHECKING: "santander_checking_cartola_account",
    CARTOLA_PRODUCT_LINEA_CREDITO: "santander_linea_credito_account",
    CARTOLA_PRODUCT_CUENTA_VISTA: "santander_cuenta_vista_account",
}
_IGNORED_KEY = "santander_ignored_cartola_accounts"


def _load_organize_identifiers() -> dict:
    if not ORGANIZE_IDENTIFIERS_PATH.is_file():
        return {}
    return json.loads(ORGANIZE_IDENTIFIERS_PATH.read_text(encoding="utf-8"))


_ORGANIZE_IDENTIFIERS = _load_organize_identifiers()


def tracked_account(product: str) -> str:
    """The digits of the account the identifiers file names for the product; empty when it names none."""
    return account_digits(_ORGANIZE_IDENTIFIERS.get(ACCOUNT_KEY_OF_PRODUCT[product]))


def ignored_accounts() -> set[str]:
    """Digits of the accounts whose cartolas are parked in `cartolas-otras-cuentas/`, never imported:
    Santander keeps mailing a monthly cartola for a dormant account."""
    return {account_digits(a) for a in _ORGANIZE_IDENTIFIERS.get(_IGNORED_KEY, []) if account_digits(a)}


def account_name_suffix(product: str, account: str | None) -> str:
    """What a cartola's file name says of its account: nothing for the one the identifiers file names
    (its corpus is named so), the printed number's middle part for any other."""
    if account_digits(account) == tracked_account(product):
        return ""
    return f" {str(account).rsplit('-', 2)[1]}"


def is_ignored_cartola_account(account: str | None) -> bool:
    """Ignored accounts compare by digits, like every other configured account id."""
    digits = account_digits(account)
    return bool(digits) and digits in ignored_accounts()


def masked_account(account: str | None) -> str:
    """`·1234`: the last four digits, enough to recognise an account in a run log."""
    digits = account_digits(account)
    return f"·{digits[-4:]}" if digits else "(no account printed)"


# Errors of passes that report through the module (the vista pass returns a count); main() reads them.
_RUN_ERRORS: list[str] = []

# Inbox PDFs an earlier pass of this run has classified (filed, parked, or refused with an error).
# Later passes skip them: on a dry run nothing moves, and a cartola's text also passes the loose
# card statement readability check, so the card pass would otherwise claim it a second time.
_CLAIMED_THIS_RUN: set[Path] = set()


def claim(path: Path) -> None:
    _CLAIMED_THIS_RUN.add(path.resolve())


def is_claimed(path: Path) -> bool:
    return path.resolve() in _CLAIMED_THIS_RUN


def inbox_pdfs() -> list[Path]:
    inbox = resolve_inbox_dir()
    return pdf_files(inbox) if inbox.is_dir() else []


def ensure_cc_pdf_readable(path: Path, *, dry_run: bool) -> str | None:
    """Decrypt with qpdf when needed; return error message if text is still unreadable."""
    if dry_run:
        if is_readable_cc_statement_text(peek_pdf_text(path)):
            return None
        if pdf_is_encrypted(path):
            return (
                f"{path.name}: encrypted — {encrypted_password_hint()} and re-run "
                "(dry-run skips qpdf decrypt)"
            )
        return f"{path.name}: unreadable PDF (no credit-card statement text)"
    if not qpdf_available():
        if is_readable_cc_statement_text(peek_pdf_text(path)):
            return None
        return f"{path.name}: unreadable PDF and qpdf not installed (brew install qpdf)"
    note = ensure_readable_for_parse(path)
    if note and "repair failed" in note:
        return f"{path.name}: {note}"
    if not is_readable_cc_statement_text(peek_pdf_text(path)):
        detail = note or "still unreadable after qpdf"
        if pdf_is_encrypted(path):
            return f"{path.name}: encrypted — {encrypted_password_hint()} and re-run"
        return f"{path.name}: {detail}"
    return None


def statement_header_of(path: Path, issuer: str) -> tuple[dict | None, bool]:
    """
    (header, international) of a card statement of `issuer`: the fields `cc_statement_file_name`
    names it by, read as the statement parser reads them, so the name it is filed under is the one
    the parser records. None when the text is not a statement's.
    """
    text = peek_pdf_text(path)
    if issuer == ISSUER_BCI:
        # Lider's header keeps its own peek. Its statements are peso ones, whose rows are keyed by
        # the name on file, so that name cannot disagree with them.
        iso, last4 = peek_bci_lider_meta(text)
        period_to = "/".join(reversed(iso.split("-"))) if iso else ""
        return {"period_to": period_to, "card_last4": last4 or ""}, False
    if not is_readable_cc_statement_text(text):
        return None, False
    intl = is_international_statement_text(text)
    _pages, body = extract_pdf_text(path, PARSER_INTERNATIONAL_USD if intl else PARSER_COMPACT)
    header = read_statement_header(body)
    settle_statement_header(header, pdftotext_layout_full(path))
    return header, intl


# Fewer letters than this is a scan or an empty page: it may still be a statement, so it goes
# through the qpdf repair before it is refused.
_MIN_READABLE_LETTERS = 40


def has_readable_text(text: str | None) -> bool:
    return text is not None and len(re.findall(r"[^\W\d_]", text)) >= _MIN_READABLE_LETTERS


def filed_issuer_mismatch(name: str, issuer: str, last4: str) -> str | None:
    """
    The parser reads a filed statement's issuer from its card (`card_group_for_pdf_name`: a last4 in
    `cc_cards.LIDER_FILENAME_LAST4S` is Lider's), so one last4 cannot be a card of both issuers: the
    error names the file, which is not filed. A new Lider card is no mismatch: it joins the list when
    its first statement is filed.
    """
    if issuer != ISSUER_BCI and last4 in cc_cards.LIDER_FILENAME_LAST4S:
        return (
            f"{name}: a Santander statement of card ·{last4}, which `lider_filename_last4s` of "
            "cfraser/cc-cards.json lists as a Lider card — fix that list (left in the inbox)"
        )
    if issuer == ISSUER_BCI and last4 not in cc_cards.LIDER_FILENAME_LAST4S and (CC_DIR / last4).is_dir():
        return (
            f"{name}: a Lider statement of card ·{last4}, which has Santander statements on file and is "
            "not in `lider_filename_last4s` of cfraser/cc-cards.json (left in the inbox)"
        )
    return None


def organize_credit_card(dry_run: bool) -> tuple[int, list[str]]:
    """
    File every inbox PDF no cartola pass claimed as a card statement of the issuer its name gives
    (`inbox_statement_issuer`), named from its printed close and card. Whatever is not a readable
    card statement is an error naming the file, which stays in the inbox: readable text that is no
    statement is refused as mailed (no qpdf rewrite).
    """
    CC_DIR.mkdir(parents=True, exist_ok=True)
    errors: list[str] = []
    moved = 0
    for p in inbox_pdfs():
        if is_claimed(p):
            continue
        claim(p)
        issuer = inbox_statement_issuer(p.name)
        layout_text = pdftotext_layout(p)
        if has_readable_text(layout_text) and not is_readable_cc_statement_text(layout_text or ""):
            errors.append(
                f"{p.name}: no rule places it — its text is neither a card statement nor a cartola "
                "(left in the inbox)"
            )
            continue
        prep_err = ensure_cc_pdf_readable(p, dry_run=dry_run)
        if prep_err:
            errors.append(prep_err)
            continue
        try:
            header, intl = statement_header_of(p, issuer)
            last4 = str((header or {}).get("card_last4") or "")
            period_to = str((header or {}).get("period_to") or "")
            file_name = cc_statement_file_name(period_to, intl, last4) if period_to else None
        except Exception as e:  # one unreadable document fails only itself, named
            errors.append(f"{p.name}: its header could not be read ({e.__class__.__name__}: {e})")
            continue
        if file_name is None:
            errors.append(f"{p.name}: no statement date in its text")
            continue
        if not last4:
            errors.append(f"{p.name}: no card last4 in its text")
            continue
        issuer_err = filed_issuer_mismatch(p.name, issuer, last4)
        if issuer_err:
            errors.append(issuer_err)
            continue
        dest = cc_slot_dir(CC_DIR, last4, intl) / file_name
        if dest.exists():
            move_inbox_duplicate(
                p,
                dry_run=dry_run,
                reason=f"{dest.relative_to(CFRASER)} already exists ({'usd' if intl else 'clp'})",
            )
            continue
        print(f"{p.name} -> {dest.relative_to(CFRASER)}")
        if not dry_run:
            if issuer == ISSUER_BCI and last4 not in cc_cards.LIDER_FILENAME_LAST4S:
                cc_cards.learn_lider_last4(last4)
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.move(str(p), str(dest))
        record_inbox_filed("credit_card_pdfs", dest, p)
        moved += 1
    return moved, errors


def organize_deposit_certificates(dry_run: bool) -> tuple[int, list[str]]:
    """File the bank's yearly deposit certificates, named by the year and number they print."""
    errors: list[str] = []
    moved = 0
    for p in inbox_pdfs():
        if is_claimed(p):
            continue
        text = pdftotext_layout(p)
        if text is None or not is_deposit_certificate_text(text):
            continue
        claim(p)
        try:
            dest = DEPOSIT_CERTIFICATES_DIR / certificate_file_name(certificate_header(text))
        except CertificateError as e:
            errors.append(f"{p.name}: {e} (left in the inbox)")
            continue
        moved += 1
        if dest.exists():
            move_inbox_duplicate(p, dry_run=dry_run, reason=f"{dest.relative_to(CFRASER)} already exists")
            continue
        print(f"{p.name} -> {dest.relative_to(CFRASER)}")
        if not dry_run:
            DEPOSIT_CERTIFICATES_DIR.mkdir(parents=True, exist_ok=True)
            shutil.move(str(p), str(dest))
    return moved, errors


# Inbox files left where they are this run because a person marked them «not a statement».
_ACKNOWLEDGED: list[str] = []


def organize_non_statements(dry_run: bool) -> tuple[int, list[str]]:
    """
    The inbox PDFs that are known not to be statements, before the card pass reads them as failed
    ones: a file marked «not a statement» is claimed and left where it is; a document one template
    of `non_statement_templates.json` recognises is filed under `documents/<its folder>/` under the
    name it was mailed with (the same bytes already there: a duplicate). A text two templates match
    is an error naming the file. Anything else is left for the card pass.
    """
    errors: list[str] = []
    moved = 0
    marked = load_not_statements(NOT_STATEMENTS_PATH)
    templates = load_templates()
    for p in inbox_pdfs():
        if is_claimed(p):
            continue
        if marked and file_sha256(p) in marked:
            claim(p)
            _ACKNOWLEDGED.append(p.name)
            print(f"{p.name}: marked not a statement (left in the inbox)")
            continue
        text = pdftotext_layout(p)
        if text is None:
            continue
        try:
            template = match_template(text, templates)
        except ValueError as e:
            claim(p)
            errors.append(f"{p.name}: {e} (left in the inbox)")
            continue
        if template is None:
            continue
        claim(p)
        folder = DOCUMENTS_DIR / template["folder"]
        dest = folder / p.name
        if dest.exists() and file_sha256(dest) == file_sha256(p):
            move_inbox_duplicate(p, dry_run=dry_run, reason=f"{dest.relative_to(CFRASER)} already exists")
            moved += 1
            continue
        dest = unique_dest(folder, p.stem)
        print(f"{p.name} -> {dest.relative_to(CFRASER)} ({template['rule']}: not a statement, not imported)")
        if not dry_run:
            folder.mkdir(parents=True, exist_ok=True)
            shutil.move(str(p), str(dest))
        moved += 1
    return moved, errors


def cartola_no_suffix(cartola_no: str | None) -> str:
    """Santander often emits cartola number 0; omit useless suffixes from filenames."""
    no = str(cartola_no or "").strip()
    if not no or no == "0":
        return ""
    return f" {no}"


def peek_cuenta_vista_meta(path: Path) -> tuple[str | None, str | None]:
    """(printed HASTA, cartola number) of a cuenta vista cartola with a readable header, else (None, None)."""
    text = pdftotext_layout(path)
    if text is None or not is_cuenta_vista_cartola_text(text):
        return None, None
    header = peek_cartola_header(text)
    if not header:
        return None, None
    # The printed HASTA; the cartola number comes from the older peek, which leaves it out of the
    # name the way the filed corpus is named.
    _hasta, cartola_no = peek_cartola_hasta_and_no(text)
    return header[2], cartola_no


def unique_dest(folder: Path, stem: str) -> Path:
    dest = folder / f"{stem}.pdf"
    if not dest.exists():
        return dest
    n = 2
    while True:
        cand = folder / f"{stem} ({n}).pdf"
        if not cand.exists():
            return cand
        n += 1


def move_inbox_duplicate(p: Path, *, dry_run: bool, reason: str = "") -> Path:
    """Archive an inbox PDF whose canonical copy already exists (a resent mail; ignored on future runs)."""
    inbox = resolve_inbox_dir()
    dup_dir = inbox / "duplicates"
    dest = unique_dest(dup_dir, p.stem)
    rel = dest.relative_to(CFRASER)
    detail = f" — {reason}" if reason else ""
    print(f"inbox duplicate -> {rel}{detail}", file=sys.stderr)
    if not dry_run:
        dup_dir.mkdir(parents=True, exist_ok=True)
        shutil.move(str(p), str(dest))
    return dest


def file_ignored_account_cartola(p: Path, hasta: str, account: str, *, dry_run: bool) -> int:
    """Park a cartola belonging to an ignored bank account outside every importer's scan."""
    tail = account.rsplit("-", 2)[1] if "-" in account else account
    stem = f"{hasta} cartola cuenta {tail}"
    canonical = OTHER_ACCOUNTS_DIR / f"{stem}.pdf"
    if canonical.exists():
        # The same account and period mailed again (one account, one cartola per period).
        move_inbox_duplicate(p, dry_run=dry_run, reason=f"{canonical.relative_to(CFRASER)} already exists")
        return 1
    print(f"{p.name} -> {canonical.relative_to(CFRASER)} (untracked account {account})")
    if not dry_run:
        OTHER_ACCOUNTS_DIR.mkdir(parents=True, exist_ok=True)
        shutil.move(str(p), str(canonical))
    return 1


def organize_cuenta_vista(dry_run: bool) -> int:
    """
    File inbox cuenta vista cartolas (`C_MATICA_…`) by their printed header: an ignored account →
    `cartolas-otras-cuentas/`, any other → `cartolas-cuenta-vista/`. A «sin movimientos» cartola on file is replaced by the same period's cartola
    with movements; any other same-period copy is a duplicate.
    """
    VISTA_DIR.mkdir(parents=True, exist_ok=True)
    moved = 0
    for p in inbox_pdfs():
        if is_claimed(p):
            continue
        hasta, cartola_no = peek_cuenta_vista_meta(p)
        if not hasta:
            continue
        claim(p)
        pdf_account = peek_cartola_pdf_account(p)
        if pdf_account and is_ignored_cartola_account(pdf_account):
            moved += file_ignored_account_cartola(p, hasta, pdf_account, dry_run=dry_run)
            continue
        if not pdf_account:
            _RUN_ERRORS.append(f"{p.name}: cuenta vista cartola without a printed account number (left in the inbox)")
            continue
        stem = f"{hasta} cartola cuenta vista{account_name_suffix(CARTOLA_PRODUCT_CUENTA_VISTA, pdf_account)}{cartola_no_suffix(cartola_no)}"
        canonical = VISTA_DIR / f"{stem}.pdf"
        if canonical.exists():
            if incoming_vista_cartola_replaces_dest(canonical, p):
                print(f"replace sin-movimientos cartola: {canonical.name} <- {p.name}")
                if not dry_run:
                    canonical.unlink()
                    shutil.move(str(p), str(canonical))
                record_inbox_filed("cuenta_vista_pdfs", canonical, p)
                moved += 1
                continue
            move_inbox_duplicate(p, dry_run=dry_run, reason=f"{canonical.relative_to(CFRASER)} already exists")
            moved += 1
            continue
        print(f"{p.name} -> {canonical.relative_to(CFRASER)}")
        if not dry_run:
            shutil.move(str(p), str(canonical))
        record_inbox_filed("cuenta_vista_pdfs", canonical, p)
        moved += 1
    return moved


def park_untracked_account_cartola(
    p: Path,
    hasta: str,
    product_label: str,
    account: str | None,
    cartola_no: str | None,
    *,
    dry_run: bool,
) -> int:
    """
    File a cartola of an account no importer models in `cartolas-otras-cuentas/`, named by its
    product, account tail, period end and cartola number, and say so: the bank mails these next
    to the tracked documents, and importing one as the tracked account would be wrong, while
    failing the run over a document nobody imports would block every other import.
    """
    tail = account.rsplit("-", 2)[1] if account and "-" in account else (account or "sin-cuenta")
    stem = f"{hasta} cartola {product_label} {tail}{cartola_no_suffix(cartola_no)}"
    dest = OTHER_ACCOUNTS_DIR / f"{stem}.pdf"
    if dest.exists():
        move_inbox_duplicate(p, dry_run=dry_run, reason=f"{dest.relative_to(CFRASER)} already exists")
        return 1
    print(f"{p.name} -> {dest.relative_to(CFRASER)} (untracked account {account}: not imported)")
    _UNTRACKED_PARKED.append(f"{p.name} -> {dest.relative_to(CFRASER)}")
    if not dry_run:
        OTHER_ACCOUNTS_DIR.mkdir(parents=True, exist_ok=True)
        shutil.move(str(p), str(dest))
    return 1


# Untracked-account cartolas parked this run (reported in the run summary).
_UNTRACKED_PARKED: list[str] = []


def pdftotext_layout(path: Path) -> str | None:
    """`pdftotext -layout` text, or None when the PDF cannot be read (encrypted, damaged)."""
    proc = subprocess.run(
        ["pdftotext", "-layout", str(path), "-"], capture_output=True, text=True
    )
    if proc.returncode != 0:
        return None
    return proc.stdout


def decrypt_inbox_pdfs(dry_run: bool) -> int:
    """
    Decrypt, in place, every inbox PDF `pdftotext` cannot open, with the statement
    passwords (Santander encrypts cartolas as well as card statements; the Lider statement too).
    Classification and every downstream parser read the decrypted text. A PDF no password opens is
    left for the card pass, which refuses it naming where the RUT is read from. A dry run decrypts
    nothing (and so cannot classify an encrypted attachment).
    """
    if dry_run or not qpdf_available():
        return 0
    n = 0
    for p in inbox_pdfs():
        if pdftotext_layout(p) is not None or not pdf_is_encrypted(p):
            continue
        for pw in statement_pdf_passwords_to_try(p):
            ok, _msg = try_qpdf_decrypt_with_password(p, pw)
            if ok:
                print(f"decrypted: {p.name}")
                n += 1
                break
    return n


def organize_santander_cartolas_by_text(dry_run: bool) -> tuple[int, list[str]]:
    """
    File inbox cartolas by what the PDF prints (`LCA_CTA_CTE_CRONO-<n>_<m>.pdf`, …): the product
    heading and the account in the header decide where it goes, the printed CARTOLA / DESDE / HASTA
    name it.

    - a cuenta corriente in pesos → `cartolas-cuenta-corriente/`
    - a línea de crédito → `cartolas-linea-credito/`
    - an ignored account → `cartolas-otras-cuentas/` (as `file_ignored_account_cartola`)
    - a foreign-currency cuenta corriente («ME») → `cartolas-otras-cuentas/`, reported
    Cuenta vista cartolas are `organize_cuenta_vista`'s (run before this); one without a readable
    header is an error here. A cartola without a readable header or account is an error, never a guess.
    """
    errors: list[str] = []
    moved = 0
    for p in inbox_pdfs():
        if is_claimed(p):
            continue
        text = pdftotext_layout(p)
        if text is None:
            continue
        product = cartola_product(text)
        if product is None:
            continue
        claim(p)
        header = peek_cartola_header(text)
        account = peek_cartola_account(text)
        if not header or not account:
            missing = "CARTOLA/DESDE/HASTA header" if not header else "account number"
            errors.append(f"{p.name}: {product} cartola without a printed {missing}")
            continue
        cartola_no, _desde, hasta = header
        if is_ignored_cartola_account(account):
            moved += file_ignored_account_cartola(p, hasta, account, dry_run=dry_run)
            continue
        if product == CARTOLA_PRODUCT_CHECKING_FOREIGN:
            # A foreign-currency cuenta corriente has no cartola importer: parked, reported, never imported.
            moved += park_untracked_account_cartola(p, hasta, "cuenta corriente me", account, cartola_no, dry_run=dry_run)
            continue
        suffix = account_name_suffix(product, account) + cartola_no_suffix(cartola_no)
        if product == CARTOLA_PRODUCT_CHECKING:
            folder, stem, manifest = CART_DIR, f"{hasta} cartola cuenta corriente{suffix}", "checking_pdfs"
        elif product == CARTOLA_PRODUCT_LINEA_CREDITO:
            folder, stem, manifest = LINEA_DIR, f"{hasta} cartola linea credito{suffix}", None
        else:
            errors.append(f"{p.name}: cuenta vista cartola without a readable header (left in the inbox)")
            continue
        dest = folder / f"{stem}.pdf"
        if dest.exists():
            move_inbox_duplicate(p, dry_run=dry_run, reason=f"{dest.relative_to(CFRASER)} already exists")
            moved += 1
            continue
        print(f"{p.name} -> {dest.relative_to(CFRASER)}")
        if not dry_run:
            folder.mkdir(parents=True, exist_ok=True)
            shutil.move(str(p), str(dest))
        if manifest:
            record_inbox_filed(manifest, dest, p)
        moved += 1
    return moved, errors


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument(
        "--manifest",
        metavar="PATH",
        help="Write JSON manifest of PDFs filed from cfraser/inbox/ this run",
    )
    args = ap.parse_args()
    reset_inbox_manifest()
    _RUN_ERRORS.clear()
    _CLAIMED_THIS_RUN.clear()
    _UNTRACKED_PARKED.clear()
    _ACKNOWLEDGED.clear()
    manifest_path = Path(args.manifest) if args.manifest else None
    n_decrypted = decrypt_inbox_pdfs(args.dry_run)
    n_vista = organize_cuenta_vista(args.dry_run)
    n_text_cartolas, cartola_errors = organize_santander_cartolas_by_text(args.dry_run)
    n_certificates, certificate_errors = organize_deposit_certificates(args.dry_run)
    n_documents, document_errors = organize_non_statements(args.dry_run)
    n_cc, cc_errors = organize_credit_card(args.dry_run)
    errors = [*_RUN_ERRORS, *cartola_errors, *certificate_errors, *document_errors, *cc_errors]
    print(
        f"decrypted: {n_decrypted} file(s); cuenta-vista: {n_vista} file(s); "
        f"cartolas by text: {n_text_cartolas} file(s); deposit certificates: {n_certificates} file(s); "
        f"other documents: {n_documents} file(s); "
        f"marked not a statement: {len(_ACKNOWLEDGED)} file(s); credit-card: {n_cc} file(s)"
    )
    for line in _UNTRACKED_PARKED:
        print(f"untracked-account cartola parked (not imported): {line}")
    unplaced = unplaced_files(errors)
    write_inbox_manifest(manifest_path, errors, unplaced)
    failures = errors_beyond_unplaced(errors, unplaced)
    for err in errors:
        print(f"{'ERROR' if err in failures else 'UNPLACED'}: {err}", file=sys.stderr)
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())
