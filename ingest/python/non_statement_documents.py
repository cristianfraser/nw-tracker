#!/usr/bin/env python3
"""Documents the bank mails beside its statements that are not statements (a contract, a product
information sheet, a solvency analysis, an insurance quote): each known template is a named rule,
recognised by its own title lines, listed in `non_statement_templates.json` — the one file a title
is corrected in. There is no catch-all: a document no template matches is not recognised.

And the files a person marked «not a statement» (`cfraser/inbox-not-statements.json`, written by
`npm run mark:not-a-statement -w nw-tracker-ingest`), keyed by the sha256 of their bytes: the inbox
organizer leaves those where they are and no longer reports them.

  npm run mark:not-a-statement -w nw-tracker-ingest -- "<file in cfraser/inbox/>" [more files]
  npm run mark:not-a-statement -w nw-tracker-ingest -- --undo "<file>"
  npm run mark:not-a-statement -w nw-tracker-ingest -- --list
"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
import unicodedata
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional

TEMPLATES_PATH = Path(__file__).resolve().parent / "non_statement_templates.json"

_RE_SLUG = re.compile(r"^[a-z0-9]+(-[a-z0-9]+)*$")


def fold_line(text: str) -> str:
    """A line as titles are compared: no accents, upper case, runs of blanks as one, trimmed."""
    decomposed = unicodedata.normalize("NFD", str(text or ""))
    stripped = "".join(c for c in decomposed if unicodedata.category(c) != "Mn")
    return " ".join(stripped.upper().split())


def load_templates(path: Path = TEMPLATES_PATH) -> List[Dict[str, Any]]:
    """The templates of the data file, checked: a rule and a folder are slugs, a rule is named once,
    and every template has at least one title with letters in it."""
    data = json.loads(path.read_text(encoding="utf-8"))
    templates = data["templates"]
    seen: set[str] = set()
    out: List[Dict[str, Any]] = []
    for t in templates:
        rule, folder = str(t["rule"]), str(t["folder"])
        titles = [fold_line(x) for x in t["titles"]]
        if not _RE_SLUG.match(rule) or not _RE_SLUG.match(folder):
            raise ValueError(f"{path.name}: rule {rule!r} / folder {folder!r} must be lowercase words joined by '-'")
        if rule in seen:
            raise ValueError(f"{path.name}: rule {rule!r} is listed twice")
        seen.add(rule)
        if not titles or any(not re.search(r"[A-Z]", x) for x in titles):
            raise ValueError(f"{path.name}: rule {rule!r} needs at least one title, each with letters")
        out.append({"rule": rule, "folder": folder, "titles": titles, "verified": bool(t.get("verified"))})
    return out


def match_template(text: str, templates: List[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
    """The template whose every title is a whole line of `text`, or None. A text two templates match
    raises: the titles do not tell the documents apart, and filing it under either would be a guess."""
    lines = {fold_line(line) for line in str(text or "").splitlines()}
    lines.discard("")
    hits = [t for t in templates if all(title in lines for title in t["titles"])]
    if len(hits) > 1:
        raise ValueError("its text matches " + " and ".join(repr(t["rule"]) for t in hits) + " of non_statement_templates.json")
    return hits[0] if hits else None


def file_sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def load_not_statements(path: Path) -> Dict[str, Dict[str, Any]]:
    """sha256 → the mark, of every file a person marked «not a statement»; empty without the file."""
    if not path.is_file():
        return {}
    data = json.loads(path.read_text(encoding="utf-8"))
    return dict(data["files"])


def save_not_statements(path: Path, files: Dict[str, Dict[str, Any]]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(json.dumps({"files": dict(sorted(files.items()))}, indent=2) + "\n", encoding="utf-8")
    tmp.replace(path)


def mark_files(state_path: Path, inbox: Path, names: List[str], *, undo: bool, now: str) -> List[str]:
    """Marks (or, with `undo`, unmarks) each named inbox file by the sha256 of its bytes; returns one
    line per file. A name that is no file of the inbox raises before anything is written."""
    paths = [inbox / Path(name).name for name in names]
    missing = [p.name for p in paths if not p.is_file()]
    if missing:
        raise FileNotFoundError(f"not in {inbox}: {', '.join(missing)}")
    files = load_not_statements(state_path)
    lines: List[str] = []
    for p in paths:
        digest = file_sha256(p)
        if undo:
            lines.append(f"{p.name}: {'mark removed' if files.pop(digest, None) else 'was not marked'}")
        elif digest in files:
            lines.append(f"{p.name}: already marked not a statement")
        else:
            files[digest] = {"file": p.name, "marked_at": now}
            lines.append(f"{p.name}: marked not a statement — the inbox organizer leaves it where it is")
    save_not_statements(state_path, files)
    return lines


def main() -> int:
    ap = argparse.ArgumentParser(description="Mark inbox files as not statements, so the inbox organizer stops reporting them.")
    ap.add_argument("files", nargs="*", help="file names in cfraser/inbox/")
    ap.add_argument("--undo", action="store_true", help="remove the mark instead")
    ap.add_argument("--list", action="store_true", help="list the marked files")
    args = ap.parse_args()
    cfraser = Path(__file__).resolve().parent.parent.parent / "cfraser"
    state_path = cfraser / "inbox-not-statements.json"
    if args.list:
        for digest, mark in sorted(load_not_statements(state_path).items(), key=lambda kv: str(kv[1].get("file"))):
            print(f"{mark.get('file')}\t{mark.get('marked_at')}\t{digest}")
        return 0
    if not args.files:
        ap.error("name at least one file of cfraser/inbox/")
    try:
        lines = mark_files(state_path, cfraser / "inbox", args.files, undo=args.undo, now=datetime.now(timezone.utc).isoformat(timespec="seconds"))
    except FileNotFoundError as e:
        print(f"ERROR: {e}", file=sys.stderr)
        return 1
    for line in lines:
        print(line)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
