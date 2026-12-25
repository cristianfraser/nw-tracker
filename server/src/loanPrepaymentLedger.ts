/**
 * A prepayment's row in the loan's ledger, written from the bank debit that paid it once something
 * the lender stated says how it splits (`loanCapitalPayments.ts` finds the debit):
 *
 * - a simulation the debit paid to the letter ({@link settleFromSimulation}): capital, interest and
 *   charge are the simulation's;
 * - what the lender states after it ({@link settleFromBalance}): the balance, and the split when the
 *   lender gives one. **A balance alone does not pin the capital**: the drop at the day's rate has
 *   matched the capital the lender stated in one prepayment and missed it by thousands of pesos in
 *   another. So with no stated split the row has its balance and no parts, and says so
 *   (`parts_difference_reason`); the drop only judges whether the balance can be that prepayment's.
 *
 * With a simulation the balance after is the ledger's balance before less the simulated capital, not
 * the document's own «new balance», which can count payments that came later. So the ledger must have
 * every payment up to the prepayment: a simulation waits while the row before it is older than one cuota.
 */
import { daysBetweenIso } from "nw-tracker-contracts/formats/dates";
import { deptoPropertyIdOfAccount } from "./accountRoles.js";
import { db } from "./db.js";
import {
  deptoPaymentHumanNote,
  insertLoanPaymentRow,
  isDeptoPrepagoCuota,
  loanPaymentColumnsFromPaymentRow,
  loanToPaymentRate,
  mortgageFlowKindFromCuota,
  propertyLegFlowKind,
  roundToPaymentCoin,
  type DeptoMortgageSheetRow,
} from "./deptoDividendosLedger.js";
import { deptoLedgerForLoan } from "./deptoLedgerFromMovements.js";
import { roundToCurrency } from "./displayUnits.js";
import { movementFlowId } from "./flows/flowIdentity.js";
import { syncLoanPaymentFlowParts } from "./flows/loanPaymentParts.js";
import { InputError } from "./inputError.js";
import {
  capitalDebitOfFlow,
  exactSimulationFee,
  feeAbove,
  knownFeeOf,
  waitingPrepayments,
  writeCapitalLinks,
  type CapitalDebit,
  type PrepaymentSimulation,
} from "./loanCapitalPayments.js";
import { markBalanceDerived } from "./loanPaymentBalanceSource.js";
import { deleteMovements, insertMovement } from "./movementWrites.js";
import { minorAmountSql } from "./moneySql.js";
import { requireAt } from "./requireAt.js";

/** A cuota is monthly and may be paid late: an older row before a prepayment means cuotas are missing. */
export const LONGEST_CUOTA_GAP = 45;
/** Two balances of the lender agree within its own rounding of the capital, in the loan's currency. */
export const BALANCE_TOLERANCE = 0.01;
/** The least of a prepayment its capital is: the rest is accrued interest and a charge of about a month and a half's. */
export const LEAST_CAPITAL_SHARE = 0.9;

const PARTS_UNSTATED = "prepayment: only the balance after it is known, not how it splits";

/** How the lender says a prepayment split, in the payment currency. */
export type StatedSplit = { capital: number; interest: number; charge: number };

type Place = { prior: DeptoMortgageSheetRow & { credito_restante_uf: number }; later: DeptoMortgageSheetRow | undefined };

/**
 * Where a prepayment of `day` can stand, the last place first: after every payment of the day, or
 * before some of them (a cuota paid the same day can have started from the balance it left).
 */
function placesInLedger(ledger: readonly DeptoMortgageSheetRow[], day: string): [Place, ...Place[]] {
  const stated = ledger.filter((r): r is Place["prior"] => r.credito_restante_uf != null);
  const places = stated.flatMap((prior, i) => {
    const later = stated[i + 1];
    return prior.occurred_on <= day && (!later || later.occurred_on >= day) ? [{ prior, later }] : [];
  });
  const [last, ...rest] = places.reverse();
  if (!last) throw new InputError(`the ledger has no balance on or before ${day}`);
  return [last, ...rest];
}

/** The place where `balanceAt` gives a balance the ledger can take; else why the last place cannot. */
function placeThatFits(places: readonly [Place, ...Place[]], balanceAt: (p: Place) => number): { place: Place; balance: number } | { problem: string } {
  const problems: string[] = [];
  for (const place of places) {
    const balance = balanceAt(place);
    const problem = balanceProblem(place, balance);
    if (problem == null) return { place, balance };
    problems.push(problem);
  }
  return { problem: requireAt(problems, 0, "why a prepayment has no place") };
}

/** Why a balance cannot follow the prepayment, or null when it can. */
function balanceProblem(place: Place, balance: number): string | null {
  const before = place.prior.credito_restante_uf;
  if (!(balance >= 0 && balance < before)) return `the balance after a prepayment is below the one before it (${before}), not ${balance}`;
  const next = place.later;
  if (!next) return null;
  const nextBefore = (next.credito_restante_uf ?? 0) + (next.amortizacion_total_uf ?? 0);
  return Math.abs(nextBefore - balance) <= BALANCE_TOLERANCE
    ? null
    : `the ledger's next payment (${next.cuota}, ${next.occurred_on}) starts from a balance of ${roundToCurrency(nextBefore, next.loan_currency)}, not ${balance}`;
}

/** The number in a prepayment's label («prepago 2»), or null when it has none. */
export function prepagoNumber(cuota: string): number | null {
  const digits = /\d+/.exec(cuota)?.[0];
  return digits == null ? null : Number(digits);
}

const nextPrepagoLabel = (ledger: readonly DeptoMortgageSheetRow[]): string =>
  `prepago ${Math.max(0, ...ledger.filter((r) => isDeptoPrepagoCuota(r.cuota)).map((r) => prepagoNumber(r.cuota) ?? 0)) + 1}`;

type PrepaymentFigures = {
  fee: number;
  split: StatedSplit | null;
  balance: number;
  balanceDerived: boolean;
  simulationId: number | null;
  cuota?: string;
  origin?: "manual" | "import";
};

/** `payment`: the bank debit that paid it, or only its day and amount when no debit is confirmed (the sync then looks for one). */
export function writePrepaymentRow(loanAccountId: number, payment: CapitalDebit | { occurredOn: string; amount: number }, figures: PrepaymentFigures): void {
  const debit = "flowId" in payment ? payment : null;
  const propertyId = deptoPropertyIdOfAccount(loanAccountId);
  if (propertyId == null) throw new Error(`loan ${loanAccountId} is the loan of no property`);
  const ledger = deptoLedgerForLoan(loanAccountId);
  const [{ prior }] = placesInLedger(ledger, payment.occurredOn);
  const { loan_currency: loanCurrency, payment_currency: paymentCurrency } = prior;
  const origin = figures.origin ?? "manual";
  const cuota = figures.cuota ?? nextPrepagoLabel(ledger);
  const paid = payment.amount - figures.fee;
  const columns = {
    ...loanPaymentColumnsFromPaymentRow(
      {
        cuota,
        occurred_on: payment.occurredOn,
        amount_clp: paid,
        credito_restante_uf: figures.balance,
        min_uf: null,
        max_uf: null,
        amortizacion_clp: null,
        amortizacion_ext_clp: figures.split?.capital ?? null,
        interes_clp: figures.split?.interest ?? null,
        incendio_clp: null,
        desgravamen_clp: null,
      },
      loanCurrency,
      paymentCurrency
    ),
    prepayment_charge: figures.split?.charge ?? null,
  };
  const leg = (name: "loan" | "property"): number => {
    const flowKind = name === "loan" ? mortgageFlowKindFromCuota(cuota) : propertyLegFlowKind(paymentCurrency);
    const movementId = insertMovement({
      accountId: name === "loan" ? loanAccountId : propertyId,
      amount: paid,
      currency: paymentCurrency,
      occurredOn: payment.occurredOn,
      note: deptoPaymentHumanNote(name, cuota, origin === "manual"),
      ...(flowKind ? { flowKind } : {}),
    });
    insertLoanPaymentRow({ movement_id: movementId, loan_account_id: loanAccountId, leg: name, origin, ...columns });
    db.prepare(`UPDATE loan_payments SET parts_difference_reason = ? WHERE movement_id = ?`).run(figures.split ? null : PARTS_UNSTATED, movementId);
    return movementId;
  };
  const loanMovementId = leg("loan");
  const propertyMovementId = leg("property");
  if (figures.balanceDerived) markBalanceDerived([loanMovementId, propertyMovementId]);
  syncLoanPaymentFlowParts([]);
  if (!debit) return;
  writeCapitalLinks(
    {
      row: { loanAccountId, cuota, occurredOn: debit.occurredOn, amount: paid, depositFlowId: movementFlowId(propertyMovementId) },
      debits: [debit],
      fees: new Map([[debit.flowId, figures.fee]]),
    },
    "manual"
  );
  db.prepare(
    `INSERT INTO loan_prepayment_ties (flow_id, loan_account_id, simulation_id, property_movement_id) VALUES (?, ?, ?, ?)
     ON CONFLICT (flow_id) DO UPDATE SET property_movement_id = excluded.property_movement_id`
  ).run(debit.flowId, loanAccountId, figures.simulationId, propertyMovementId);
}

/** What the debit has above a stated split: the bank's fee, which it must be able to be. */
export function feeOfSplit(debit: CapitalDebit, split: StatedSplit): number {
  const stated = split.capital + split.interest + split.charge;
  const fee = feeAbove(debit, stated);
  if (fee == null) throw new InputError(`the split adds up to ${stated}, which a bank debit of ${debit.amount} does not pay`);
  return fee;
}

/** Both legs of the payment a movement is a leg of. */
function paymentMovementIds(movementId: number): number[] {
  const rows = db
    .prepare(
      `SELECT p.movement_id AS id FROM loan_payments p JOIN movements m ON m.id = p.movement_id
       JOIN loan_payments own ON own.movement_id = ? JOIN movements om ON om.id = own.movement_id
       WHERE p.loan_account_id = own.loan_account_id AND p.cuota = own.cuota AND m.occurred_on = om.occurred_on`
    )
    .all(movementId) as { id: number }[];
  return rows.map((r) => r.id);
}

/** The balance after a prepayment paid as `simulation` says, or why the ledger cannot take it yet. */
function simulationBalance(loanAccountId: number, day: string, simulation: PrepaymentSimulation): { balance: number } | { waits: string } {
  const ledger = deptoLedgerForLoan(loanAccountId);
  if (!ledger.some((r) => r.credito_restante_uf != null && r.occurred_on <= day)) return { waits: `the ledger has no balance on or before ${day}` };
  const at = placeThatFits(placesInLedger(ledger, day), (p) => roundToCurrency(p.prior.credito_restante_uf - simulation.capital_loan, simulation.loan_currency));
  if ("problem" in at) return { waits: at.problem };
  const from = at.place.prior.occurred_on;
  if (daysBetweenIso(from, day) > LONGEST_CUOTA_GAP) return { waits: `the cuotas between ${from} and ${day} are not in the ledger` };
  return { balance: at.balance };
}

/** Whether the ledger can take a prepayment paid to the letter of `simulation` on `day`. */
export function simulationSplitReady(loanAccountId: number, day: string, simulation: PrepaymentSimulation): boolean {
  return "balance" in simulationBalance(loanAccountId, day, simulation);
}

/** Writes the payment `debit` as `simulation` splits it; throws an `InputError` while the ledger cannot take it. */
export function settleFromSimulation(loanAccountId: number, debit: CapitalDebit, simulation: PrepaymentSimulation): void {
  const fee = exactSimulationFee(debit, simulation);
  if (fee == null) throw new InputError("that debit was not paid as the simulation says: the lender's balance after it is needed");
  const at = simulationBalance(loanAccountId, debit.occurredOn, simulation);
  if ("waits" in at) throw new InputError(at.waits);
  writePrepaymentRow(loanAccountId, debit, {
    fee,
    split: { capital: simulation.capital, interest: simulation.interest, charge: simulation.commission },
    balance: at.balance,
    balanceDerived: true,
    simulationId: simulation.id,
  });
}

/**
 * Writes the waiting prepayment `flowId` from the balance the lender states after it, with its split
 * when the lender gives one. The capital that balance leaves must be most of what was paid, and no
 * more: else another payment is missing or the balance is not that day's.
 */
export function settleFromBalance(
  loanAccountId: number,
  flowId: number,
  balance: number,
  split: StatedSplit | null = null,
  balanceDerived = false
): void {
  const waiting = waitingPrepayments(loanAccountId).find((w) => w.debit.flowId === flowId);
  if (!waiting) throw new InputError("that bank debit waits for no split");
  const { debit } = waiting;
  const at = placeThatFits(placesInLedger(deptoLedgerForLoan(loanAccountId), debit.occurredOn), () => balance);
  if ("problem" in at) throw new InputError(at.problem);
  const { loan_currency: loanCurrency, payment_currency: paymentCurrency, credito_restante_uf: before } = at.place.prior;
  const rate = loanToPaymentRate(loanCurrency, paymentCurrency, debit.occurredOn);
  if (rate == null) throw new Error(`no ${loanCurrency} rate on file on or before ${debit.occurredOn}`);
  const fee = split ? feeOfSplit(debit, split) : knownFeeOf(debit);
  const paid = debit.amount - fee;
  const drop = roundToPaymentCoin((before - balance) * rate, paymentCurrency);
  if (drop > paid || drop < paid * LEAST_CAPITAL_SHARE) {
    throw new InputError(`from ${before} to ${balance} the balance falls by ${drop}, which a payment of ${paid} does not explain`);
  }
  writePrepaymentRow(loanAccountId, debit, {
    fee,
    split,
    balance: roundToCurrency(balance, loanCurrency),
    balanceDerived,
    simulationId: waiting.simulationId,
  });
}

type UnsplitPrepayment = { debit: CapitalDebit; cuota: string; balance: number; balanceDerived: boolean; simulationId: number | null; movementId: number };

/** The prepayments the ledger has with their balance and no split, oldest first. */
export function unsplitPrepayments(loanAccountId: number): UnsplitPrepayment[] {
  const rows = db
    .prepare(
      `SELECT t.flow_id, t.simulation_id, p.movement_id, p.cuota, ${minorAmountSql("p.balance_after_minor", "p.loan_currency")} AS balance, p.balance_derived
       FROM loan_prepayment_ties t
       JOIN loan_payments p ON p.movement_id = t.property_movement_id
       JOIN movements m ON m.id = p.movement_id
       WHERE t.loan_account_id = ? AND p.principal_minor IS NULL AND p.extra_principal_minor IS NULL
       ORDER BY m.occurred_on, m.id`
    )
    .all(loanAccountId) as { flow_id: number; simulation_id: number | null; movement_id: number; cuota: string; balance: number; balance_derived: 0 | 1 }[];
  return rows.map((r) => {
    const debit = capitalDebitOfFlow(r.flow_id);
    if (!debit) throw new Error(`loan ${loanAccountId}: ${r.cuota} is tied to flow ${r.flow_id}, which is no debit in pesos`);
    return { debit, cuota: r.cuota, balance: r.balance, balanceDerived: r.balance_derived === 1, simulationId: r.simulation_id, movementId: r.movement_id };
  });
}

/** Gives a prepayment settled by its balance the split the lender states later: its row is written again, balance and name kept. */
export function stateSplit(loanAccountId: number, flowId: number, split: StatedSplit): void {
  const row = unsplitPrepayments(loanAccountId).find((p) => p.debit.flowId === flowId);
  if (!row) throw new InputError("that bank debit waits for no split");
  const fee = feeOfSplit(row.debit, split);
  deleteMovements(paymentMovementIds(row.movementId));
  writePrepaymentRow(loanAccountId, row.debit, { fee, split, balance: row.balance, balanceDerived: row.balanceDerived, simulationId: row.simulationId, cuota: row.cuota });
}

/**
 * The balance the lender states on `day`, or the one its next cuota started from: when one prepayment
 * waits before it, that is the balance after the prepayment. Settles it and returns true; false when
 * none waits, several do (one balance cannot part them), or the balance does not explain it (a portal
 * that has not counted it yet).
 */
export function settleWaitingFromLenderBalance(loanAccountId: number, day: string, balance: number, balanceDerived = false): boolean {
  const waiting = waitingPrepayments(loanAccountId).filter((w) => w.debit.occurredOn <= day);
  const [only] = waiting;
  if (!only || waiting.length > 1) return false;
  try {
    db.transaction(() => settleFromBalance(loanAccountId, only.debit.flowId, balance, null, balanceDerived))();
    return true;
  } catch (e) {
    // It stays waiting, and the cuota's own balance check reports the gap.
    if (e instanceof InputError) return false;
    throw e;
  }
}

/** Takes a prepayment's ledger row back; refused once a later payment stands on its balance. */
export function removePrepaymentRow(loanAccountId: number, propertyMovementId: number): void {
  const row = db
    .prepare(`SELECT p.cuota, m.occurred_on FROM loan_payments p JOIN movements m ON m.id = p.movement_id WHERE p.movement_id = ?`)
    .get(propertyMovementId) as { cuota: string; occurred_on: string } | undefined;
  if (!row) throw new Error(`movement ${propertyMovementId} is no loan payment`);
  const last = deptoLedgerForLoan(loanAccountId).at(-1);
  if (last?.cuota !== row.cuota || last.occurred_on !== row.occurred_on) {
    throw new InputError(`payments after ${row.cuota} start from its balance: it cannot be taken back`);
  }
  deleteMovements(paymentMovementIds(propertyMovementId));
}
