/**
 * The loan page's down payment and prepayments at the bank, and the person's answers to them: the
 * suggestions of `loanCapitalPayments.ts` confirmed or refused, a confirmed prepayment settled, a
 * link taken back. Part of the bank-payments block (`loanCuotaLinksPayload.ts`).
 */
import type { LoanCapitalAnswer, LoanCapitalDebitDto, LoanCapitalPaymentName, LoanCapitalPaymentsDto } from "nw-tracker-contracts/dto";
import type { LoanCapitalFigureBody, LoanLenderCreditBody, LoanPrepaymentBody } from "nw-tracker-contracts/requests/mortgage";
import { accountProfile } from "./accountProfile.js";
import { deptoPropertyIdOfAccount } from "./accountRoles.js";
import { DEPOSITS_CC_EXPENSE_SLUG, getCcExpenseCategoryBySlug } from "./ccExpenseCategories.js";
import { db } from "./db.js";
import { DEPTO_PAYMENT_CURRENCY, isDeptoPieCuota, isDeptoPrepagoCuota, loanToPaymentRate } from "./deptoDividendosLedger.js";
import { deptoLedgerForLoan } from "./deptoLedgerFromMovements.js";
import { currencySmallestCoin } from "./displayUnits.js";
import { requestExpenseLinkSync, withExpenseLinkSyncDeferred } from "./expenseLinkSync.js";
import { deleteFlowCategory, getFlowCategory, putFlowCategory } from "./flows/flowCategories.js";
import { flowIdForKey } from "./flows/flowIdentity.js";
import { InputError } from "./inputError.js";
import {
  capitalDebitOfFlow,
  capitalLinksOf,
  capitalRows,
  exactSimulationFee,
  knownFeeOf,
  planLoanCapitalPayments,
  prepaymentSimulation,
  waitingPrepayments,
  writeCapitalLinks,
  type CapitalBankLine,
  type CapitalDebit,
  type PrepaymentSimulation,
} from "./loanCapitalPayments.js";
import { dropStatedPrepayment, keepStatedPrepayment, stateCapitalOf, statedPrepayments, type PersonsCapital, type StatedPrepayment } from "./loanStatedPrepayments.js";
import { applyWaitingLenderReadings, loanFillStop, loanWaitsForItsReadings } from "./mortgageLenderReadings.js";
import { samePayment } from "./loanFillForward.js";
import { creditOfLoan, dropLenderCreditRefusal, loanOfLenderCredit, recordLoanLenderCredit } from "./loanLenderCredits.js";
import { isBankLinked, ledgerPayments, type LedgerPayment } from "./loanLedgerPayments.js";
import { changeLedgerPrepayment, detachLenderCredit, takeLedgerBackTo, type TypedPrepayment } from "./loanLedgerRework.js";
import { requireLoanCoins } from "./mortgagePaymentCompute.js";
import { LEAST_CAPITAL_SHARE, feeOfSplit, prepagoNumber, settleFromBalance, settleFromSimulation, simulationSplitReady, stateSplit, unsplitPrepayments, type StatedSplit } from "./loanPrepaymentLedger.js";
import { setLoanCuotaLink } from "./loanCuotaLinks.js";

const pesos = (value: number) => ({ value, currency: DEPTO_PAYMENT_CURRENCY });

function debitDto(d: CapitalDebit, fee: number | null, linked: boolean): LoanCapitalDebitDto {
  return {
    purchase_key: d.purchaseKey,
    account_name: accountProfile(d.accountId).name,
    date: d.occurredOn,
    merchant: d.merchant,
    amount: pesos(d.amount),
    fee: fee ? pesos(fee) : null,
    linked,
  };
}

const nameOf = (cuota: string): LoanCapitalPaymentName =>
  isDeptoPieCuota(cuota) ? { kind: "down_payment", number: null } : { kind: "prepayment", number: prepagoNumber(cuota) };

function simulationDto(s: PrepaymentSimulation) {
  return {
    quoted_on: s.quoted_on,
    capital_loan: { value: s.capital_loan, currency: s.loan_currency },
    capital: pesos(s.capital),
    interest: pesos(s.interest),
    commission: pesos(s.commission),
    total: pesos(s.total),
  };
}

export function loanCapitalPayments(loanAccountId: number, lines: readonly CapitalBankLine[]): LoanCapitalPaymentsDto {
  const plan = planLoanCapitalPayments(lines);
  const suggested = plan.suggested.filter((f) => f.row.loanAccountId === loanAccountId);
  return {
    suggestions: [
      ...[...new Set(suggested.map((f) => f.row))].map((row) => ({
        ...nameOf(row.cuota),
        paid_on: row.occurredOn,
        amount: pesos(row.amount),
        options: suggested.filter((f) => f.row === row).map((f) => ({
          id: f.id,
          debits: f.debits.map((d) => debitDto(d, f.fees.get(d.flowId) ?? null, f.linkedFlowIds.includes(d.flowId))),
        })),
        simulation: null,
        split_ready: true,
      })),
      ...plan.simulated
        .filter((f) => f.loanAccountId === loanAccountId)
        .map((f) => ({
          kind: "prepayment" as const,
          number: null,
          paid_on: f.debit.occurredOn,
          amount: pesos(f.simulation.total),
          options: [{ id: f.id, debits: [debitDto(f.debit, f.exactFee, false)] }],
          simulation: simulationDto(f.simulation),
          split_ready: f.exactFee != null && simulationSplitReady(loanAccountId, f.debit.occurredOn, f.simulation),
        })),
    ],
    waiting: [
      ...waitingPrepayments(loanAccountId).map((w) => {
        const s = w.simulationId == null ? null : prepaymentSimulation(w.simulationId);
        return {
          debit: debitDto(w.debit, null, true),
          balance_on_file: false,
          split_ready: s != null && exactSimulationFee(w.debit, s) != null && simulationSplitReady(loanAccountId, w.debit.occurredOn, s),
        };
      }),
      ...unsplitPrepayments(loanAccountId).map((p) => ({ debit: debitDto(p.debit, null, true), balance_on_file: true, split_ready: false })),
    ],
    linked: capitalRows()
      .filter((r) => r.loanAccountId === loanAccountId)
      .flatMap((r) => {
        const links = capitalLinksOf(r.depositFlowId);
        return links.length === 0
          ? []
          : [{ ...nameOf(r.cuota), paid_on: r.occurredOn, amount: pesos(r.amount), debits: links.map((l) => debitDto(l.debit, l.fee, true)) }];
      }),
  };
}

function requireLoan(loanAccountId: number): void {
  const propertyId = deptoPropertyIdOfAccount(loanAccountId);
  if (propertyId == null || propertyId === loanAccountId) throw new InputError(`account ${loanAccountId} is not the loan of a property`);
}

/** Runs a write with the sync that reads it, as one: the sync comes last, once a write in steps is whole. */
function withSync(write: () => void): void {
  db.transaction(() =>
    withExpenseLinkSyncDeferred(() => {
      write();
      requestExpenseLinkSync();
    })
  )();
}

/** Files a waiting debit under «deposits»: it went into the property, not into spending. */
function fileAsDeposit(d: CapitalDebit): void {
  const deposits = getCcExpenseCategoryBySlug(DEPOSITS_CC_EXPENSE_SLUG);
  if (!deposits) throw new Error(`no «${DEPOSITS_CC_EXPENSE_SLUG}» expense category on file`);
  putFlowCategory(d.accountId, d.purchaseKey, deposits.id, "replace", "person");
}

/**
 * The person's answer to a suggestion, named by its id in the plan as it stands now. `confirm` links
 * its debits; a simulation paid to the letter becomes the ledger's prepayment, any other waits for
 * the lender's figures. `refuse` answers for the payment, not the one option: every debit any of its
 * options proposes, and no person linked, is marked as no payment of the loan.
 */
export function answerLoanCapitalSuggestion(loanAccountId: number, id: string, answer: LoanCapitalAnswer, lines: readonly CapitalBankLine[]): void {
  requireLoan(loanAccountId);
  const plan = planLoanCapitalPayments(lines);
  const fit = plan.suggested.find((f) => f.id === id && f.row.loanAccountId === loanAccountId);
  const simulated = plan.simulated.find((f) => f.id === id && f.loanAccountId === loanAccountId);
  if (!fit && !simulated) throw new InputError("that suggestion no longer stands: reload the page");
  withSync(() => {
    if (answer === "refuse") {
      const debits = simulated
        ? [simulated.debit]
        : plan.suggested.filter((f) => f.row === fit?.row).flatMap((f) => f.debits.filter((d) => !f.linkedFlowIds.includes(d.flowId)));
      for (const key of new Set(debits.map((d) => d.purchaseKey))) setLoanCuotaLink(loanAccountId, key, "refused");
    } else if (fit) {
      writeCapitalLinks(fit, "manual");
    } else if (simulated) {
      const { debit, simulation } = simulated;
      // While the lender's cuotas wait, the walk places it (`loanFillForward.ts`): the ledger's last balance may not be the one before it.
      if (simulated.exactFee != null && !loanWaitsForItsReadings(loanAccountId) && simulationSplitReady(loanAccountId, debit.occurredOn, simulation)) {
        settleFromSimulation(loanAccountId, debit, simulation);
        return;
      }
      db.prepare(`INSERT INTO loan_prepayment_ties (flow_id, loan_account_id, simulation_id) VALUES (?, ?, ?)`).run(debit.flowId, loanAccountId, simulation.id);
      fileAsDeposit(debit);
      waitInLedger(loanAccountId, debit);
    }
  });
}

/**
 * A confirmed debit of a day the ledger has passed: what was written after it did not know of it, so it
 * goes back to the lender's readings. When it cannot, the debit waits for the balance after it.
 */
function waitInLedger(loanAccountId: number, debit: CapitalDebit): void {
  if (deptoLedgerForLoan(loanAccountId).some((r) => r.credito_restante_uf != null && r.occurred_on > debit.occurredOn)) takeLedgerBackTo(loanAccountId, debit.occurredOn);
}

/** Keeps the figures given for a confirmed debit until the lender's cuotas before it are in the ledger. */
function keepFiguresOfDebit(loanAccountId: number, debit: CapitalDebit, balanceAfter: number, split: StatedSplit | null): void {
  const [opening] = deptoLedgerForLoan(loanAccountId);
  if (!opening) throw new Error(`loan ${loanAccountId} has no ledger`);
  requireLoanCoins({ balance_after_loan: balanceAfter }, opening.loan_currency);
  const fee = split ? feeOfSplit(debit, split) : knownFeeOf(debit);
  keepStatedPrepayment(loanAccountId, {
    flowId: debit.flowId, paidOn: debit.occurredOn, amount: debit.amount - fee, paymentCurrency: opening.payment_currency, split, loanCurrency: opening.loan_currency, balanceAfter, balanceBy: "person", capital: null,
  });
}

/**
 * The person's answer to the capital the app proposes for a prepayment, as the proposal stands now:
 * the same figure is a yes to it, and holds while the balances give it; another one is theirs.
 */
export function answerCapitalProposal(loanAccountId: number, body: LoanCapitalFigureBody): void {
  requireLoan(loanAccountId);
  const proposal = loanFillStop(loanAccountId)?.proposal;
  if (!proposal || proposal.id !== body.id || proposal.capital.value !== body.proposed_loan) throw new InputError("that figure is no longer the one proposed: reload the page", 409);
  const { amount, capital: proposed, paid_on: paidOn } = proposal;
  requireLoanCoins({ capital_loan: body.capital_loan }, proposed.currency);
  const rate = loanToPaymentRate(proposed.currency, amount.currency, paidOn);
  if (rate == null) throw new Error(`no ${proposed.currency} rate on file on or before ${paidOn}`);
  const share = (body.capital_loan * rate) / amount.value;
  const isProposed = body.capital_loan === proposed.value;
  if (!isProposed && (share > 1 + 1e-9 || share < LEAST_CAPITAL_SHARE)) {
    throw new InputError(`a payment of ${amount.value} ${amount.currency.toUpperCase()} does not take ${body.capital_loan} ${proposed.currency.toUpperCase()} off the debt`);
  }
  const capital: PersonsCapital = { loan: body.capital_loan, source: isProposed ? "confirmed" : "typed" };
  const [kind, ref] = proposal.id.split(":");
  const onFile = statedPrepayments(loanAccountId).find((s) => (kind === "stated" ? s.id === Number(ref) : kind === "flow" && s.flowId === Number(ref)));
  withSync(() => {
    if (onFile) stateCapitalOf(loanAccountId, onFile, capital);
    else {
      const row: Omit<StatedPrepayment, "id"> = {
        flowId: kind === "flow" ? Number(ref) : null, paidOn, amount: amount.value, paymentCurrency: amount.currency, split: null, loanCurrency: proposed.currency, balanceAfter: null, balanceBy: null, capital,
      };
      keepStatedPrepayment(loanAccountId, row);
    }
    applyWaitingLenderReadings();
  });
}

/** A typed prepayment as the ledger stores one, its figures checked. */
function typedPrepayment(loanAccountId: number, body: LoanPrepaymentBody): TypedPrepayment {
  const [opening] = deptoLedgerForLoan(loanAccountId);
  if (!opening) throw new InputError("the loan has no ledger to add a prepayment to");
  const { loan_currency: loanCurrency, payment_currency: paymentCurrency } = opening;
  if (body.paid_on <= opening.occurred_on) throw new InputError(`the ledger opens on ${opening.occurred_on}: what was paid by then is in its opening balance`);
  const split = body.split ? { capital: body.split.capital_pay, interest: body.split.interest_pay, charge: body.split.charge_pay } : null;
  const balanceAfter = body.balance_after_loan ?? null;
  requireLoanCoins({ balance_after_loan: balanceAfter }, loanCurrency);
  requireLoanCoins({ amount_pay: body.amount_pay, capital_pay: split?.capital ?? null, interest_pay: split?.interest ?? null, charge_pay: split?.charge ?? null }, paymentCurrency);
  if (split && Math.abs(split.capital + split.interest + split.charge - body.amount_pay) > currencySmallestCoin(paymentCurrency) / 2) {
    throw new InputError("the split does not add up to the prepayment's amount");
  }
  return { flowId: null, paidOn: body.paid_on, amount: body.amount_pay, paymentCurrency, split, loanCurrency, balanceAfter, balanceBy: balanceAfter == null ? null : "person", capital: null };
}

/**
 * Puts a typed prepayment in the ledger, in the place of `without` when it corrects that one: now, or
 * once the cuotas before it are there. One of a day the ledger has passed changes what follows it
 * (`loanLedgerRework.ts`).
 */
function placePrepayment(loanAccountId: number, p: TypedPrepayment, without: LedgerPayment | null = null): void {
  const others = ledgerPayments(loanAccountId).filter((x) => x.leg.movement_id !== without?.leg.movement_id);
  const twin = { day: p.paidOn, amount: p.amount };
  const onFile = others.some((x) => isDeptoPrepagoCuota(x.sheet.cuota) && samePayment(twin, { day: x.sheet.occurred_on, amount: x.sheet.pago_clp }));
  if (onFile || statedPrepayments(loanAccountId).some((s) => samePayment(twin, { day: s.paidOn, amount: s.amount }))) {
    throw new InputError(`a prepayment of that amount is on file for ${p.paidOn} already: correct that one`);
  }
  const newest = others.filter((x) => x.sheet.credito_restante_uf != null).at(-1)?.sheet.occurred_on ?? "";
  if (without || p.paidOn < newest || (p.paidOn === newest && !loanWaitsForItsReadings(loanAccountId))) {
    changeLedgerPrepayment(loanAccountId, without, p);
    return;
  }
  keepStatedPrepayment(loanAccountId, p);
  applyWaitingLenderReadings();
  if (!loanWaitsForItsReadings(loanAccountId) && statedPrepayments(loanAccountId).length > 0) {
    throw new InputError("the ledger cannot take that prepayment: it has to follow the last payment, within a cuota of it, and lower the balance by most of what was paid. Give the balance the lender states after it");
  }
}

/** A prepayment a person states with no bank debit confirmed. The sync then looks for the debits that paid it. */
export function addLoanPrepayment(loanAccountId: number, body: LoanPrepaymentBody): void {
  requireLoan(loanAccountId);
  const typed = typedPrepayment(loanAccountId, body);
  withSync(() => placePrepayment(loanAccountId, typed));
}

/** Takes back a typed prepayment the ledger has not reached, or puts `body` in its place. */
export function changeWaitingPrepayment(loanAccountId: number, id: number, body: LoanPrepaymentBody | null): void {
  requireLoan(loanAccountId);
  const waiting = statedPrepayments(loanAccountId).find((p) => p.id === id);
  if (!waiting) throw new InputError("that prepayment does not wait any more", 404);
  if (body && waiting.flowId != null) throw new InputError("its day and amount are its bank movement's: enter what the lender states of it beside the movement");
  const typed = body && typedPrepayment(loanAccountId, body);
  withSync(() => {
    dropStatedPrepayment(loanAccountId, id);
    if (typed) placePrepayment(loanAccountId, typed);
    else applyWaitingLenderReadings();
  });
}

/** The typed prepayments the ledger has, oldest first: the ones a person can correct. */
export function recordedPrepayments(loanAccountId: number): LedgerPayment[] {
  return ledgerPayments(loanAccountId).filter((p) => isDeptoPrepagoCuota(p.sheet.cuota) && p.leg.origin === "manual" && p.leg.tie_flow_id == null);
}

/** Takes a typed prepayment out of the ledger, or puts `body` in its place; what came after it follows (`loanLedgerRework.ts`). */
export function changeRecordedPrepayment(loanAccountId: number, movementId: number, body: LoanPrepaymentBody | null): void {
  requireLoan(loanAccountId);
  const recorded = recordedPrepayments(loanAccountId).find((p) => p.leg.movement_id === movementId);
  if (!recorded) throw new InputError("that is no prepayment you typed on this loan: reload the page", 404);
  if (isBankLinked(recorded)) throw new InputError(`a bank movement is linked to the prepayment of ${recorded.sheet.occurred_on}: remove that link first, in the bank payments of this loan`, 409);
  const typed = body && typedPrepayment(loanAccountId, body);
  withSync(() => (typed ? placePrepayment(loanAccountId, typed, recorded) : changeLedgerPrepayment(loanAccountId, recorded, null)));
}

/** A person's word on whether the lender's credit is this loan's: no, for the one it is known by; yes, for one refused before. */
export function answerLenderCredit(loanAccountId: number, { lender, credit_number, is_the_loans: yes }: LoanLenderCreditBody): void {
  requireLoan(loanAccountId);
  const credit = { lender, credit_number };
  const own = creditOfLoan(loanAccountId);
  withSync(() => {
    if (!yes) {
      if (own?.lender !== lender || own.credit_number !== credit_number) throw new InputError("the loan is not known by that credit any more: reload the page", 409);
      detachLenderCredit(loanAccountId, credit);
      return;
    }
    if (own || loanOfLenderCredit(lender, credit_number) != null) throw new InputError("the loan or that credit has been matched since: reload the page", 409);
    if (!dropLenderCreditRefusal(loanAccountId, credit)) throw new InputError("that credit was not refused for this loan", 404);
    recordLoanLenderCredit(loanAccountId, lender, credit_number);
    applyWaitingLenderReadings();
  });
}

/**
 * Settles a waiting prepayment: from what the lender states after it, or from its simulation when
 * nothing is given. One settled by its balance alone takes its split here later.
 */
export function settleLoanPrepayment(loanAccountId: number, purchaseKey: string, balanceAfter: number | null, split: StatedSplit | null = null): void {
  requireLoan(loanAccountId);
  const flowId = flowIdForKey(purchaseKey);
  const waiting = waitingPrepayments(loanAccountId).find((w) => w.debit.flowId === flowId);
  if (!waiting && flowId != null && split && balanceAfter == null) {
    withSync(() => stateSplit(loanAccountId, flowId, split));
    return;
  }
  if (!waiting) throw new InputError("that bank debit waits for no split");
  withSync(() => {
    if (balanceAfter != null) {
      if (loanWaitsForItsReadings(loanAccountId)) {
        keepFiguresOfDebit(loanAccountId, waiting.debit, balanceAfter, split);
        return;
      }
      settleFromBalance(loanAccountId, waiting.debit.flowId, balanceAfter, split);
      return;
    }
    if (split) throw new InputError("a split needs the balance the lender states after the prepayment");
    const simulation = waiting.simulationId == null ? null : prepaymentSimulation(waiting.simulationId);
    if (!simulation) throw new InputError("no simulation says how it splits: give the lender's balance after it");
    settleFromSimulation(loanAccountId, waiting.debit, simulation);
  });
}

/**
 * Takes back a debit's link to a down payment or a prepayment, whoever made it, and marks it as no
 * payment of the loan so the sync does not make it again. A ledger row a confirmation wrote goes with it.
 */
export function unlinkLoanCapitalDebit(loanAccountId: number, purchaseKey: string): void {
  requireLoan(loanAccountId);
  const flowId = flowIdForKey(purchaseKey);
  const debit = flowId == null ? null : capitalDebitOfFlow(flowId);
  const tie = db.prepare(`SELECT property_movement_id FROM loan_prepayment_ties WHERE flow_id = ? AND loan_account_id = ?`).get(flowId, loanAccountId) as
    | { property_movement_id: number | null }
    | undefined;
  const row = capitalRows().find((r) => r.loanAccountId === loanAccountId && capitalLinksOf(r.depositFlowId).some((l) => l.debit.flowId === flowId));
  if (!debit || (!tie && !row)) throw new InputError("that bank debit is linked to no down payment or prepayment of the loan");
  withSync(() => {
    if (row) {
      db.prepare(`DELETE FROM flow_links WHERE kind = 'funded_deposit' AND flow_id = ? AND counterpart_flow_id = ?`).run(debit.flowId, row.depositFlowId);
      db.prepare(`DELETE FROM flow_parts WHERE flow_id = ? AND kind = 'bank_fee'`).run(debit.flowId);
    }
    if (tie?.property_movement_id != null) {
      const written = ledgerPayments(loanAccountId).find((p) => p.leg.movement_id === tie.property_movement_id);
      if (!written) throw new Error(`loan ${loanAccountId}: flow ${debit.flowId} is tied to movement ${tie.property_movement_id}, which is no payment of it`);
      changeLedgerPrepayment(loanAccountId, written, null);
    }
    db.prepare(`DELETE FROM loan_prepayment_ties WHERE flow_id = ?`).run(debit.flowId);
    if (getFlowCategory(debit.accountId, debit.purchaseKey)?.category_id === getCcExpenseCategoryBySlug(DEPOSITS_CC_EXPENSE_SLUG)?.id) {
      deleteFlowCategory(debit.accountId, debit.purchaseKey);
    }
    setLoanCuotaLink(loanAccountId, debit.purchaseKey, "refused");
  });
}
