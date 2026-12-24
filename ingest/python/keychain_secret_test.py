#!/usr/bin/env python3
"""A Keychain secret read from `security … -g` — synthetic secrets only."""
from __future__ import annotations

import json
import unittest
from pathlib import Path

import keychain_secret

CASES = Path(__file__).resolve().parents[2] / "server" / "contracts" / "data" / "keychainSecretOutputCases.json"


class KeychainSecretTest(unittest.TestCase):
    """Held to the cases the TypeScript reader asserts."""

    def test_the_shared_cases(self) -> None:
        cases = json.loads(CASES.read_text(encoding="utf-8"))["cases"]
        self.assertGreater(len(cases), 5)
        for case in cases:
            with self.subTest(case["why"]):
                if case.get("error"):
                    with self.assertRaises(ValueError):
                        keychain_secret.keychain_secret_from_security_output(case["stderr"])
                else:
                    self.assertEqual(keychain_secret.keychain_secret_from_security_output(case["stderr"]), case["secret"])


if __name__ == "__main__":
    unittest.main()
