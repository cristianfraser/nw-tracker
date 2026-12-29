"""Tests for payroll liquidación parsing (synthetic text only):
  python3 ingest/python/parse-payroll-liquidaciones_test.py
"""

from __future__ import annotations

import importlib.util
import json
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPT_DIR))

spec = importlib.util.spec_from_file_location(
    "parse_payroll_liquidaciones",
    SCRIPT_DIR / "parse-payroll-liquidaciones.py",
)
mod = importlib.util.module_from_spec(spec)
assert spec.loader is not None
spec.loader.exec_module(mod)

BUK_TEXT = """Liquidación de Sueldo
Empleador: Ejemplo Software SpA (76.000.000-k)
Mes: Septiembre 2030
Sr(a): Persona, Ejemplo                Tipo Contrato: Indefinido          Previsión: Uno (10.46%)
RUT: 11.111.111-1                      Inicio Contrato: 01 enero 2030     UF: $ 40.000,50
Sueldo Base: $ 2.000.000
               HABERES IMPONIBLES          $ 2.100.000          DESCUENTOS LEGALES      $ 457.000
    Sueldo Base                            $ 2.000.000    Cotiz. Previ. Obligatoria     $ 210.000
    Gratificación                            $ 100.000    Cotiz. Salud Obligatoria      $ 147.000
                                                          Adicional Salud                $ 10.000
               HABERES NO IMPONIBLES         $ 150.000
                                                          Impuesto Único                 $ 90.000
    Colación                                  $ 100.000
    Movilización                               $ 50.000           OTROS DESCUENTOS          $0
                      TOTAL HABERES $ 2.250.000                     TOTAL DESCUENTOS $ 457.000
                                  LÍQUIDO A RECIBIR: $ 1.793.000
                                                  buk.cl
"""


class BukLayoutTest(unittest.TestCase):
    def test_reads_every_field(self) -> None:
        self.assertEqual(mod.detect_format(BUK_TEXT), "buk")
        p = mod.parse_buk(BUK_TEXT, "2030-09")
        self.assertEqual(
            (p["employer_name"], p["employer_rut"], p["base_salary_clp"], p["desc_health_clp"], p["liquido_clp"], p["uf_mes"]),
            ("Ejemplo Software SpA", "76.000.000-K", 2_000_000, 157_000, 1_793_000, 40000.5),
        )
        self.assertEqual((p["desc_cesantia_clp"], p["desc_other_clp"], p["total_no_imponible_clp"]), (0, 0, 150_000))

    def test_lines_that_do_not_add_up_fail(self) -> None:
        with self.assertRaisesRegex(ValueError, "líquido"):
            mod.parse_buk(BUK_TEXT.replace("$ 1.793.000", "$ 1.793.001"), "2030-09")

    def test_a_uf_that_is_no_amount_fails_naming_it(self) -> None:
        for bad in ("1.2.3", "1.2,3", "4,0,5"):
            with self.subTest(bad=bad), self.assertRaisesRegex(ValueError, "payslip UF: not an amount"):
                mod.parse_buk(BUK_TEXT.replace("UF: $ 40.000,50", f"UF: $ {bad}"), "2030-09")


def lines_of(text: str, fmt: str, parsed: dict) -> list:
    return [(l["side"], l["section"], l["label"], l["amount"]) for l in mod.extract_payslip_lines(text, fmt, parsed)]


# Two-column layout with printed subtotals (synthetic values): the column reader's section totals.
SUBTOTAL_TEXT = """
HABERES                                                      DESCUENTOS
Sueldo del Mes                      1,000,000                AFP                                  110,000
Gratificación Mensual                 100,000                Isapre 7%                             77,000
Total Haberes Imponibles            1,100,000                Seguro de cesantía                     6,600
                                                             Impuesto Unico                        10,000
                                                             Total descuentos legales             203,600
Movilización                           50,000                Anticipo Aguinaldo                    20,000
Total Haberes No Imponibles            50,000                Total Otros Descuentos                20,000
Total Haberes                       1,150,000                Total Descuentos                    223,600
                                                             Alcance Líquido                   926,400
"""

class PayslipLinesTest(unittest.TestCase):
    def test_reads_both_columns_with_their_sections(self) -> None:
        got = lines_of(SUBTOTAL_TEXT, "buk", {"liquido_clp": 926_400})
        self.assertEqual(
            got,
            [
                ("haber", "imponible", "Sueldo del Mes", 1_000_000),
                ("haber", "imponible", "Gratificación Mensual", 100_000),
                ("haber", "no_imponible", "Movilización", 50_000),
                ("descuento", "legal", "AFP", 110_000),
                ("descuento", "legal", "Isapre 7%", 77_000),
                ("descuento", "legal", "Seguro de cesantía", 6_600),
                ("descuento", "legal", "Impuesto Unico", 10_000),
                ("descuento", "other", "Anticipo Aguinaldo", 20_000),
            ],
        )

    def test_a_missed_line_fails(self) -> None:
        text = SUBTOTAL_TEXT.replace("Anticipo Aguinaldo                    20,000", "")
        with self.assertRaisesRegex(ValueError, "lines add up"):
            mod.extract_payslip_lines(text, "buk", {"liquido_clp": 926_400})

    def test_haberes_minus_descuentos_must_be_the_net_pay(self) -> None:
        with self.assertRaisesRegex(ValueError, "líquido"):
            mod.extract_payslip_lines(SUBTOTAL_TEXT, "buk", {"liquido_clp": 926_401})

    def test_buk_right_column_left_of_its_header(self) -> None:
        got = lines_of(BUK_TEXT, "buk", {"liquido_clp": 1_793_000})
        self.assertEqual([g[2] for g in got if g[0] == "descuento"], ["Cotiz. Previ. Obligatoria", "Cotiz. Salud Obligatoria", "Adicional Salud", "Impuesto Único"])
        self.assertEqual({g[1] for g in got if g[0] == "descuento"}, {"legal"})

DT_FINIQUITO = """
                                   Empleador(a): EJEMPLO SOFTWARE SPA RUT: 76.000.000-K
                                 FINIQUITO LABORAL
Con fecha 15/03/2030, entre EJEMPLO SOFTWARE SPA ...
PAGOS:
  - N° de días de vacaciones (feriado anual y proporcional) 10,50
  - Indemnización por vacaciones (feriado anual y proporcional) $ 500.000
  - Indemnización por años de servicio $ 2.000.000
  - Horas extraordinarias $ 0
  - Remuneración del último mes trabajado pendiente $ 300.000
  - Viáticos$ 0
TOTAL PAGOS BRUTOS: $ 2.800.000
DESCUENTOS:
  - Cotizaciones de seguridad Social $ 60.000
  - Impuestos $ 1.000
  - Anticipo de sueldo $ 0
TOTAL DESCUENTOS: $ 61.000
SUBTOTAL LIQUIDO: $ 2.739.000
REAJUSTES E INTERESES: $ 0
SUMA LÍQUIDA A PAGAR: $ 2.739.000
"""


class FiniquitoTest(unittest.TestCase):
    def test_dt_form_lists_every_non_zero_concept(self) -> None:
        self.assertEqual(mod.detect_format(DT_FINIQUITO), "dt_finiquito")
        r = mod.parse_dt_finiquito(DT_FINIQUITO, "2030-03")
        self.assertEqual((r["earning_type"], r["employer_rut"], r["pay_period_label"], r["liquido_clp"], r["desc_tax_clp"]),
                         ("severance", "76.000.000-K", "Finiquito 15/03/2030", 2_739_000, 1_000))
        self.assertEqual([(l["side"], l["amount"]) for l in r["lines"]],
                         [("haber", 500_000), ("haber", 2_000_000), ("haber", 300_000), ("descuento", 60_000), ("descuento", 1_000)])

    def test_dt_form_that_does_not_add_up_fails(self) -> None:
        with self.assertRaisesRegex(ValueError, "pagos lines add up"):
            mod.parse_dt_finiquito(DT_FINIQUITO.replace("$ 2.000.000", "$ 2.000.001"), "2030-03")

    def test_second_document_of_a_month(self) -> None:
        self.assertEqual(mod.period_month_from_path(Path("2030/2030-03-finiquito.pdf")), "2030-03")


class SourceCopiesTest(unittest.TestCase):
    """A month's copies from each source (mail, portal) live under `sources/` and must read alike."""

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.saved_dir = mod.LIQUIDACIONES_DIR
        mod.LIQUIDACIONES_DIR = self.root
        for rel in ("2030/2030-03.pdf", "2030/sources/2030-03.mail.pdf", "2030/sources/2030-03.portal.pdf",
                    "2030/2030-03-finiquito.pdf", "2030/sources/2030-02.portal.pdf"):
            (self.root / rel).parent.mkdir(parents=True, exist_ok=True)
            (self.root / rel).write_bytes(b"%PDF-")

    def tearDown(self) -> None:
        mod.LIQUIDACIONES_DIR = self.saved_dir
        self.tmp.cleanup()

    def test_copies_are_not_payslips_of_their_own(self) -> None:
        self.assertEqual([p.relative_to(self.root).as_posix() for p in mod.list_pdf_paths()],
                         ["2030/2030-03-finiquito.pdf", "2030/2030-03.pdf"])

    def test_a_payslip_finds_its_own_copies_only(self) -> None:
        self.assertEqual([p.name for p in mod.copy_paths_for(self.root / "2030/2030-03.pdf")],
                         ["2030-03.mail.pdf", "2030-03.portal.pdf"])
        self.assertEqual(mod.copy_paths_for(self.root / "2030/2030-03-finiquito.pdf"), [])

    def test_a_copy_without_its_payslip_is_an_orphan(self) -> None:
        self.assertEqual([p.name for p in mod.orphan_copy_paths()], ["2030-02.portal.pdf"])

    def test_readings_alike_but_for_the_file_have_no_difference(self) -> None:
        reading = {"source_pdf": "a.pdf", "liquido_clp": 1_000, "lines": [{"position": 0, "label": "Sueldo base", "amount": 1_000}]}
        self.assertEqual(mod.reading_differences(reading, {**reading, "source_pdf": "b.pdf"}), [])

    def test_every_difference_is_named(self) -> None:
        a = {"liquido_clp": 1_000, "lines": [{"position": 0, "label": "Sueldo base", "amount": 1_000}]}
        b = {"liquido_clp": 1_001, "lines": [{"position": 0, "label": "Sueldo base", "amount": 1_001}]}
        diffs = mod.reading_differences(a, b)
        self.assertEqual(len(diffs), 2)
        self.assertTrue(diffs[0].startswith("liquido_clp: 1000 ≠ 1001"))
        self.assertTrue(diffs[1].startswith("lines[0]:"))
        self.assertEqual(mod.reading_differences(a, {**a, "lines": []}), ["lines: 1 ≠ 0"])


class StoredReadingTest(unittest.TestCase):
    """A payslip read once keeps that reading whatever the parser version: only new PDFs are parsed."""

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        self.saved = (mod.CFRASER_DIR, mod.PARSE_CACHE_PER_PDF_DIR, mod.parse_payroll_pdf)
        mod.CFRASER_DIR = root
        mod.PARSE_CACHE_PER_PDF_DIR = root / "cache"
        self.pdf = root / "liquidaciones" / "2030" / "2030-03.pdf"
        self.pdf.parent.mkdir(parents=True)
        self.pdf.write_bytes(b"%PDF- synthetic")
        self.reads = 0

        def fake(path: Path, period_month: object = None) -> dict:
            self.reads += 1
            return {"period_month": "2030-03", "liquido_clp": 1_000 * self.reads, "source_pdf": mod.rel_source_pdf(path)}

        mod.parse_payroll_pdf = fake

    def tearDown(self) -> None:
        mod.CFRASER_DIR, mod.PARSE_CACHE_PER_PDF_DIR, mod.parse_payroll_pdf = self.saved
        self.tmp.cleanup()

    def test_a_stored_reading_is_kept_by_another_parser_version(self) -> None:
        first, fresh = mod.stored_or_parsed(self.pdf, "v1")
        self.assertTrue(fresh)
        again, fresh = mod.stored_or_parsed(self.pdf, "v2")
        self.assertFalse(fresh)
        self.assertEqual(again, first)
        self.assertEqual(self.reads, 1)

    def test_reparse_reads_the_named_payslip_again(self) -> None:
        mod.stored_or_parsed(self.pdf, "v1")
        again, fresh = mod.stored_or_parsed(self.pdf, "v2", reparse=True)
        self.assertTrue(fresh)
        self.assertEqual(again["liquido_clp"], 2_000)

    def test_a_stored_reading_is_written_whole(self) -> None:
        mod.stored_or_parsed(self.pdf, "v1")
        self.assertEqual([p.name for p in mod.PARSE_CACHE_PER_PDF_DIR.iterdir()], [mod.cache_path_for_pdf(self.pdf).name])

    def test_a_stored_reading_that_does_not_load_fails_naming_it(self) -> None:
        mod.stored_or_parsed(self.pdf, "v1")
        cache_file = mod.cache_path_for_pdf(self.pdf)
        cache_file.write_text('{"parsed": ', encoding="utf-8")
        with self.assertRaisesRegex(RuntimeError, f"{cache_file.name} is unreadable"):
            mod.stored_or_parsed(self.pdf, "v2")
        self.assertEqual(self.reads, 1)


class RunTest(unittest.TestCase):
    """One payslip that cannot be read holds back none of the others: the run ends well and names it."""

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        names = ("CFRASER_DIR", "LIQUIDACIONES_DIR", "PARSE_CACHE_DIR", "PARSE_CACHE_PER_PDF_DIR", "pdftotext_layout")
        self.saved = {n: getattr(mod, n) for n in names}
        mod.CFRASER_DIR = root
        mod.LIQUIDACIONES_DIR = root / "liquidaciones"
        mod.PARSE_CACHE_DIR = root / "out"
        mod.PARSE_CACHE_PER_PDF_DIR = root / "out" / "per-pdf"
        mod.pdftotext_layout = lambda path: path.read_text(encoding="utf-8")

    def tearDown(self) -> None:
        for name, value in self.saved.items():
            setattr(mod, name, value)
        self.tmp.cleanup()

    def put(self, name: str, text: str) -> Path:
        path = mod.LIQUIDACIONES_DIR / "2030" / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")
        return path

    def run_main(self) -> dict:
        argv, sys.argv = sys.argv, ["parse"]
        try:
            self.assertEqual(mod.main(), 0)
        finally:
            sys.argv = argv
        return json.loads((mod.PARSE_CACHE_DIR / "all.json").read_text(encoding="utf-8"))

    def test_each_unread_payslip_is_named_with_its_kind_of_fault(self) -> None:
        self.put("2030-09.pdf", BUK_TEXT)
        self.put("2030-08.pdf", "Comprobante de remuneraciones de otro sistema de sueldos")
        self.put("2030-07.pdf", "")
        self.put("2030-06.pdf", BUK_TEXT.replace("$ 1.793.000", "$ 1.793.001"))
        index = self.run_main()
        self.assertEqual([r["source_pdf"] for r in index["rows"]], ["liquidaciones/2030/2030-09.pdf"])
        self.assertEqual(
            {f["document"].rsplit("/", 1)[1]: f["code"] for f in index["failures"]},
            {"2030-08.pdf": "unknown_layout", "2030-07.pdf": "no_text", "2030-06.pdf": "unread"},
        )

    def test_a_typed_payslip_is_read_as_the_app_wrote_it_and_a_replaced_one_not_at_all(self) -> None:
        def typed(name: str, document: str) -> None:
            self.put(name, json.dumps({"version": 1, "parsed": {"source_pdf": document, "liquido_clp": 5}}))

        typed("2030-05-taller.typed.json", "liquidaciones/2030/2030-05-taller.typed.json")
        typed("2030-04-taller.typed.json", "liquidaciones/2030/another.typed.json")
        typed("kept/2030-05-taller.0a.typed.json", "liquidaciones/2030/2030-05-taller.typed.json")
        self.put("kept/2030-09.0a.pdf", BUK_TEXT)
        index = self.run_main()
        self.assertEqual([r["source_pdf"] for r in index["rows"]], ["liquidaciones/2030/2030-05-taller.typed.json"])
        self.assertEqual([(f["document"], f["code"]) for f in index["failures"]], [("liquidaciones/2030/2030-04-taller.typed.json", "unread")])

    def test_a_missing_tool_fails_the_run(self) -> None:
        self.put("2030-09.pdf", BUK_TEXT)

        def missing(_path: Path) -> str:
            raise mod.ToolMissing("pdftotext not found")

        mod.pdftotext_layout = missing
        with self.assertRaises(mod.ToolMissing):
            self.run_main()

    def test_a_stored_reading_of_other_bytes_is_refused(self) -> None:
        pdf = self.put("2030-09.pdf", BUK_TEXT)
        self.run_main()
        reading = mod.cache_path_for_pdf(pdf)
        stored = json.loads(reading.read_text(encoding="utf-8"))
        reading.write_text(json.dumps({**stored, "pdf_sha256": "0" * 64}), encoding="utf-8")
        index = self.run_main()
        self.assertEqual(index["rows"], [])
        self.assertIn("is of another PDF", index["failures"][0]["reason"])


if __name__ == "__main__":
    unittest.main()
