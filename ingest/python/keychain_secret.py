"""A secret read from the macOS Keychain.

`security find-generic-password -g` prints the secret on stderr in a form that says whether it is
hexadecimal (`password: "plain"` or `password: 0x70C3B1  "p\\303\\261"`); `-w` prints the bare
hexadecimal digits of a secret with an accent or an «ñ», which read as a password made of those
digits. The same rule as `server/contracts/src/formats/keychainSecret.ts`: both assert
`server/contracts/data/keychainSecretOutputCases.json`.
"""

from __future__ import annotations

import re
import subprocess

_PASSWORD_LINE = re.compile(r"^password: (.*)$", re.MULTILINE)
_HEX = re.compile(r'^0x((?:[0-9A-Fa-f]{2})+)(?: |  ".*")$')
_QUOTED = re.compile(r'^"(.*)"$')


def keychain_secret_from_security_output(stderr: str) -> str:
    """The secret in `security … -g`'s stderr. Raises ValueError, never quoting the output: it holds the secret."""
    m = _PASSWORD_LINE.search(stderr)
    if m is None:
        raise ValueError("security printed no «password:» line")
    line = m.group(1)
    if line == "":
        return ""
    hexed = _HEX.match(line)
    if hexed is not None:
        try:
            return bytes.fromhex(hexed.group(1)).decode("utf-8")
        except UnicodeDecodeError:
            raise ValueError("the Keychain secret is not UTF-8 text") from None
    quoted = _QUOTED.match(line)
    if quoted is None:
        raise ValueError("security's «password:» line is in a form this reader does not know")
    return quoted.group(1)


def keychain_password(service: str, account: str) -> str:
    out = subprocess.run(
        ["security", "find-generic-password", "-s", service, "-a", account, "-g"],
        capture_output=True,
        text=True,
    )
    if out.returncode != 0:
        raise SystemExit(f"Keychain item {service!r} / {account!r} not found (security exited {out.returncode})")
    secret = keychain_secret_from_security_output(out.stderr)
    if not secret:
        raise SystemExit(f"Keychain item {service!r} / {account!r} is empty")
    return secret
