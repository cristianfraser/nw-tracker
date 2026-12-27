#!/usr/bin/env python3
"""Tests for the inbox organizer: Lider by its fetcher's name, Santander mail by its text, nothing else."""
from __future__ import annotations

import contextlib
import csv
import importlib.util
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

# Synthetic identifiers (never real account/contract numbers — see AGENTS.md fixtures
# convention). Written to a temp JSON and injected via NW_TRACKER_ORGANIZE_IDENTIFIERS
# before the module loads, so tests never depend on cfraser/organize-identifiers.json.
SYNTHETIC_IDENTIFIERS = {
    "santander_checking_cartola_account": "000000012345",
    "santander_linea_credito_account": "001000012345",
    "santander_cuenta_vista_account": "007000000011",
}
_ids_file = tempfile.NamedTemporaryFile("w", suffix=".json", delete=False, encoding="utf-8")
json.dump(SYNTHETIC_IDENTIFIERS, _ids_file)
_ids_file.close()
os.environ["NW_TRACKER_ORGANIZE_IDENTIFIERS"] = _ids_file.name
# Synthetic card registry too — the module imports cc_statement_pdf_paths → cc_cards.
os.environ["NW_TRACKER_CC_CARDS"] = str(
    Path(__file__).resolve().parents[2] / "server" / "src" / "test" / "ccCardsFixture.json"
)

sys.path.insert(0, str(Path(__file__).resolve().parent))
import cc_pdf_qpdf  # noqa: E402
import non_statement_documents as non_statements  # noqa: E402

SCRIPT = Path(__file__).resolve().parent / "organize-cfraser-statement-pdfs.py"
spec = importlib.util.spec_from_file_location("organize_pdfs", SCRIPT)
mod = importlib.util.module_from_spec(spec)
assert spec.loader is not None
sys.modules["organize_pdfs"] = mod
spec.loader.exec_module(mod)


class CardStatementInboxTest(unittest.TestCase):
    def test_collision_skips_duplicate_without_error(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            cc_root = Path(tmp) / "credit-card-statements"
            clp_dir = cc_root / "4141" / "clp"
            inbox = Path(tmp) / "inbox"
            clp_dir.mkdir(parents=True)
            inbox.mkdir()
            iso = "2021-09-22"
            clp_name = f"{iso} estado de cuenta tarjeta 4141.pdf"
            clp_path = clp_dir / clp_name
            clp_path.write_bytes(b"clp-statement")
            inbox_pdf = inbox / "TC_NAC-2295_1.pdf"
            inbox_pdf.write_bytes(b"inbox-pdf")
            old_cc = mod.CC_DIR
            old_resolve = mod.resolve_inbox_dir
            old_cfraser = mod.CFRASER
            try:
                mod.CFRASER = Path(tmp)
                mod.CC_DIR = cc_root
                mod.resolve_inbox_dir = lambda: inbox
                with mock.patch.object(mod, "ensure_cc_pdf_readable", return_value=None):
                    with mock.patch.object(
                        mod,
                        "statement_header_of",
                        return_value=({"period_to": "22/09/2021", "card_last4": "4141"}, False),
                    ), mock.patch.object(mod, "pdftotext_layout", return_value=None), mock.patch.object(
                        mod, "_CLAIMED_THIS_RUN", set()
                    ):
                        moved, errors = mod.organize_credit_card(False)
            finally:
                mod.CC_DIR = old_cc
                mod.resolve_inbox_dir = old_resolve
                mod.CFRASER = old_cfraser
            self.assertEqual(moved, 0)
            self.assertEqual(errors, [])
            dup = inbox / "duplicates" / inbox_pdf.name
            self.assertTrue(dup.is_file(), "inbox duplicate archived under inbox/duplicates/")
            self.assertFalse(inbox_pdf.exists())

    def test_usd_classified_from_pdf_text(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            cc_root = Path(tmp) / "credit-card-statements"
            usd_dir = cc_root / "4141" / "usd"
            inbox = Path(tmp) / "inbox"
            usd_dir.mkdir(parents=True)
            inbox.mkdir()
            iso = "2021-09-22"
            inbox_pdf = inbox / "TC_NAC-2295_1.pdf"
            inbox_pdf.write_bytes(b"usd-statement")
            old_cc = mod.CC_DIR
            old_resolve = mod.resolve_inbox_dir
            old_cfraser = mod.CFRASER
            try:
                mod.CFRASER = Path(tmp)
                mod.CC_DIR = cc_root
                mod.resolve_inbox_dir = lambda: inbox
                with mock.patch.object(mod, "ensure_cc_pdf_readable", return_value=None):
                    with mock.patch.object(
                        mod,
                        "statement_header_of",
                        return_value=({"period_to": "22/09/2021", "card_last4": "4141"}, True),
                    ), mock.patch.object(mod, "pdftotext_layout", return_value=None), mock.patch.object(
                        mod, "_CLAIMED_THIS_RUN", set()
                    ):
                        moved, errors = mod.organize_credit_card(False)
            finally:
                mod.CC_DIR = old_cc
                mod.resolve_inbox_dir = old_resolve
                mod.CFRASER = old_cfraser
            usd_dest = usd_dir / f"{iso} estado de cuenta tarjeta usd 4141.pdf"
            self.assertEqual(errors, [])
            self.assertTrue(usd_dest.is_file())
            self.assertFalse(inbox_pdf.exists())
            self.assertGreaterEqual(moved, 1)

    def test_vista_sin_movimientos_replaced_by_incoming_with_movements(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            vista = Path(tmp) / "cartolas-cuenta-vista"
            inbox = Path(tmp) / "inbox"
            vista.mkdir(parents=True)
            inbox.mkdir()
            dest = vista / "2024-04-30 cartola cuenta vista.pdf"
            dest.write_bytes(b"old-empty")
            incoming = inbox / "C_MATICA_ONDEM-1_2.pdf"
            incoming.write_bytes(b"new-with-movements")
            old_vista = mod.VISTA_DIR
            old_resolve = mod.resolve_inbox_dir
            old_cfraser = mod.CFRASER
            try:
                mod.CFRASER = Path(tmp)
                mod.VISTA_DIR = vista
                mod.resolve_inbox_dir = lambda: inbox
                with mock.patch.object(
                    mod, "peek_cuenta_vista_meta", return_value=("2024-04-30", None)
                ):
                    with mock.patch.object(mod, "peek_cartola_pdf_account", return_value="0-070-00-00001-1"), mock.patch.object(
                        mod, "_CLAIMED_THIS_RUN", set()
                    ), mock.patch.object(
                        mod,
                        "incoming_vista_cartola_replaces_dest",
                        side_effect=lambda existing, inc: existing == dest and inc == incoming,
                    ):
                        moved = mod.organize_cuenta_vista(False)
            finally:
                mod.VISTA_DIR = old_vista
                mod.resolve_inbox_dir = old_resolve
                mod.CFRASER = old_cfraser
            self.assertEqual(moved, 1)
            self.assertTrue(dest.is_file())
            self.assertFalse(incoming.exists())
            self.assertEqual(dest.read_bytes(), b"new-with-movements")





def _cartola_text(heading: str, account: str, number: str, desde: str, hasta: str) -> str:
    """Synthetic `pdftotext -layout` header of a cartola mailed since October 2026."""
    return (
        f"{' ' * 80}{heading}\n"
        "    VITEST PERSON\n"
        f"{' ' * 80}{account} 009 00000000\n"
        f"    vitest@example.com{' ' * 60}CARTOLA          DESDE             HASTA              PAGINA\n"
        f"{' ' * 56}0323-M-C-01\n"
        f"{' ' * 84}{number}          {desde}        {hasta}          1 de 1\n"
        "                    DETALLE DE MOVIMIENTOS                                   SALDOS DIARIOS\n"
    )


class MailedCartolaByTextTest(unittest.TestCase):
    """Attachment names without account or date (`LCA_CTA_CTE_CRONO-<n>_<m>.pdf`): the text decides."""

    def _run(self, files: dict[str, str], existing: dict[str, str] | None = None):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        inbox = root / "inbox"
        inbox.mkdir()
        for name, text in files.items():
            (inbox / name).write_text(text, encoding="utf-8")
        for rel, text in (existing or {}).items():
            (root / rel).parent.mkdir(parents=True, exist_ok=True)
            (root / rel).write_text(text, encoding="utf-8")
        patches = {
            "CFRASER": root,
            "CART_DIR": root / "cartolas-cuenta-corriente",
            "FOREIGN_CART_DIR": root / "cartolas-cuenta-corriente-me",
            "LINEA_DIR": root / "cartolas-linea-credito",
            "VISTA_DIR": root / "cartolas-cuenta-vista",
            "OTHER_ACCOUNTS_DIR": root / "cartolas-otras-cuentas",
            "CC_DIR": root / "credit-card-statements",
            "DOCUMENTS_DIR": root / "documents",
            "NOT_STATEMENTS_PATH": root / "inbox-not-statements.json",
            "load_templates": lambda: SYNTHETIC_TEMPLATES,
            "resolve_inbox_dir": lambda: inbox,
            "pdftotext_layout": lambda path: Path(path).read_text(encoding="utf-8"),
            "_CLAIMED_THIS_RUN": set(),
            # Stored as digits: compared by digits with the printed `0-070-00-00009-9`.
            "_ORGANIZE_IDENTIFIERS": {**SYNTHETIC_IDENTIFIERS, "santander_ignored_cartola_accounts": ["007000000099"]},
        }
        saved = {k: getattr(mod, k) for k in patches}
        for k, v in patches.items():
            setattr(mod, k, v)
        mod.reset_inbox_manifest()
        try:
            moved, errors = mod.organize_santander_cartolas_by_text(False)
            moved_cc, cc_errors = mod.organize_credit_card(False)
            manifest = {k: list(v) for k, v in mod._INBOX_MANIFEST.items()}
        finally:
            for k, v in saved.items():
                setattr(mod, k, v)
        return root, inbox, moved, errors, moved_cc, cc_errors, manifest

    def test_tracked_peso_checking_cartola_filed_under_its_printed_period(self) -> None:
        text = _cartola_text("CUENTA CORRIENTE ML", "0-000-00-01234-5", "116", "31/08/2026", "30/09/2026")
        root, inbox, moved, errors, moved_cc, cc_errors, manifest = self._run(
            {"LCA_CTA_CTE_CRONO-11_444444.pdf": text}
        )
        self.assertEqual((moved, errors, moved_cc, cc_errors), (1, [], 0, []))
        dest = root / "cartolas-cuenta-corriente" / "2026-09-30 cartola cuenta corriente 116.pdf"
        self.assertTrue(dest.is_file())
        self.assertEqual(manifest["checking_pdfs"], ["cartolas-cuenta-corriente/2026-09-30 cartola cuenta corriente 116.pdf"])

    def test_foreign_checking_cartola_filed_for_import_and_ignored_when_its_account_is(self) -> None:
        text = _cartola_text("CUENTA CORRIENTE ME", "0-051-00-00000-1", "1", "20/10/2024", "30/10/2026")
        ignored = _cartola_text("CUENTA CORRIENTE ME", "0-070-00-00009-9", "1", "20/10/2024", "30/10/2026")
        root, inbox, moved, errors, moved_cc, cc_errors, manifest = self._run({"cartola-1.pdf": text, "cartola-2.pdf": ignored})
        self.assertEqual((moved, errors, moved_cc, cc_errors), (2, [], 0, []))
        filed = "cartolas-cuenta-corriente-me/2026-10-30 cartola cuenta corriente me 00000 1.pdf"
        self.assertTrue((root / filed).is_file())
        self.assertEqual((manifest["foreign_checking_pdfs"], manifest["checking_pdfs"]), ([filed], []))
        self.assertTrue((root / "cartolas-otras-cuentas" / "2026-10-30 cartola cuenta 00009.pdf").is_file())

    def test_a_cartola_of_another_account_is_filed_with_its_number_in_the_name(self) -> None:
        checking = _cartola_text("CUENTA CORRIENTE ML", "0-000-00-05555-1", "7", "31/08/2026", "30/09/2026")
        linea = _cartola_text("CTA CTE CREDITO", "0-010-00-09999-9", "4", "31/12/2025", "28/01/2026")
        root, _inbox, moved, errors, _mcc, cc_errors, manifest = self._run({"LCA_CTA_CTE_CRONO-1_1.pdf": checking, "LCA_CTA_CTE_X-1_2.pdf": linea})
        self.assertEqual((moved, errors, cc_errors), (2, [], []))
        self.assertEqual(manifest["checking_pdfs"], ["cartolas-cuenta-corriente/2026-09-30 cartola cuenta corriente 05555 7.pdf"])
        self.assertTrue((root / "cartolas-linea-credito" / "2026-01-28 cartola linea credito 09999 4.pdf").is_file())

    def test_fetcher_disambiguated_name_is_classified_by_text(self) -> None:
        text = _cartola_text("CUENTA CORRIENTE ML", "0-000-00-01234-5", "117", "30/09/2026", "30/10/2026")
        root, _inbox, moved, errors, *_rest = self._run({"2026-10-28_ab12cd34_LCA_CTA_CTE_CRONO-11_444444.pdf": text})
        self.assertEqual((moved, errors), (1, []))
        self.assertTrue((root / "cartolas-cuenta-corriente" / "2026-10-30 cartola cuenta corriente 117.pdf").is_file())

    def test_linea_credito_cartola_by_text(self) -> None:
        text = _cartola_text("CTA CTE CREDITO", "0-010-00-01234-5", "4", "31/12/2025", "28/01/2026")
        root, *_rest = self._run({"LCA_CTA_CTE_X-1_2.pdf": text})
        self.assertTrue((root / "cartolas-linea-credito" / "2026-01-28 cartola linea credito 4.pdf").is_file())

    def test_ignored_account_parked_as_before(self) -> None:
        text = _cartola_text("CUENTA CORRIENTE ML", "0-070-00-00009-9", "3", "31/08/2026", "30/09/2026")
        root, _inbox, moved, errors, *_rest = self._run({"LCA_CTA_CTE_CRONO-2_3.pdf": text})
        self.assertEqual((moved, errors), (1, []))
        self.assertTrue((root / "cartolas-otras-cuentas" / "2026-09-30 cartola cuenta 00009.pdf").is_file())

    def test_same_cartola_mailed_again_goes_to_inbox_duplicates(self) -> None:
        text = _cartola_text("CUENTA CORRIENTE ML", "0-000-00-01234-5", "116", "31/08/2026", "30/09/2026")
        root, inbox, moved, errors, _mcc, cc_errors, manifest = self._run(
            {"LCA_CTA_CTE_CRONO-99_1.pdf": text},
            existing={"cartolas-cuenta-corriente/2026-09-30 cartola cuenta corriente 116.pdf": text},
        )
        self.assertEqual((moved, errors, cc_errors), (1, [], []))
        self.assertTrue((inbox / "duplicates" / "LCA_CTA_CTE_CRONO-99_1.pdf").is_file())
        self.assertEqual(manifest["checking_pdfs"], [])

    def test_cartola_without_printed_header_fails_loudly(self) -> None:
        text = (
            "CUENTA CORRIENTE ML\n0-000-00-01234-5\nDETALLE DE MOVIMIENTOS\n"
            "01/09 Agustinas Traspaso 12.345 987.654\n"
        )
        _root, inbox, moved, errors, _mcc, cc_errors, _m = self._run({"LCA_CTA_CTE_CRONO-5_6.pdf": text})
        self.assertEqual(moved, 0)
        self.assertEqual(len(errors), 1)
        self.assertIn("header", errors[0])
        self.assertEqual(cc_errors, [], "the card pass does not refuse the same file a second time")
        self.assertTrue((inbox / "LCA_CTA_CTE_CRONO-5_6.pdf").is_file(), "left in the inbox")


class DecryptInboxTest(unittest.TestCase):
    def test_decrypts_only_what_pdftotext_cannot_open_and_never_on_a_dry_run(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            inbox = Path(tmp)
            (inbox / "TC_NAC-1_2.pdf").write_bytes(b"locked")
            (inbox / "readable.pdf").write_bytes(b"open")
            calls: list[tuple[str, str]] = []
            with mock.patch.object(mod, "resolve_inbox_dir", return_value=inbox), mock.patch.object(
                mod, "qpdf_available", return_value=True
            ), mock.patch.object(
                mod, "pdftotext_layout", side_effect=lambda p: None if Path(p).read_bytes() == b"locked" else "text"
            ), mock.patch.object(mod, "pdf_is_encrypted", return_value=True), mock.patch.object(
                mod, "statement_pdf_passwords_to_try", return_value=["wrong", "right"]
            ), mock.patch.object(
                cc_pdf_qpdf,
                "try_qpdf_decrypt_with_password",
                side_effect=lambda p, pw: (calls.append((Path(p).name, pw)) or (pw == "right", "x")),
            ):
                self.assertEqual(mod.decrypt_inbox_pdfs(True), 0)
                self.assertEqual(calls, [])
                self.assertEqual(mod.decrypt_inbox_pdfs(False), 1)
            self.assertEqual(calls, [("TC_NAC-1_2.pdf", "wrong"), ("TC_NAC-1_2.pdf", "right")])


class VistaConfiguredAccountTest(unittest.TestCase):
    def _run(self, configured: str, printed: str):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        inbox = root / "inbox"
        inbox.mkdir()
        pdf = inbox / "C_MATICA_ONDEM-1_2.pdf"
        pdf.write_bytes(b"vista")
        patches = {
            "CFRASER": root,
            "VISTA_DIR": root / "cartolas-cuenta-vista",
            "OTHER_ACCOUNTS_DIR": root / "cartolas-otras-cuentas",
            "resolve_inbox_dir": lambda: inbox,
            "_ORGANIZE_IDENTIFIERS": {"santander_cuenta_vista_account": configured, "santander_ignored_cartola_accounts": ["007000000099"]},
            "_CLAIMED_THIS_RUN": set(),
            "_RUN_ERRORS": [],
        }
        saved = {k: getattr(mod, k) for k in patches}
        for k, v in patches.items():
            setattr(mod, k, v)
        try:
            with mock.patch.object(mod, "peek_cuenta_vista_meta", return_value=("2026-09-30", None)), mock.patch.object(
                mod, "peek_cartola_pdf_account", return_value=printed
            ):
                moved = mod.organize_cuenta_vista(False)
            errors = list(mod._RUN_ERRORS)
        finally:
            for k, v in saved.items():
                setattr(mod, k, v)
        return root, pdf, moved, errors

    def test_configured_vista_is_filed(self) -> None:
        root, pdf, moved, errors = self._run("007000000011", "0-070-00-00001-1")
        self.assertEqual((moved, errors), (1, []))
        self.assertTrue((root / "cartolas-cuenta-vista" / "2026-09-30 cartola cuenta vista.pdf").is_file())

    def test_other_vista_account_is_filed_with_its_number_in_the_name(self) -> None:
        root, _pdf, moved, errors = self._run("007000000011", "0-070-00-00005-5")
        self.assertEqual((moved, errors), (1, []))
        self.assertTrue((root / "cartolas-cuenta-vista" / "2026-09-30 cartola cuenta vista 00005.pdf").is_file())

    def test_ignored_vista_compared_by_digits_is_parked(self) -> None:
        root, _pdf, moved, errors = self._run("007000000011", "0-070-00-00009-9")
        self.assertEqual((moved, errors), (1, []))
        self.assertTrue((root / "cartolas-otras-cuentas" / "2026-09-30 cartola cuenta 00009.pdf").is_file())


def _text_pdf(path: Path, lines: list[str]) -> None:
    """A one-page PDF whose text layer is `lines` (plain ASCII), for the real pdftotext / qpdf."""
    content = "BT /F1 11 Tf 40 780 Td 14 TL " + " ".join(f"({ln}) Tj T*" for ln in lines) + " ET"
    objs = [
        "<< /Type /Catalog /Pages 2 0 R >>",
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
        f"<< /Length {len(content)} >>\nstream\n{content}\nendstream",
        "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ]
    out = b"%PDF-1.4\n"
    offsets = []
    for i, obj in enumerate(objs, 1):
        offsets.append(len(out))
        out += f"{i} 0 obj\n{obj}\nendobj\n".encode()
    xref = len(out)
    out += f"xref\n0 {len(objs) + 1}\n0000000000 65535 f \n".encode()
    out += b"".join(f"{o:010d} 00000 n \n".encode() for o in offsets)
    out += f"trailer\n<< /Size {len(objs) + 1} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(out)


def _encrypted_pdf(path: Path, lines: list[str], password: str) -> None:
    plain = path.with_name(f"plain-{path.name}")
    _text_pdf(plain, lines)
    subprocess.run(["qpdf", "--encrypt", password, f"{password}-owner", "256", "--", str(plain), str(path)], check=True)
    plain.unlink()


# Synthetic templates: the mechanism is tested apart from the real title strings.
SYNTHETIC_TEMPLATES = [
    {"rule": "demo-contract", "folder": "contratos-demo", "titles": ["CONTRATO SINTETICO DE DEMOSTRACION"], "verified": True},
    {"rule": "demo-sheet", "folder": "hojas-demo", "titles": ["HOJA SINTETICA", "RESUMEN DE DEMOSTRACION"], "verified": True},
]

NEWSLETTER = [
    "Novedades de tu banco",
    "Conoce los nuevos beneficios de este mes en restaurantes y viajes",
    "Seguro de vida y salud con descuento para clientes",
]
CARD_STATEMENT = [
    "ESTADO DE CUENTA NACIONAL DE TARJETA DE CREDITO",
    "NUMERO DE TARJETA XXXX XXXX XXXX 4141",
    "PERIODO FACTURADO 31/08/2026 30/09/2026",
    "PAGAR HASTA 15/10/2026",
]


LIDER_STATEMENT = [
    "ESTADO DE CUENTA TARJETA DE CREDITO",
    "Numero tarjeta XXXXXXXXXXXX4343",
    "MONTO TOTAL FACTURADO $ 10.000",
    "Desde Hasta 27/09/2026 26/10/2026 10/11/2026",
    "Periodo Facturado Pagar Hasta",
]


@unittest.skipUnless(shutil.which("pdftotext") and shutil.which("qpdf"), "needs poppler and qpdf")
class InboxRunTest(unittest.TestCase):
    """The whole run over real PDFs: the issuer from the fetcher's name, and nothing left unplaced quietly."""

    def _run(self, build, *, dry_run: bool = False, passwords=("synthetic-wrong-1", "synthetic-wrong-2")):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        inbox = root / "inbox"
        inbox.mkdir()
        build(root, inbox)
        manifest_path = root / "manifest.json"

        def layout_text(path):
            # Cartola fixtures are text files standing in for `pdftotext -layout`; PDFs are read for real.
            raw = Path(path).read_bytes()
            if not raw.startswith(b"%PDF"):
                return raw.decode("utf-8")
            proc = subprocess.run(["pdftotext", "-layout", str(path), "-"], capture_output=True, text=True)
            return proc.stdout if proc.returncode == 0 else None

        patches = {
            "CFRASER": root,
            "CART_DIR": root / "cartolas-cuenta-corriente",
            "FOREIGN_CART_DIR": root / "cartolas-cuenta-corriente-me",
            "LINEA_DIR": root / "cartolas-linea-credito",
            "VISTA_DIR": root / "cartolas-cuenta-vista",
            "OTHER_ACCOUNTS_DIR": root / "cartolas-otras-cuentas",
            "CC_DIR": root / "credit-card-statements",
            "DOCUMENTS_DIR": root / "documents",
            "NOT_STATEMENTS_PATH": root / "inbox-not-statements.json",
            "load_templates": lambda: SYNTHETIC_TEMPLATES,
            "resolve_inbox_dir": lambda: inbox,
            "pdftotext_layout": layout_text,
            "statement_pdf_passwords_to_try": lambda path: list(passwords),
        }
        saved = {k: getattr(mod, k) for k in patches}
        for k, v in patches.items():
            setattr(mod, k, v)
        argv = ["organize", f"--manifest={manifest_path}", *(["--dry-run"] if dry_run else [])]
        stderr = io.StringIO()
        try:
            with mock.patch.object(sys, "argv", argv), mock.patch(
                "cc_pdf_qpdf.statement_pdf_passwords_to_try", return_value=["synthetic-wrong-1"]
            ):
                with contextlib.redirect_stderr(stderr), contextlib.redirect_stdout(io.StringIO()):
                    code = mod.main()
        finally:
            for k, v in saved.items():
                setattr(mod, k, v)
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        self.stderr = stderr.getvalue()
        return root, inbox, code, manifest

    def test_a_readable_pdf_no_rule_places_is_named_and_stays_as_mailed_and_the_run_passes(self) -> None:
        mailed: dict[str, bytes] = {}

        def build(root, inbox):
            _text_pdf(inbox / "DOC_NUEVO-1_2.pdf", NEWSLETTER)
            mailed["bytes"] = (inbox / "DOC_NUEVO-1_2.pdf").read_bytes()

        _root, inbox, code, manifest = self._run(build)
        self.assertEqual(code, 0)
        self.assertEqual((inbox / "DOC_NUEVO-1_2.pdf").read_bytes(), mailed["bytes"], "no qpdf rewrite")
        self.assertIn("DOC_NUEVO-1_2.pdf: no rule places it", self.stderr)
        self.assertEqual(len(manifest["errors"]), 1)
        self.assertTrue(manifest["errors"][0].startswith("DOC_NUEVO-1_2.pdf: no rule places it"))
        self.assertEqual(sorted(p.name for p in inbox.iterdir()), ["DOC_NUEVO-1_2.pdf"])

    def test_an_unplaced_pdf_is_listed_with_its_hash_and_reason(self) -> None:
        def build(root, inbox):
            _text_pdf(inbox / "DOC_NUEVO-1_2.pdf", NEWSLETTER)

        _root, inbox, code, manifest = self._run(build)
        self.assertEqual(code, 0)
        self.assertEqual(
            manifest["unplaced"],
            [
                {
                    "file": "DOC_NUEVO-1_2.pdf",
                    "sha256": non_statements.file_sha256(inbox / "DOC_NUEVO-1_2.pdf"),
                    "reason": manifest["errors"][0][len("DOC_NUEVO-1_2.pdf: ") :],
                }
            ],
        )
        self.assertEqual(manifest["acknowledged"], [])

    def test_a_known_non_statement_document_is_filed_aside_and_the_run_passes(self) -> None:
        def build(root, inbox):
            # Its text mentions a credit card, as a contract does: the card pass would call it a
            # statement with no date.
            _text_pdf(inbox / "DOC_CONTRATO-1_2.pdf", ["   Contrato  Sintetico de Demostracion ", "TARJETA DE CREDITO", *NEWSLETTER])
            _text_pdf(inbox / "TC_NAC-1_2.pdf", CARD_STATEMENT)

        root, inbox, code, manifest = self._run(build)
        self.assertEqual(code, 0, self.stderr)
        self.assertTrue((root / "documents" / "contratos-demo" / "DOC_CONTRATO-1_2.pdf").is_file())
        self.assertEqual(list(inbox.glob("*.pdf")), [])
        self.assertEqual(manifest["errors"], [])
        self.assertEqual(len(manifest["credit_card_pdfs"]), 1)

    def test_the_same_document_mailed_again_is_a_duplicate_and_another_with_its_name_is_kept_beside_it(self) -> None:
        contract = ["CONTRATO SINTETICO DE DEMOSTRACION", *NEWSLETTER]

        def build(root, inbox):
            _text_pdf(root / "documents" / "contratos-demo" / "DOC_A-1_2.pdf", contract)
            _text_pdf(inbox / "DOC_A-1_2.pdf", contract)
            _text_pdf(root / "documents" / "contratos-demo" / "DOC_B-1_2.pdf", contract)
            _text_pdf(inbox / "DOC_B-1_2.pdf", [*contract, "ANEXO DOS"])

        root, inbox, code, _manifest = self._run(build)
        self.assertEqual(code, 0, self.stderr)
        self.assertTrue((inbox / "duplicates" / "DOC_A-1_2.pdf").is_file())
        self.assertEqual(
            sorted(p.name for p in (root / "documents" / "contratos-demo").iterdir()),
            ["DOC_A-1_2.pdf", "DOC_B-1_2 (2).pdf", "DOC_B-1_2.pdf"],
        )

    def test_a_document_only_part_of_whose_titles_print_is_not_recognised(self) -> None:
        def build(root, inbox):
            # The two-title template needs both lines; a title inside a longer line is no title.
            _text_pdf(inbox / "DOC_UNO-1_2.pdf", ["HOJA SINTETICA", *NEWSLETTER])
            _text_pdf(inbox / "DOC_DOS-1_2.pdf", ["Segun el CONTRATO SINTETICO DE DEMOSTRACION firmado", *NEWSLETTER])

        root, inbox, code, manifest = self._run(build)
        self.assertEqual(code, 0)
        self.assertFalse((root / "documents").exists())
        self.assertEqual(sorted(u["file"] for u in manifest["unplaced"]), ["DOC_DOS-1_2.pdf", "DOC_UNO-1_2.pdf"])

    def test_a_text_two_templates_match_fails_naming_both_rules(self) -> None:
        def build(root, inbox):
            _text_pdf(inbox / "DOC_AMBOS-1_2.pdf", ["CONTRATO SINTETICO DE DEMOSTRACION", "HOJA SINTETICA", "RESUMEN DE DEMOSTRACION", *NEWSLETTER])

        root, inbox, code, manifest = self._run(build)
        self.assertEqual(code, 0)
        self.assertIn("matches 'demo-contract' and 'demo-sheet'", manifest["errors"][0])
        self.assertTrue((inbox / "DOC_AMBOS-1_2.pdf").is_file())

    def test_a_file_marked_not_a_statement_stays_and_the_run_passes(self) -> None:
        def build(root, inbox):
            _text_pdf(inbox / "DOC_NUEVO-1_2.pdf", NEWSLETTER)
            mark = {"files": {non_statements.file_sha256(inbox / "DOC_NUEVO-1_2.pdf"): {"file": "DOC_NUEVO-1_2.pdf", "marked_at": "2036-01-01T00:00:00.000Z"}}}
            (root / "inbox-not-statements.json").write_text(json.dumps(mark), encoding="utf-8")

        _root, inbox, code, manifest = self._run(build)
        self.assertEqual(code, 0, self.stderr)
        self.assertTrue((inbox / "DOC_NUEVO-1_2.pdf").is_file())
        self.assertEqual(manifest["errors"], [])
        self.assertEqual(manifest["unplaced"], [])
        self.assertEqual(manifest["acknowledged"], ["DOC_NUEVO-1_2.pdf"])

    def test_a_mark_is_of_the_bytes_not_the_name(self) -> None:
        def build(root, inbox):
            _text_pdf(inbox / "DOC_NUEVO-1_2.pdf", NEWSLETTER)
            mark = {"files": {"0" * 64: {"file": "DOC_NUEVO-1_2.pdf", "marked_at": "2036-01-01T00:00:00.000Z"}}}
            (root / "inbox-not-statements.json").write_text(json.dumps(mark), encoding="utf-8")

        _root, _inbox, code, manifest = self._run(build)
        self.assertEqual(code, 0)
        self.assertEqual(len(manifest["unplaced"]), 1)

    def test_a_pdf_no_password_opens_fails_naming_where_the_rut_is(self) -> None:
        _root, inbox, code, _manifest = self._run(
            lambda root, inbox: _encrypted_pdf(inbox / "TC_NAC-9_9.pdf", CARD_STATEMENT, "synthetic-right")
        )
        self.assertEqual(code, 0)
        self.assertTrue((inbox / "TC_NAC-9_9.pdf").is_file())
        self.assertIn("santander-fetch.json", self.stderr)

    def test_an_encrypted_mailed_statement_is_decrypted_and_filed(self) -> None:
        _root, inbox, code, manifest = self._run(
            lambda root, inbox: _encrypted_pdf(inbox / "TC_NAC-9_9.pdf", CARD_STATEMENT, "synthetic-right"),
            passwords=("synthetic-wrong-1", "synthetic-right"),
        )
        self.assertEqual((code, self.stderr), (0, ""))
        self.assertEqual(manifest["credit_card_pdfs"], ["credit-card-statements/4141/clp/2026-09-30 estado de cuenta tarjeta 4141.pdf"])

    def test_the_lider_statement_is_filed_by_its_fetchers_name(self) -> None:
        root, inbox, code, manifest = self._run(
            lambda root, inbox: _text_pdf(inbox / "lider-2026-10-28 155000000.pdf", LIDER_STATEMENT)
        )
        self.assertEqual((code, self.stderr), (0, ""))
        self.assertEqual(manifest["credit_card_pdfs"], ["credit-card-statements/4343/clp/2026-10-26 estado de cuenta tarjeta 4343.pdf"])
        self.assertEqual(mod.inbox_statement_issuer("lider-2026-10-28 155000000.pdf"), mod.ISSUER_BCI)
        self.assertEqual(mod.inbox_statement_issuer("2026-10-28 155000000.pdf"), mod.ISSUER_SANTANDER)
        self.assertEqual(mod.inbox_statement_issuer("TC_NAC-1_2.pdf"), mod.ISSUER_SANTANDER)

    def _lider_run(self, build, registry: Path, *, dry_run: bool = False):
        with mock.patch.object(mod.cc_cards, "CC_CARDS_PATH", registry), mock.patch.object(
            mod.cc_cards, "LIDER_FILENAME_LAST4S", ["4343"]
        ):
            result = self._run(build, dry_run=dry_run)
            return (*result, list(mod.cc_cards.LIDER_FILENAME_LAST4S))

    def test_a_new_lider_card_joins_the_registry_when_its_statement_is_filed(self) -> None:
        lines = [ln.replace("4343", "4344") for ln in LIDER_STATEMENT]
        with tempfile.TemporaryDirectory() as tmp:
            registry = Path(tmp) / "cc-cards.json"
            build = lambda root, inbox: _text_pdf(inbox / "lider-2026-10-28 155000000.pdf", lines)  # noqa: E731
            self.assertEqual(self._lider_run(build, registry, dry_run=True)[4], ["4343"])
            self.assertFalse(registry.exists())
            _root, _inbox, code, manifest, listed = self._lider_run(build, registry)
            self.assertEqual((code, manifest["errors"], listed), (0, [], ["4343", "4344"]))
            self.assertEqual(manifest["credit_card_pdfs"], ["credit-card-statements/4344/clp/2026-10-26 estado de cuenta tarjeta 4344.pdf"])
            self.assertEqual(json.loads(registry.read_text(encoding="utf-8")), {"lider_filename_last4s": ["4344"]})

            registry.write_text(json.dumps({"additional_card_last4s": ["4999"], "lider_filename_last4s": ["4343"]}), encoding="utf-8")
            self._lider_run(build, registry)
            self.assertEqual(
                json.loads(registry.read_text(encoding="utf-8")),
                {"additional_card_last4s": ["4999"], "lider_filename_last4s": ["4343", "4344"]},
            )

    def test_a_lider_statement_of_a_card_with_santander_statements_is_not_filed(self) -> None:
        lines = [ln.replace("4343", "4344") for ln in LIDER_STATEMENT]

        def build(root, inbox):
            (root / "credit-card-statements" / "4344" / "clp").mkdir(parents=True)
            _text_pdf(inbox / "lider-2026-10-28 155000000.pdf", lines)

        with tempfile.TemporaryDirectory() as tmp:
            registry = Path(tmp) / "cc-cards.json"
            _root, inbox, code, manifest, listed = self._lider_run(build, registry)
            self.assertEqual((code, manifest["credit_card_pdfs"], listed), (0, [], ["4343"]))
            self.assertIn("·4344", manifest["errors"][0])
            self.assertTrue((inbox / "lider-2026-10-28 155000000.pdf").is_file())
            self.assertFalse(registry.exists())

    def test_a_santander_statement_of_a_card_listed_as_lider_fails_naming_the_key(self) -> None:
        lines = [ln.replace("4141", "4343") for ln in CARD_STATEMENT]
        _root, inbox, code, manifest = self._run(lambda root, inbox: _text_pdf(inbox / "TC_NAC-1_2.pdf", lines))
        self.assertEqual(code, 0)
        self.assertEqual(manifest["credit_card_pdfs"], [])
        self.assertEqual(len(manifest["errors"]), 1)
        self.assertIn("lider_filename_last4s", manifest["errors"][0])
        self.assertTrue((inbox / "TC_NAC-1_2.pdf").is_file())

    def test_everything_placeable_is_filed_beside_a_file_left_unplaced(self) -> None:
        def build(root, inbox):
            _text_pdf(inbox / "TC_NAC-1_2.pdf", CARD_STATEMENT)
            (inbox / "LCA_CTA_CTE_CRONO-11_444444.pdf").write_text(
                _cartola_text("CUENTA CORRIENTE ML", "0-000-00-01234-5", "116", "31/08/2026", "30/09/2026"), encoding="utf-8"
            )
            _text_pdf(inbox / "DOC_NUEVO-1_2.pdf", NEWSLETTER)

        _root, inbox, code, manifest = self._run(build)
        self.assertEqual(code, 0)
        self.assertEqual(manifest["credit_card_pdfs"], ["credit-card-statements/4141/clp/2026-09-30 estado de cuenta tarjeta 4141.pdf"])
        self.assertEqual(manifest["checking_pdfs"], ["cartolas-cuenta-corriente/2026-09-30 cartola cuenta corriente 116.pdf"])
        self.assertEqual(sorted(p.name for p in inbox.iterdir()), ["DOC_NUEVO-1_2.pdf"])

    def test_a_pdf_named_in_capitals_is_read_like_any_other(self) -> None:
        def build(root, inbox):
            _text_pdf(inbox / "TC_NAC-1_2.PDF", CARD_STATEMENT)
            _text_pdf(inbox / "DOC_NUEVO-1_2.Pdf", NEWSLETTER)

        _root, inbox, code, manifest = self._run(build)
        self.assertEqual(code, 0)
        self.assertEqual(manifest["credit_card_pdfs"], ["credit-card-statements/4141/clp/2026-09-30 estado de cuenta tarjeta 4141.pdf"])
        self.assertEqual([u["file"] for u in manifest["unplaced"]], ["DOC_NUEVO-1_2.Pdf"])
        self.assertEqual(sorted(p.name for p in inbox.iterdir()), ["DOC_NUEVO-1_2.Pdf"])

    def test_an_error_that_names_no_file_left_in_the_inbox_fails_the_run(self) -> None:
        unplaced = [{"file": "DOC.pdf", "sha256": "0" * 64, "reason": "no rule places it"}]
        errors = ["DOC.pdf: no rule places it", "GONE.pdf: moved, then its registry entry could not be written"]
        self.assertEqual(mod.errors_beyond_unplaced(errors, unplaced), [errors[1]])
        self.assertEqual(mod.errors_beyond_unplaced(errors[:1], unplaced), [])

    def test_errors_stay_in_the_inbox(self) -> None:
        def build(root, inbox):
            _text_pdf(inbox / "SCAN-1_2.pdf", [])  # no text layer
            (inbox / "LCA_CTA_CTE_CRONO-5_6.pdf").write_text(
                "CUENTA CORRIENTE ML\n0-000-00-01234-5\nDETALLE DE MOVIMIENTOS\n01/09 Traspaso 12.345 987.654\n", encoding="utf-8"
            )
            _text_pdf(inbox / "TC_NAC-3_4.pdf", ["ESTADO DE CUENTA NACIONAL DE TARJETA DE CREDITO", "sin fecha ni tarjeta impresa"])

        _root, inbox, code, _manifest = self._run(build)
        self.assertEqual(code, 0)
        self.assertEqual(
            sorted(p.name for p in inbox.glob("*.pdf")),
            ["LCA_CTA_CTE_CRONO-5_6.pdf", "SCAN-1_2.pdf", "TC_NAC-3_4.pdf"],
        )
        self.assertEqual(self.stderr.count("UNPLACED:"), 3)
        self.assertNotIn("ERROR:", self.stderr)


# A dollar statement whose close (23/06) and pay-by (10/07) differ, the close on a line of its own
# below its label.
DOLLAR_CLOSE = "2036-06-23 estado de cuenta tarjeta usd 4141.pdf"
DOLLAR_PAY_BY = "2036-07-10 estado de cuenta tarjeta usd 4141.pdf"
DOLLAR_STATEMENT = [
    "ESTADO DE CUENTA INTERNACIONAL",
    "TARJETA DE CREDITO XXXX XXXX XXXX 4141",
    "FECHA ESTADO DE CUENTA",
    "CUPO TOTAL US$ 5.000,00",
    "23/06/2036",
    "PAGAR HASTA 10/07/2036",
    "MONTO US$ 12,50",
    "1. TOTAL OPERACIONES",
    "12,50",
    "05/06/36",
    "TIENDA DEMO",
    "CIUDAD DEMO",
    "GB",
    "10,00",
    "12,50",
    "TOTAL DE COMPRAS Y CARGOS US$ 12,50",
]
PESO_STATEMENT = [
    *CARD_STATEMENT,
    "2. PERIODO ACTUAL",
    "1. TOTAL OPERACIONES $ 10.000",
    "05/09/2026 SANTIAGO TIENDA DEMO $ 10.000",
    "MONTO TOTAL FACTURADO A PAGAR $ 10.000",
]
PARSER_SCRIPT = Path(__file__).resolve().parent / "parse-cc-statement-pdfs.py"


@unittest.skipUnless(shutil.which("pdftotext") and shutil.which("qpdf"), "needs poppler and qpdf")
class StatementFileNameTest(unittest.TestCase):
    """The name a statement is filed under is the `source_pdf` the parser records, and a file on disk."""

    _run = InboxRunTest._run

    def _parse(self, root: Path) -> tuple[int, str, list[str]]:
        """Run the statement parser over the corpus; its exit code, output and the CSV's `source_pdf`s."""
        csv_path = root / "parsed.csv"
        env = {
            **os.environ,
            "CFRASER_PDFS_DIR": str(root / "credit-card-statements"),
            "CC_PARSE_CACHE_DIR": str(root / "parse-cache"),
            "CC_PARSE_OUTPUT_CSV": str(csv_path),
        }
        proc = subprocess.run([sys.executable, str(PARSER_SCRIPT)], env=env, capture_output=True, text=True)
        with csv_path.open(encoding="utf-8", newline="") as f:
            names = sorted({row["source_pdf"] for row in csv.DictReader(f)})
        return proc.returncode, proc.stdout + proc.stderr, names

    def _filed(self, root: Path, slot: str) -> list[str]:
        return sorted(p.name for p in (root / "credit-card-statements" / "4141" / slot).glob("*.pdf"))

    def test_a_dollar_statement_is_filed_under_its_close_and_recorded_under_that_name(self) -> None:
        root, _inbox, code, manifest = self._run(lambda root, inbox: _text_pdf(inbox / "TC_INT-1_2.pdf", DOLLAR_STATEMENT))
        self.assertEqual((code, self.stderr), (0, ""))
        self.assertEqual(manifest["credit_card_pdfs"], [f"credit-card-statements/4141/usd/{DOLLAR_CLOSE}"])
        code, out, names = self._parse(root)
        self.assertEqual((code, names, self._filed(root, "usd")), (0, [DOLLAR_CLOSE], [DOLLAR_CLOSE]), out)
        self.assertNotIn("# rename", out)

    def test_a_dollar_statement_filed_under_its_pay_by_takes_its_close_s_name_and_stays_there(self) -> None:
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        _text_pdf(root / "credit-card-statements" / "4141" / "usd" / DOLLAR_PAY_BY, DOLLAR_STATEMENT)
        code, out, names = self._parse(root)
        self.assertEqual((code, names, self._filed(root, "usd")), (0, [DOLLAR_CLOSE], [DOLLAR_CLOSE]), out)
        self.assertIn(f"# rename {DOLLAR_PAY_BY} -> {DOLLAR_CLOSE}", out)
        # Again, now served from the parse cache: nothing moves.
        code, out, names = self._parse(root)
        self.assertEqual((code, names, self._filed(root, "usd")), (0, [DOLLAR_CLOSE], [DOLLAR_CLOSE]), out)
        self.assertNotIn("# rename", out)

    def test_a_statement_whose_parse_is_on_file_is_renamed_without_parsing_it_again(self) -> None:
        # An install from before the fix: the parse cache holds the statement, the file has the pay-by name.
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        slot = root / "credit-card-statements" / "4141" / "usd"
        _text_pdf(slot / DOLLAR_CLOSE, DOLLAR_STATEMENT)
        self.assertEqual(self._parse(root)[0], 0)
        (slot / DOLLAR_CLOSE).rename(slot / DOLLAR_PAY_BY)
        code, out, names = self._parse(root)
        self.assertEqual((code, names, self._filed(root, "usd")), (0, [DOLLAR_CLOSE], [DOLLAR_CLOSE]), out)
        self.assertIn("hits=1 misses=0", out)

    def test_a_second_copy_under_the_pay_by_name_leaves_the_card_folder(self) -> None:
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        slot = root / "credit-card-statements" / "4141" / "usd"
        _text_pdf(slot / DOLLAR_CLOSE, DOLLAR_STATEMENT)
        _text_pdf(slot / DOLLAR_PAY_BY, DOLLAR_STATEMENT)
        code, out, names = self._parse(root)
        self.assertEqual((code, names, self._filed(root, "usd")), (0, [DOLLAR_CLOSE], [DOLLAR_CLOSE]), out)
        self.assertEqual([p.name for p in (slot / "duplicates").iterdir()], [DOLLAR_PAY_BY])
        # The parked copy is out of the corpus: the next run reads one statement and moves nothing.
        code, out, names = self._parse(root)
        self.assertEqual((code, names, self._filed(root, "usd")), (0, [DOLLAR_CLOSE], [DOLLAR_CLOSE]), out)
        self.assertIn("(1 files)", out)

    def test_another_file_stating_a_close_on_file_is_an_error_and_nothing_moves(self) -> None:
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        slot = root / "credit-card-statements" / "4141" / "usd"
        _text_pdf(slot / DOLLAR_CLOSE, DOLLAR_STATEMENT)
        _text_pdf(slot / DOLLAR_PAY_BY, [*DOLLAR_STATEMENT, "PAGINA 1 DE 1"])
        code, out, names = self._parse(root)
        self.assertNotEqual(code, 0, out)
        self.assertIn(f"{DOLLAR_PAY_BY}: its header states the close of {DOLLAR_CLOSE}", out)
        self.assertEqual((names, self._filed(root, "usd")), ([DOLLAR_CLOSE], [DOLLAR_CLOSE, DOLLAR_PAY_BY]))
        self.assertFalse((slot / "duplicates").exists())

    def test_a_statement_whose_text_prints_no_close_fails_by_name_and_stays(self) -> None:
        # Its name carries a date; no reader takes it.
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        slot = root / "credit-card-statements" / "4141" / "usd"
        _text_pdf(slot / DOLLAR_CLOSE, DOLLAR_STATEMENT)
        undated = "2036-08-23 estado de cuenta tarjeta usd 4141.pdf"
        _text_pdf(slot / undated, [ln for ln in DOLLAR_STATEMENT if ln != "23/06/2036"])
        code, out, names = self._parse(root)
        self.assertNotEqual(code, 0, out)
        self.assertRegex(out, rf"{undated}: its text does not state .*statement_date")
        self.assertEqual((names, self._filed(root, "usd")), ([DOLLAR_CLOSE], [DOLLAR_CLOSE, undated]))

    def test_a_statement_whose_name_cannot_be_built_stays_in_the_inbox_and_the_rest_is_filed(self) -> None:
        def build(root, inbox):
            _text_pdf(inbox / "TC_INT-1_2.pdf", DOLLAR_STATEMENT)
            _text_pdf(inbox / "TC_NAC-1_2.pdf", PESO_STATEMENT)

        builder = mod.cc_statement_file_name

        def refusing_dollars(period_to, usd, last4):
            if usd:
                raise ValueError("synthetic: no name")
            return builder(period_to, usd, last4)

        with mock.patch.object(mod, "cc_statement_file_name", refusing_dollars):
            root, inbox, code, manifest = self._run(build)
        self.assertEqual(code, 0)
        self.assertIn("TC_INT-1_2.pdf: its header could not be read (ValueError: synthetic: no name)", self.stderr)
        self.assertEqual(sorted(p.name for p in inbox.glob("*.pdf")), ["TC_INT-1_2.pdf"])
        self.assertEqual(
            manifest["credit_card_pdfs"], ["credit-card-statements/4141/clp/2026-09-30 estado de cuenta tarjeta 4141.pdf"]
        )

    def test_a_statement_mailed_again_after_its_file_was_renamed_is_a_duplicate(self) -> None:
        def build(root, inbox):
            _text_pdf(root / "credit-card-statements" / "4141" / "usd" / DOLLAR_CLOSE, DOLLAR_STATEMENT)
            _text_pdf(inbox / "TC_INT-1_2.pdf", DOLLAR_STATEMENT)

        root, inbox, code, manifest = self._run(build)
        self.assertEqual((code, manifest["credit_card_pdfs"]), (0, []))
        self.assertEqual(self._filed(root, "usd"), [DOLLAR_CLOSE])
        self.assertTrue((inbox / "duplicates" / "TC_INT-1_2.pdf").is_file())

    def test_a_peso_statement_in_its_card_folder_keeps_the_name_it_has(self) -> None:
        # Its header closes on 30/09; the name on file is its row's key, so it is not renamed.
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        name = "2026-10-01 estado de cuenta tarjeta 4141.pdf"
        _text_pdf(root / "credit-card-statements" / "4141" / "clp" / name, PESO_STATEMENT)
        code, out, names = self._parse(root)
        self.assertEqual((code, names, self._filed(root, "clp")), (0, [name], [name]), out)

    def test_a_peso_statement_is_filed_and_recorded_under_its_close(self) -> None:
        root, _inbox, code, manifest = self._run(lambda root, inbox: _text_pdf(inbox / "TC_NAC-1_2.pdf", PESO_STATEMENT))
        name = "2026-09-30 estado de cuenta tarjeta 4141.pdf"
        self.assertEqual((code, manifest["credit_card_pdfs"]), (0, [f"credit-card-statements/4141/clp/{name}"]))
        code, out, names = self._parse(root)
        self.assertEqual((code, names, self._filed(root, "clp")), (0, [name], [name]), out)


class NonStatementTemplatesTest(unittest.TestCase):
    def test_the_committed_templates_load_and_each_names_its_own_rule_and_folder(self) -> None:
        templates = non_statements.load_templates()
        self.assertTrue(templates)
        self.assertEqual(len({t["rule"] for t in templates}), len(templates))
        for t in templates:
            # Each recognises a document made of its own titles, and no other template does.
            text = "\n".join(f"   {title.lower()}  " for title in t["titles"])
            self.assertEqual(non_statements.match_template(text, templates)["rule"], t["rule"])

    def test_a_title_is_compared_without_accents_case_or_repeated_blanks(self) -> None:
        self.assertEqual(non_statements.fold_line("  Análisis   de solvencia económica "), "ANALISIS DE SOLVENCIA ECONOMICA")

    def test_marking_a_file_keys_it_by_its_bytes_and_undo_removes_the_mark(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            inbox = Path(tmp) / "inbox"
            inbox.mkdir()
            (inbox / "DOC-1_2.pdf").write_bytes(b"synthetic-document")
            state = Path(tmp) / "inbox-not-statements.json"
            with self.assertRaises(FileNotFoundError):
                non_statements.mark_files(state, inbox, ["DOC-1_2.pdf", "missing.pdf"], undo=False, now="2036-01-01T00:00:00+00:00")
            self.assertFalse(state.exists(), "nothing is written when a name is no inbox file")
            non_statements.mark_files(state, inbox, ["DOC-1_2.pdf"], undo=False, now="2036-01-01T00:00:00+00:00")
            digest = non_statements.file_sha256(inbox / "DOC-1_2.pdf")
            self.assertEqual(non_statements.load_not_statements(state), {digest: {"file": "DOC-1_2.pdf", "marked_at": "2036-01-01T00:00:00+00:00"}})
            non_statements.mark_files(state, inbox, ["DOC-1_2.pdf"], undo=True, now="2036-01-02T00:00:00+00:00")
            self.assertEqual(non_statements.load_not_statements(state), {})

    def test_a_data_file_with_a_repeated_rule_or_an_empty_title_is_refused(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "templates.json"
            one = {"rule": "demo", "folder": "demo", "titles": ["TITULO"]}
            for bad in ([one, one], [{**one, "titles": []}], [{**one, "titles": ["123"]}], [{**one, "folder": "../x"}]):
                path.write_text(json.dumps({"templates": bad}), encoding="utf-8")
                with self.assertRaises(ValueError):
                    non_statements.load_templates(path)


class DepositCertificateInboxTest(unittest.TestCase):
    def test_filed_by_its_text_and_a_second_copy_is_a_duplicate(self) -> None:
        from term_deposit_certificate_fixture import write_certificate

        with tempfile.TemporaryDirectory() as tmp:
            root, inbox = Path(tmp), Path(tmp) / "inbox"
            inbox.mkdir()
            write_certificate(inbox / "certificado-1890.pdf")
            write_certificate(inbox / "certificado-1890 (1).pdf")
            write_certificate(inbox / "otro banco.pdf", issuer="Sintetico")
            with mock.patch.multiple(
                mod, CFRASER=root, DEPOSIT_CERTIFICATES_DIR=root / "certificados", resolve_inbox_dir=lambda: inbox, _CLAIMED_THIS_RUN=set()
            ):
                self.assertEqual(mod.organize_deposit_certificates(False), (2, []))
            self.assertEqual([p.name for p in (root / "certificados").iterdir()], ["2023 certificado 1890 7000001.pdf"])
            self.assertEqual(sorted(p.name for p in inbox.iterdir()), ["duplicates", "otro banco.pdf"])


if __name__ == "__main__":
    unittest.main()
