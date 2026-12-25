"""Which files are PDFs: a name ending in `.pdf` in any case (`.PDF`, `.Pdf`), as banks and scanners
name them. Every script that picks PDFs out of a folder lists them here, never with `glob("*.pdf")`,
which ignores a file for the case of its extension. `isPdfFileName` (contracts
`formats/pdfFileName.ts`) is the same rule; both assert `server/contracts/data/pdfFileNameCases.json`.
"""
from __future__ import annotations

from pathlib import Path


def is_pdf_name(name: str) -> bool:
    return name.lower().endswith(".pdf")


def pdf_files(folder: Path, *, recursive: bool = False) -> list[Path]:
    """The PDF files of `folder` (of its whole tree with `recursive`), sorted. The folder must exist."""
    entries = folder.rglob("*") if recursive else folder.iterdir()
    return sorted(p for p in entries if is_pdf_name(p.name) and p.is_file())
