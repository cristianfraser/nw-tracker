"""What `uv.lock` states that the environment running this script does not hold, one line each.

`npm start` and `npm run setup` run it with `.venv/bin/python` (ingest/src/start/machineFacts.ts): an
environment built before a package was added still starts, and only the step that needs the package fails, at night. The
installed packages are compared, not file times: a checkout rewrites the lock's, and `uv sync` leaves
the environment's alone when nothing changes.

A package the lock states under a condition (another platform, another Python) may be absent; one
that is installed must be at a version the lock states.
"""

from __future__ import annotations

import re
import tomllib
from importlib import metadata
from pathlib import Path


def _name(raw: str) -> str:
    return re.sub(r"[-_.]+", "-", raw).lower()


def differences(lock: dict, installed: dict[str, str]) -> list[str]:
    """`installed` maps each package's normalized name to its version."""
    packages: dict[str, list[dict]] = {}
    for package in lock["package"]:
        packages.setdefault(_name(package["name"]), []).append(package)
    roots = [name for name, found in packages.items() if any("virtual" in p["source"] for p in found)]
    if len(roots) != 1:
        raise ValueError(f"uv.lock names {len(roots)} projects, expected one")

    needed: set[str] = set()
    pending = list(roots)
    while pending:
        for package in packages[pending.pop()]:
            for dependency in package.get("dependencies", []):
                name = _name(dependency["name"])
                if "marker" not in dependency and name not in needed:
                    needed.add(name)
                    pending.append(name)

    lines = []
    for name in sorted(set(packages) - set(roots)):
        wanted = " or ".join(p["version"] for p in packages[name])
        if name not in installed:
            if name in needed:
                lines.append(f"{name} {wanted} is missing")
        elif installed[name] not in [p["version"] for p in packages[name]]:
            lines.append(f"{name} is {installed[name]}, not {wanted}")
    return lines


def main() -> None:
    lock = tomllib.loads((Path(__file__).resolve().parent / "uv.lock").read_text(encoding="utf-8"))
    installed = {_name(d.metadata["Name"]): d.version for d in metadata.distributions()}
    for line in differences(lock, installed):
        print(line)


if __name__ == "__main__":
    main()
