"""The words a Chilean payslip is read by, whoever printed it: data for `payslip_columns.py`.

Every pattern is matched against a whole label, folded (`fold`: no accents, lowercase, single spaces, no closing
colon, dots or peso sign). What a line *is* (AFP, health, allowance…) is not decided here: that table is
`server/contracts/src/payslipLineKinds.ts`, and a label it does not know is asked of the person.
"""
from __future__ import annotations

import re
import unicodedata
from typing import Optional, Tuple

RE_LABEL_TAIL = re.compile(r"[\s:$.…_]+$")


def fold(text: str) -> str:
    plain = "".join(c for c in unicodedata.normalize("NFD", text) if not unicodedata.combining(c)).lower()
    return RE_LABEL_TAIL.sub("", re.sub(r"\s+", " ", plain)).strip()


Table = Tuple[Tuple[str, str], ...]


def _first(label: str, table: Table) -> Optional[str]:
    for pattern, what in table:
        if re.fullmatch(pattern, label):
            return what
    return None


_EARNINGS = r"(?:haberes|remuneraciones|ingresos|pagos)"
_TAXABLE = r"(?:imponibles?(?: y tributables?)?|afectos)"
_NOT_TAXABLE = r"(?:(?:no|in) ?imponibles?(?: (?:y|ni) no tributables?| ni tributables?)?|exentos)"
_TOTAL = r"(?:sub[ -]?total(?:es)?|total(?:es)?|suma)(?: (?:de|del|de los))?"
_LEGAL = r"(?:legales|obligatorios|previsionales|imposiciones|leyes sociales)"
_OTHER = r"(?:varios|no legales|voluntarios|personales|internos)"

# A heading opens its side (and section); with an amount beside it, the amount is the section's total.
HEADINGS: Table = (
    (rf"(?:detalle (?:de )?)?{_EARNINGS} {_NOT_TAXABLE}", "haber:no_imponible"),
    (rf"(?:detalle (?:de )?)?{_EARNINGS} {_TAXABLE}", "haber:imponible"),
    (rf"(?:detalle (?:de )?|(?:total )?de )?{_EARNINGS}(?: del mes)?", "haber:"),
    (rf"(?:detalle (?:de )?)?(?:descuentos|deducciones) {_LEGAL}", "descuento:legal"),
    (rf"(?:detalle (?:de )?)?(?:otros (?:descuentos|egresos)|descuentos {_OTHER})", "descuento:other"),
    (r"(?:detalle (?:de )?)?(?:descuentos|deducciones|egresos|retenciones)(?: del mes)?", "descuento:"),
    (r"(?:detalle (?:de )?)?(?:(?:aportes?|costos?|cotizaciones|leyes sociales|contribuciones)(?: de cargo)?(?: del?)? (?:la )?(?:empleador|empresa|patronal(?:es)?)|aportes patronales)", "employer:"),
    (r"(?:informacion|datos|otros datos|informativos?|bases?(?: de calculo)?)(?: (?:adicional(?:es)?|previsional(?:es)?|informativ[oa]s?))?", "information:"),
)

# A total closes what came before it.
TOTALS: Table = (
    (rf"{_TOTAL} (?:{_EARNINGS} )?{_NOT_TAXABLE}", "haber:no_imponible"),
    (rf"{_TOTAL} (?:{_EARNINGS} )?{_TAXABLE}", "haber:imponible"),
    (rf"{_TOTAL} {_EARNINGS}(?: brut[oa]s?)?|total (?:bruto|devengado)", "haber:"),
    (rf"{_TOTAL} (?:descuentos|deducciones) {_LEGAL}|{_TOTAL} {_LEGAL}", "descuento:legal"),
    (rf"{_TOTAL} (?:otros (?:descuentos|egresos)|descuentos {_OTHER})", "descuento:other"),
    (rf"{_TOTAL} (?:descuentos|deducciones|egresos|retenciones)", "descuento:"),
    (rf"{_TOTAL} (?:aportes?|costos?|cotizaciones)(?: del?)? (?:la )?(?:empleador|empresa|patronal(?:es)?)|total aportes(?: patronales)?|costo (?:total )?empresa", "employer:"),
)
# A row «Totales» under two amount columns closes each.
RE_BOTH_TOTALS = re.compile(r"(?:sub ?)?total(?:es)?(?: generales| del mes)?|sumas?")

# «pay»: what is paid. «reach»: the difference before what is taken after it (an advance).
NET: Table = (
    (r"(?:(?:sueldo|monto|total|saldo|valor|remuneracion|suma) )?(?:liquid[oa]|neto)(?: total)? (?:a|por) (?:pagar|pago|recibir|percibir|depositar|cobrar)(?: \(?clp\)?)?", "pay"),
    (r"(?:total|saldo|monto|sueldo) a (?:pagar|pago|recibir|percibir|depositar)|(?:liquido|neto) (?:pagado|percibido|del mes)|liquido", "pay"),
    (r"(?:sueldo|total|remuneracion|monto|saldo) (?:liquid[oa]|neto|neta)|alcance(?: liquido)?|sub ?total liquido|liquido alcanzado|total liquido|neto", "reach"),
)

# The base the pension is a tenth of: the capped one where the payslip tells it apart.
BASE_CAPPED: Table = (
    (r"(?:base|renta|total|monto|sueldo|remuneracion)?\s*imp(?:onible)?\.? (?:afp|prev(?:ision(?:al)?)?(?:\.? ?/ ?salud)?|(?:a )?afp(?: y |/)salud|leyes sociales)(?: \(?con tope\)?)?|afecto a leyes sociales|imponible (?:con tope|topado|tope)|base (?:afp|prevision(?:al)?)", "capped"),
)
BASE_PLAIN: Table = ((r"(?:total|base|renta|sueldo|monto|remuneracion)? ?imponible(?: mes| del mes)?", "taxable"),)
NOT_TAXABLE_TOTAL: Table = ((r"total (?:haberes )?no imponible", "not_taxable"),)

# Printed among the lines, and no line: neither paid nor taken.
INFORMATION: Table = (
    (r"(?:dias?|horas?|hrs?|n° ?(?:de )?dias)(?: .*)?(?:trabajad[oa]s?|licencias?|ausencias?|ausentes|vacaciones|atrasos?|tr|enf|vac|fal|falta|contrato|jornada)", "information"),
    (r"(?:total |base |renta |monto |sueldo |remuneracion )?(?:imponible|tributable|afecto|no imponible)(?: .*)?|base (?:imponible|tributable|afp|salud|cesantia|afc|seguro).*|renta .*|afect[oa] (?:a |al )?(?:impuesto|leyes|seguro).*|tope .*|imp\. (?:prev|cesantia).*", "information"),
    (r"(?:valor |monto )?(?:uf|utm|u\.f\.?|u\.t\.m\.?)(?: .*)?|tasa .*|rebaja .*|factor .*|n° cargas.*|cargas familiares|tramo .*|pactado.*|sueldo (?:base )?(?:pactado|contrato)|sueldo base s/contrato", "information"),
    (r"(?:aporte|cotizacion|costo|cargo) ?(?:del? )?(?:la )?(?:empleador|empresa|patronal).*|(?:.* )?(?:aporte|cargo|costo) (?:del? )?empleador|(?:.* )?\(?empleador\)?|(?:sis|s\.i\.s\.?)(?: \(?[\d.,]+ ?%\)?)?|seguro (?:de )?invalidez.*|(?:cotizacion |seguro )?(?:de )?expectativa de vida.*|mutual.*|ley (?:n° ?)?16\.?744.*|cotizacion accidentes.*|.* de cargo del? empleador", "employer"),
)

EMPLOYER_LABELS = re.compile(r"(?:nombre (?:de (?:la )?)?)?(?:empresa|empleador(?:\(a\))?|razon social|entidad empleadora)|nombre o razon social|institucion")
EMPLOYER_RUT_LABELS = re.compile(rf"{EMPLOYER_LABELS.pattern}|(?:rut|r\.u\.t) (?:de (?:la |el )?|del )?(?:empresa|empleador)")
WORKER_LABELS = re.compile(r"(?:nombre (?:del? )?)?(?:trabajador(?:\(a\))?|empleado|colaborador|funcionario|senor(?:\(a\))?|sr\.?(?:\(a\))?)(?: sr\.?(?:\(a\))?)?|nombres?(?: completo| y apellidos?)?|apellidos y nombres?|cedula de identidad|c\.?i")
AFP_LABELS = re.compile(r"(?:nombre )?(?:afp|a\.f\.p|prevision(?: afp)?|institucion (?:de )?prevision(?:al)?|administradora(?: de)? fondos?(?: de pensiones)?|fondo de pensiones|regimen previsional|cotizacion afp)")
HEALTH_LABELS = re.compile(r"(?:nombre )?(?:isapre|salud|(?:institucion|sistema|prevision|fondo)(?: de)? salud|isapre ?/ ?fonasa|fonasa ?/ ?isapre)")
UF_LABELS = re.compile(r"(?:valor )?(?:de )?(?:la )?u\.?f\.?(?: del?)?(?: mes)?(?: \$)?")
UTM_LABELS = re.compile(r"(?:valor )?(?:de )?(?:la )?u\.?t\.?m\.?(?: del?)?(?: mes)?(?: \$)?")

AFP_NAMES: Tuple[Tuple[str, str], ...] = (
    (r"plan ?vital", "planvital"), (r"modelo", "modelo"), (r"uno", "uno"), (r"capital", "capital"),
    (r"cuprum", "cuprum"), (r"habitat", "habitat"), (r"pro ?vida", "provida"),
)
HEALTH_NAMES: Tuple[Tuple[str, str], ...] = (
    (r"fonasa", "fonasa"), (r"colmena", "colmena"), (r"cruz ?blanca", "cruzblanca"), (r"consalud", "consalud"),
    (r"banmedica", "banmedica"), (r"vida ?tres", "vidatres"), (r"nueva ?masvida", "nuevamasvida"), (r"esencial", "esencial"),
)
MONTHS = ("enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre")

# Named beside a RUT that is neither the employer's nor the worker's.
RE_INSTITUTION = re.compile(r"\ba\.?f\.?p\b|\bbanco\b|\bisapre\b|\bfonasa\b|\bcaja\b|\bccaf\b|\bmutual\b|\bafc\b|\bcompania de seguros\b|\badministradora de fondos\b|\brecaudador")
# A receipt at the foot: «recibí de la empresa …».
RE_RECEIVED = re.compile(r"\brecib[io](?:do)?\b")
RE_NOT_A_NAME = re.compile(r"^(?:a\.?f\.?p\b|isapre\b|fonasa\b)|\b(?:emitid|generad|impres|procesad)[oa] (?:por|con|en)\b|\bsoftware\b|\bwww\b")
RE_REPRESENTATIVE = re.compile(r"\brepresentante\b|\brep\. ?legal\b|\bp\.? ?p\.? empleador\b")
# Amounts in dollars, unless it is the day's rate that is printed.
RE_DOLLARS = re.compile(r"\busd\b|us\$|\bdolares\b")
RE_RATE = re.compile(r"\bvalor\b|\bcambio\b|\bobservado\b|\bt/c\b")
RE_ADVANCE = re.compile(r"(?:descuento |dcto\.? )?anticipos?(?: .*)?")

RE_TITLE = re.compile(r"liquidacion(?:es)?(?: \w+)? (?:de |del )?(?:sueldos?|remuneracion(?:es)?|haberes|honorarios y sueldos|mes)|comprobante de (?:pago de )?(?:remuneracion(?:es)?|sueldos?)|liquidacion mensual|detalle de remuneracion(?:es)?")
RE_SEVERANCE_TITLE = re.compile(r"\bfiniquito\b")

heading_of = lambda label: _first(label, HEADINGS)  # noqa: E731
total_of = lambda label: _first(label, TOTALS)  # noqa: E731
net_of = lambda label: _first(label, NET)  # noqa: E731
capped_base = lambda label: _first(label.strip(), BASE_CAPPED)  # noqa: E731
plain_base = lambda label: _first(label.strip(), BASE_PLAIN)  # noqa: E731
not_taxable_total = lambda label: _first(label, NOT_TAXABLE_TOTAL)  # noqa: E731
information_of = lambda label: _first(label, INFORMATION)  # noqa: E731
