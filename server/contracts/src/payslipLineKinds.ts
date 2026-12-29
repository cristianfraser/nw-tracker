/**
 * What a printed line of a Chilean payslip is, by its side and label: the table every payslip is read with, whoever
 * printed it. The server decides a line's kind with it at import; the ingest side finds with it the labels a person
 * has to be asked about (`ingest/src/payroll/payslipJudge.ts`). A kind a person stated wins over the table.
 */

export const PAYSLIP_HABER_KINDS = [
  "base_salary",
  "gratification",
  "bonus",
  "allowance",
  "life_insurance_benefit",
  "absence",
  "vacation_pay",
  "indemnity_notice",
  "indemnity_years_of_service",
  "indemnity_voluntary",
  /** A contractor's fee (the 2021 USD contract, paid without payslips). */
  "contractor_fee",
  /** Any other taxable earning: overtime, commissions, a shift allowance. */
  "other_taxable",
  /** Any other earning that is not taxable. */
  "other_non_taxable",
] as const;

export const PAYSLIP_DESCUENTO_KINDS = [
  /** The AFP line as printed: the mandatory 10 % plus the AFP's commission. */
  "pension",
  /** Health up to what the payslip calls the legal contribution (or the whole plan when printed as one line). */
  "health",
  /** The Isapre plan's cost above the legal 7 %. */
  "health_additional",
  /** The worker's unemployment-insurance share. */
  "unemployment",
  "income_tax",
  "voluntary_pension",
  "life_insurance",
  /** An advance paid earlier, netted here. */
  "advance",
  /** A finiquito's contributions printed as one amount (pension + health + unemployment). */
  "social_security",
  /** A transfer fee taken from the pay before it arrived. */
  "transfer_fee",
  /** Any other deduction the law orders (a court's withholding). */
  "other_legal",
  /** Any other deduction: a loan's instalment, union dues, the canteen. */
  "other_deduction",
] as const;

export type ClPayslipHaberKind = (typeof PAYSLIP_HABER_KINDS)[number];
export type ClPayslipDescuentoKind = (typeof PAYSLIP_DESCUENTO_KINDS)[number];
export type ClPayslipLineKind = ClPayslipHaberKind | ClPayslipDescuentoKind;

export const CL_PAYSLIP_LINE_KINDS = [...PAYSLIP_HABER_KINDS, ...PAYSLIP_DESCUENTO_KINDS] as const;

type ClSide = "haber" | "descuento";
type Rule = { side: ClSide; pattern: RegExp; kind: ClPayslipLineKind };

const AFP = "a\\.?f\\.?p\\.?";
/** What a contribution's label starts with: «Cotización obligatoria», «Dcto. legal», «Aporte trabajador». */
const TAKEN = "(?:(?:cotizacion(?:es)?|cotiz\\.?|cot\\.?|descuento|descto\\.?|desc\\.?|dcto\\.?|aporte|monto|pago)\\s*(?:legal|obligatori[ao]|oblig\\.?|previsional|previs?\\.?|individual|trabajador)?\\s*(?:de |del |a )?\\s*)?";
const AFTER = "(?:[ (-].*)?";
const ISAPRES = "colmena|cruz ?blanca|consalud|banmedica|vida ?tres|nueva ?masvida|esencial";
const AFPS = "habitat|provida|capital|cuprum|modelo|plan ?vital|uno";

/** Over the label as {@link normalizePayslipLabel} gives it; the first match wins, so a payslip on file keeps its kinds: add below. */
const RULES: readonly Rule[] = [
  { side: "haber", pattern: /^sueldo (ganado|base|del mes|de \d+ dias)$|^remuneracion del ultimo mes/, kind: "base_salary" },
  { side: "haber", pattern: /gratif/, kind: "gratification" },
  { side: "haber", pattern: /^aguinaldo$|^bonos?$/, kind: "bonus" },
  { side: "haber", pattern: /colacion|movilizacion|teletrabajo|conectividad|^asignaciones no imponibles/, kind: "allowance" },
  { side: "haber", pattern: /^seguro vida/, kind: "life_insurance_benefit" },
  { side: "haber", pattern: /inasistencia/, kind: "absence" },
  { side: "haber", pattern: /^indemnizacion por vacaciones/, kind: "vacation_pay" },
  { side: "haber", pattern: /^indemnizacion sustitutiva del aviso previo/, kind: "indemnity_notice" },
  { side: "haber", pattern: /^indemnizacion por anos de servicio/, kind: "indemnity_years_of_service" },
  { side: "haber", pattern: /^indemnizacion (convencional|pactada|voluntaria)/, kind: "indemnity_voluntary" },
  { side: "haber", pattern: /^honorarios/, kind: "contractor_fee" },

  { side: "descuento", pattern: /adicional (isapre|salud)/, kind: "health_additional" },
  { side: "descuento", pattern: /^(descuento afp|afp|cotizacion obligatoria afp|cotiz\. previ\. obligatoria|a\.f\.p\. .*|fondo de pensiones.*)$/, kind: "pension" },
  { side: "descuento", pattern: /^(cotizacion salud|cotiz\. salud obligatoria|isapre.*|7 % isapre|fonasa.*|fondo de salud.*)$/, kind: "health" },
  { side: "descuento", pattern: /cesantia|desempleo/, kind: "unemployment" },
  { side: "descuento", pattern: /^impuesto/, kind: "income_tax" },
  { side: "descuento", pattern: /^apv\b|^descuento a\.?p\.?v/, kind: "voluntary_pension" },
  { side: "descuento", pattern: /^seguro vida/, kind: "life_insurance" },
  { side: "descuento", pattern: /^anticipo/, kind: "advance" },
  { side: "descuento", pattern: /^cotizaciones de seguridad social/, kind: "social_security" },
  { side: "descuento", pattern: /^comision (de )?transferencia/, kind: "transfer_fee" },

  // The usual names in other employers' payslips.
  { side: "haber", pattern: /^(sueldo|salario|remuneracion|renta)( (base|fij[oa]|mensual|contractual|proporcional|mes))*( \(?\d+ dias\)?)?$|^dias trabajados$/, kind: "base_salary" },
  { side: "haber", pattern: /^(horas?|hrs?\.?) ?(extras?|extraordinarias?)|^sobretiempo|^comision(es)?\b|^semana corrida|^recargo |^(bono )?turno|^asig(\.|nacion) (de )?(zona|titulo|antiguedad|responsabilidad|cargo)/, kind: "other_taxable" },
  { side: "haber", pattern: /^(bono|aguinaldo|incentivo|premio)\b/, kind: "bonus" },
  { side: "haber", pattern: /viatico|perdida de caja|desgaste de herramientas|asig(\.|nacion) familiar|cargas? familiar|sala cuna/, kind: "allowance" },
  { side: "haber", pattern: /^(feriado|vacaciones) proporcional(es)?|^indemnizacion (de |del |por )?feriado/, kind: "vacation_pay" },
  { side: "haber", pattern: /^(indemnizacion )?(por |sustitutiva )?(mes de )?aviso previo|^mes de aviso/, kind: "indemnity_notice" },
  { side: "haber", pattern: /^(indemnizacion )?(por )?anos? de servicios?/, kind: "indemnity_years_of_service" },

  { side: "descuento", pattern: /ahorro previsional voluntario|\ba\.?p\.?v\.?(\b|$)/, kind: "voluntary_pension" },
  { side: "descuento", pattern: /^(adicional|diferencia|exceso|excedente|dif\.?)( de| del)?( plan)?( de)? (isapre|salud|plan|7 ?%)|^(isapre|salud) (adicional|voluntari[oa])|^cotizacion (adicional|voluntaria)( de)? salud/, kind: "health_additional" },
  { side: "descuento", pattern: new RegExp(`^${TAKEN}(?:fondos? (?:de )?)?(?:${AFP}|pension(?:es)?|prevision(?:al)?|previsional)(?: (?:${AFPS}))?(?: (?:obligatori[ao]|trabajador))?(?: ?\\(?[\\d.,]+ ?%\\)?)?$|^${TAKEN}(?:${AFPS})(?: ?\\(?[\\d.,]+ ?%\\)?)?$|^comision ${AFP}`), kind: "pension" },
  { side: "descuento", pattern: new RegExp(`^${TAKEN}(?:7 ?% )?(?:de )?(?:salud|isapre|fonasa|${ISAPRES})${AFTER}$`), kind: "health" },
  { side: "descuento", pattern: /^(seguro |cotizacion |aporte )?a\.?f\.?c\.?( trabajador)?( ?\(?[\d.,]+ ?%\)?)?$/, kind: "unemployment" },
  { side: "descuento", pattern: /^(imp(to)?\.?|i\.?u\.?s\.?c\.?|retencion( de)? impuesto|tributo)( |$)/, kind: "income_tax" },
  { side: "descuento", pattern: /^(seguro|seg\.) (de |colectivo de )?(vida|complementario|catastrofico|dental)/, kind: "life_insurance" },
  { side: "descuento", pattern: /^(descuento|descto\.?|desc\.?|dcto\.?) (de )?anticipo|^quincena$/, kind: "advance" },
  { side: "descuento", pattern: /^(retencion judicial|pension(es)? (de )?aliment)/, kind: "other_legal" },
  { side: "descuento", pattern: /sindica(l|to)|^(cuota )?prestamo|^credito (caja|social|ccaf)|caja (de )?compensacion|^ccaf|cooperativa|^casino|bienestar/, kind: "other_deduction" },
];

/** The label as the rules read it. */
export function normalizePayslipLabel(label: string): string {
  return label
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/\s*\(LQ\)\s*$/i, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/** The kind the table gives a printed label, or null: nobody knows it but the person. */
export function clPayslipLineKind(side: ClSide, label: string): ClPayslipLineKind | null {
  const norm = normalizePayslipLabel(label);
  return RULES.find((r) => r.side === side && r.pattern.test(norm))?.kind ?? null;
}

/** Haber kinds that are taxable pay when the payslip prints no section. */
const TAXABLE_KINDS = new Set<string>(["base_salary", "gratification", "bonus", "life_insurance_benefit", "absence", "other_taxable"] satisfies ClPayslipHaberKind[]);

/**
 * Whether a haber is taxable pay («imponible»): as the payslip prints its section (Talana's
 * teletrabajo allowance is taxable), else by its kind.
 */
export function payslipHaberIsTaxable(l: { side: string; section: string | null; kind: string | null }): boolean {
  if (l.side !== "haber") return false;
  if (l.section === "imponible") return true;
  if (l.section === "no_imponible") return false;
  return l.kind != null && TAXABLE_KINDS.has(l.kind);
}
