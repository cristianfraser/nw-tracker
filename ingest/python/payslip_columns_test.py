#!/usr/bin/env python3
"""The payslip column reader over invented designs (`payslip_fixture.py`)."""
from __future__ import annotations

import sys
import tempfile
from dataclasses import replace
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPT_DIR))

import payslip_fixture as F  # noqa: E402
import payslip_columns as P  # noqa: E402

SLIP = F.Slip()
TMP = Path(tempfile.mkdtemp(prefix="payslip-columns-"))


def read(cells):
    return P.read_columns(F.write(cells, TMP / "p.pdf"))


def pairs(reading, side):
    return [(l["label"], l["amount"]) for l in reading["lines"] if l["side"] == side]


def expected(slip, cut=None):
    name = (lambda s: s[:cut]) if cut else (lambda s: s)
    return [(name(l), a) for l, a in slip.taxable + slip.other_earnings], [(name(l), a) for l, a in slip.legal + slip.other]


def swap(cells, a, b):
    return [(p, x, y, b if t == a else a if t == b else t) for p, x, y, t in cells]


def test_every_design_reads_whole():
    for name, design in F.DESIGNS.items():
        r = read(design(SLIP))
        cut = 22 if name == "two_columns" else None
        assert r["problems"] == [], (name, r["problems"], r["disagreements"])
        assert (pairs(r, "haber"), pairs(r, "descuento")) == expected(SLIP, cut), (name, r["lines"])
        assert r["net_pay"] == SLIP.pay, name
        assert r["period_month"] == "2025-03", (name, r["period_month"])
        assert (r["employer_name"], r["employer_rut"], r["worker_rut"]) == ("Panaderia Ficticia Ltda", "76543210-3", "11111111-1"), (name, r)
        assert r["pension_fund"] == "habitat" and r["is_payslip"] and r["kind"] == "salary", (name, r["pension_fund"])
        assert r["health_provider"] == "fonasa", name
        printed = None if name == "bare_list" else (SLIP.earnings, SLIP.deductions)
        assert (r["total_earnings"], r["total_deductions"]) == (printed or (None, None)), name


def test_sections_come_from_what_is_printed():
    r = read(F.one_column(SLIP))
    assert [l["section"] for l in r["lines"]] == ["imponible"] * 3 + ["no_imponible"] * 2 + ["legal"] * 4 + ["other"]
    r = read(F.two_columns(SLIP))
    assert [l["section"] for l in r["lines"]] == ["imponible"] * 3 + ["no_imponible"] * 2 + [None] * 5
    assert [l["section"] for l in read(F.bare_list(SLIP))["lines"]] == [None] * 10


def test_the_employers_contributions_are_no_deductions():
    r = read(F.two_columns(SLIP))
    assert [n["amount"] for n in r["not_counted"]] == [a for _, a in SLIP.employer_costs], r["not_counted"]


def test_a_net_pay_of_zero_or_less_is_read():
    owed = replace(SLIP, other=(("Anticipo", SLIP.earnings - sum(a for _, a in SLIP.legal)),))
    assert owed.pay == 0
    for name in ("one_column", "two_columns", "amount_columns"):
        r = read(F.DESIGNS[name](owed))
        assert (r["net_pay"], r["problems"]) == (0, []), (name, r["problems"])
    more = replace(SLIP, other=(("Anticipo", SLIP.earnings),))
    r = read(F.one_column(more))
    assert r["net_pay"] == more.pay < 0 and r["problems"] == [], (r["net_pay"], r["problems"])


def test_a_changed_or_missing_line_does_not_add_up():
    for name, design in F.DESIGNS.items():
        cells = design(SLIP)
        without = [c for c in cells if c[3] not in ("Colación", "60.000", "60,000", "$ 60.000")]
        assert "sums" in read(without)["problems"], name
        digit = [(p, x, y, t.replace("163", "168") if "163" in t else t) for p, x, y, t in cells]
        assert "sums" in read(digit)["problems"], name


def test_an_amount_that_lost_its_label_is_not_dropped():
    r = read([c for c in F.one_column(SLIP) if c[3] != "Colación"])
    assert "unread_amount" in r["problems"], r


def test_the_net_pay_is_never_the_difference():
    r = read([c for c in F.one_column(SLIP) if c[3] != "SUELDO LÍQUIDO"])
    assert r["net_pay"] is None and r["problems"] == ["no_net"], r["problems"]


def test_two_net_pays_that_differ_are_neither():
    cells = F.one_column(SLIP) + [(0, 50, 900, "Líquido a Pagar"), (0, -400, 900, "$ 1"), (0, 50, 930, "Total a Pagar"), (0, -400, 930, "$ 2")]
    assert read(cells)["net_pay"] is None


def test_a_cut_page_is_refused():
    r = read([c for c in F.two_pages(SLIP) if c[0] == 0])
    assert r["problems"] and r["net_pay"] is None, r["problems"]


def test_a_date_is_not_the_period():
    cells = [c for c in F.one_column(SLIP) if not c[3].startswith("Período")] + [(0, 50, 950, "Santiago, 5 de abril de 2025")]
    assert read(cells)["period_month"] is None
    two = F.one_column(SLIP) + [(0, 50, 950, "Mes: Abril 2025")]
    assert read(two)["period_month"] is None


def test_a_rut_with_a_wrong_verifier_is_no_rut():
    assert read([(p, x, y, t.replace(F.WORKER_RUT, "11.111.111-2")) for p, x, y, t in F.one_column(SLIP)])["worker_rut"] is None


def test_a_scan_says_so():
    r = P.read_columns(F.write_scan(TMP / "scan.pdf"))
    assert r["problems"] == ["no_text"] and r["lines"] == []


def test_another_document_is_no_payslip():
    assert not read([(0, 50, 50, "Estado de cuenta de la tarjeta de crédito"), (0, 50, 80, "Total a pagar"), (0, -400, 80, "$ 50.000")])["is_payslip"]


def other_rut(body):
    return f"{body:,}".replace(",", ".") + "-" + P.rut_verifier(body)


def who(cells):
    r = read(cells)
    return r["employer_name"], r["employer_rut"], r["worker_rut"]


FOOT = lambda text: [(0, 50, 950, text)]  # noqa: E731


def test_the_employer_is_not_the_afp_nor_the_bank_nor_who_made_the_document():
    afp, bank, maker = other_rut(77_000_111), other_rut(77_000_222), other_rut(76_111_222)
    cells = F.one_column(SLIP)
    nameless = [c for c in cells if not c[3].startswith(("Razón Social", "RUT Empresa"))]
    for foot in (f"AFP Habitat S.A. RUT {afp}", f"Depósito en Banco Inventado RUT {bank}", f"Documento emitido por Nominas Inventadas SpA RUT {maker}"):
        assert who(cells + FOOT(foot)) == ("Panaderia Ficticia Ltda", "76543210-3", "11111111-1"), foot
        assert who(nameless + FOOT(foot)) == (None, None, "11111111-1"), (foot, who(nameless + FOOT(foot)))
        no_rut = [c for c in cells if not c[3].startswith("RUT Empresa")]
        assert who(no_rut + FOOT(foot)) == ("Panaderia Ficticia Ltda", None, "11111111-1"), foot
    # The maker's name and RUT at the head are not of the employer named under them.
    head = [(0, 50, 20, "Nominas Inventadas SpA"), (0, 300, 20, f"RUT {maker}")]
    assert who(head + [(p, x, y + 60, t) for p, x, y, t in cells if not t.startswith("RUT Empresa")])[:2] == ("Panaderia Ficticia Ltda", None)
    assert who(nameless + FOOT("Recibí de Panaderia Ficticia Ltda. RUT 76.543.210-3, la suma indicada"))[1] == "76543210-3"


def test_the_worker_is_not_the_employers_representative():
    rep = other_rut(12_345_678)
    foot = FOOT(f"Representante legal: Pedro Inventado RUT {rep}")
    cells = F.one_column(SLIP)
    assert who(cells + foot)[2] == "11111111-1"
    assert who([c for c in cells if F.WORKER_RUT not in c[3]] + foot)[2] is None
    # Another's payslip that the owner of the business signs is another's.
    theirs = [(p, x, y, t.replace(F.WORKER_RUT, rep)) for p, x, y, t in cells]
    assert who(theirs + FOOT(f"Firma: Juana Inventada RUT {F.WORKER_RUT}"))[2] == rep.replace(".", "")


def test_two_payslips_in_one_file_are_said_and_two_copies_are_one():
    page = lambda cells, n: [(n, x, y, t) for _, x, y, t in cells]  # noqa: E731
    r = read(F.one_column(SLIP) + page(F.one_column(replace(SLIP, month="Abril 2025")), 1))
    assert r["problems"] == ["several_payslips"] and r["period_month"] == "2025-03", r["problems"]
    r = read(F.one_column(SLIP) + page(F.one_column(SLIP), 1))
    assert r["problems"] == [] and len(r["lines"]) == 10, r["problems"]


def test_two_net_pays_are_said_as_two():
    cells = F.one_column(SLIP) + [(0, 50, 900, "Líquido a Pagar"), (0, -400, 900, "$ 1"), (0, 50, 930, "Total a Pagar"), (0, -400, 930, "$ 2")]
    assert read(cells)["problems"] == ["several_nets"]


def test_an_advance_taken_after_the_net_pay_is_said():
    y = max(c[2] for c in F.one_column(SLIP)) + 30
    r = read(F.one_column(SLIP) + [(0, 50, y, "Anticipo"), (0, -400, y, "$ 150.000"), (0, 50, y + 16, "Saldo"), (0, -400, y + 16, "$ 1.116.515")])
    assert (r["problems"], r["unread_amounts"]) == (["unread_amount"], ["Anticipo: 150000"])


def test_dollars_are_no_pesos():
    assert read(F.one_column(SLIP) + FOOT("Moneda: USD"))["unread_amounts"] == ["Moneda: USD"]
    assert read(F.one_column(SLIP) + FOOT("Valor USD: 950"))["problems"] == []


def test_a_landscape_page_turned_by_its_rotation_is_read():
    import fitz

    upright = F.write(F.one_column(SLIP), TMP / "p.pdf")
    with fitz.open(upright) as src, fitz.open() as out:
        page = out.new_page(width=1000, height=612)
        page.show_pdf_page(page.rect, src, 0, rotate=90)
        page.set_rotation(90)
        out.save(TMP / "turned.pdf")
    r = P.read_columns(TMP / "turned.pdf")
    assert r["problems"] == [] and r["net_pay"] == SLIP.pay, r["problems"]


def test_a_page_of_endless_words_is_refused():
    import fitz

    with fitz.open() as doc:
        page = doc.new_page()
        for i in range(60):
            page.insert_text((10, 10 + i * 12), "1 " * 100, fontsize=2)
        doc.save(TMP / "many.pdf")
    try:
        P.read_columns(TMP / "many.pdf")
    except ValueError as e:
        assert "words" in str(e)
    else:
        raise AssertionError("read")


def test_amounts():
    cases = {"1.234.567": 1234567, "$ 1,234,567": 1234567, "(5.000)": -5000, "-5.000": -5000, "0": 0, "1.234.567,00": 1234567, "850000": 850000}
    for text, value in cases.items():
        assert P.amount_of(text).value == value, text
    for text in ("38.894,11", "7%", "1.23", "12.34.567", "3.5 UF"):
        assert P.amount_of(text) is None, text


if __name__ == "__main__":
    for name, fn in list(globals().items()):
        if name.startswith("test_"):
            fn()
            print("ok", name)
