"""Invented payslips in several designs, for the tests. No real person, employer or amount.

Each design is a function from a `Slip` to the cells printed, `(page, x, y, text)`; an amount's x is its right edge.
"""
from __future__ import annotations

import sys
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Callable, Dict, List, Optional, Tuple

Cell = Tuple[int, float, float, str]
Line = Tuple[str, int]

WORKER_RUT = "11.111.111-1"
EMPLOYER_RUT = "76.543.210-3"


@dataclass(frozen=True)
class Slip:
    employer: str = "Panaderia Ficticia Ltda."
    month: str = "Marzo 2025"
    taxable: Tuple[Line, ...] = (("Sueldo Base", 1_200_000), ("Gratificación Legal", 209_396), ("Bono Asistencia", 40_604))
    other_earnings: Tuple[Line, ...] = (("Colación", 60_000), ("Movilización", 45_000))
    legal: Tuple[Line, ...] = (("AFP Habitat", 163_415), ("Fonasa 7%", 101_500), ("Seguro de Cesantía", 8_700), ("Impuesto Único", 10_170))
    other: Tuple[Line, ...] = (("Cuota Sindical", 4_700),)
    employer_costs: Tuple[Line, ...] = (("Seguro de Invalidez (SIS)", 26_970), ("Mutual de Seguridad", 13_485), ("Aporte Empleador AFC", 34_800))
    net: Optional[int] = None

    @property
    def total_taxable(self) -> int:
        return sum(a for _, a in self.taxable)

    @property
    def earnings(self) -> int:
        return self.total_taxable + sum(a for _, a in self.other_earnings)

    @property
    def deductions(self) -> int:
        return sum(a for _, a in self.legal + self.other)

    @property
    def pay(self) -> int:
        return self.earnings - self.deductions if self.net is None else self.net


def dots(value: int) -> str:
    return f"{value:,}".replace(",", ".")


class Page:
    def __init__(self) -> None:
        self.cells: List[Cell] = []
        self.page, self.y = 0, 40.0

    def put(self, x: float, text: str) -> "Page":
        self.cells.append((self.page, x, self.y, text))
        return self

    def amount(self, right: float, text: str) -> "Page":
        return self.put(-right, text)

    def down(self, by: float = 16) -> "Page":
        self.y += by
        return self


def one_column(s: Slip) -> List[Cell]:
    """One list under headings, dots and peso signs, the employer's contributions after the deductions."""
    p = Page()
    p.put(180, "LIQUIDACIÓN DE SUELDO").down(24)
    p.put(50, f"Razón Social: {s.employer}").down().put(50, f"RUT Empresa: {EMPLOYER_RUT}").down()
    p.put(50, "Trabajador: Juana Inventada Prueba").down().put(50, f"RUT: {WORKER_RUT}").down()
    p.put(50, f"Período: {s.month}").down().put(50, "Fecha de ingreso: 01/06/2021").down()
    p.put(50, "Días Trabajados").amount(400, "30").down(24)
    for title, lines, total in (("Haberes Imponibles", s.taxable, "Total Imponible"), ("Haberes No Imponibles", s.other_earnings, "Total No Imponible")):
        p.put(50, title).down()
        for label, amount in lines:
            p.put(60, label).amount(400, f"$ {dots(amount)}").down()
        p.put(50, total).amount(400, f"$ {dots(sum(a for _, a in lines))}").down()
    p.put(50, "TOTAL HABERES").amount(400, f"$ {dots(s.earnings)}").down(24)
    p.put(50, "Descuentos Legales").down()
    for label, amount in s.legal:
        p.put(60, label).amount(400, f"$ {dots(amount)}").down()
    p.put(50, "Otros Descuentos").down()
    for label, amount in s.other:
        p.put(60, label).amount(400, f"$ {dots(amount)}").down()
    p.put(50, "TOTAL DESCUENTOS").amount(400, f"$ {dots(s.deductions)}").down(24)
    p.put(50, "SUELDO LÍQUIDO").amount(400, f"$ {dots(s.pay)}").down(24)
    p.put(50, "Aportes del Empleador").down()
    for label, amount in s.employer_costs:
        p.put(60, label).amount(400, f"$ {dots(amount)}").down()
    return p.cells


def two_columns(s: Slip) -> List[Cell]:
    """Earnings left and deductions right, with codes and a quantity column, plain commas, no sections; the employer's
    contributions in a third column."""
    p = Page()
    p.put(200, "Comprobante de Remuneraciones").down(20)
    p.put(30, "Empleador").put(110, s.employer).put(330, "R.U.T.").put(400, EMPLOYER_RUT).down()
    p.put(30, "Nombre").put(110, "Juana Inventada Prueba").put(330, "Cédula").put(400, WORKER_RUT).down()
    p.put(30, "Mes").put(110, s.month).put(330, "AFP").put(400, "Habitat").down()
    p.put(30, "Valor UF").put(110, "38.894,11").put(330, "Salud").put(400, "Fonasa").down(24)
    p.put(30, "Haberes").put(230, "Descuentos").put(430, "Aportes del Empleador").down()
    left, right, third = list(s.taxable + s.other_earnings), list(s.legal + s.other), list(s.employer_costs)
    for i in range(max(len(left), len(right), len(third))):
        for column, x in ((left, 30), (right, 230), (third, 430)):
            if i < len(column):
                p.put(x, column[i][0][:22]).amount(x + 180 if x < 430 else 595, f"{column[i][1]:,}")
        p.down()
    p.put(30, "Total Haberes").amount(210, f"{s.earnings:,}").put(230, "Total Descuentos").amount(410, f"{s.deductions:,}").down()
    p.put(30, "Total Imponible").amount(210, f"{s.total_taxable:,}").down(24)
    p.put(230, "Líquido a Pagar").amount(410, f"{s.pay:,}").down()
    return p.cells


def amount_columns(s: Slip) -> List[Cell]:
    """One column of labels with a code, an amount column per side, the totals on one row."""
    p = Page()
    p.put(180, f"Liquidación de Remuneraciones {s.month}").down(24)
    p.put(40, f"Empresa: {s.employer}").put(330, f"RUT: {EMPLOYER_RUT}").down()
    p.put(40, "Empleado: Juana Inventada Prueba").put(330, f"RUT: {WORKER_RUT}").down()
    p.put(40, "Institución Previsional: AFP Habitat").put(330, f"Total Imponible: {dots(s.total_taxable)}").down(24)
    p.put(40, "Cód.").put(90, "Concepto").put(260, "Cantidad").put(350, "Haberes").put(470, "Descuentos").down()
    code = 100
    for lines, right in ((s.taxable + s.other_earnings, 390), (s.legal + s.other, 520)):
        for label, amount in lines:
            code += 1
            p.put(40, str(code)).put(90, label)
            if label == "Sueldo Base":
                p.amount(290, "30")
            p.amount(right, dots(amount)).down()
    p.put(90, "Totales").amount(390, dots(s.earnings)).amount(520, dots(s.deductions)).down(24)
    p.put(350, "Líquido a Percibir").amount(520, dots(s.pay)).down()
    return p.cells


def bare_list(s: Slip) -> List[Cell]:
    """Headings and lines and the net pay: no total of anything."""
    p = Page()
    p.put(180, "Liquidación de Sueldo").down(24).put(50, s.employer).down().put(50, f"RUT {EMPLOYER_RUT}").down(24)
    p.put(50, f"Trabajador: Juana Inventada Prueba, RUT {WORKER_RUT}").down().put(50, f"Mes de {s.month}").down(24)
    p.put(50, "HABERES").down()
    for label, amount in s.taxable + s.other_earnings:
        p.put(50, label).amount(400, dots(amount)).down()
    p.put(50, "DESCUENTOS").down()
    for label, amount in s.legal + s.other:
        p.put(50, label).amount(400, dots(amount)).down()
    p.put(50, "Líquido a Pago").amount(400, dots(s.pay)).down()
    return p.cells


def two_pages(s: Slip) -> List[Cell]:
    """The one-column design with the deductions on a second page."""
    cells = one_column(s)
    cut = next(y for _, _, y, text in cells if text == "Descuentos Legales")
    return [(0, x, y, t) if y < cut else (1, x, y - cut + 60, t) for _, x, y, t in cells]


DESIGNS: Dict[str, Callable[[Slip], List[Cell]]] = {
    "one_column": one_column,
    "two_columns": two_columns,
    "amount_columns": amount_columns,
    "bare_list": bare_list,
    "two_pages": two_pages,
}


def write(cells: List[Cell], path: Path, size: float = 9) -> Path:
    import fitz  # type: ignore

    with fitz.open() as doc:
        for n in range(max((c[0] for c in cells), default=0) + 1):
            page = doc.new_page(width=612, height=1000)
            for number, x, y, text in cells:
                if number == n:
                    at = x if x >= 0 else -x - fitz.get_text_length(text, fontname="helv", fontsize=size)
                    page.insert_text((at, y), text, fontsize=size, fontname="helv")
        doc.save(path)
    return path


def write_scan(path: Path) -> Path:
    """A page with a drawing and no text."""
    import fitz  # type: ignore

    with fitz.open() as doc:
        doc.new_page().draw_rect(fitz.Rect(50, 50, 300, 300))
        doc.save(path)
    return path


if __name__ == "__main__":
    # `payslip_fixture.py <design|scan> <out.pdf>`: for the TypeScript tests.
    design, out = sys.argv[1], Path(sys.argv[2])
    if design == "scan":
        write_scan(out)
    else:
        write(DESIGNS[design](Slip()), out)
