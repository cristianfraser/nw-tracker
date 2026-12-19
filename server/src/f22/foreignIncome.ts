/**
 * Foreign-source income a Chilean tax resident declares in the F22 besides the foreign dividends
 * and share sales `f22/draft` already reads: a salary earned abroad, and the interest a foreign
 * broker pays. Chile taxes a resident on worldwide income (art. 3 LIR) and credits the tax paid
 * abroad (art. 41 A, with the Chile–US treaty from income year 2024, art. 23 of the treaty).
 *
 * Sources (read 2026-11-10): the SII's AT2026 Formulario 22 (`f22_at2026.pdf`,
 * sii.cl/ayudas/formularios) and its line-by-line instructions — the Suplemento's text per line,
 * `sii.cl/servicios_online/renta/2026/archivos/l<N>_instruccion.pdf` —, Circular N° 31 de 2021
 * (art. 41 A after Ley 21.210, the instructions every line delegates the credit to), the SII's
 * observation G08 (AT2026) and the Chile–US convention (`sii.cl/pagina/jurisprudencia/convenios/
 * chile_usa_ing.pdf`).
 *
 * **A US salary** (the `jurisdiction = 'us'` pay stubs) is an art. 42 N°1 income obtained abroad:
 *
 * - **Code 1030, línea 13** «Sueldos y otras rentas similares de fuente extranjera» (líneas 12 and
 *   13 of the AT2026 form; this module once named them 11 and 12). Instrucciones 13.3: «Cuando sean
 *   de FE, se deberán declarar en el código 1030 de esta línea, hayan soportado o no impuestos en el
 *   extranjero», and 161 = 1098 + 1030. **The amount is the Renta Neta of art. 41 A N°3: the gross
 *   pay less the US income tax, nothing else deducted.** Circular 31 §1.2.2.2.2 a) i): «las rentas
 *   líquidas percibidas del N° 1 del artículo 42 no admiten deducción de gasto alguno … salvo las
 *   cotizaciones obligatorias destinadas a la formación de los fondos de previsión y retiro y las
 *   cotizaciones que se destinen para financiar las prestaciones de salud, establecidas en la
 *   legislación chilena» — Social Security and Medicare are US contributions, not Chilean ones, so
 *   they are not deducted (until 2026-11-10 this module read them like the AFP and health of a
 *   Chilean payslip and took them off); the 401(k) deferral, the HSA and the health premiums are
 *   not deductible either and stay in. «Líquida» is net of the US income tax (the 1040's line 24,
 *   see the credit), which the incremento in 748 adds back.
 * - **Conversion: the dólar observado at the end of the year, no IPC reajuste.** Instrucciones
 *   13.3: «De tener aplicación el artículo 41 A de la LIR, las rentas de FE se convertirán a su
 *   equivalente en pesos chilenos conforme lo dispuesto en la letra a) del N° 7 de dicho
 *   artículo»; Circular 31 §1.3.2.2: the parity of the day the amounts were received, «salvo
 *   tratándose de contribuyentes no obligados a aplicar normas sobre corrección monetaria, en cuyo
 *   caso se aplicará la paridad cambiaria vigente al término del ejercicio respectivo» — a person
 *   keeps no books, so the year end; §1.2.2.2.1 b) i)–ii) says the same for the art. 42 incomes
 *   and the taxes on them, and annex 3 converts a June salary «según tipo de cambio vigente al
 *   término del ejercicio» with no reajuste. The dividends in 1104 already convert that way. Until
 *   2026-11-10 each stub converted at its pay day's observado and was reajustado to December. For
 *   an open year the latest observado stands in (`provisional`).
 * - **The credit** is the US federal income tax of the year: the 1040's line 24 (total tax, the
 *   filed return when one is stored, else the draft — v1 has no income but wages and a little bank
 *   interest, so all of it is read as the salary's: an assumption kept), converted at the same
 *   year-end rate (Circular 31 §1.2.2.2.1 b) ii)). FICA is not a creditable tax: the convention's
 *   art. 2(3)(a) covers «the Federal income taxes imposed by the Internal Revenue Code (but
 *   excluding social security taxes)». **Crédito Total Disponible = the tope individual only**
 *   (Circular 31 §1.2.2.2.2 a) ii) and footnote 22: for art. 42 N°1 incomes «solo se aplicará el
 *   tope individual», no tope global): the lesser of the tax and 35 % of the Renta Bruta
 *   ({@link FOREIGN_TAX_CREDIT_CAP}; the gross pay, which the W-2 states, so the 35/65 formula for
 *   a gross that cannot be proven is not needed). It is the incremento in **748, línea 14**
 *   (Instrucciones 14.2: «los contribuyentes que declaren rentas en el código 1104 de la línea 12 y
 *   código 1030 de la línea 13 del F-22 deben registrar el aludido incremento por IPE en el código
 *   748, para luego anotar con los límites establecidos en la ley el crédito por dicho concepto en
 *   el código 1018 de la línea 45») and the credit in **1018, línea 45** («Crédito al IUSC o IGC
 *   por impuestos soportados en el exterior, según arts. 41 A N°4 letra B) o N° 5 LIR»;
 *   Instrucciones 45.1 c): art. 42 N°1 incomes declared in 1030). No refund (45.1: «El remanente …
 *   no dará derecho a devolución o imputación a otros impuestos, ni podrá recuperarse en los años
 *   posteriores»): `computeF22Tax` caps it at the IGC on the Renta Imponible (1030 + its 748) by
 *   the one-decimal proportion of Circular 31 §1.2.2.2.1 b) (`f22ForeignSalaryCreditCap`), taken
 *   after every other credit («con posterioridad a cualquier otro crédito autorizado por la ley» —
 *   the chain's 304 is a sum, so the order changes nothing). Remaining assumptions: line 24 as the
 *   salary's whole tax; the April settlement's part of it converts at the same year-end rate.
 *
 * **Code 746 is not this credit.** Observation G08 names both because it covers both: 746 is
 * línea 49, «Crédito al IGC por impuestos soportados en el exterior, según art. 41 A N° 4 letra A)
 * letra b) LIR» — Instrucciones 49.1: the credit «asociado a los retiros y dividendos que
 * percibieron … en su calidad de propietarias de empresas domiciliadas o residentes en el país …
 * informado … mediante los Certificados Modelos N° 43, 44, 70 y 71», a Chilean company's
 * pass-through; a natural person's own foreign dividends go in 1104 with their credit in 1018
 * (Instrucciones 12.3: «El crédito por IPE a que dan derecho las rentas que se declaren en esta
 * línea … se deberá registrar como incremento en el código 748 de la línea 14 del F-22 y luego
 * trasladarse a la línea 45»; 45.1 a)). The chain subtracts a filed 746 in 304 (`f22Code304`) and
 * never drafts it.
 *
 * **A broker's foreign-held cash interest or a US bank's interest** (`savings_earnings` on broker
 * cash whose interest is sourced abroad — `interestCountry`, `taxFacts/payers.ts`: IBKR's cash, and
 * Fintual's and Racional's dollars swept at their US custodian —; or on a dollar account at a US
 * bank, `usBankAccounts.ts`) is «otras rentas de fuente extranjera» (línea 12, code 1104, with the
 * dividends). No US tax is withheld from a US resident's interest, so it carries no credit.
 * Converted like the dividends: at the 31-December observado.
 */
import { sumInCurrency } from "../displayUnits.js";
import { interestPayerKey } from "../dj1929InterestPayers.js";
import { wholeYearWindow, windowWithinYear, type DateWindow } from "../dateWindow.js";
import { CHILE_US_TREATY_FIRST_INCOME_YEAR, FOREIGN_TAX_CREDIT_CAP } from "../legalParameters.js";
import { interestFacts } from "../taxFacts/interest.js";
import type { AccountPayer } from "../taxFacts/payers.js";
import { usPayStubFacts } from "../taxFacts/salaries.js";

/**
 * A payer whose interest is foreign-source for a Chilean resident: broker cash whose interest is
 * sourced abroad (a broker domiciled abroad, or a Chilean broker's dollars at its US custodian), or
 * a US bank's dollar account (`taxFacts/payers.ts`).
 */
export function isForeignInterestPayerForChile(p: AccountPayer): boolean {
  return p.kind === "broker" ? p.interestCountry !== "CL" : p.country === "US" && p.currency === "usd"; // convention-ok: the F22's foreign-income readers are the US salary and dollar bank interest
}

/**
 * How the F22 reads the year's US income tax (the 1040's line 24): the filed return when stored,
 * else the draft; a nonresident alien's year has no draft (a Form 1040-NR is not drafted) and reads
 * as that — no credit until the filed return is stored. The F22's composition (`f22/draft.ts`)
 * provides it; this module never reads the 1040 itself (the 1040 reads the F22 back, so the two
 * draft modules meet only through this parameter).
 */
export type F22UsTaxRead = { usd: number; source: "filed" | "draft" } | { usd: 0; source: "nonresident_alien_not_drafted" };
export type F22UsTaxReader = (incomeYear: number) => F22UsTaxRead;

export type F22ForeignSalaryStub = {
  payDate: string;
  employer: string;
  /** Every haber of the stub: the Renta Bruta before the US tax. */
  grossUsd: number;
  /** Social Security and Medicare withheld — reported, not deductible (Circular 31 §1.2.2.2.2 a) i)). */
  ficaUsd: number;
  /** The year-end observado every stub converts at. */
  observado: number;
  /** grossUsd × observado. */
  incomeClp: number;
};

/** The year-end rate the salary and its tax convert at (art. 41 A N°7 letra a): the latest observado while the year is open. */
export type F22ForeignYearEnd = { observado: number; provisional: boolean };

export type F22ForeignSalary = {
  stubs: F22ForeignSalaryStub[];
  /** Σ gross pay, dollars (the Renta Bruta). */
  incomeUsd: number;
  /** The same in pesos at the year-end observado: the income before the US tax. */
  grossClp: number;
  /**
   * The 1040's line 24 and where it came from; null without stubs or in a non-resident window (no
   * credit there: the salary is not declared). `nonresident_alien_not_drafted`: the person was a
   * nonresident alien of the US, whose Form 1040-NR the app does not draft — 0 and no credit until
   * the filed return is stored (`recordFiledF1040`).
   */
  usTaxUsd: number;
  usTaxSource: F22UsTaxRead["source"] | null;
  /** The US tax in pesos at the year-end observado. */
  usTaxClp: number;
  /** 1030: grossClp − usTaxClp (the Renta Neta). */
  netClp: number;
  /** min(US tax, 35 % of the gross): the Crédito Total Disponible before the IGC cap, and the incremento (748). */
  creditClp: number;
  /** The year is open: the latest observado stood in for the year end's. */
  provisional: boolean;
};

/** One interest credit; `payerKey` names its foreign payer (`interestPayerKey`), the DJ 1929's operación 11 row. */
export type F22ForeignInterestLine = { date: string; movementId: number; accountId: number; usd: number; payerKey: string };

export type F22ForeignInterest = { lines: F22ForeignInterestLine[]; usd: number; clp: number };

const EMPTY_SALARY: F22ForeignSalary = {
  stubs: [],
  incomeUsd: 0,
  grossClp: 0,
  usTaxUsd: 0,
  usTaxSource: null,
  usTaxClp: 0,
  netClp: 0,
  creditClp: 0,
  provisional: false,
};


/**
 * The US salary of `incomeYear` for the F22 at the year-end rate, or zeros without US pay stubs.
 * `usTax`: how the year's US tax is read (the resident chain's credit); null for a non-resident
 * window, whose salary is only shown as excluded — it reads no 1040 (the 1040 of such a year reads
 * this F22, `taxReturnOrder`).
 */
export function foreignSalaryForYear(
  incomeYear: number,
  yearEnd: F22ForeignYearEnd,
  window: DateWindow,
  usTax: F22UsTaxReader | null
): F22ForeignSalary {
  // The stubs counted: the whole year, or one part of a departure year, by pay date (`taxResidency.ts`).
  const inYear = windowWithinYear(incomeYear, window);
  const heads = inYear ? usPayStubFacts(inYear) : [];
  if (heads.length === 0) return EMPTY_SALARY;
  if (incomeYear < CHILE_US_TREATY_FIRST_INCOME_YEAR) {
    throw new Error(`F22 ${incomeYear}: a US salary before the Chile–US treaty applies (${CHILE_US_TREATY_FIRST_INCOME_YEAR}) — not modelled`);
  }
  if (!(yearEnd.observado > 0)) throw new Error(`F22 ${incomeYear}: no year-end dólar observado for the US salary`);
  const stubs = heads.map((h): F22ForeignSalaryStub => {
    const lines = h.lines;
    if (lines.length === 0) throw new Error(`F22 ${incomeYear}: US payslip ${h.sourcePdf} has no lines`);
    const grossUsd = sumInCurrency(lines.filter((l) => l.side === "haber").map((l) => l.amount), "usd"); // convention-ok: US tax figures are dollars by law
    const ficaUsd = sumInCurrency(
      lines.filter((l) => l.side === "descuento" && (l.kind === "social_security_tax" || l.kind === "medicare_tax")).map((l) => l.amount),
      "usd" // convention-ok: US tax figures are dollars by law
    );
    return {
      payDate: h.payDate,
      employer: h.employer,
      grossUsd,
      ficaUsd,
      observado: yearEnd.observado,
      incomeClp: grossUsd * yearEnd.observado,
    };
  });
  const incomeUsd = sumInCurrency(stubs.map((x) => x.grossUsd), "usd"); // convention-ok: US tax figures are dollars by law
  const grossClp = Math.round(incomeUsd * yearEnd.observado);
  const read = usTax ? usTax(incomeYear) : null;
  const usTaxUsd = read?.usd ?? 0;
  const usTaxClp = Math.round(usTaxUsd * yearEnd.observado);
  const creditClp = Math.round(Math.min(usTaxClp, FOREIGN_TAX_CREDIT_CAP * grossClp));
  return {
    stubs,
    incomeUsd,
    grossClp,
    usTaxUsd,
    usTaxSource: read?.source ?? null,
    usTaxClp,
    netClp: grossClp - usTaxClp,
    creditClp,
    provisional: yearEnd.provisional,
  };
}

/** The interest the foreign brokers' dollar cash and the US bank accounts earned in `incomeYear`, at the year-end observado. */
export function foreignInterestForYear(
  incomeYear: number,
  yearEndObservado: number,
  window: DateWindow = wholeYearWindow(incomeYear)
): F22ForeignInterest {
  const inYear = windowWithinYear(incomeYear, window);
  const lines = (inYear ? interestFacts(inYear) : [])
    .flatMap((f): F22ForeignInterestLine[] => {
      const foreign = f.payers.filter(isForeignInterestPayerForChile);
      const [payer] = foreign;
      if (payer == null) return [];
      if (foreign.length > 1) throw new Error(`F22 ${incomeYear}: interest movement ${f.movementId} has ${foreign.length} foreign payers behind account ${f.accountId}`);
      if (f.currency !== "usd") throw new Error(`F22 ${incomeYear}: foreign interest movement ${f.movementId} is in ${f.currency}, expected dollars`); // convention-ok: the F22's foreign-income readers are the US salary and dollar bank interest
      return [{ date: f.date, movementId: f.movementId, accountId: f.accountId, usd: f.amount, payerKey: interestPayerKey(payer) }];
    });
  const usd = sumInCurrency(lines.map((l) => l.usd), "usd"); // convention-ok: checked dollars above
  return { lines, usd, clp: Math.round(usd * yearEndObservado) };
}
