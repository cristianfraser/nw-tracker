#!/usr/bin/env python3
"""
File the statement PDFs the mail fetchers drop in `cfraser/inbox/` under cfraser/:

  credit-card-statements/<card-last4>/clp|usd/YYYY-MM-DD estado de cuenta tarjeta[ usd] <last4>.pdf
  cartolas-cuenta-corriente/YYYY-MM-DD cartola cuenta corriente [n].pdf
  cartolas-cuenta-vista/YYYY-MM-DD cartola cuenta vista [n].pdf
  cartolas-linea-credito/YYYY-MM-DD cartola linea credito [n].pdf
  cartolas-otras-cuentas/YYYY-MM-DD cartola <product> <account tail> [n].pdf   (never imported)

Every inbox PDF comes from a fetcher that knows its source. The Lider BCI statement is named by its
fetcher (`lider-<mail date> <number>.pdf`, `fetch:lider-statements`) and filed as a Lider statement.
Everything else is Santander's mail (`fetch:santander-docs`), whose attachment names carry neither
account nor date (`TC_NAC-<n>_<m>.pdf`, `LCA_CTA_CTE_CRONO-<n>_<m>.pdf`, …): encrypted inbox PDFs are
decrypted in place first, then each is classified from its text — a cartola by its product heading
and the account printed in its header, a card statement by its printed close and card.

A PDF no rule places (readable text that is neither a card statement nor a cartola, a scan, one no
configured password opens, a statement or cartola failing its own checks, a statement whose
fetcher's issuer disagrees with `lider_filename_last4s`) stays in the inbox and fails the run,
named (exit 1, listed in the manifest's `errors`; the inbox pipeline goes on with what was filed).
Everything placeable is still filed. Confirmed duplicates (the
classified slot already on disk) move to `cfraser/inbox/duplicates/` without failing.

Passwords: `SANTANDER_CC_STATEMENT_PDF_PASSWORD`, `LIDER_CC_STATEMENT_PDF_PASSWORD` (root `.env`).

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

from cc_statement_pdf_paths import cc_dest_path  # noqa: E402
import cc_cards  # noqa: E402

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
from statement_values import parse_dd_mm_yy_to_iso  # noqa: E402
from cc_pdf_qpdf import (  # noqa: E402
    ensure_readable_for_parse,
    encrypted_password_env_hint,
    is_readable_cc_statement_text,
    load_repo_dotenv,
    peek_bci_lider_meta,
    peek_pdf_text,
    pdf_is_encrypted,
    qpdf_available,
    statement_pdf_passwords_to_try,
    try_qpdf_decrypt_with_password,
)

CFRASER = REPO_ROOT / "cfraser"
INBOX_DIR = CFRASER / "inbox"


def resolve_inbox_dir() -> Path:
    return INBOX_DIR


CC_DIR = CFRASER / "credit-card-statements"
CART_DIR = CFRASER / "cartolas-cuenta-corriente"
VISTA_DIR = CFRASER / "cartolas-cuenta-vista"
LINEA_DIR = CFRASER / "cartolas-linea-credito"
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


def write_inbox_manifest(path: Path | None, errors: list[str]) -> None:
    """The filed lists, and `errors`: every inbox PDF left unplaced, which the pipeline reports as the step's problems."""
    if path is None:
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({**_INBOX_MANIFEST, "errors": errors}, indent=2) + "\n", encoding="utf-8")
    print(f"inbox manifest: {path}")


# Personal Santander identifiers (account numbers) live OUTSIDE git in
# cfraser/organize-identifiers.json (cfraser/ is gitignored). Shape:
#   {
#     "santander_checking_cartola_account": "<cuenta corriente account id>",
#     "santander_linea_credito_account": "<línea de crédito account id>",
#     "santander_cuenta_vista_account": "<cuenta vista account id>",
#     "santander_ignored_cartola_accounts": ["0-000-00-00000-0", ...]   // optional
#   }
# Account ids are compared by their digits, so `0-000-00-00001-1` (as a cartola prints it) and
# `000000000011` name the same account. Other keys are other readers' (the server maps the card feed's
# contract numbers through `santander_80_account_to_card_last4`, `server/src/cards/documentAccount.ts`).
# Tests point NW_TRACKER_ORGANIZE_IDENTIFIERS at a synthetic copy.
ORGANIZE_IDENTIFIERS_PATH = Path(
    os.environ.get("NW_TRACKER_ORGANIZE_IDENTIFIERS", str(CFRASER / "organize-identifiers.json"))
)


def _load_organize_identifiers() -> dict:
    if not ORGANIZE_IDENTIFIERS_PATH.is_file():
        raise SystemExit(
            f"missing {ORGANIZE_IDENTIFIERS_PATH}: personal Santander identifiers are kept out of git — "
            "create the JSON (shape documented above ORGANIZE_IDENTIFIERS_PATH in this script) "
            "or restore it from the backups folder"
        )
    data = json.loads(ORGANIZE_IDENTIFIERS_PATH.read_text(encoding="utf-8"))
    missing = [
        k
        for k in (
            "santander_checking_cartola_account",
            "santander_linea_credito_account",
            "santander_cuenta_vista_account",
        )
        if not str(data.get(k) or "").strip()
    ]
    if missing:
        raise SystemExit(f"{ORGANIZE_IDENTIFIERS_PATH}: missing keys: {', '.join(missing)}")
    return data


_ORGANIZE_IDENTIFIERS = _load_organize_identifiers()
SANTANDER_CHECKING_CARTOLA_ACCOUNT: str = _ORGANIZE_IDENTIFIERS["santander_checking_cartola_account"]
SANTANDER_LINEA_CREDITO_ACCOUNT: str = _ORGANIZE_IDENTIFIERS["santander_linea_credito_account"]
# The tracked cuenta vista: a cuenta vista cartola of any other account not ignored below fails the run.
SANTANDER_CUENTA_VISTA_ACCOUNT: str = account_digits(_ORGANIZE_IDENTIFIERS["santander_cuenta_vista_account"])
# Optional: printed account numbers (`0-000-00-00002-2` form) whose cartolas must NOT be imported.
# Santander keeps mailing a monthly cartola for a dormant account; it is parked in
# `cartolas-otras-cuentas/`. Absent key = ignore nothing.
IGNORED_CARTOLA_ACCOUNTS: set[str] = {
    str(a).strip()
    for a in _ORGANIZE_IDENTIFIERS.get("santander_ignored_cartola_accounts", [])
    if str(a).strip()
}


def is_ignored_cartola_account(account: str | None) -> bool:
    """Ignored accounts compare by digits, like every other configured account id."""
    digits = account_digits(account)
    return bool(digits) and digits in {account_digits(a) for a in IGNORED_CARTOLA_ACCOUNTS}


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
    return sorted(inbox.glob("*.pdf")) if inbox.is_dir() else []


def peek_last4(text: str) -> str | None:
    m = re.search(r"X{4}\s*X{4}\s*X{4}\s*(\d{4})", text, re.I)
    if m:
        return m.group(1)
    m2 = re.search(r"XXXXXXXXXXXX(\d{4})", text, re.I)
    return m2.group(1) if m2 else None


def ensure_cc_pdf_readable(path: Path, *, dry_run: bool) -> str | None:
    """Decrypt with qpdf when needed; return error message if text is still unreadable."""
    load_repo_dotenv()
    if dry_run:
        if is_readable_cc_statement_text(peek_pdf_text(path)):
            return None
        if pdf_is_encrypted(path):
            return (
                f"{path.name}: encrypted — {encrypted_password_env_hint()} and re-run "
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
            return f"{path.name}: encrypted — {encrypted_password_env_hint()} in .env and re-run"
        return f"{path.name}: {detail}"
    return None


def peek_meta(path: Path, issuer: str) -> tuple[str | None, bool, str | None]:
    """(close ISO date, international, card last4) of a card statement of `issuer`, from its text."""
    text = peek_pdf_text(path)
    if issuer == ISSUER_BCI:
        iso, last4 = peek_bci_lider_meta(text)
        return iso, False, last4
    if not is_readable_cc_statement_text(text):
        return None, False, None
    upper = text.upper()
    intl = "ESTADO DE CUENTA INTERNACIONAL" in upper or (
        "INTERNACIONAL" in upper and "MONTO US$" in upper
    )
    last4 = peek_last4(text)
    m_period = re.search(
        r"PER[IÍ]ODO\s+FACTURADO[^\d]*(\d{2}/\d{2}/\d{4})[^\d]*(\d{2}/\d{2}/\d{4})",
        text,
        re.I,
    )
    if m_period:
        iso = parse_dd_mm_yy_to_iso(m_period.group(2))
        if iso:
            return iso, intl, last4
    m_stmt = re.search(
        r"FECHA\s+ESTADO\s+DE\s+CUENTA[^\d]*(\d{2}/\d{2}/\d{4})",
        text,
        re.I,
    )
    if m_stmt:
        iso = parse_dd_mm_yy_to_iso(m_stmt.group(1))
        if iso:
            return iso, intl, last4
    m_pay = re.search(r"PAGAR\s+HASTA\s+(\d{2}/\d{2}/\d{4})", text, re.I)
    if m_pay:
        iso = parse_dd_mm_yy_to_iso(m_pay.group(1))
        if iso:
            return iso, intl, last4
    lines = [ln.strip() for ln in text.splitlines()]
    for i, ln in enumerate(lines):
        if "FECHA ESTADO" in ln.upper():
            for j in range(i + 1, min(i + 10, len(lines))):
                cand = lines[j].replace(" ", "")
                m = re.match(r"^(\d{2})/(\d{2})/(\d{4})$", cand)
                if m:
                    return parse_dd_mm_yy_to_iso(m.group(0)), intl, last4
    for ln in lines:
        m = re.match(r"^(\d{2}/\d{2}/\d{4})$", ln)
        if m:
            iso = parse_dd_mm_yy_to_iso(m.group(1))
            if iso:
                return iso, intl, last4
    return None, intl, last4


# Fewer letters than this is a scan or an empty page: it may still be a statement, so it goes
# through the qpdf repair before it is refused.
_MIN_READABLE_LETTERS = 40


def has_readable_text(text: str | None) -> bool:
    return text is not None and len(re.findall(r"[^\W\d_]", text)) >= _MIN_READABLE_LETTERS


def filed_issuer_mismatch(name: str, issuer: str, last4: str) -> str | None:
    """
    The parser reads a filed statement's issuer from its card (`card_group_for_pdf_name`: a last4 in
    `cc_cards.LIDER_FILENAME_LAST4S` is Lider's), so the fetcher's issuer and that list must agree
    before the file is filed: a Lider card missing from the list would be parsed as Santander, a
    Santander card in it as Lider. The error names the `cc-cards.json` key to fix.
    """
    in_lider_list = last4 in cc_cards.LIDER_FILENAME_LAST4S
    if issuer == ISSUER_BCI and not in_lider_list:
        return (
            f"{name}: a Lider statement of card ·{last4}, which is not in `lider_filename_last4s` of "
            "cfraser/cc-cards.json — add it there (left in the inbox)"
        )
    if issuer != ISSUER_BCI and in_lider_list:
        return (
            f"{name}: a Santander statement of card ·{last4}, which `lider_filename_last4s` of "
            "cfraser/cc-cards.json lists as a Lider card — fix that list (left in the inbox)"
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
        iso, intl, last4 = peek_meta(p, issuer)
        if not iso:
            errors.append(f"{p.name}: no statement date in its text")
            continue
        if not last4:
            errors.append(f"{p.name}: no card last4 in its text")
            continue
        issuer_err = filed_issuer_mismatch(p.name, issuer, last4)
        if issuer_err:
            errors.append(issuer_err)
            continue
        doc_type = "estado de cuenta tarjeta usd" if intl else "estado de cuenta tarjeta"
        dest = cc_dest_path(CC_DIR, last4, intl, f"{iso} {doc_type} {last4}")
        if dest.exists():
            move_inbox_duplicate(
                p,
                dry_run=dry_run,
                reason=f"{dest.relative_to(CFRASER)} already exists ({'usd' if intl else 'clp'})",
            )
            continue
        print(f"{p.name} -> {dest.relative_to(CFRASER)}")
        if not dry_run:
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.move(str(p), str(dest))
        record_inbox_filed("credit_card_pdfs", dest, p)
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
    File inbox cuenta vista cartolas (`C_MATICA_…`) by their printed header: the tracked account →
    `cartolas-cuenta-vista/`, an ignored one → `cartolas-otras-cuentas/`, any other account → error,
    left in the inbox. A «sin movimientos» cartola on file is replaced by the same period's cartola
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
        if account_digits(pdf_account) != SANTANDER_CUENTA_VISTA_ACCOUNT:
            # Left in the inbox: an unknown account is a configuration question, not a guess.
            _RUN_ERRORS.append(
                f"{p.name}: cuenta vista cartola of account {masked_account(pdf_account)}, which is neither "
                "santander_cuenta_vista_account nor in santander_ignored_cartola_accounts — fix "
                "organize-identifiers.json or add the account to santander_ignored_cartola_accounts"
            )
            continue
        stem = f"{hasta} cartola cuenta vista{cartola_no_suffix(cartola_no)}"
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
    Decrypt, in place, every inbox PDF `pdftotext` cannot open, with the configured statement
    passwords (Santander encrypts cartolas as well as card statements; the Lider statement too).
    Classification and every downstream parser read the decrypted text. A PDF no password opens is
    left for the card pass, which refuses it naming the password variables. A dry run decrypts
    nothing (and so cannot classify an encrypted attachment).
    """
    if dry_run or not qpdf_available():
        return 0
    load_repo_dotenv()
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

    - the configured cuenta corriente, in pesos → `cartolas-cuenta-corriente/`
    - the configured línea de crédito → `cartolas-linea-credito/`
    - an ignored account → `cartolas-otras-cuentas/` (as `file_ignored_account_cartola`)
    - a foreign-currency cuenta corriente («ME») → `cartolas-otras-cuentas/`, reported
    - any other peso cuenta corriente or línea de crédito → error, left in the inbox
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
        digits = account_digits(account)
        if is_ignored_cartola_account(account):
            moved += file_ignored_account_cartola(p, hasta, account, dry_run=dry_run)
            continue
        if product == CARTOLA_PRODUCT_CHECKING_FOREIGN:
            # A foreign-currency cuenta corriente has no cartola importer: parked, reported, never imported.
            moved += park_untracked_account_cartola(p, hasta, "cuenta corriente me", account, cartola_no, dry_run=dry_run)
            continue
        if product == CARTOLA_PRODUCT_CHECKING and digits == account_digits(SANTANDER_CHECKING_CARTOLA_ACCOUNT):
            folder, stem, manifest = CART_DIR, f"{hasta} cartola cuenta corriente{cartola_no_suffix(cartola_no)}", "checking_pdfs"
        elif product == CARTOLA_PRODUCT_LINEA_CREDITO and digits == account_digits(SANTANDER_LINEA_CREDITO_ACCOUNT):
            folder, stem, manifest = LINEA_DIR, f"{hasta} cartola linea credito{cartola_no_suffix(cartola_no)}", None
        else:
            key = {
                CARTOLA_PRODUCT_CHECKING: "santander_checking_cartola_account",
                CARTOLA_PRODUCT_LINEA_CREDITO: "santander_linea_credito_account",
                CARTOLA_PRODUCT_CUENTA_VISTA: "santander_cuenta_vista_account",
            }[product]
            errors.append(
                f"{p.name}: {product} cartola of account {masked_account(account)}, which is neither {key} "
                "nor in santander_ignored_cartola_accounts — fix organize-identifiers.json or add the "
                "account to santander_ignored_cartola_accounts (left in the inbox)"
            )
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
    load_repo_dotenv()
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
    manifest_path = Path(args.manifest) if args.manifest else None
    n_decrypted = decrypt_inbox_pdfs(args.dry_run)
    n_vista = organize_cuenta_vista(args.dry_run)
    n_text_cartolas, cartola_errors = organize_santander_cartolas_by_text(args.dry_run)
    n_cc, cc_errors = organize_credit_card(args.dry_run)
    errors = [*_RUN_ERRORS, *cartola_errors, *cc_errors]
    print(
        f"decrypted: {n_decrypted} file(s); cuenta-vista: {n_vista} file(s); "
        f"cartolas by text: {n_text_cartolas} file(s); credit-card: {n_cc} file(s)"
    )
    for line in _UNTRACKED_PARKED:
        print(f"untracked-account cartola parked (not imported): {line}")
    write_inbox_manifest(manifest_path, errors)
    if errors:
        for err in errors:
            print(f"ERROR: {err}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
