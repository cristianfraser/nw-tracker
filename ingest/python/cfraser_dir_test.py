"""`cfraser_dir`: the checkout's folder unless `CFRASER_CSV_DIR` names another."""
import os
import unittest
from pathlib import Path
from unittest import mock

from cfraser_dir import cfraser_dir

CHECKOUT = Path(__file__).resolve().parents[2] / "cfraser"


class CfraserDirTest(unittest.TestCase):
    def test_unset_or_blank_is_the_checkout(self) -> None:
        for env in ({}, {"CFRASER_CSV_DIR": ""}, {"CFRASER_CSV_DIR": "  "}):
            with mock.patch.dict(os.environ, env, clear=True):
                self.assertEqual(cfraser_dir(), CHECKOUT)

    def test_set_is_that_folder(self) -> None:
        with mock.patch.dict(os.environ, {"CFRASER_CSV_DIR": "/nowhere/else"}, clear=True):
            self.assertEqual(cfraser_dir(), Path("/nowhere/else").resolve())


if __name__ == "__main__":
    unittest.main()
