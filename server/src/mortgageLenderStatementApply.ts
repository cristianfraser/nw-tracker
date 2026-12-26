/**
 * `mortgage.lender_statement` v1 → the depto ledger and the lender's quotes. One reading of the
 * lender's portal (MetLife Hipotecario's «Centro de pago»): the credit's balance, the cuota the bank
 * asks for now (its quote) and its cuotas: the last months', or all of them on a first read.
 *
 * - The loan is given by `mortgageLenderReadings.ts`, which keeps a reading no loan on file takes yet,
 *   and one of a loan with a prepayment that waits: that one is walked (`loanFillForward.ts`).
 * - The quote: every pending cuota's figures go to `mortgage_lender_quotes` (migration 308), its
 *   insurance in UF from the cuota's own history row; a reading whose figures equal the latest row
 *   stored for that cuota stores nothing, unless a prepayment came between the two: that row is no
 *   longer read (`nextCuotaQuoteForLoan`), and the same figures after it are the lender's new word.
 * - A paid cuota the ledger has (the same pesos on the same day, whatever number a person gave it, else
 *   the same cuota number) is never written over. It is cross-checked
 *   field by field — principal, extra principal, interest, the two insurances and the total to the
 *   peso, the payment day, and for the credit's last paid cuota the balance after it to
 *   `UF_TOLERANCE` (only while that cuota is the ledger's newest row: after a later row the stated
 *   balance is the balance check's); any difference is an `IngestConflict` listing every field, nothing written.
 *   A lender's row can fall short of its own total (`unexplained_pesos`): the ledger may then have
 *   exactly those pesos in one part, which the row does not contradict (`compareStored`). A cuota
 *   written from such a row keeps the lender's parts and declares the difference.
 * - A cuota of a loan with a fixed payment that a person typed has all its capital as principal, since the
 *   form asks for no split. The lender's principal and extra are compared with it as one sum, and when it is
 *   the same the lender's split takes its place (`takeLendersSplit`): the debt and its balances do not move.
 * - A month of grace is a paid row of 0 pesos: nothing was paid, so nothing is compared or written.
 * - A paid cuota the ledger lacks is written through `commitMortgagePayment` (origin `import`: a
 *   lender's portal is an import like the sheet was) when its balance after is known: the credit's
 *   last paid cuota has the stated one, and the ones before it the balance the next cuota started
 *   from, when every cuota from the ledger's newest row on is in the reading and the balances meet
 *   there (`balancesAfterCuotas`, `openRunCloses`), marked as derived; else it waits. The pesos, the day and the
 *   parts are the lender's, the balance after is the credit's; the minimum and maximum are the
 *   latest stored quote of that cuota, or null when it was paid before any quote was read
 *   (`loan_payments.min_payment` / `max_payment` are nullable; the split does not need them, the
 *   lender states the extra principal). The app must reproduce the lender's principal to the peso
 *   and the balance chain (before − principal − extra = after in UF at the day's UF) within
 *   `BALANCE_CHAIN_TOLERANCE_UF`, and a stored payment receipt (`mortgage_payment_receipts`) for
 *   the cuota's due month must state the same total; else conflict. A charge the ledger has no
 *   column for (default interest, collection fee, other insurance) on a cuota to write is a conflict.
 *
 * - The credit's balance against the ledger (S7, `checkLenderBalance`): once the reading is
 *   consistent, the stated `balance_uf` is held to the ledger's newest balance on the read's Chile
 *   day — which is the last paid cuota's (checked above already) unless a row came after it (a
 *   prepago entered by hand) or that cuota is not on file. Beyond `UF_TOLERANCE` it is a
 *   difference, recorded in `mortgage_lender_balance_reads`; one that stood two reads unchanged
 *   notifies under `mortgage-balance:<loan>` (a portal that has not caught up yet would otherwise
 *   fail every visit), a read that agrees resolves it.
 *
 * One transaction: a conflict rolls everything back, a dry run is the receiver's rollback.
 */
import type {
  IngestConflictEntry,
  MortgageLenderStatementApplyDetails,
  MortgageLenderStatementPayload,
} from "nw-tracker-contracts";
import { chileWallClockAt } from "./chileDate.js";
import { db } from "./db.js";
import { nextMismatchStreak, settleDifference } from "./differenceStreak.js";
import { DEPTO_LOAN_CURRENCY, DEPTO_PAYMENT_CURRENCY, loanPaymentMinor, loanToPaymentRate, type DeptoMortgageSheetRow } from "./deptoDividendosLedger.js";
import { deptoLedgerForLoan } from "./deptoLedgerFromMovements.js";
import { prepaymentMissingBefore } from "./loanCapitalPayments.js";
import { currencySmallestCoin, roundToCurrency } from "./displayUnits.js";
import { BALANCE_TOLERANCE } from "./loanPrepaymentLedger.js";
import { balanceSourceOf, stateLenderBalance } from "./loanPaymentBalanceSource.js";
import { storedPairRate } from "./rates.js";
import { IngestConflict, IngestRefusal } from "./ingestReceiver.js";
import { commitMortgagePayment } from "./mortgagePaymentCreate.js";
import { loanPaymentType, loanTerms } from "./loanTerms.js";
import { syncLoanPaymentFlowParts } from "./flows/loanPaymentParts.js";
import { numericCuota } from "./loanSchedule.js";
import { computeMortgagePaymentRow } from "./mortgagePaymentCompute.js";
import type { MortgagePaymentInput } from "./mortgagePaymentTypes.js";
import { isQuoteFromBeforePrepayment, mortgageLenderQuoteOfPaidCuota, type StoredLenderQuote } from "./mortgageLenderQuotes.js";

/** 4-decimal UF figures on both sides; 0,0002 is the CLP→UF rounding noise, never a real gap. */
export const UF_TOLERANCE = 0.0002;
/**
 * The app derives the balance after a cuota from the balance before minus its two amortization
 * parts, each rounded to 4 UF decimals, while the bank amortizes at a higher precision: two
 * roundings plus the bank's own leave up to ~0,0003 UF. More is a wrong part or a wrong balance.
 */
export const BALANCE_CHAIN_TOLERANCE_UF = 0.0005;

/** The currencies a lender states its loan and its charges in. */
export type LenderCurrencies = { loan: string; payment: string };
const UF_IN_PESOS: LenderCurrencies = { loan: DEPTO_LOAN_CURRENCY, payment: DEPTO_PAYMENT_CURRENCY };
/** The tolerances above are of the UF's coins; a balance in another currency has the same number of its own. */
const balanceTolerance = (tolerance: number, currency: string): number => tolerance * (currencySmallestCoin(currency) / currencySmallestCoin(DEPTO_LOAN_CURRENCY));

type Payload = MortgageLenderStatementPayload;
export type HistoryRow = Payload["history"][number];
type PendingRow = Payload["pending"][number];

const QUOTE_FIGURES = [
  "due_on",
  "fee_uf",
  "fee_pesos",
  "min_uf",
  "min_pesos",
  "max_uf",
  "max_pesos",
  "amortization_pesos",
  "interest_pesos",
  "default_interest_pesos",
  "collection_fee_pesos",
  "insurance_fire_uf",
  "insurance_life_uf",
  "insurance_other_uf",
] as const;

function quoteRowFrom(due: PendingRow, history: readonly HistoryRow[]): Pick<StoredLenderQuote, (typeof QUOTE_FIGURES)[number]> {
  const own = history.find((h) => h.cuota === due.cuota && h.status !== "paid");
  if (!own) throw new Error(`mortgage.lender_statement: pending cuota ${due.cuota} has no history row stating its insurance`);
  return {
    due_on: due.due_on,
    fee_uf: due.fee_uf,
    fee_pesos: due.fee_pesos,
    min_uf: due.min_uf,
    min_pesos: due.min_pesos,
    max_uf: due.max_uf,
    max_pesos: due.max_pesos,
    amortization_pesos: due.amortization_pesos,
    interest_pesos: due.interest_pesos,
    default_interest_pesos: due.default_interest_pesos,
    collection_fee_pesos: due.collection_fee_pesos,
    insurance_fire_uf: own.insurance.fire_uf,
    insurance_life_uf: own.insurance.life_uf,
    insurance_other_uf: own.insurance.other_uf,
  };
}

function storeQuote(
  payload: Payload,
  loanAccountId: number,
  due: PendingRow
): { stored: boolean; first_seen_at: string } {
  const figures = quoteRowFrom(due, payload.history);
  const latest = db
    .prepare(
      `SELECT * FROM mortgage_lender_quotes WHERE lender = ? AND credit_number = ? AND cuota = ? ORDER BY read_at DESC, id DESC LIMIT 1`
    )
    .get(payload.lender, payload.credit_number, due.cuota) as StoredLenderQuote | undefined;
  const first = db
    .prepare(`SELECT MIN(first_seen_at) AS f FROM mortgage_lender_quotes WHERE lender = ? AND credit_number = ? AND cuota = ?`)
    .get(payload.lender, payload.credit_number, due.cuota) as { f: string | null };
  const firstSeen = first.f ?? payload.read_at;
  if (latest && !isQuoteFromBeforePrepayment(latest) && QUOTE_FIGURES.every((f) => latest[f] === figures[f])) return { stored: false, first_seen_at: firstSeen };
  db.prepare(
    `INSERT INTO mortgage_lender_quotes (
       lender, credit_number, loan_account_id, cuota, due_on, fee_uf, fee_pesos, min_uf, min_pesos, max_uf, max_pesos,
       amortization_pesos, interest_pesos, default_interest_pesos, collection_fee_pesos,
       insurance_fire_uf, insurance_life_uf, insurance_other_uf, read_at, first_seen_at
     ) VALUES (
       @lender, @credit_number, @loan_account_id, @cuota, @due_on, @fee_uf, @fee_pesos, @min_uf, @min_pesos, @max_uf, @max_pesos,
       @amortization_pesos, @interest_pesos, @default_interest_pesos, @collection_fee_pesos,
       @insurance_fire_uf, @insurance_life_uf, @insurance_other_uf, @read_at, @first_seen_at
     )`
  ).run({
    ...figures,
    lender: payload.lender,
    credit_number: payload.credit_number,
    loan_account_id: loanAccountId,
    cuota: due.cuota,
    read_at: payload.read_at,
    first_seen_at: firstSeen,
  });
  return { stored: true, first_seen_at: firstSeen };
}

export type Difference = { cuota: number; field: string; lender: number | string | null; ledger: number | string | null };

function near(a: number | null | undefined, b: number | null | undefined, tol: number): boolean {
  if (a == null && b == null) return true;
  if (a == null || b == null) return false;
  return Math.abs(a - b) <= tol;
}

/** One coin apart is a rounding; the slack is the float's. */
const COIN_SLACK = 1.000001;

/** Whether the split of a cuota's capital is only the lender's to say: the loan's payment is fixed, and a person typed the cuota whole. */
function isTypedWhole(loanId: number, stored: DeptoMortgageSheetRow): boolean {
  if (loanPaymentType(loanId) !== "fixed") return false;
  return (
    db
      .prepare(
        `SELECT 1 FROM loan_payments p JOIN movements m ON m.id = p.movement_id
         WHERE p.loan_account_id = ? AND p.cuota = ? AND m.occurred_on = ? AND p.leg = 'loan' AND p.origin = 'manual'`
      )
      .get(loanId, stored.cuota, stored.occurred_on) !== undefined
  );
}

const lendersCapital = (h: HistoryRow): number => (h.amortization_pesos ?? 0) + (h.extra_amortization_pesos ?? 0);
const storedCapital = (r: DeptoMortgageSheetRow): number => (r.amortizacion_clp ?? 0) + (r.amortizacion_ext_clp ?? 0);

/** Puts the lender's split of a cuota's capital in the place of one a person typed whole, on both legs; the sum stays as it was. */
export function takeLendersSplit(loanId: number, h: HistoryRow, stored: DeptoMortgageSheetRow): void {
  const coin = currencySmallestCoin(stored.payment_currency) * COIN_SLACK;
  const extra = h.extra_amortization_pesos ?? 0;
  if (extra === (stored.amortizacion_ext_clp ?? 0) || !isTypedWhole(loanId, stored) || !near(lendersCapital(h), storedCapital(stored), coin)) return;
  const minor = (v: number | null) => loanPaymentMinor(v, stored.payment_currency);
  db.prepare(
    `UPDATE loan_payments SET principal_minor = ?, extra_principal_minor = ?
     WHERE loan_account_id = ? AND cuota = ? AND movement_id IN (SELECT id FROM movements WHERE occurred_on = ?)`
  ).run(minor(roundToCurrency(storedCapital(stored) - extra, stored.payment_currency)), minor(extra === 0 ? null : extra), loanId, stored.cuota, stored.occurred_on);
  syncLoanPaymentFlowParts([]);
}

/** The lender's paid cuota against loan `loanId`'s row of the same cuota. */
export function compareStored(loanId: number, h: HistoryRow, stored: DeptoMortgageSheetRow, balanceAfterUf: number | null): Difference[] {
  const out: Difference[] = [];
  const coin = currencySmallestCoin(stored.payment_currency) * COIN_SLACK;
  const add = (field: string, lender: number | string | null, ledger: number | string | null) =>
    out.push({ cuota: h.cuota, field, lender, ledger });
  if (h.paid_on !== stored.occurred_on) add("paid_on", h.paid_on, stored.occurred_on);
  const pairs: [string, number | null, number | null][] = [
    ["total", h.total_pesos, stored.pago_clp],
    ...(isTypedWhole(loanId, stored)
      ? ([["principal with extra", lendersCapital(h), storedCapital(stored)]] satisfies [string, number, number][])
      : ([
          ["principal", h.amortization_pesos, stored.amortizacion_clp],
          ["extra_principal", h.extra_amortization_pesos ?? 0, stored.amortizacion_ext_clp ?? 0],
        ] satisfies [string, number | null, number | null][])),
    ["interest", h.interest_pesos, stored.interes_clp],
    ["insurance_fire", h.insurance.fire_pesos, stored.incendio_clp],
    ["insurance_life", h.insurance.life_pesos, stored.desgravamen_clp],
  ];
  const apart = pairs.filter(([, l, s]) => !near(l, s, coin));
  const [only] = apart;
  // The pesos the lender's row leaves unexplained, all in one part of the ledger's: no contradiction.
  const placed = h.unexplained_pesos != null && apart.length === 1 && only != null && only[0] !== "total" && near((only[2] ?? 0) - (only[1] ?? 0), h.unexplained_pesos, coin);
  if (!placed) for (const [field, l, s] of apart) add(field, l, s);
  if (balanceAfterUf != null && !near(balanceAfterUf, stored.credito_restante_uf, balanceTolerance(UF_TOLERANCE, stored.loan_currency))) {
    add("balance_after", balanceAfterUf, stored.credito_restante_uf);
  }
  return out;
}

type StoredReceipt = { amount_clp: number; due_on: string; transaction_id: string };

/** The stored payment receipts of the cuota due in month `dueMonth` (YYYY-MM) of this credit. */
function receiptsForDueMonth(lender: string, creditNumber: string, dueMonth: string): StoredReceipt[] {
  return db
    .prepare(
      `SELECT amount_clp, due_on, transaction_id FROM mortgage_payment_receipts
       WHERE lender = ? AND credit_number = ? AND substr(due_on, 1, 7) = ?`
    )
    .all(lender, creditNumber, dueMonth) as StoredReceipt[];
}

function checkReceipts(payload: Payload, h: HistoryRow, out: Difference[]): void {
  for (const r of receiptsForDueMonth(payload.lender, payload.credit_number, h.due_on.slice(0, 7))) {
    if (r.amount_clp !== h.total_pesos) {
      out.push({ cuota: h.cuota, field: `receipt ${r.transaction_id} amount`, lender: h.total_pesos, ledger: r.amount_clp });
    }
  }
}

/** No UF on file for a day the lender's figures need: a gap in the rates, not a fault of the reading. */
export class MissingLenderRateError extends Error {}

/** Units of the payment currency per unit of the loan's on a cuota's day. A UF figure is worth its own day's UF: `exact` refuses an older one. */
function rateOn(currencies: LenderCurrencies, day: string, exact = false): number {
  const { loan, payment } = currencies;
  if (loan !== DEPTO_LOAN_CURRENCY || payment !== DEPTO_PAYMENT_CURRENCY) {
    const rate = loanToPaymentRate(loan, payment, day);
    if (rate == null) throw new MissingLenderRateError(`mortgage reading: no ${loan} rate in ${payment} on file on or before ${day}`);
    return rate;
  }
  const uf = storedPairRate("uf", "clp", day);
  if (!uf) throw new MissingLenderRateError(`mortgage.lender_statement: no UF on file on or before ${day}`);
  if (exact && uf.date !== day) throw new MissingLenderRateError(`mortgage.lender_statement: no UF for ${day} in uf_daily — sync the UF first`);
  return uf.mid;
}

/** The debt a paid cuota took away, at its day's rate. */
export function capitalOfCuota(h: HistoryRow, currencies: LenderCurrencies): number {
  const rate = rateOn(currencies, h.paid_on!);
  return ((h.amortization_pesos ?? 0) + (h.extra_amortization_pesos ?? 0)) / rate;
}

/** The balance a paid cuota started from: the one after it and what it paid of capital. */
function balanceBeforeCuota(h: HistoryRow, balanceAfterUf: number, currencies: LenderCurrencies = UF_IN_PESOS): number {
  return roundToCurrency(balanceAfterUf + capitalOfCuota(h, currencies), currencies.loan);
}

function inputFromHistory(h: HistoryRow, balanceAfterUf: number, quote: StoredLenderQuote | null): MortgagePaymentInput {
  return {
    occurred_on: h.paid_on!,
    pago_clp: h.total_pesos!,
    interes_clp: h.interest_pesos!,
    incendio_clp: h.insurance.fire_pesos!,
    desgravamen_clp: h.insurance.life_pesos!,
    cuota: String(h.cuota),
    min_uf: quote?.min_uf ?? null,
    max_uf: quote?.max_uf ?? null,
    amortizacion_ext_clp: h.extra_amortization_pesos ?? 0,
    credito_restante_uf: balanceAfterUf,
    ...(h.unexplained_pesos != null ? { unexplained_clp: h.unexplained_pesos } : {}),
  };
}

/** What the app derives from the lender's figures must be the lender's own; differences listed. */
function checkWrite(
  ledgerLoanId: number,
  h: HistoryRow,
  ledger: readonly DeptoMortgageSheetRow[],
  input: MortgagePaymentInput,
  currencies: LenderCurrencies,
  chainTolerance: number
): Difference[] {
  const out: Difference[] = [];
  const missing = input.balance_before_uf != null ? null : prepaymentMissingBefore(ledgerLoanId, h.paid_on!);
  if (missing) return [{ cuota: h.cuota, field: "prepayment", lender: null, ledger: missing }];
  const unmodelled: [string, number | null][] = [
    ["default_interest", h.default_interest_pesos],
    ["collection_fee", h.collection_fee_pesos],
    ["insurance_other", h.insurance.other_pesos],
  ];
  for (const [field, v] of unmodelled) if ((v ?? 0) !== 0) out.push({ cuota: h.cuota, field, lender: v, ledger: "no column" });
  rateOn(currencies, h.paid_on!, true);
  let computed;
  try {
    computed = computeMortgagePaymentRow(ledger, input, loanTerms(ledgerLoanId));
  } catch (e) {
    out.push({ cuota: h.cuota, field: "compute", lender: e instanceof Error ? e.message : String(e), ledger: null });
    return out;
  }
  if (!near(computed.sheet.amortizacion_clp, h.amortization_pesos, currencySmallestCoin(currencies.payment) * COIN_SLACK)) {
    out.push({ cuota: h.cuota, field: "principal", lender: h.amortization_pesos, ledger: computed.sheet.amortizacion_clp });
  }
  if (!near(computed.credito_restante_derived_uf, input.credito_restante_uf, chainTolerance)) {
    out.push({
      cuota: h.cuota,
      field: "balance_chain",
      lender: input.credito_restante_uf ?? null,
      ledger: computed.credito_restante_derived_uf,
    });
  }
  return out;
}

/** Writes one paid cuota with the balances before and after it (`before` null: the ledger's own), or says what refuses it. */
export function writeLenderCuota(
  payload: Payload,
  loanId: number,
  h: HistoryRow,
  balances: { before: number | null; after: number; derived: boolean; chainTolerance?: number },
  currencies: LenderCurrencies = UF_IN_PESOS
): { differences: Difference[] } | { movementId: number; quoted: boolean } {
  const quote = mortgageLenderQuoteOfPaidCuota(loanId, h.cuota, h.paid_on!);
  const input = { ...inputFromHistory(h, balances.after, quote), ...(balances.before != null ? { balance_before_uf: balances.before } : {}) };
  const differences: Difference[] = [];
  checkReceipts(payload, h, differences);
  differences.push(...checkWrite(loanId, h, deptoLedgerForLoan(loanId), input, currencies, balances.chainTolerance ?? balanceTolerance(BALANCE_CHAIN_TOLERANCE_UF, currencies.loan)));
  if (differences.length > 0) return { differences };
  const committed = commitMortgagePayment(loanId, input, { origin: "import", balanceDerived: balances.derived });
  return { movementId: committed.mortgage_movement_id, quoted: quote != null };
}

function conflict(differences: Difference[], details: MortgageLenderStatementApplyDetails): IngestConflict {
  const first = differences[0]!;
  const entries: IngestConflictEntry[] = differences.map((d) => ({
    at: `loan_payments:${d.cuota}`,
    fields: [d.field],
    message: `cuota ${d.cuota} ${d.field}: lender ${d.lender}, ledger ${d.ledger}`,
  }));
  return new IngestConflict(
    `${differences.length} difference(s) between the lender's portal and the ledger — nothing written (first: cuota ${first.cuota} ${first.field}: lender ${first.lender}, ledger ${first.ledger})`,
    entries,
    { ...details, differences } as unknown as Record<string, unknown>
  );
}

/** The ledger's row of a paid cuota: the same payment (its day and pesos), else the same cuota number. */
export function storedCuotaOf(ledger: readonly DeptoMortgageSheetRow[], h: HistoryRow): DeptoMortgageSheetRow | undefined {
  const cuotas = ledger.filter((r) => numericCuota(r.cuota) != null);
  return cuotas.find((r) => r.occurred_on === h.paid_on && near(r.pago_clp, h.total_pesos, currencySmallestCoin(r.payment_currency) * COIN_SLACK)) ?? cuotas.find((r) => numericCuota(r.cuota) === h.cuota);
}

/**
 * Cuota → the balance after it: the stated one for the credit's last paid cuota and, going back from
 * it while no cuota is missing, the balance the next one started from.
 */
function balancesAfterCuotas(paidRows: readonly HistoryRow[], lastPaid: number | null, balance: number, currencies: LenderCurrencies = UF_IN_PESOS): Map<number, number> {
  const out = new Map<number, number>();
  let after = balance;
  for (let cuota = lastPaid; cuota != null; cuota -= 1) {
    const row = paidRows.find((h) => h.cuota === cuota);
    if (!row) break;
    out.set(cuota, after);
    after = balanceBeforeCuota(row, after, currencies);
  }
  return out;
}

/** Whether the cuotas to write continue the ledger: the first starts from the newest balance on file. */
function openRunCloses(ledger: readonly DeptoMortgageSheetRow[], first: HistoryRow, balanceAfterFirst: number, currencies: LenderCurrencies): boolean {
  const newest = ledger.filter((r) => r.credito_restante_uf != null).at(-1);
  if (newest == null || newest.occurred_on > (first.paid_on ?? "")) return false;
  return near(newest.credito_restante_uf, balanceBeforeCuota(first, balanceAfterFirst, currencies), balanceTolerance(BALANCE_CHAIN_TOLERANCE_UF, currencies.loan));
}

/** The cuotas of a reading that paid something, in order: a month of grace is a paid row of 0 pesos. */
export function paidCuotas(payload: Payload): HistoryRow[] {
  return payload.history.filter((h) => h.status === "paid" && h.total_pesos !== 0).sort((a, b) => a.cuota - b.cuota);
}

/** Whether a reading lists the credit from its first cuota. */
export function listsWholeHistory(payload: Payload): boolean {
  return payload.history.some((h) => h.cuota === 1);
}

/**
 * The capital a whole history leaves out: what the lender lent, less what its cuotas say was owed
 * before the first of them. The portal lists no prepayment, so any gap is prepayments, and a balance
 * worked back past one of them is false. Zero when the cuotas explain the debt; null when the reading
 * cannot say (it does not list every cuota, or not the original debt, or the debt grew first).
 */
export function capitalMissingFromHistory(payload: Payload, currencies: LenderCurrencies = UF_IN_PESOS): number | null {
  const lent = payload.credit.original_debt_uf;
  const opening = listsWholeHistory(payload) ? openingBalanceOfReading(payload, currencies) : null;
  if (lent == null || opening == null || opening.cuota !== paidCuotas(payload)[0]?.cuota) return null;
  const missing = roundToCurrency(lent - opening.balance_uf, currencies.loan);
  if (Math.abs(missing) <= BALANCE_TOLERANCE) return 0;
  return missing > 0 ? missing : null;
}

/** What a loan has to have owed before the first cuota a reading lists for the reading to continue its ledger. */
export function openingBalanceOfReading(payload: Payload, currencies: LenderCurrencies = UF_IN_PESOS): { cuota: number; paid_on: string; balance_uf: number } | null {
  const paidRows = paidCuotas(payload);
  const balances = balancesAfterCuotas(paidRows, payload.credit.last_paid_cuota ?? paidRows.at(-1)?.cuota ?? null, payload.credit.balance_uf, currencies);
  const first = paidRows.find((h) => balances.has(h.cuota));
  const after = first ? balances.get(first.cuota) : undefined;
  return first?.paid_on && after != null ? { cuota: first.cuota, paid_on: first.paid_on, balance_uf: balanceBeforeCuota(first, after, currencies) } : null;
}

/** Applies one reading to loan `loanId`; which loan it is, is `mortgageLenderReadings.ts`'s question. */
export function applyLenderStatementToLoan(payload: Payload, loanId: number, currencies: LenderCurrencies = UF_IN_PESOS): MortgageLenderStatementApplyDetails {
  return db.transaction((): MortgageLenderStatementApplyDetails => {
    const details: MortgageLenderStatementApplyDetails = { quote: null, paid: [] };
    const differences: Difference[] = [];

    // The quotes: the next unpaid cuota (the lowest pending) is the one reported.
    const pending = [...payload.pending].sort((a, b) => a.cuota - b.cuota);
    for (const due of pending) {
      const s = storeQuote(payload, loanId, due);
      if (details.quote == null) details.quote = { cuota: due.cuota, due_on: due.due_on, stored: s.stored, first_seen_at: s.first_seen_at };
    }

    let ledger = deptoLedgerForLoan(loanId);
    // A loan on file in other currencies than the lender states its balances and its charges in is not its.
    const other = ledger.find((r) => r.loan_currency !== currencies.loan || r.payment_currency !== currencies.payment);
    if (other) {
      throw new IngestRefusal(
        "unsupported_currency",
        `mortgage.lender_statement: the loan on file is in ${other.loan_currency}/${other.payment_currency}, the statement in ${currencies.loan}/${currencies.payment}`
      );
    }
    const readYmd = chileWallClockAt(new Date(payload.read_at)).ymd;
    const paidRows = paidCuotas(payload);
    for (const h of payload.history) {
      if (h.status === "paid" && h.total_pesos === 0) details.paid.push({ cuota: h.cuota, outcome: "nothing_paid", detail: "a month of grace" });
    }
    // What was paid up to the day the ledger opens is in its opening balance.
    const opensOn = ledger[0]?.occurred_on ?? "";
    const beforeLedger = (h: HistoryRow) => storedCuotaOf(ledger, h) == null && (h.paid_on ?? "") <= opensOn;
    if (readYmd < opensOn) {
      details.paid.push(...paidRows.map((h) => ({ cuota: h.cuota, outcome: "before_ledger" as const, detail: `paid before the ledger opens (${opensOn})` })));
      return details;
    }
    // The cuota the stated balance follows. Right after a payment the portal blanks the credit's
    // last-paid fields while its balance already counts the payment (seen 2026-11-11); the latest
    // paid history row is then that cuota. The write's
    // balance-chain check (before − principal at the day's UF ≈ the stated balance) still decides.
    // A balance the app worked out gives way to the lender's, within what working it out can miss; one a person typed, when it is the same.
    const newest = newestLedgerRowOn(ledger, readYmd);
    const source = newest ? balanceSourceOf(loanId, newest) : null;
    const slack = source === "derived" ? BALANCE_CHAIN_TOLERANCE_UF : source === "person" ? UF_TOLERANCE : null;
    if (newest && slack != null && near(newest.credito_restante_uf, payload.credit.balance_uf, balanceTolerance(slack, currencies.loan))) {
      stateLenderBalance(loanId, newest, payload.credit.balance_uf);
      ledger = deptoLedgerForLoan(loanId);
    }
    const lastPaid = payload.credit.last_paid_cuota ?? paidRows.at(-1)?.cuota ?? null;
    const balances = balancesAfterCuotas(paidRows, lastPaid, payload.credit.balance_uf, currencies);
    const [firstOpen] = paidRows.filter((h) => storedCuotaOf(ledger, h) == null && !beforeLedger(h));
    const afterFirstOpen = firstOpen ? balances.get(firstOpen.cuota) : undefined;
    let runCloses = false;
    if (firstOpen && afterFirstOpen != null) {
      // Worked back past a prepayment the lender does not list, the loan's first balance is not one to continue from.
      const fromTheStart = firstOpen.cuota === paidRows[0]?.cuota && (capitalMissingFromHistory(payload, currencies) ?? 0) !== 0;
      runCloses = !fromTheStart && openRunCloses(ledger, firstOpen, afterFirstOpen, currencies);
    }
    for (const h of paidRows) {
      if (beforeLedger(h)) {
        details.paid.push({ cuota: h.cuota, outcome: "before_ledger", detail: `paid by the day the ledger opens (${opensOn})` });
        continue;
      }
      const isLast = lastPaid === h.cuota;
      const stored = storedCuotaOf(ledger, h);
      // Unless the run closes, only the balance the reading states is one to write.
      const balanceAfter = isLast ? payload.credit.balance_uf : runCloses && !stored ? (balances.get(h.cuota) ?? null) : null;
      if (stored) {
        checkReceipts(payload, h, differences);
        // A ledger row after this cuota (a prepago entered by hand) moves the balance on: the stated
        // balance is then today's, held to that row by the balance check below, not to this cuota's.
        const d = compareStored(loanId, h, stored, stored === newestLedgerRowOn(ledger, readYmd) ? balanceAfter : null);
        differences.push(...d);
        if (d.length === 0) {
          takeLendersSplit(loanId, h, stored);
          ledger = deptoLedgerForLoan(loanId);
        }
        details.paid.push({ cuota: h.cuota, outcome: "matches", detail: d.length > 0 ? `${d.length} difference(s)` : `equal to the ledger${h.unexplained_pesos ? ` (the lender's row is short of its total by ${h.unexplained_pesos})` : ""}` });
        continue;
      }
      if (balanceAfter == null) {
        checkReceipts(payload, h, differences);
        details.paid.push({
          cuota: h.cuota,
          outcome: "waiting",
          detail: `not the credit's last paid cuota (${lastPaid ?? "none"}), and the reading does not continue the ledger up to it: its balance after is not known`,
        });
        continue;
      }
      // One written beside a difference goes back with it: the conflict below rolls the reading back.
      const written = writeLenderCuota(payload, loanId, h, { before: null, after: balanceAfter, derived: !isLast }, currencies);
      if ("differences" in written) {
        differences.push(...written.differences);
        details.paid.push({ cuota: h.cuota, outcome: "written", detail: `refused: ${written.differences.length} difference(s)` });
        continue;
      }
      details.paid.push({
        cuota: h.cuota,
        outcome: "written",
        detail: `movement ${written.movementId}, ${h.total_pesos} ${currencies.payment.toUpperCase()} on ${h.paid_on}, balance ${balanceAfter} ${currencies.loan.toUpperCase()}${written.quoted ? "" : " (no quote stored: min/max left empty)"}`,
      });
      ledger = deptoLedgerForLoan(loanId);
    }
    if (differences.length > 0) throw conflict(differences, details);
    details.balance = checkLenderBalance(payload, loanId, ledger);
    return details;
  })();
}

/** `mortgage-balance:<loan>`: the lender's stated balance differs from the ledger's. */
export function mortgageBalanceConditionKey(loanAccountId: number): string {
  return `mortgage-balance:${loanAccountId}`;
}

type BalanceVerdict = NonNullable<MortgageLenderStatementApplyDetails["balance"]>;

/** The ledger's newest row with a balance on or before `ymd` (the ledger is in balance order). */
function newestLedgerRowOn(ledger: DeptoMortgageSheetRow[], ymd: string): DeptoMortgageSheetRow | undefined {
  return ledger.filter((r) => r.occurred_on <= ymd && r.credito_restante_uf != null).at(-1);
}

/** S7: the credit's stated balance vs the ledger's newest balance on the read's Chile day. */
function checkLenderBalance(payload: Payload, loanId: number, ledger: DeptoMortgageSheetRow[]): BalanceVerdict {
  const readYmd = chileWallClockAt(new Date(payload.read_at)).ymd;
  const newest = newestLedgerRowOn(ledger, readYmd);
  if (newest == null || newest.credito_restante_uf == null) {
    throw new Error(`mortgage balance check: loan ${loanId} has no ledger balance on or before ${readYmd}`);
  }
  const lenderBalance = payload.credit.balance_uf;
  const ledgerBalance = newest.credito_restante_uf;
  const rawDiff = Math.round((ledgerBalance - lenderBalance) * 10_000) / 10_000;
  const tolerance = balanceTolerance(UF_TOLERANCE, newest.loan_currency);
  const status = Math.abs(rawDiff) <= tolerance ? "ok" : "mismatch";
  const diff = status === "ok" ? 0 : rawDiff;
  const unit = newest.loan_currency.toUpperCase();
  const previous = db
    .prepare(`SELECT status, diff, streak FROM mortgage_lender_balance_reads WHERE loan_account_id = ? ORDER BY id DESC LIMIT 1`)
    .get(loanId) as { status: string; diff: number; streak: number } | undefined;
  const streak = nextMismatchStreak(diff, previous ?? null, (a, b) => Math.abs(a - b) <= tolerance);
  db.prepare(
    `INSERT INTO mortgage_lender_balance_reads
       (loan_account_id, lender, read_at, ledger_cuota, ledger_on, lender_balance, ledger_balance, diff, status, streak)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(loanId, payload.lender, payload.read_at, newest.cuota, newest.occurred_on, lenderBalance, ledgerBalance, diff, status, streak);
  const verdict: BalanceVerdict = {
    loan_account_id: loanId,
    lender_balance_uf: lenderBalance,
    ledger_balance_uf: ledgerBalance,
    ledger_cuota: newest.cuota,
    ledger_on: newest.occurred_on,
    diff_uf: diff,
    status,
    streak,
    notified: false,
    resolved: 0,
  };
  Object.assign(
    verdict,
    settleDifference(mortgageBalanceConditionKey(loanId), verdict, () => ({
      title: "Mortgage balance differs from the lender",
      body:
        `The lender (${payload.lender}) states a balance of ${lenderBalance} ${unit} on ${readYmd}; the ledger's newest balance ` +
        `(cuota ${newest.cuota}, ${newest.occurred_on}) is ${ledgerBalance} ${unit} — ledger − lender = ${diff} ${unit}, ` +
        `unchanged over ${streak} reads (a prepago the portal has not counted, or one the ledger lacks).`,
    }))
  );
  return verdict;
}
