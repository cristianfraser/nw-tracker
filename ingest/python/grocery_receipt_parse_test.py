"""Unit tests for the grocery receipt parser modules — synthetic texts only (a real boleta
carries the user's name and part of their RUT).

  python3 ingest/python/grocery_receipt_parse_test.py
"""
from __future__ import annotations

import json
import math
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPT_DIR))

from grocery_receipt_model import FAILURE_CODES, ReceiptParseError  # noqa: E402
from grocery_receipt_parse import detect_chain, parse_receipt_text  # noqa: E402
from grocery_receipt_text import (  # noqa: E402
    OCR_ENGINE,
    OCR_ENGINE_VERSION,
    assemble_lines,
    sha256_file,
    staged_text_for_image,
)

STORE_PDF_TEXT = """\
                    express
                   de Lider
        SUC: CALLE FICTICIA #123, L.60
            COMUNA FICTICIA - SANTIAGO
              RUT: 76.134.946-5
Bol. Electronica: 000000000001 Caja: 0009
Fecha: 04/01/2037 Hora: 20:11:22
7800000000001 QUESO FICTICIO 100G          $  3.390
CODIGO: 7800000000002
2X1.250  GALLETA FICTICIA                  $  2.500
RF Lleve N x $                             $  -500
7800000000003 PALTA                        $  3.850
x 1.100 KG

RF CANJE PESOS MCL                         $  -240

                       SUBTOTAL            9.000
                       TOTAL AFECTO $      7.563
                       TOTAL EXENTO $          0
                       TOTAL IVA(19.0%)$   1.437
                       TOTAL $             9.000
TARJETA LIDER BCI                          9.000
VUELTO                                         0
TOTAL NUMERO DE ARTIC VEND  =  4

ACUMULACION
MI CLUB TARJETA LIDER BCI $ 120
"""

# The paper boleta as Apple Vision + assemble_lines render it: `$` missing on one item, a `,`
# thousands separator, pre-printed marketing text inside the item section, the COMPROBANTE
# block, points on one line.
PAPER_OCR_TEXT = """\
Precios bajos siempre,
para vivir mejor.
SUC: CALLE FICTICIA #123
COMUNA FICTICIA - SANTIAGO
RUT: 76.134.946-5
Bol. Electronica: 000000000002  Caja: 0006
Fecha: 05/01/2037  Hora: 12:30:00
7800000000001 QUESO FICTICIO 100G  $  3.450
7800000000004 QUESO FICT 201  4,720
Junta, ahorra y canjea cuando
quieras tus Pesos Mi Club
7800000000005 GALLETA FICT 226G  $  3.860
7800000000006 SALSA FICT  $  1.940
SUBTOTAL  13.970
TOTAL AFECTO $  11.739
TOTAL EXENTO $  0
TOTAL IVA(19.0%)$  2.231
TOTAL $  13.970
TARJETA LIDER BCI  13.970
VUELTO  0
TOTAL NUMERO DE ARTIC VEND = 4
COMPROBANTE VENTA LIDER BCI
TARJETA LIDERBCI: *********0000
COD.AUT.: 000000  NO. TRX: 000
MONTO: $ 13.970
** MI CLUB **
Nombre Ficticio
RUT CLIENTE MI CLUB: *****0000
ACUMULACION MI CLUB T.LIDERBCI $ 838
TOTAL ACUMULADO $ 25300 *
"""


class LiderStoreTemplateTest(unittest.TestCase):
    def test_items_discount_scopes_payments(self) -> None:
        p = parse_receipt_text(STORE_PDF_TEXT)
        self.assertEqual(p.chain, "lider")
        self.assertEqual(p.boleta_number, "000000000001")
        self.assertEqual(p.caja, "0009")
        self.assertEqual(p.sucursal, "CALLE FICTICIA #123, L.60")
        self.assertEqual(p.city, "COMUNA FICTICIA - SANTIAGO")
        self.assertEqual(p.purchased_at, "2037-01-04 20:11:22")
        self.assertEqual([i.description for i in p.items], ["QUESO FICTICIO 100G", "GALLETA FICTICIA", "PALTA"])
        self.assertEqual([i.barcode for i in p.items], ["7800000000001", "7800000000002", "7800000000003"])
        galleta = p.items[1]
        self.assertEqual((galleta.qty, galleta.unit_price_clp, galleta.total_clp, galleta.discount_clp), ("2", 1250, 2500, 500))
        palta = p.items[2]
        self.assertEqual((palta.qty, palta.qty_unit, palta.unit_price_clp), ("1.100", "kg", 3500))
        self.assertEqual(p.receipt_discounts, [{"label": "RF CANJE PESOS MCL", "amount_clp": 240}])
        self.assertEqual(p.payments, [{"method": "tarjeta_lider_bci", "amount_clp": 9000}])
        self.assertEqual(p.total_printed_clp, 9000)
        self.assertEqual(p.articles_declared, 4)
        self.assertEqual(p.mi_club_points, 120)
        self.assertEqual(p.ignored_lines, [])

    def test_card_leg_printed_without_tarjeta(self) -> None:
        text = STORE_PDF_TEXT.replace("TARJETA LIDER BCI                          9.000", "LIDER BCI                                  9.000")
        p = parse_receipt_text(text)
        self.assertEqual(p.payments, [{"method": "tarjeta_lider_bci", "amount_clp": 9000}])
        self.assertEqual(p.mi_club_points, 120)

    def test_a_misread_date_fails_the_receipt(self) -> None:
        text = STORE_PDF_TEXT.replace("04/01/2037", "04/13/2037")
        self.assertNotEqual(text, STORE_PDF_TEXT)
        with self.assertRaisesRegex(ReceiptParseError, "not a real date"):
            parse_receipt_text(text)

    def test_balance_failure_raises(self) -> None:
        text = STORE_PDF_TEXT.replace("TARJETA LIDER BCI                          9.000", "TARJETA LIDER BCI                          9.500")
        with self.assertRaisesRegex(ReceiptParseError, "does not balance"):
            parse_receipt_text(text)

    def test_article_count_mismatch_raises(self) -> None:
        text = STORE_PDF_TEXT.replace("TOTAL NUMERO DE ARTIC VEND  =  4", "TOTAL NUMERO DE ARTIC VEND  =  5")
        with self.assertRaisesRegex(ReceiptParseError, "article count: printed 5 vs parsed 4"):
            parse_receipt_text(text)

    def test_digit_bearing_unknown_line_still_raises(self) -> None:
        text = STORE_PDF_TEXT.replace("x 1.100 KG\n", "x 1.100 KG\nOFERTA 2 POR 1 HOY\n")
        with self.assertRaisesRegex(ReceiptParseError, "unrecognised line"):
            parse_receipt_text(text)


class LiderPaperOcrTest(unittest.TestCase):
    def test_paper_ocr_variant_parses(self) -> None:
        p = parse_receipt_text(PAPER_OCR_TEXT)
        self.assertEqual(p.chain, "lider")
        self.assertEqual(p.sucursal, "CALLE FICTICIA #123")
        self.assertEqual(p.purchased_at, "2037-01-05 12:30:00")
        self.assertEqual([(i.description, i.total_clp) for i in p.items],
                         [("QUESO FICTICIO 100G", 3450), ("QUESO FICT 201", 4720), ("GALLETA FICT 226G", 3860), ("SALSA FICT", 1940)])
        self.assertEqual(p.payments, [{"method": "tarjeta_lider_bci", "amount_clp": 13970}])
        self.assertEqual(p.total_printed_clp, 13970)
        self.assertEqual(p.articles_declared, 4)
        self.assertEqual(p.mi_club_points, 838)
        self.assertEqual(p.ignored_lines, ["Junta, ahorra y canjea cuando", "quieras tus Pesos Mi Club"])


class ChainRegistryTest(unittest.TestCase):
    def test_lider_by_rut(self) -> None:
        self.assertEqual(detect_chain("... RUT: 76.134.946-5 ...").slug, "lider")
        self.assertEqual(detect_chain("RUT 76134946-5").slug, "lider")
        # Second Walmart entity (hipermercado / delivery boletas).
        self.assertEqual(detect_chain("SUC: X\nRUT: 76.134.941-4\n").slug, "lider")
        # Delivery template: the RUT stands bare on its own header line.
        self.assertEqual(detect_chain("AV.PDTE.JUAN DE PRUEBA 8000,QUILANTAR\n                76134941-4\n   SUC: X\n").slug, "lider")

    def test_bare_digits_inside_a_line_are_not_a_rut(self) -> None:
        # A bare RUT is only accepted alone on a line; codes or amounts inside text never match.
        with self.assertRaisesRegex(ReceiptParseError, "no issuer RUT"):
            detect_chain("ORDEN 76134946-5 ENTREGADA\n")

    def test_jumbo_by_rut_or_by_issuer_name(self) -> None:
        self.assertEqual(detect_chain("RUT 81201000-K\n").slug, "jumbo")
        # A cropped photo that lost the RUT still opens a line with the issuer's name.
        self.assertEqual(detect_chain("BOLETA\nCENCOSUD RETAIL S.A.\n").slug, "jumbo")
        with self.assertRaisesRegex(ReceiptParseError, "is lider but the printed name is jumbo"):
            detect_chain("RUT: 76.134.946-5\nCENCOSUD RETAIL S.A.\n")

    def test_unknown_rut_and_missing_rut_raise(self) -> None:
        with self.assertRaisesRegex(ReceiptParseError, "unknown chain"):
            detect_chain("RUT: 12.345.678-9")
        with self.assertRaisesRegex(ReceiptParseError, "no issuer RUT"):
            detect_chain("no rut here 12.345.678-9")


JUMBO_TEXT = """\
RUT 81201000-K
BOLETA ELECTRONICA N 1234567890
CENCOSUD RETAIL S.A.
AV. KENNEDY 9001, LAS CONDES-SANTIAGO
CALLE FICTICIA 100
COMUNA FICTICIA - SANTIAGO
2 X $1.340
7800000000016 BEBIDA FICTICIA 2LT 2.680
OFERTA BEBIDA -600
0,500 KG X $4.000
2400000001232 QUESO FICTICIO 2.000
SUB TOTAL $  4.680
DESCUENTOS $  600
NETO $  3.429
TOTAL IVA 19,00%  $  651
TOTAL  4.080
EFECTIVO  5.000
VUELTO $  920
************PUNTOSCENCOSUD************
FECHA HORA LOCAL CA TRX ID
04/01/37 17:04 1000 01 0001 001
"""


class JumboTemplateTest(unittest.TestCase):
    def test_items_quantities_discounts_payments(self) -> None:
        p = parse_receipt_text(JUMBO_TEXT)
        self.assertEqual((p.chain, p.boleta_number, p.sucursal), ("jumbo", "1234567890", "CALLE FICTICIA 100"))
        self.assertEqual(p.purchased_at, "2037-01-04 17:04:00")
        self.assertEqual(p.purchase_date_source, "printed")
        drink, cheese = p.items
        self.assertEqual((drink.barcode, drink.qty, drink.qty_unit, drink.unit_price_clp, drink.total_clp, drink.discount_clp),
                         ("7800000000016", "2", "un", 1340, 2680, 600))
        self.assertEqual((cheese.qty, cheese.qty_unit, cheese.unit_price_clp, cheese.total_clp), ("0.500", "kg", 4000, 2000))

    def test_a_misread_date_fails_the_receipt(self) -> None:
        with self.assertRaisesRegex(ReceiptParseError, "not a real date"):
            parse_receipt_text(JUMBO_TEXT.replace("04/01/37 17:04", "04/71/37 17:04"))

    def test_totals_must_balance(self) -> None:
        with self.assertRaisesRegex(ReceiptParseError, "SUB TOTAL prints"):
            parse_receipt_text(JUMBO_TEXT.replace("SUB TOTAL $  4.680", "SUB TOTAL $  4.690"))

    def test_bad_check_digit_raises_and_a_marked_unreadable_code_is_null(self) -> None:
        with self.assertRaisesRegex(ReceiptParseError, "EAN-13"):
            parse_receipt_text(JUMBO_TEXT.replace("7800000000016", "7800000000017"))
        p = parse_receipt_text(JUMBO_TEXT.replace("7800000000016", "?"))
        self.assertIsNone(p.items[0].barcode)

    def test_weighed_code_failing_its_check_digit_imports_without_barcode_only_when_it_prints_the_amount(self) -> None:
        # 2400000020004 is valid; ending in 0 it fails, but digits 8–12 still print the line's 2.000.
        p = parse_receipt_text(JUMBO_TEXT.replace("2400000001232", "2400000020000"))
        self.assertEqual((p.items[1].barcode, p.items[1].total_clp), (None, 2000))
        with self.assertRaisesRegex(ReceiptParseError, "EAN-13"):
            parse_receipt_text(JUMBO_TEXT.replace("2400000001232", "2400000030000"))

    def test_lowercase_quantity_lines(self) -> None:
        text = JUMBO_TEXT.replace("2 X $1.340", "2 x $1.340").replace("0,500 KG X", "0,500 KG x")
        drink, cheese = parse_receipt_text(text).items
        self.assertEqual((drink.qty, drink.unit_price_clp, cheese.qty, cheese.qty_unit), ("2", 1340, "0.500", "kg"))

    def test_cencopay_is_a_payment(self) -> None:
        text = JUMBO_TEXT.replace("EFECTIVO  5.000", "CENCOPAY $  4.080").replace("VUELTO $  920", "VUELTO $  0")
        self.assertEqual(parse_receipt_text(text).payments, [{"method": "cencopay", "amount_clp": 4080}])


    def test_a_store_at_the_head_office_address(self) -> None:
        p = parse_receipt_text(JUMBO_TEXT.replace("CALLE FICTICIA 100", "AV. KENNEDY 9001  LOCAL 100"))
        self.assertEqual(p.sucursal, "AV. KENNEDY 9001 LOCAL 100")

    def test_a_vuelto_whose_zero_the_ocr_lost(self) -> None:
        paid_exactly = JUMBO_TEXT.replace("EFECTIVO  5.000", "T. CREDITO $  4.080").replace("VUELTO $  920", "VUELTO $")
        self.assertEqual(parse_receipt_text(paid_exactly).payments, [{"method": "t_credito", "amount_clp": 4080}])
        # Change that was given and lost is no zero: the cash leg no longer nets to the total.
        with self.assertRaisesRegex(ReceiptParseError, "payments net 5000"):
            parse_receipt_text(JUMBO_TEXT.replace("VUELTO $  920", "VUELTO $"))

    def test_a_banner_among_the_totals_is_skipped_and_reported(self) -> None:
        p = parse_receipt_text(JUMBO_TEXT.replace("VUELTO $  920\n", "VUELTO $  920\nOFERTAS NO ACUMULABLES\n"))
        self.assertEqual(p.ignored_lines, ["OFERTAS NO ACUMULABLES"])
        with self.assertRaisesRegex(ReceiptParseError, "unrecognised line in the totals"):
            parse_receipt_text(JUMBO_TEXT.replace("DESCUENTOS $  600", "DESCUENTOS $"))


EASY_TEXT = """\
RUT 76568660-1
BOLETA ELECTRONICA Nº 123456789
SII SANTIAGO ORIENTE
EASY RETAIL S.A.
Av. Kennedy 9001. Local 100
Comuna Ficticia - Santiago
7800000000016 MARTILLO FICTICIO  9.990
SUB TOTAL $  9.990
TOTAL $  9.990
NETO $  8.395
TOTAL IVA 19,00% $  1.595
T. CREDITO $  9.990
VUELTO $  0
**********PUNTOS CENCOSUD*********
FECHA HORA LOCAL CA TRX ID
04/01/37 17:04 1000 01 0001 001
"""


class EasyTemplateTest(unittest.TestCase):
    def test_the_same_template_under_its_own_issuer(self) -> None:
        p = parse_receipt_text(EASY_TEXT)
        self.assertEqual((p.chain, p.template, p.boleta_number), ("easy", "easy", "123456789"))
        self.assertEqual((p.sucursal, p.city), ("Av. Kennedy 9001. Local 100", "Comuna Ficticia - Santiago"))
        self.assertEqual(p.purchased_at, "2037-01-04 17:04:00")
        self.assertEqual([(i.description, i.total_clp) for i in p.items], [("MARTILLO FICTICIO", 9990)])
        self.assertEqual(p.payments, [{"method": "t_credito", "amount_clp": 9990}])


class DirectivesTest(unittest.TestCase):
    CROPPED = JUMBO_TEXT.replace("04/01/37 17:04", "")

    def test_declared_date_fills_a_receipt_without_one(self) -> None:
        self.assertIsNone(parse_receipt_text(self.CROPPED).purchased_at)
        p = parse_receipt_text("#! purchase_date: 2037-01-05\n" + self.CROPPED)
        self.assertEqual((p.purchased_at, p.purchase_date_source), ("2037-01-05 00:00:00", "declared"))

    def test_declared_date_never_overrides_the_printed_one(self) -> None:
        with self.assertRaisesRegex(ReceiptParseError, "disagrees"):
            parse_receipt_text("#! purchase_date: 2037-01-05\n" + JUMBO_TEXT)
        self.assertEqual(parse_receipt_text("#! purchase_date: 2037-01-04\n" + JUMBO_TEXT).purchase_date_source, "printed")

    def test_unknown_directive_raises(self) -> None:
        with self.assertRaisesRegex(ReceiptParseError, "unknown directive"):
            parse_receipt_text("#! store: X\n" + JUMBO_TEXT)


def _block(text: str, x: float, y: float, w: float, h: float, conf: float = 1.0) -> dict:
    return {"text": text, "conf": conf, "x": x, "y": y, "w": w, "h": h,
            "tl": [x, y + h], "tr": [x + w, y + h], "bl": [x, y], "br": [x + w, y]}


class FailureCodeTest(unittest.TestCase):
    """A refusal names why in one word of `FAILURE_CODES`; the server reads the code, never the message."""

    def code_of(self, text: str) -> str:
        with self.assertRaises(ReceiptParseError) as ctx:
            parse_receipt_text(text)
        return ctx.exception.code

    def test_the_codes_are_the_contracts_list(self) -> None:
        listed = json.loads((SCRIPT_DIR.parents[1] / "server/contracts/data/groceryReceiptFailureCodes.json").read_text())
        self.assertEqual(list(FAILURE_CODES), listed)

    def test_an_unlisted_code_is_refused(self) -> None:
        with self.assertRaises(ValueError):
            ReceiptParseError("x", "bad_luck")
        self.assertEqual(ReceiptParseError("x").code, "other")

    def test_a_misread_date_is_impossible_date_on_either_chain(self) -> None:
        self.assertEqual(self.code_of(STORE_PDF_TEXT.replace("04/01/2037", "04/13/2037")), "impossible_date")
        self.assertEqual(self.code_of(JUMBO_TEXT.replace("04/01/37 17:04", "04/71/37 17:04")), "impossible_date")
        self.assertEqual(self.code_of(STORE_PDF_TEXT + "#! purchase_date: 04-01-2037\n"), "impossible_date")

    def test_a_missing_total_line(self) -> None:
        self.assertEqual(self.code_of(JUMBO_TEXT.replace("TOTAL  4.080\n", "")), "no_total")

    def test_no_item_lines(self) -> None:
        lines = STORE_PDF_TEXT.split("\n")
        first, last = next(i for i, l in enumerate(lines) if l.startswith("Fecha:")) + 1, next(i for i, l in enumerate(lines) if "SUBTOTAL" in l)
        self.assertEqual(self.code_of("\n".join(lines[:first] + lines[last:])), "no_items")

    def test_a_layout_the_parser_does_not_know(self) -> None:
        self.assertEqual(self.code_of("a photo of a cat\n"), "unknown_layout")
        self.assertEqual(self.code_of(STORE_PDF_TEXT.replace("SUC: CALLE FICTICIA #123, L.60\n", "")), "unknown_layout")
        self.assertEqual(self.code_of(JUMBO_TEXT.replace("COMUNA FICTICIA - SANTIAGO\n", "")), "unknown_layout")

    def test_no_text_at_all(self) -> None:
        self.assertEqual(self.code_of(" \n\n"), "text_missing")

    def test_a_receipt_that_does_not_balance_is_other(self) -> None:
        self.assertEqual(self.code_of(JUMBO_TEXT.replace("SUB TOTAL $  4.680", "SUB TOTAL $  4.690")), "other")
        self.assertEqual(self.code_of(STORE_PDF_TEXT.replace("NUMERO DE ARTIC VEND  =  4", "NUMERO DE ARTIC VEND  =  5")), "other")


class AssembleLinesTest(unittest.TestCase):
    def test_rows_by_height_and_junk_never_bridges_two_rows(self) -> None:
        # Two item rows (Vision origin bottom-left: the higher y is the upper row), a price
        # column, and one tall low-confidence `cscs` block where the `$` sits, spanning both.
        ocr = {"width": 900, "height": 2600, "blocks": [
            _block("7800000000021 SALCHICHA200", 0.03, 0.634, 0.55, 0.0132),
            _block("7800000000022 PAN FICT SB", 0.03, 0.6184, 0.50, 0.0129),
            _block("cscs", 0.704, 0.6184, 0.033, 0.0287, conf=0.3),
            _block("3.790", 0.867, 0.6327, 0.108, 0.0158),
            _block("3.560", 0.867, 0.6184, 0.108, 0.0172),
        ]}
        self.assertEqual(assemble_lines(ocr), "7800000000021 SALCHICHA200  3.790\n7800000000022 PAN FICT SB  3.560\n")

    def test_low_confidence_block_with_digits_is_kept(self) -> None:
        ocr = {"width": 900, "height": 2600, "blocks": [
            _block("7800000000001 QUESO", 0.03, 0.634, 0.55, 0.0132),
            _block("3.390", 0.867, 0.634, 0.108, 0.0132, conf=0.4),
        ]}
        self.assertEqual(assemble_lines(ocr), "7800000000001 QUESO  3.390\n")

    def test_skewed_rows_still_cluster(self) -> None:
        # Rotate a level receipt by 2° about the image centre; a row's right end then sits more
        # than a row height below its left end in raw y. De-skew must undo that.
        width, height = 900.0, 2600.0
        theta = math.radians(2.0)
        rows = [("7800000000001 QUESO FICTICIO", "3.450", 0.70), ("7800000000004 QUESO FICT", "4.720", 0.685), ("7800000000005 GALLETA FICT", "3.860", 0.670)]
        blocks = []
        for desc, price, y in rows:
            for text, x, w in ((desc, 0.03, 0.55), (price, 0.867, 0.108)):
                blocks.append(_rotated_block(text, x, y, w, 0.0132, theta, width, height))
        text = assemble_lines({"width": width, "height": height, "blocks": blocks})
        self.assertEqual(text.splitlines(), [f"{d}  {p}" for d, p, _ in rows])


def _rotated_block(text: str, x: float, y: float, w: float, h: float, theta: float, width: float, height: float) -> dict:
    """A level block rotated by theta about the image centre (Vision coordinates)."""
    def rot(px: float, py: float) -> list[float]:
        # to pixels, y up → rotate → back to normalised
        X, Y = px * width - width / 2, py * height - height / 2
        rx, ry = X * math.cos(theta) - Y * math.sin(theta), X * math.sin(theta) + Y * math.cos(theta)
        return [(rx + width / 2) / width, (ry + height / 2) / height]
    tl, tr, bl, br = rot(x, y + h), rot(x + w, y + h), rot(x, y), rot(x + w, y)
    xs = [p[0] for p in (tl, tr, bl, br)]
    ys = [p[1] for p in (tl, tr, bl, br)]
    return {"text": text, "conf": 1.0, "x": min(xs), "y": min(ys), "w": max(xs) - min(xs), "h": max(ys) - min(ys),
            "tl": tl, "tr": tr, "bl": bl, "br": br}


class StagedTextTest(unittest.TestCase):
    def test_corrected_text_wins_and_a_valid_cache_skips_ocr(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            d = Path(tmp)
            image = d / "receipt.jpg"
            image.write_bytes(b"not really an image")
            (d / "ocr.json").write_text(json.dumps({
                "engine": OCR_ENGINE, "engine_version": OCR_ENGINE_VERSION,
                "source_sha256": sha256_file(image), "width": 10, "height": 10, "blocks": [],
            }))
            (d / "ocr.txt").write_text("machine text\n")
            # No corrected file: the cached OCR text is returned without touching the engine.
            self.assertEqual(staged_text_for_image(d, image), ("machine text\n", "ocr"))
            (d / "ocr.corrected.txt").write_text("human text\n")
            self.assertEqual(staged_text_for_image(d, image), ("human text\n", "ocr_corrected"))


if __name__ == "__main__":
    unittest.main()
