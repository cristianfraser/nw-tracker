import { minorAmountSql } from "./moneySql.js";
import { HOME_CURRENCY } from "nw-tracker-contracts/dto/apiConstants";
import { db } from "./db.js";
import { fromMinorIn, isLoadedCurrency, roundToMinorIn, toMinorIn } from "./displayUnits.js";
import { convertFlow, storedPairRate, storedPairRatesOnOrBefore } from "./rates.js";

/**
 * One payment / capital row as the bank states it: the pesos paid and their parts, the balance
 * after it and the minimum / maximum cuota in UF. Everything else the ledger shows (the parts in
 * UF, net equity, cumulative figures) is derived when read (`deptoLedgerFromMovements.ts`).
 */
export type DeptoDividendosPaymentRow = {
  cuota: string;
  occurred_on: string;
  amount_clp: number;
  credito_restante_uf: number | null;
  /** The bank's cuota mínima (UF). */
  min_uf: number | null;
  /** The bank's posted cuota máxima (UF), as the bank stated it (the lender's quote, the form or the retired sheet import). */
  max_uf: number | null;
  amortizacion_clp: number | null;
  amortizacion_ext_clp: number | null;
  interes_clp: number | null;
  incendio_clp: number | null;
  desgravamen_clp: number | null;
};

function roundUf4(v: number): number {
  return Math.round(v * 1e4) / 1e4;
}

/** The terms (years) a cuota is also computed for, beside the loan's own: only the ones shorter than it. */
export const DEPTO_PAYMENT_SCENARIO_TERMS = [25, 20, 15, 12, 10, 5] as const;
export type DeptoPaymentScenarioTerm = (typeof DEPTO_PAYMENT_SCENARIO_TERMS)[number] | "max";

export type DeptoPaymentScenarioCell = {
  term: DeptoPaymentScenarioTerm;
  payment_uf: number | null;
  payment_clp: number | null;
};

/** Reference row: min/max UF payment scenarios (not a movement). */
export type DeptoPaymentScenarioRow = {
  /** The loan's currency: what the `_uf` figures are in. */
  loan_currency: string;
  /** The payments' currency: what the `_clp` figures are in. */
  payment_currency: string;
  /** Schedule date (the loan's cuota day), not the bank payment date. */
  occurred_on: string;
  cuota: string;
  /** The annuity that ends with the loan's own term, or the lender's quote; null while neither is known (`loanTerms.ts`). */
  min_payment_uf: number | null;
  min_payment_clp: number | null;
  scenarios: DeptoPaymentScenarioCell[];
  /** Projected upcoming installment (first row in the UI). */
  is_next_payment?: boolean;
  /** The next row's minimum and maximum are the lender's quote, not a projection. */
  quoted?: boolean;
};

/** Σ of the parts that are present; null when none is (a sheet row that carries none of them). */
export function sumPresent(round: (v: number) => number, ...parts: Array<number | null>): number | null {
  const present = parts.filter((v): v is number => v != null);
  return present.length ? round(present.reduce((a, b) => a + b, 0)) : null;
}

/** One row of the Numbers “dividendos” export (all numeric columns we use in the UI). */
export type DeptoMortgageSheetRow = {
  cuota: string;
  occurred_on: string;
  /**
   * The currency the loan is stated in (`loan_payments.loan_currency`): what every `_uf` field of
   * the row is in, whatever the loan's — the names date from when every loan was in UF. The `_clp`
   * fields are the payment currency, pesos.
   */
  loan_currency: string;
  /** The currency the payment was charged in (`loan_payments.payment_currency`): what every `_clp` field is in. */
  payment_currency: string;
  /**
   * The appraisal the row's `valor_vivienda_uf` was converted from, when the property is valued in
   * another currency than its loan: its value in the loan currency then moves with the two rates,
   * so a reader of another day converts it again ({@link appraisalInLoanCurrency}).
   */
  valor_vivienda_native?: { value: number; currency: string };
  pago_clp: number;
  pago_uf: number | null;
  pct_dividendo: string | null;
  uf_clp_day: number | null;
  mm_pct: string | null;
  yy_pct: string | null;
  tasa_plus: number | null;
  credito_restante_uf: number | null;
  /** What is owed after the payment: that balance and what is stated to be owed beyond it (`owedAfterRows`). */
  owed_uf: number | null;
  pct_credito_uf: string | null;
  restante_clp: number | null;
  pct_de_total: string | null;
  delta_credito_clp: number | null;
  valor_neto_uf: number | null;
  valor_neto_clp: number | null;
  pagado_neto_uf: number | null;
  delta_valor_neto_clp: number | null;
  valor_vivienda_uf: number | null;
  valor_vivienda_clp: number | null;
  min_uf: number | null;
  max_uf: number | null;
  incendio_clp: number | null;
  incendio_uf: number | null;
  desgravamen_clp: number | null;
  desgravamen_uf: number | null;
  total_seguros_uf: number | null;
  total_seguros_clp: number | null;
  /** Insurance + interest — the cost of the cuota that buys no equity; null when every part is null. */
  seguros_interes_uf: number | null;
  seguros_interes_clp: number | null;
  amortizacion_clp: number | null;
  amortizacion_uf: number | null;
  amortizacion_ext_clp: number | null;
  amortizacion_ext_uf: number | null;
  /** Scheduled + extra amortización; null when both are null. */
  amortizacion_total_uf: number | null;
  amortizacion_total_clp: number | null;
  interes_clp: number | null;
  interes_uf: number | null;
  /** A prepago's prepayment charge (the lender's comisión, a cost); null on a cuota. */
  prepayment_charge_clp: number | null;
  prepayment_charge_uf: number | null;
  delta_credito_amort_clp: number | null;
  interes_oculto_clp: number | null;
  interes_oculto_b_clp: number | null;
  interes_real_clp: number | null;
  interes_calculado_uf: number | null;
  amort_interes_text: string | null;
  pago_acumulado_clp: number | null;
  amort_acum_clp: number | null;
  interes_acum_clp: number | null;
};

export type DeptoMortgageCsvMeta = {
  /** The loan's currency: what the `_uf` figures are in. */
  loan_currency: string;
  /** The payments' currency: what the `_clp` figures are in. */
  payment_currency: string;
  valor_vivienda_uf: number | null;
  hipoteca_tras_pie_uf: number | null;
  pie_clp: number | null;
  pie_uf: number | null;
  row_count: number;
};

export function sheetRowToPaymentRow(s: DeptoMortgageSheetRow): DeptoDividendosPaymentRow {
  return {
    cuota: s.cuota,
    occurred_on: s.occurred_on,
    amount_clp: s.pago_clp,
    credito_restante_uf: s.credito_restante_uf,
    min_uf: s.min_uf,
    max_uf: s.max_uf,
    amortizacion_clp: s.amortizacion_clp,
    amortizacion_ext_clp: s.amortizacion_ext_clp,
    interes_clp: s.interes_clp,
    incendio_clp: s.incendio_clp,
    desgravamen_clp: s.desgravamen_clp,
  };
}

/** Full “dividendos” sheet (one row per bank transfer / pie). Source for account UI. */
/** Align month-end snapshot labels with dividendos payment dates (see valuation chart cutoffs). */
/**
 * Chronological ledger order: by date; same-day rows by decreasing crédito restante (a
 * running balance only falls within a day, so the smaller balance is the later payment —
 * fixes prepago+cuota pairs sharing one date, where the cuota-label sort applied them
 * backwards); cuota label as the final tiebreak.
 */
export function deptoLedgerChronoCompare(
  a: { occurred_on: string; credito_restante_uf: number | null; cuota: string },
  b: { occurred_on: string; credito_restante_uf: number | null; cuota: string }
): number {
  const c = a.occurred_on.localeCompare(b.occurred_on);
  if (c !== 0) return c;
  if (
    a.credito_restante_uf != null &&
    b.credito_restante_uf != null &&
    a.credito_restante_uf !== b.credito_restante_uf
  ) {
    return b.credito_restante_uf - a.credito_restante_uf;
  }
  return a.cuota.localeCompare(b.cuota);
}

/**
 * Fail fast on a mis-sequenced prepago: a prepago strictly reduces the balance, so its
 * `credito_restante_uf` must not exceed the chronologically previous row's. (Regular cuotas
 * CAN follow a balance increase — grace-period interest capitalizes between pie and the
 * first billed cuota — so only prepago rows carry this invariant.) A violation means the
 * row still holds a month-grain non-sequential balance: fix the `loan_payments` data.
 */
export function assertDeptoPrepagoSequencing(
  rowsChronoAsc: readonly Pick<
    DeptoMortgageSheetRow,
    "cuota" | "occurred_on" | "credito_restante_uf"
  >[]
): void {
  let prev: number | null = null;
  let prevCuota = "";
  for (const row of rowsChronoAsc) {
    const v = row.credito_restante_uf;
    if (v == null || !Number.isFinite(v)) continue;
    if (isDeptoPrepagoCuota(row.cuota) && prev != null && v > prev + 1e-6) {
      throw new Error(
        `depto ledger: prepago "${row.cuota}" (${row.occurred_on}) has credito_restante_uf ` +
          `${v} > previous row "${prevCuota}" ${prev} — non-sequential balance, fix loan_payments`
      );
    }
    prev = v;
    prevCuota = row.cuota;
  }
}

/**
 * Forward-filled **debt (UF)** from the depto ledger (`owed_uf`) at each snapshot date:
 * last row with `occurred_on <=` the exact date, in chronological order — a prepago's
 * balance drop lands on the prepago's own date (rows are sequential per
 * {@link assertDeptoPrepagoSequencing}; the old first-of-month → month-end cutoff
 * expansion and the prepago-row skip are gone — both invented month-grain values on a
 * daily grid).
 */
export function deptoOwedUfBySnapshotDates(
  dateStrsAsc: readonly string[],
  ledger: readonly DeptoMortgageSheetRow[]
): Map<string, number> {
  const out = new Map<string, number>();
  if (dateStrsAsc.length === 0 || ledger.length === 0) return out;
  const sorted = [...ledger].sort(deptoLedgerChronoCompare);
  let j = 0;
  let last: number | null = null;
  for (const d of dateStrsAsc) {
    while (j < sorted.length && sorted[j]!.occurred_on <= d) {
      const v = sorted[j]!.owed_uf;
      if (v != null && Number.isFinite(v)) last = v;
      j++;
    }
    if (last != null) out.set(d, last);
  }
  return out;
}

/**
 * Mortgage debt in CLP at each snapshot: **what is owed (UF) × UF** (`uf_daily`), rounded to whole pesos.
 * `ufClpByDate` must come from `storedPairRatesOnOrBefore("uf", "clp", …)` in `rates.ts` (not the dividendos sheet).
 */
export function deptoMortgageCloseClpBySnapshotDates(
  dateStrsAsc: readonly string[],
  ledger: readonly DeptoMortgageSheetRow[],
  ufClpByDate: Map<string, number>
): Map<string, number> {
  const firstOwn = firstDeptoPropertyOwnershipYmd(ledger);
  const ufByDate = deptoMortgageBalanceUfBySnapshotDates(dateStrsAsc, ledger);
  const out = new Map<string, number>();
  for (const d of dateStrsAsc) {
    if (firstOwn != null && d < firstOwn) continue;
    const uf = ufByDate.get(d);
    const ufClp = ufClpByDate.get(d);
    if (uf != null && ufClp != null && Number.isFinite(uf) && Number.isFinite(ufClp)) {
      out.set(d, Math.round(uf * ufClp));
    }
  }
  return out;
}

/** Forward-filled debt (UF) from the full dividendos ledger (incl. pie). */
export function deptoMortgageBalanceUfBySnapshotDates(
  dateStrsAsc: readonly string[],
  ledger: readonly DeptoMortgageSheetRow[]
): Map<string, number> {
  return deptoOwedUfBySnapshotDates(dateStrsAsc, ledger);
}

/** Mortgage debt in CLP: what is owed (UF) × UF día (`uf_daily`). */
export function deptoMortgageBalanceClpBySnapshotDates(
  dateStrsAsc: readonly string[],
  ledger: readonly DeptoMortgageSheetRow[],
  ufClpByDate: Map<string, number>
): Map<string, number> {
  const ufByDate = deptoMortgageBalanceUfBySnapshotDates(dateStrsAsc, ledger);
  const out = new Map<string, number>();
  for (const d of dateStrsAsc) {
    const uf = ufByDate.get(d);
    const ufClp = ufClpByDate.get(d);
    if (uf != null && ufClp != null && Number.isFinite(uf) && Number.isFinite(ufClp)) {
      out.set(d, Math.round(uf * ufClp));
    }
  }
  return out;
}

export type DeptoAccountMarkAtYmd = { value_clp: number; as_of_date: string };

/**
 * Net equity UF at each snapshot — DERIVED as gross − balance: forward-filled
 * **valor vivienda (UF)** (the observed tasación, a row column) minus forward-filled
 * **debt (UF)**, both at the exact snapshot date in chronological order
 * (prepago rows included — their balance drop lands on their own date). Only on/after
 * pie / compra.
 */
export function deptoNetEquityUfBySnapshotDates(
  dateStrsAsc: readonly string[],
  ledger: readonly DeptoMortgageSheetRow[]
): Map<string, number> {
  const firstOwn = firstDeptoPropertyOwnershipYmd(ledger);
  const out = new Map<string, number>();
  if (dateStrsAsc.length === 0 || ledger.length === 0) return out;
  const sorted = [...ledger].sort(deptoLedgerChronoCompare);
  let j = 0;
  let gross: number | null = null;
  // An appraisal in another currency than the loan's is converted on each snapshot's own day.
  let native: { value: number; currency: string } | null = null;
  const loanCurrency = deptoLedgerLoanCurrency(sorted);
  let balance: number | null = null;
  for (const d of dateStrsAsc) {
    while (j < sorted.length && sorted[j]!.occurred_on <= d) {
      const row = sorted[j]!;
      if (row.valor_vivienda_uf != null && Number.isFinite(row.valor_vivienda_uf)) {
        gross = row.valor_vivienda_uf;
        native = row.valor_vivienda_native ?? null;
      }
      if (row.owed_uf != null && Number.isFinite(row.owed_uf)) {
        balance = row.owed_uf;
      }
      j++;
    }
    if (firstOwn != null && d < firstOwn) continue;
    const grossOnDay = native != null ? appraisalInLoanCurrency(native, loanCurrency, d) : gross;
    if (grossOnDay != null && balance != null) {
      out.set(d, roundUf4(Math.max(0, grossOnDay - balance)));
    }
  }
  return out;
}

/** Property month-end close CLP: net equity UF × UF día (`uf_daily`). */
export function deptoPropertyCloseClpBySnapshotDates(
  dateStrsAsc: readonly string[],
  ledger: readonly DeptoMortgageSheetRow[],
  ufClpByDate: Map<string, number>
): Map<string, number> {
  const netUf = deptoNetEquityUfBySnapshotDates(dateStrsAsc, ledger);
  const out = new Map<string, number>();
  for (const d of dateStrsAsc) {
    const uf = netUf.get(d);
    const ufClp = ufClpByDate.get(d);
    if (uf != null && ufClp != null && Number.isFinite(uf) && Number.isFinite(ufClp)) {
      out.set(d, Math.round(uf * ufClp));
    }
  }
  return out;
}

// ---------- loan_payments / the property's appraisals (machine payload; notes are human provenance) ----------

/** The account a payment movement sits on: the property account's row or the mortgage's. */
export type LoanPaymentLeg = "property" | "loan";

/**
 * One `loan_payments` row: what the bank states about one payment, in the currency it states
 * it — balance after / min / max in `loan_currency`, the parts of the charge in
 * `payment_currency`. The depto ledger reads UF loans paid in pesos only
 * ({@link assertDeptoLoanPaymentCurrencies}).
 */
export type LoanPaymentRow = {
  movement_id: number;
  loan_account_id: number;
  leg: LoanPaymentLeg;
  origin: "import" | "manual";
  cuota: string;
  loan_currency: string;
  balance_after: number | null;
  min_payment: number | null;
  max_payment: number | null;
  payment_currency: string;
  principal: number | null;
  extra_principal: number | null;
  interest: number | null;
  insurance_fire: number | null;
  insurance_life: number | null;
  /** A prepago's COMISIÓN DE PREPAGO (+ any interés penal): a cost, never art. 55 bis interest; null on a cuota. */
  prepayment_charge: number | null;
};

/** The money columns of `loan_payments` with the currency each is counted in (migration 439: coins, `<column>_minor`). */
const LOAN_PAYMENT_MONEY_COLUMNS = [
  ["balance_after", "loan_currency"],
  ["min_payment", "loan_currency"],
  ["max_payment", "loan_currency"],
  ["principal", "payment_currency"],
  ["extra_principal", "payment_currency"],
  ["interest", "payment_currency"],
  ["insurance_fire", "payment_currency"],
  ["insurance_life", "payment_currency"],
  ["prepayment_charge", "payment_currency"],
] as const;

/**
 * The money of a `loan_payments` row (alias `alias`) as SQL select items under the names its readers
 * speak, each read from its coins in its own currency.
 */
export function loanPaymentMoneySql(alias = "p"): string {
  return LOAN_PAYMENT_MONEY_COLUMNS.map(([column, currency]) => `${minorAmountSql(`${alias}.${column}_minor`, `${alias}.${currency}`)} AS ${column}`).join(", ");
}

/** A whole `loan_payments` row (alias `alias`) as a {@link LoanPaymentRow}, in SQL select items. */
export function loanPaymentRowSql(alias = "p"): string {
  return `${alias}.movement_id, ${alias}.loan_account_id, ${alias}.leg, ${alias}.origin, ${alias}.cuota, ${alias}.loan_currency, ${alias}.payment_currency, ${loanPaymentMoneySql(alias)}`;
}

/** The columns a payment row fills (everything but the movement, account, leg and origin). */
export type LoanPaymentColumns = Omit<LoanPaymentRow, "movement_id" | "loan_account_id" | "leg" | "origin">;

/**
 * The one pair of currencies the depto ledger's in-memory rows hold (their `_uf` / `_clp` fields):
 * the loan's own and the one its payments are charged in. `assertDeptoLoanPaymentCurrencies`
 * refuses a `loan_payments` row of any other pair, and the API names them on every ledger payload
 * (`mortgageLedgerDto.ts`), whose keys carry the role (`_loan` / `_pay`), not the currency.
 */
export const DEPTO_LOAN_CURRENCY: string = "uf";
export const DEPTO_PAYMENT_CURRENCY: string = HOME_CURRENCY;

/** Fail fast: a loan is stated, and its payments charged, in currencies on file. */
export function assertDeptoLoanPaymentCurrencies(
  row: Pick<LoanPaymentRow, "movement_id" | "loan_currency" | "payment_currency">
): void {
  if (!isLoadedCurrency(row.loan_currency) || !isLoadedCurrency(row.payment_currency)) {
    throw new Error(
      `loan_payments row ${row.movement_id}: no currency on file for loan ${row.loan_currency} / payment ${row.payment_currency}`
    );
  }
}

/** A computed figure in the payment currency, to that currency's coin (a whole peso, a cent). */
export function roundToPaymentCoin(value: number, paymentCurrency: string): number {
  return fromMinorIn(roundToMinorIn(value, paymentCurrency), paymentCurrency);
}

/**
 * Units of the payment currency per unit of the loan currency on or before `ymd`, through each
 * one's stored peso rate (1 when they are the same currency); null when a rate is missing.
 */
export function loanToPaymentRate(loanCurrency: string, paymentCurrency: string, ymd: string): number | null {
  if (loanCurrency === paymentCurrency) return 1;
  const from = loanCurrencyClpRate(loanCurrency, ymd);
  const to = loanCurrencyClpRate(paymentCurrency, ymd);
  if (from == null || to == null || !(to > 0)) return null;
  return from / to;
}

/** An amount of a payment (a flow of its day) in pesos, at that day's stored rate. */
export function paymentAmountInPesos(amount: number, paymentCurrency: string, ymd: string): number {
  if (paymentCurrency === DEPTO_PAYMENT_CURRENCY) return amount;
  return convertFlow(amount, paymentCurrency, DEPTO_PAYMENT_CURRENCY, ymd);
}

/** The currency a ledger's payments are charged in (every row's: the loader holds them to one). */
export function deptoLedgerPaymentCurrency(ledger: readonly DeptoMortgageSheetRow[]): string {
  const first = ledger[0];
  if (!first) throw new Error("depto ledger: an empty ledger has no payment currency");
  return first.payment_currency;
}

/**
 * Pesos per unit of `currency` at the stored rate on or before `ymd` (1 for a peso loan); null when
 * no rate reaches the day. The one place a loan's or an appraisal's currency meets the pesos its
 * payments are in: the UF is no special case, only the currency every loan had at first.
 */
export function loanCurrencyClpRate(currency: string, ymd: string): number | null {
  if (currency === DEPTO_PAYMENT_CURRENCY) return 1;
  return storedPairRate(currency, DEPTO_PAYMENT_CURRENCY, ymd)?.mid ?? null;
}

/** {@link loanCurrencyClpRate} for each of `datesAsc`; a date no rate reaches has no entry. */
export function loanCurrencyClpRatesOnOrBefore(currency: string, datesAsc: readonly string[]): Map<string, number> {
  if (currency === DEPTO_PAYMENT_CURRENCY) return new Map(datesAsc.map((d) => [d, 1]));
  return storedPairRatesOnOrBefore(currency, DEPTO_PAYMENT_CURRENCY, [...datesAsc]);
}

/** The currency a ledger's loan is stated in (every row's: the loader holds them to one). */
export function deptoLedgerLoanCurrency(ledger: readonly DeptoMortgageSheetRow[]): string {
  const first = ledger[0];
  if (!first) throw new Error("depto ledger: an empty ledger has no loan currency");
  return first.loan_currency;
}

/** Pesos per unit of the ledger's loan currency on each date: what its `…CloseClp…` readers multiply by. */
export function deptoLedgerClpRatesOnOrBefore(
  ledger: readonly DeptoMortgageSheetRow[],
  datesAsc: readonly string[]
): Map<string, number> {
  if (ledger.length === 0) return new Map();
  return loanCurrencyClpRatesOnOrBefore(deptoLedgerLoanCurrency(ledger), datesAsc);
}

/** An appraisal in the loan currency on `ymd`: through pesos at that day's two rates when the currencies differ. */
export function appraisalInLoanCurrency(
  appraisal: { value: number; currency: string },
  loanCurrency: string,
  ymd: string
): number | null {
  if (appraisal.currency === loanCurrency) return appraisal.value;
  const from = loanCurrencyClpRate(appraisal.currency, ymd);
  const to = loanCurrencyClpRate(loanCurrency, ymd);
  if (from == null || to == null || !(to > 0)) return null;
  return roundUf4((appraisal.value * from) / to);
}

export function loanPaymentRowForMovementId(movementId: number): LoanPaymentRow | null {
  const r = db
    .prepare(`SELECT ${loanPaymentRowSql()} FROM loan_payments p WHERE p.movement_id = ?`)
    .get(movementId) as LoanPaymentRow | undefined;
  return r ?? null;
}

/** Movement ids of "pie" (down payment) rows — property capital, excluded from payment lists. */
export function deptoPieMovementIdSet(): Set<number> {
  const rows = db
    .prepare(`SELECT movement_id FROM loan_payments WHERE LOWER(TRIM(cuota)) = 'pie'`)
    .all() as { movement_id: number }[];
  return new Set(rows.map((r) => r.movement_id));
}

/** A stated figure of a `loan_payments` row as the count of coins the table stores (migration 439). */
export function loanPaymentMinor(v: number | null, currency: string): number | null {
  return v == null ? null : toMinorIn(v, currency);
}

export function insertLoanPaymentRow(row: LoanPaymentRow): void {
  const loan = (v: number | null) => loanPaymentMinor(v, row.loan_currency);
  const pay = (v: number | null) => loanPaymentMinor(v, row.payment_currency);
  db.prepare(
    `INSERT INTO loan_payments (
       movement_id, loan_account_id, leg, origin, cuota,
       loan_currency, balance_after_minor, min_payment_minor, max_payment_minor,
       payment_currency, principal_minor, extra_principal_minor, interest_minor, insurance_fire_minor, insurance_life_minor, prepayment_charge_minor
     ) VALUES (
       @movement_id, @loan_account_id, @leg, @origin, @cuota,
       @loan_currency, @balance_after, @min_payment, @max_payment,
       @payment_currency, @principal, @extra_principal, @interest, @insurance_fire, @insurance_life, @prepayment_charge
     )`
  ).run({
    ...row,
    balance_after: loan(row.balance_after),
    min_payment: loan(row.min_payment),
    max_payment: loan(row.max_payment),
    principal: pay(row.principal),
    extra_principal: pay(row.extra_principal),
    interest: pay(row.interest),
    insurance_fire: pay(row.insurance_fire),
    insurance_life: pay(row.insurance_life),
    prepayment_charge: pay(row.prepayment_charge),
  });
}

/** `loan_payments` columns for a depto payment row (shared by manual entry, recompute, and demo data). */
export function loanPaymentColumnsFromPaymentRow(
  r: DeptoDividendosPaymentRow,
  loanCurrency: string = DEPTO_LOAN_CURRENCY,
  paymentCurrency: string = DEPTO_PAYMENT_CURRENCY
): LoanPaymentColumns {
  const peso = (v: number | null | undefined) => (v != null ? roundToPaymentCoin(v, paymentCurrency) : null);
  return {
    cuota: r.cuota,
    loan_currency: loanCurrency,
    balance_after: r.credito_restante_uf ?? null,
    min_payment: r.min_uf ?? null,
    max_payment: r.max_uf ?? null,
    payment_currency: paymentCurrency,
    principal: peso(r.amortizacion_clp),
    extra_principal: peso(r.amortizacion_ext_clp),
    interest: peso(r.interes_clp),
    insurance_fire: peso(r.incendio_clp),
    insurance_life: peso(r.desgravamen_clp),
    // A cuota has no prepayment charge; a prepago's is set from its liquidation (the cross-check script).
    prepayment_charge: null,
  };
}

/**
 * The property's appraisal on a date: a `valuations` row of the property account, in the currency
 * the person values it in (a property's valuations are its appraisals; its value is net equity,
 * derived by the ledger). The ledger carries the latest one on or before each row. Writing the same
 * date twice must state the same value.
 */
export function upsertPropertyAppraisal(accountId: number, asOfYmd: string, value: number, currency: string): void {
  if (!isLoadedCurrency(currency)) throw new Error(`property appraisal ${accountId} ${asOfYmd}: no currency ${currency} on file`);
  const prev = db
    .prepare(`SELECT value, currency FROM valuations WHERE account_id = ? AND as_of_date = ?`)
    .get(accountId, asOfYmd) as { value: number; currency: string } | undefined;
  if (prev) {
    if (prev.currency !== currency || prev.value !== value) {
      throw new Error(
        `property appraisal ${accountId} ${asOfYmd}: stored ${prev.value} ${prev.currency}, new ${value} ${currency}`
      );
    }
    return;
  }
  db.prepare(`INSERT INTO valuations (account_id, as_of_date, value, currency) VALUES (?, ?, ?, ?)`).run(
    accountId,
    asOfYmd,
    value,
    currency
  );
}

/** {@link upsertPropertyAppraisal} in UF, the currency of the importers' loans. */
export function upsertPropertyAppraisalUf(accountId: number, asOfYmd: string, valueUf: number): void {
  upsertPropertyAppraisal(accountId, asOfYmd, valueUf, DEPTO_LOAN_CURRENCY);
}

/** Appraisals of a property account, oldest first, each in the currency it was stated in. */
export function propertyAppraisalsAsc(accountId: number): { as_of_date: string; value: number; currency: string }[] {
  return db
    .prepare(`SELECT as_of_date, value, currency FROM valuations WHERE account_id = ? ORDER BY as_of_date`)
    .all(accountId) as { as_of_date: string; value: number; currency: string }[];
}

/** Human note for a depto payment movement (machine payload lives in `loan_payments`). */
export function deptoPaymentHumanNote(
  leg: LoanPaymentLeg,
  cuota: string,
  manual: boolean
): string {
  const base = isDeptoPieCuota(cuota)
    ? "Depto pie"
    : leg === "loan"
      ? `Pago hipoteca — cuota ${cuota}`
      : `Depto dividendo — cuota ${cuota}`;
  return manual ? `${base} (manual)` : base;
}

/** Mortgage payment cash events (cuotas + prepagos; pie is property capital) with `occurred_on` ≤ `asOf`. */
export function mortgageSheetPaymentEventsThroughDate(
  ledger: readonly DeptoMortgageSheetRow[],
  asOf: string
): { occurred_on: string; pago_clp: number }[] {
  const out: { occurred_on: string; pago_clp: number }[] = [];
  for (const r of ledger) {
    if (!isDeptoMortgagePaymentCuota(r.cuota)) continue;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(r.occurred_on)) continue;
    if (r.occurred_on > asOf) continue;
    out.push({ occurred_on: r.occurred_on, pago_clp: paymentAmountInPesos(Math.abs(r.pago_clp), r.payment_currency, r.occurred_on) });
  }
  return out;
}

/**
 * Property capital cash events (pie, cuotas, prepagos — the pesos actually paid) with
 * `occurred_on` ≤ `asOf`. P/L compares pesos out of pocket vs UF-based net-equity marks
 * converted to CLP at month-end.
 */
export function deptoPropertyPaymentEventsThroughDate(
  ledger: readonly DeptoMortgageSheetRow[],
  asOf: string
): { occurred_on: string; pago_clp: number }[] {
  const out: { occurred_on: string; pago_clp: number }[] = [];
  for (const r of ledger) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(r.occurred_on)) continue;
    if (r.occurred_on > asOf) continue;
    out.push({ occurred_on: r.occurred_on, pago_clp: paymentAmountInPesos(Math.abs(r.pago_clp), r.payment_currency, r.occurred_on) });
  }
  return out;
}

/** UF día for display — always from `uf_daily`, never the duplicated sheet column. */
export function enrichDeptoRowsUfClpFromDb<
  T extends { occurred_on: string; uf_clp_day: number | null; loan_currency: string; payment_currency: string },
>(rows: readonly T[]): T[] {
  return rows.map((r) => ({ ...r, uf_clp_day: loanToPaymentRate(r.loan_currency, r.payment_currency, r.occurred_on) }));
}

export function mortgageMetaFromSheetRows(rows: DeptoMortgageSheetRow[]): DeptoMortgageCsvMeta {
  const pie = rows.find((r) => r.cuota.toLowerCase() === "pie");
  // Gross is an observed row column (tasación) — pie row first, else first row carrying it.
  const valorViviendaUf =
    pie?.valor_vivienda_uf ??
    rows.map((r) => r.valor_vivienda_uf).find((v): v is number => v != null) ??
    null;
  return {
    loan_currency: deptoLedgerLoanCurrency(rows),
    payment_currency: deptoLedgerPaymentCurrency(rows),
    valor_vivienda_uf: valorViviendaUf,
    hipoteca_tras_pie_uf: pie?.credito_restante_uf ?? null,
    pie_clp: pie?.pago_clp ?? null,
    pie_uf: pie?.pago_uf ?? null,
    row_count: rows.length,
  };
}

/** Down payment row — property (inmueble) capital, not a mortgage installment. */
export function isDeptoPieCuota(cuota: string): boolean {
  return String(cuota).trim().toLowerCase() === "pie";
}

/** Partial prepayment row on the dividendos sheet (`prepago 1`, `prepago 2`, …). */
export function isDeptoPrepagoCuota(cuota: string): boolean {
  return /^prepago/i.test(String(cuota).trim());
}

/** Rows that belong on the mortgage (pasivo) account: payments after pie, incl. prepagos. */
export function isDeptoMortgagePaymentCuota(cuota: string): boolean {
  return !isDeptoPieCuota(cuota);
}

/** First bank/Numbers payment row that is not pie (start of pasivo hipoteca series). */
export function firstDeptoMortgagePaymentYmd(
  ledger: readonly { cuota: string; occurred_on: string }[]
): string | null {
  let first: string | null = null;
  for (const r of ledger) {
    if (!isDeptoMortgagePaymentCuota(r.cuota)) continue;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(r.occurred_on)) continue;
    if (first == null || r.occurred_on < first) first = r.occurred_on;
  }
  return first;
}

/** Pie / purchase date — inmueble exists in patrimonio from here (not before). */
export function firstDeptoPropertyOwnershipYmd(
  ledger: readonly { cuota: string; occurred_on: string }[]
): string | null {
  for (const r of ledger) {
    if (!isDeptoPieCuota(r.cuota)) continue;
    if (/^\d{4}-\d{2}-\d{2}$/.test(r.occurred_on)) return r.occurred_on;
  }
  return firstDeptoMortgagePaymentYmd(ledger);
}

/**
 * The flow kind of a payment's property leg: none in pesos, whose sign says money came in; in any
 * other currency the amount is unsigned and the kind states the direction (`movementTransfer.ts`).
 */
export function propertyLegFlowKind(paymentCurrency: string): "deposit" | undefined {
  return paymentCurrency === DEPTO_PAYMENT_CURRENCY ? undefined : "deposit";
}

export function mortgageFlowKindFromCuota(
  cuota: string
): "pago_cuota_hipotecario" | "prepago_parcial_hipotecario" {
  if (/^prepago\b/i.test(String(cuota).trim())) return "prepago_parcial_hipotecario";
  return "pago_cuota_hipotecario";
}

