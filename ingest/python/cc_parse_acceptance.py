#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Which card-statement parses are accepted.

A parse is **accepted** once the statements import that followed it succeeded: the parser lists
the cache entries a run used (`parse-manifest.json`, beside the CSV it wrote) and the inbox
pipeline, after the import, records them here (`accepted.json`: PDF sha256 → the parser version
that read it). An accepted parse is the record of its statement: the parser serves it whatever its
own version is now, never parses that PDF again (not even with `--force-reparse`) and never
reconciles it again, so a parser edit reaches only the PDFs no accepted parse covers.

  npm run accept:cc-parses -w nw-tracker-ingest                # after a successful import
  npm run accept:cc-parses -w nw-tracker-ingest -- --bootstrap # once: accept the cache as it is
"""
from __future__ import annotations

import hashlib
import json
import os
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional

from cfraser_dir import cfraser_dir

SCRIPT_DIR = Path(__file__).resolve().parent
CFRASER_DIR = cfraser_dir()
PARSE_CACHE_DIR = Path(
    os.environ.get("CC_PARSE_CACHE_DIR", str(CFRASER_DIR / "cc-statements-parsing-output"))
)

def per_pdf_dir(cache_dir: Path) -> Path:
    return cache_dir / "per-pdf"


def accepted_path(cache_dir: Path) -> Path:
    return cache_dir / "accepted.json"


def manifest_path(cache_dir: Path) -> Path:
    return cache_dir / "parse-manifest.json"


def _write_json(path: Path, value: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f"{path.name}.{os.getpid()}.tmp")
    tmp.write_text(json.dumps(value, ensure_ascii=False, indent=1), encoding="utf-8")
    tmp.replace(path)


def file_sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def load_accepted(cache_dir: Path) -> Dict[str, Dict[str, Any]]:
    """PDF sha256 → {parser_version, accepted_at, source_pdf}; empty before the first acceptance."""
    path = accepted_path(cache_dir)
    if not path.is_file():
        return {}
    return dict(json.loads(path.read_text(encoding="utf-8")))


def save_accepted(cache_dir: Path, accepted: Dict[str, Dict[str, Any]]) -> None:
    _write_json(accepted_path(cache_dir), accepted)


def cache_entry_serves(
    entry: Dict[str, Any],
    pdf_hash: str,
    parser_version: str,
    accepted: Dict[str, Dict[str, Any]],
) -> bool:
    """
    Whether a cache entry answers for this PDF: read by the current parser, or accepted as the
    parser version it was read with (an acceptance of another version of the entry does not count).
    """
    if str(entry.get("pdf_sha256") or "") != pdf_hash:
        return False
    entry_version = str(entry.get("parser_version") or "")
    if entry_version == parser_version:
        return True
    return str((accepted.get(pdf_hash) or {}).get("parser_version") or "") == entry_version != ""


def is_accepted(entry: Dict[str, Any], accepted: Dict[str, Dict[str, Any]]) -> bool:
    """Whether a cache entry is the accepted reading of its PDF: `accepted.json` names the parser
    version that made this entry (an acceptance of another version of the entry does not count)."""
    pdf_hash = str(entry.get("pdf_sha256") or "")
    entry_version = str(entry.get("parser_version") or "")
    return entry_version != "" and str((accepted.get(pdf_hash) or {}).get("parser_version") or "") == entry_version


def write_manifest(cache_dir: Path, csv_path: Path, entries: Iterable[Dict[str, str]]) -> None:
    """The cache entries one parser run used, tied to the CSV it wrote."""
    _write_json(
        manifest_path(cache_dir),
        {"csv": str(csv_path), "csv_sha256": file_sha256(csv_path), "entries": list(entries)},
    )


def clear_manifest(cache_dir: Path) -> None:
    path = manifest_path(cache_dir)
    if path.exists():
        path.unlink()


def accept_manifest(cache_dir: Path, now: Optional[datetime] = None) -> int:
    """
    Record the last parser run's entries as accepted. Refuses when the CSV is no longer the one
    that run wrote (the import read something else). Returns how many entries changed.
    """
    path = manifest_path(cache_dir)
    if not path.is_file():
        raise RuntimeError(f"no {path.name} in {cache_dir}: run parse:cc-pdfs first")
    manifest = json.loads(path.read_text(encoding="utf-8"))
    csv_path = Path(manifest["csv"])
    if not csv_path.is_file() or file_sha256(csv_path) != manifest["csv_sha256"]:
        raise RuntimeError(
            f"{csv_path} is not the file the last parser run wrote; nothing accepted (run parse:cc-pdfs again)"
        )
    stamp = (now or datetime.now(timezone.utc)).isoformat(timespec="seconds")
    accepted = load_accepted(cache_dir)
    changed = 0
    for e in manifest["entries"]:
        current = accepted.get(e["pdf_sha256"])
        if current and current.get("parser_version") == e["parser_version"]:
            continue
        accepted[e["pdf_sha256"]] = {
            "parser_version": e["parser_version"],
            "accepted_at": stamp,
            "source_pdf": e["source_pdf"],
        }
        changed += 1
    if changed:
        save_accepted(cache_dir, accepted)
    return changed


def bootstrap_accept_cache(cache_dir: Path, now: Optional[datetime] = None) -> int:
    """
    Accept every cache entry as it is. For the one time acceptance starts on a store whose
    statements were all imported by the pipeline before parses were tracked.
    """
    if accepted_path(cache_dir).is_file():
        raise RuntimeError(f"{accepted_path(cache_dir)} exists: acceptance already started here")
    stamp = (now or datetime.now(timezone.utc)).isoformat(timespec="seconds")
    accepted: Dict[str, Dict[str, Any]] = {}
    for entry_path in sorted(per_pdf_dir(cache_dir).glob("*.json")):
        entry = json.loads(entry_path.read_text(encoding="utf-8"))
        pdf_hash = str(entry.get("pdf_sha256") or "")
        version = str(entry.get("parser_version") or "")
        if pdf_hash != entry_path.stem or not version:
            raise RuntimeError(f"{entry_path} is not a parse cache entry")
        accepted[pdf_hash] = {
            "parser_version": version,
            "accepted_at": stamp,
            "source_pdf": str(entry.get("source_pdf") or ""),
        }
    save_accepted(cache_dir, accepted)
    return len(accepted)


def main(argv: List[str]) -> int:
    try:
        if "--bootstrap" in argv:
            n = bootstrap_accept_cache(PARSE_CACHE_DIR)
            print(f"# accepted the {n} cached parse(s) as they are")
        else:
            n = accept_manifest(PARSE_CACHE_DIR)
            print(f"# accepted parses: {n} new or re-read")
    except RuntimeError as e:
        print(f"# FAIL: {e}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
