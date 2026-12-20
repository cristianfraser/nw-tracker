#!/usr/bin/env python3
from __future__ import annotations

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from lider_login_failure import classify_login_failure, login_answer_verdict  # noqa: E402


class ClassifyLoginFailureTest(unittest.TestCase):
    def test_generic_site_error_is_transient(self) -> None:
        text = "Ingresa a tu cuenta en línea Ha ocurrido un error Lo sentimos, el servicio no está disponible"
        self.assertEqual(classify_login_failure(text), "transient")

    def test_wrong_credential_phrasings(self) -> None:
        for text in (
            "Clave incorrecta",
            "Los datos ingresados son incorrectos",
            "RUT o CLAVE incorrectos. Intenta nuevamente",
            "Credenciales inválidas",
            "  La   CLAVE\nes incorrecta ",
        ):
            self.assertEqual(classify_login_failure(text), "wrong_clave", text)

    def test_empty_is_transient(self) -> None:
        self.assertEqual(classify_login_failure(""), "transient")
        self.assertEqual(classify_login_failure("   "), "transient")


class LoginAnswerVerdictTest(unittest.TestCase):
    def test_token_answer_is_accepted(self) -> None:
        answer = {"status": 200, "body": {"access_token": "synthetic", "token_expires_in": 300}}
        self.assertEqual(login_answer_verdict(answer), "accepted")

    def test_no_answer_is_unanswered(self) -> None:
        self.assertEqual(login_answer_verdict(None), "unanswered")

    def test_anything_else_is_answered(self) -> None:
        for answer in (
            {"status": 200, "body": {}},
            {"status": 200, "body": {"access_token": ""}},
            {"status": 401, "body": {"access_token": "synthetic"}},
            {"status": 500, "body": None},
            "unexpected",
        ):
            self.assertEqual(login_answer_verdict(answer), "answered", answer)


if __name__ == "__main__":
    unittest.main()
