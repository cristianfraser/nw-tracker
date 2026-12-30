#!/usr/bin/env python3
"""Parse staged grocery receipts — e-mail boleta PDFs and photos of paper receipts — into
per-receipt parsed.json files that `import:grocery-receipts` (ingest) sends to the server.

Usage (repo root):
  python3 ingest/python/parse-grocery-receipts.py            # parse new/changed staged receipts
  python3 ingest/python/parse-grocery-receipts.py --check    # parse everything, write nothing
  python3 ingest/python/parse-grocery-receipts.py --force    # re-parse all
  --lider-root DIR / --generic-root DIR                       # override a staging root (tests)

Roots mirror `defaultStagingRoots` in ingest/src/grocery/stagedReceipts.ts:
  * cfraser/lider-boletas/staged/<dir>/Boleta.pdf   — fetch:lider-boletas output (Lider e-mail)
  * cfraser/grocery-receipts/staged/<dir>/meta.json — the generic root; `original_file` names
    the document (PDF or photo). A photo goes through OCR (grocery_receipt_text.py — ocr.json +
    ocr.txt cached beside it; ocr.corrected.txt, when present, is what gets parsed).

The chain is detected from the issuer RUT in the text (grocery_receipt_parse.py) and the
chain's parser is fail-fast (a receipt that does not balance, or whose article count disagrees
with the printed one, is reported with the delta and NOT written).

A receipt that cannot be read fails only itself: its reason goes to `parse-error.json` beside it
(parser version + the text it read), its stale parsed.json is removed, and the other receipts are
parsed and imported. It is not read again while that file describes the current text and parser
(a new `ocr.corrected.txt`, a parser version bump or `--force` reads it again; deleting the file
— the app's «retry» — too). `--report FILE` writes `{new_failures, known_failures}` (each
`{root, dir, error, failure_code}`) for the import command, which lists the new ones as notices.

Exit status = number of staged dirs that are not documents at all (a broken meta.json), or 1 when
the machine cannot read receipts (`ReceiptToolError`: the OCR helper does not build).
"""
from __future__ import annotations

import argparse
import json
import sys
from dataclasses import asdict, dataclass
from pathlib import Path

from cfraser_dir import cfraser_dir

SCRIPT_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPT_DIR))

from grocery_receipt_model import FAILURE_CODES, ReceiptParseError, ReceiptToolError  # noqa: E402
from grocery_receipt_parse import parse_receipt_text  # noqa: E402
from grocery_receipt_text import sha256_text, text_for_document  # noqa: E402

LIDER_ROOT = cfraser_dir() / "lider-boletas" / "staged"
GENERIC_ROOT = cfraser_dir() / "grocery-receipts" / "staged"

# 3 (2026-09): chain registry + `chain`/`text_source`/`ignored_lines` in parsed.json, OCR
# tolerances in the Lider parser, article-count hard check.
# 4 (2026-09-30): the Jumbo parser; chain by issuer name; `#!` directives; nullable
# boleta_number / purchased_at and `purchase_date_source`.
# 5 (2026-12-18): a printed date that names no real day or time fails the receipt (an OCR misread
# such as «04/71/37» was read as month 71).
# 6 (2026-12-18): a failed receipt's parse-error.json carries `failure_code` (a closed list, see
# `FAILURE_CODES` in grocery_receipt_model.py), so a stuck one is re-read once to get its code.
# 7 (2026-12-29): Easy; a Jumbo at the head office's address; a `VUELTO $` whose 0 the OCR lost and a
# promo banner among the totals.
PARSER_VERSION = 7

# A receipt that could not be read: why, and what was read (see the module docstring).
ERROR_FILE = "parse-error.json"


@dataclass(frozen=True)
class StagedDocument:
    root: str  # "lider_email" | "generic"
    dir: Path
    document: Path


def staged_documents(lider_root: Path, generic_root: Path) -> tuple[list[StagedDocument], list[tuple[str, str]]]:
    docs: list[StagedDocument] = []
    errors: list[tuple[str, str]] = []
    if lider_root.is_dir():
        for d in sorted(lider_root.iterdir()):
            pdf = d / "Boleta.pdf"
            if d.is_dir() and pdf.is_file():
                docs.append(StagedDocument("lider_email", d, pdf))
    if generic_root.is_dir():
        for d in sorted(generic_root.iterdir()):
            meta_file = d / "meta.json"
            if not d.is_dir() or not meta_file.is_file():
                continue
            try:
                meta = json.loads(meta_file.read_text())
            except json.JSONDecodeError as e:
                errors.append((d.name, f"meta.json is not valid JSON: {e}"))
                continue
            original = meta.get("original_file")
            if not original or not (d / original).is_file():
                errors.append((d.name, f"meta.json original_file missing or absent on disk: {original!r}"))
                continue
            docs.append(StagedDocument("generic", d, d / original))
    return docs, errors


def current_parse_is_fresh(doc: StagedDocument, text_source: str | None, text_sha: str | None) -> bool:
    out = doc.dir / "parsed.json"
    if not out.is_file():
        return False
    try:
        prev = json.loads(out.read_text())
    except json.JSONDecodeError:
        return False
    if prev.get("parser_version") != PARSER_VERSION:
        return False
    # A PDF's text never changes; an OCR'd photo's text can (a new ocr.corrected.txt, re-OCR),
    # and the provenance label must track which file was parsed even when the bytes agree.
    if prev.get("text_source") in ("ocr", "ocr_corrected"):
        return text_sha is not None and prev.get("text_sha256") == text_sha and prev.get("text_source") == text_source
    return True


def known_failure(doc: StagedDocument, text_source: str | None, text_sha: str | None) -> tuple[str, str] | None:
    """The recorded (reason, code), when parse-error.json describes this text and this parser; else None."""
    f = doc.dir / ERROR_FILE
    if not f.is_file():
        return None
    try:
        prev = json.loads(f.read_text())
    except json.JSONDecodeError:
        return None
    if prev.get("parser_version") != PARSER_VERSION:
        return None
    if prev.get("text_sha256") != text_sha or prev.get("text_source") != text_source:
        return None
    code = prev.get("failure_code")
    if code not in FAILURE_CODES:
        # Written by this parser version, so it names a code; anything else is not a record to trust.
        return None
    return str(prev.get("error") or ""), code


def record_failure(doc: StagedDocument, error: str, code: str, text_source: str | None, text_sha: str | None) -> None:
    payload = {
        "parser_version": PARSER_VERSION,
        "text_source": text_source,
        "text_sha256": text_sha,
        "error": error,
        "failure_code": code,
    }
    tmp = doc.dir / f".{ERROR_FILE}.tmp"
    tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=1) + "\n")
    tmp.replace(doc.dir / ERROR_FILE)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--check", action="store_true", help="parse everything, write nothing")
    ap.add_argument("--force", action="store_true", help="re-parse even when parsed.json is current")
    ap.add_argument("--lider-root", type=Path, default=LIDER_ROOT)
    ap.add_argument("--generic-root", type=Path, default=GENERIC_ROOT)
    ap.add_argument("--report", type=Path, default=None, help="write {new_failures, known_failures} as JSON")
    args = ap.parse_args()

    docs, broken = staged_documents(args.lider_root, args.generic_root)
    new_failures: list[dict] = []
    known_failures: list[dict] = []

    def write_report() -> None:
        if args.report is not None:
            args.report.write_text(json.dumps({"new_failures": new_failures, "known_failures": known_failures}, ensure_ascii=False))

    if not docs and not broken:
        print(f"no staged receipts ({args.lider_root}, {args.generic_root})")
        write_report()
        return 0

    ok = 0
    skipped = 0
    for doc in docs:
        text: str | None = None
        text_source: str | None = None
        text_sha: str | None = None
        try:
            if doc.root == "generic" and doc.document.suffix.lower() != ".pdf":
                # OCR (cached) up front: the freshness check needs the text the parse would see.
                text, text_source = text_for_document(doc.dir, doc.document)
                text_sha = sha256_text(text)
            if not args.force and not args.check and current_parse_is_fresh(doc, text_source, text_sha):
                skipped += 1
                continue
            if text is None:
                text, text_source = text_for_document(doc.dir, doc.document)
                text_sha = sha256_text(text)
            if not args.force and not args.check:
                known = known_failure(doc, text_source, text_sha)
                if known is not None:
                    known_failures.append({"root": doc.root, "dir": doc.dir.name, "error": known[0], "failure_code": known[1]})
                    continue
            parsed = parse_receipt_text(text)
        except ReceiptToolError as e:
            print(f"cannot read receipts on this machine: {e}", file=sys.stderr)
            write_report()
            return 1
        except ReceiptParseError as e:
            error = str(e)
            # A text that could not be read (OCR found nothing) fails the same way every run: the
            # recorded failure is still current, not a new one.
            if not args.force and not args.check and known_failure(doc, text_source, text_sha) == (error, e.code):
                known_failures.append({"root": doc.root, "dir": doc.dir.name, "error": error, "failure_code": e.code})
                continue
            if not args.check:
                stale = doc.dir / "parsed.json"
                if stale.is_file():
                    # The previous parse no longer describes the current text/parser: a stale
                    # parsed.json must not be importable behind a failure (`--skip-parse`).
                    stale.unlink()
                record_failure(doc, error, e.code, text_source, text_sha)
            new_failures.append({"root": doc.root, "dir": doc.dir.name, "error": error, "failure_code": e.code})
            continue
        if parsed.ignored_lines:
            print(f"  note {doc.dir.name}: ignored {len(parsed.ignored_lines)} digit-less line(s): "
                  + " | ".join(repr(l) for l in parsed.ignored_lines[:4]))
        if not args.check:
            payload = asdict(parsed)
            payload["parser_version"] = PARSER_VERSION
            payload["text_source"] = text_source
            payload["text_sha256"] = text_sha
            (doc.dir / "parsed.json").write_text(json.dumps(payload, ensure_ascii=False, indent=1))
            (doc.dir / ERROR_FILE).unlink(missing_ok=True)
        ok += 1

    print(f"parsed ok={ok} skipped={skipped} failed={len(new_failures)} still_failing={len(known_failures)} broken={len(broken)}")
    for f in new_failures:
        print(f"  FAIL {f['dir']}: {f['error']}")
    for f in known_failures:
        print(f"  still failing {f['dir']}: {f['error']}")
    for name, err in broken:
        print(f"  BROKEN {name}: {err}")
    write_report()
    return len(broken)


if __name__ == "__main__":
    sys.exit(main())
