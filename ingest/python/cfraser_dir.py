"""The personal-data root (`cfraser/`): `CFRASER_CSV_DIR` when set, else the checkout's own.

The same rule as `resolveCfraserDir` in ingest/src/paths.ts: a run pointed at another folder must
not have its parsers read the checkout's.
"""
from __future__ import annotations

import os
from pathlib import Path


def cfraser_dir() -> Path:
    env = os.environ.get("CFRASER_CSV_DIR", "").strip()
    return Path(env).resolve() if env else Path(__file__).resolve().parent.parent.parent / "cfraser"
