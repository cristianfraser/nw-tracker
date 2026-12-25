/**
 * MetLife Hipotecario's «Liquidación prepago de crédito hipotecario» PDF: what a prepayment would cost
 * if it were paid on the day it was calculated for («Valores calculados al»), which is not the day it
 * was mailed. The text is `pdftotext -layout`'s.
 *
 * - **Each document has its own number style.** Some print «40.000,50» and others «40,000.50». It is
 *   read from «Paridad», which always has two decimals, and every other figure must be in that style:
 *   «400.000» alone would be read as either.
 * - A document is one by its title, never by its file name (one was named after the client).
 * - Both columns are held to each other: the rows add up to the total, and the capital in the loan's
 *   currency at the printed rate is the capital in pesos.
 */
import { mortgagePrepaymentSimulationKind, parseChileanNumber, parseDdMmYyToIso, parseUsNumber, type MortgagePrepaymentSimulationPayload } from "nw-tracker-contracts";

const TITLE = /LIQUIDACI\S{1,2}N PREPAGO DE CR\S{1,2}DITO HIPOTECARIO/i;
const STYLES = [
  { figure: /^\d{1,3}(?:\.\d{3})*,\d+$|^\d{1,3}(?:\.\d{3})*$/, rate: /^\d{1,3}(?:\.\d{3})*,\d{2}$/, parse: parseChileanNumber },
  { figure: /^\d{1,3}(?:,\d{3})*\.\d+$|^\d{1,3}(?:,\d{3})*$/, rate: /^\d{1,3}(?:,\d{3})*\.\d{2}$/, parse: parseUsNumber },
];
/** Up to six rows, each rounded to a coin on its own. */
const ROUNDING_COINS = 3;

const LOAN_CURRENCY = "uf";
const PAYMENT_CURRENCY = "clp";

/** Rows of the prepayment the ledger has no column for, and what was owed besides it, by their labels. */
const OTHER = ["SEGUROS MES PREPAGO", "SEGUROS MESES DE GRACIA", "PROVISION DIVIDENDOS", "GASTOS DE ALZAMIENTO"];
const UNPAID = ["MONTO DIVIDENDOS IMPAGOS", "INTERES PENAL DIV.", "GASTOS DE COBRANZA DIV."];

/** The document's figures, or null when the text is another document. Throws when it is one and does not read. */
export function decodeMetlifePrepaymentSimulation(text: string): MortgagePrepaymentSimulationPayload | null {
  if (!TITLE.test(text)) return null;
  const fail = (why: string): never => {
    throw new Error(`MetLife prepayment simulation: ${why}`);
  };
  const lines = text.split("\n").map((l) => l.trim());
  /** What follows a label on its line; a label must be printed once. */
  const after = (label: string): string => {
    const hits = lines.filter((l) => l.startsWith(label));
    const [line] = hits;
    if (line == null || hits.length > 1) return fail(`${hits.length} rows «${label}»`);
    return line.slice(label.length).trim();
  };
  const rate = after("Paridad:");
  const style = STYLES.find((s) => s.rate.test(rate)) ?? fail(`unreadable rate «${rate}»`);
  const figure = (raw: string, label: string): number => (style.figure.test(raw) ? style.parse(raw) : fail(`«${label}» prints «${raw}», not in the document's number style`));
  const row = (label: string): { loan: number; pesos: number } => {
    const [loan, pesos, ...rest] = after(label).split(/\s+/);
    if (loan == null || pesos == null || rest.length > 0) return fail(`«${label}» has no two figures`);
    return { loan: figure(loan, label), pesos: figure(pesos, label) };
  };

  if (after("MONEDA DE ORIGEN").toUpperCase() !== "UF") fail(`the loan is in «${after("MONEDA DE ORIGEN")}»`);
  const type = after("TIPO DE PREPAGO");
  const kind = /^parcial\b/i.test(type) ? "partial" : /^total\b/i.test(type) ? "total" : fail(`unknown type «${type}»`);
  const quoted = after("Valores calculados al:");
  const quotedOn = parseDdMmYyToIso(quoted) ?? fail(`unreadable day «${quoted}»`);

  const capital = row("MONTO DE PREPAGO A CAPITAL");
  const commission = row("COMISION DE PREPAGO");
  const interest = row("INTERES DEVENGADO");
  const others = OTHER.map(row);
  const unpaid = UNPAID.map(row);
  const total = row("TOTAL A PAGAR");
  const parts = [capital, commission, interest, ...others, ...unpaid];
  const pesos = (rows: readonly { pesos: number }[]) => rows.reduce((s, r) => s + r.pesos, 0);
  if (Math.abs(pesos(parts) - total.pesos) > ROUNDING_COINS) fail(`its rows add up to ${pesos(parts)}, not to its total of ${total.pesos}`);
  // The loan's figure is rounded to its fourth decimal, half of which is worth this many pesos.
  const slack = 1 + style.parse(rate) * 0.0001;
  if (Math.abs(capital.loan * style.parse(rate) - capital.pesos) > slack) fail("its capital in UF is not its capital in pesos at its own rate");

  return mortgagePrepaymentSimulationKind.payload.parse({
    lender: "metlife",
    credit_number: after("NUMERO DE OPERACION"),
    quoted_on: quotedOn,
    kind,
    loan_currency: LOAN_CURRENCY,
    payment_currency: PAYMENT_CURRENCY,
    original_loan: figure(after("MONTO MUTUO"), "MONTO MUTUO"),
    capital_loan: capital.loan,
    capital: capital.pesos,
    commission: commission.pesos,
    interest: interest.pesos,
    other: pesos(others),
    unpaid: pesos(unpaid),
    total: total.pesos,
  });
}
