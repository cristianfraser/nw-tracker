/**
 * Which checking debit paid each deposit: the one answer the expense lines, their links, the deposits reconciliation and
 * (through the links) the mirrors panel read. It is judged over every debit and deposit on file at once, one to one,
 * so neither the order the documents arrived in nor the one the lines are read in changes it.
 *
 * A debit may have paid a deposit of its pesos when its text is a transfer's that names no one else and the days fit
 * (`debitMayFund`), or when the mirrors panel would offer the two (`pairingWindow`): the panel's reach only adds
 * competitors, the match itself is always within the first. No pair is one a person refused, nor one whose bank line or
 * mail names someone else. With one way to pair them they are paired (`matching/onlyWay.ts`), a debit that names the
 * deposit's account before those that say nothing; any other deposit is a person's to answer
 * ({@link depositsWaitingForDebit}).
 *
 * A deposit dated only by its month waits for the dated ones: a debit one of those could be is not offered to it.
 */
import { daysBetweenIso } from "nw-tracker-contracts";
import { isBankListedRow } from "./bankRowFacts.js";
import { monthKeyFromYmd } from "./calendarMonth.js";
import { isForeignCashKindSlug } from "./cashCurrency.js";
import { listCheckingMovements, loadDepositMatchCandidates, type DepositMatchCandidate } from "./checkingCartolaLoaders.js";
import {
  CHECKING_GASTOS_CASH_GROUP,
  checkingOutflowIsAtmWithdrawal,
  checkingWithdrawalMayAutoMatchDeposit,
  isCheckingOwnTraspasoOutflow,
  isInvestmentDepositTarget,
} from "./checkingDescriptionPredicates.js";
import { handLinksOfDebits } from "./flows/debitClaims.js";
import { dbStateMemo } from "./dbStateMemo.js";
import { isHomeCurrency } from "./displayUnits.js";
import { pairOnlyWay, type OnlyWayPairs } from "./matching/onlyWay.js";
import { MATCH_WINDOWS } from "./matching/windows.js";
import { bankPrintedText } from "./mirrorCounterparts.js";
import { MONTH_PRECISION_ACCOUNT_KIND_SLUGS } from "./monthPrecisionAccountKinds.js";
import { listMovementBalanceCashAccountIds } from "./movementBalanceCashAccounts.js";
import { counterpartLeg, loadPairingContext, pairingWindow } from "./movementMirrorPairs.js";

export type DebitToExplain = {
  id: number;
  account_id: number;
  occurred_on: string;
  amount_clp: number;
  /** The bank's text; null for an outflow no checking account lists, which only competes. */
  description: string | null;
  document_no?: string | null;
};

/** What the database says of a pair beside pesos and days. */
export type DebitDepositEvidence = {
  ruledOut: (debit: DebitToExplain, deposit: DepositMatchCandidate) => boolean;
  /** The debit or the deposit names the other's account. */
  names: (debit: DebitToExplain, deposit: DepositMatchCandidate) => boolean;
  /** The mirrors panel would offer the two as one transfer. */
  offered: (debit: DebitToExplain, deposit: DepositMatchCandidate) => boolean;
};

const NO_EVIDENCE: DebitDepositEvidence = { ruledOut: () => false, names: () => false, offered: () => false };

export type DebitDepositPlan = {
  byDebit: ReadonlyMap<number, DepositMatchCandidate>;
  /** The deposits several debits may have paid, or whose debit may have paid another, with the debits of each. */
  open: readonly { deposit: DepositMatchCandidate; debits: readonly DebitToExplain[] }[];
};

const isMonthPrecision = (d: Pick<DepositMatchCandidate, "category_slug">) => MONTH_PRECISION_ACCOUNT_KIND_SLUGS.has(d.category_slug);

/** Whether the days of a debit and a deposit fit: the month of one dated only by its month, else a few days either side. */
export function depositMatchesDebitTiming(debit: { occurred_on: string }, deposit: Pick<DepositMatchCandidate, "occurred_on" | "category_slug">): boolean {
  if (isMonthPrecision(deposit)) {
    const month = monthKeyFromYmd(debit.occurred_on);
    return month != null && month === monthKeyFromYmd(deposit.occurred_on);
  }
  return Math.abs(daysBetweenIso(deposit.occurred_on, debit.occurred_on)) <= MATCH_WINDOWS.deposit_outflow.daysAfter;
}

export const depositIsInvestmentTarget = (d: DepositMatchCandidate): boolean =>
  isInvestmentDepositTarget(d.group_slug) || isForeignCashKindSlug(d.category_slug);

/**
 * Whether the app may say by itself that `debit` paid `deposit`, by its text and day. A credit on a checking account
 * counts only when both sides are the bank's own traspaso between the two accounts: a third party's transfer into
 * checking was funded by nobody, and a «Transf. Internet a otro Bancos» left the bank.
 */
function debitMayFund(debit: DebitToExplain, deposit: DepositMatchCandidate): boolean {
  const text = debit.description;
  if (text == null || deposit.account_id === debit.account_id) return false;
  if (checkingOutflowIsAtmWithdrawal(text) || !checkingWithdrawalMayAutoMatchDeposit(text)) return false;
  if (deposit.group_slug !== CHECKING_GASTOS_CASH_GROUP && !depositIsInvestmentTarget(deposit)) return false;
  if (deposit.checking_own_traspaso !== undefined && !(deposit.checking_own_traspaso && isCheckingOwnTraspasoOutflow(text))) return false;
  return depositMatchesDebitTiming(debit, deposit);
}

const pesos = (r: { amount_clp: number }) => Math.round(Math.abs(r.amount_clp));

export function pairDebitsWithDeposits(
  debits: readonly DebitToExplain[],
  deposits: readonly DepositMatchCandidate[],
  evidence: DebitDepositEvidence = NO_EVIDENCE
): DebitDepositPlan {
  const byDebit = new Map<number, DepositMatchCandidate>();
  const open: DebitDepositPlan["open"][number][] = [];
  const stated = (d: DebitToExplain) => JSON.stringify([d.account_id, d.occurred_on, d.description, d.document_no ?? null]);
  const round = (left: readonly DebitToExplain[], right: readonly DepositMatchCandidate[]): OnlyWayPairs<DebitToExplain, DepositMatchCandidate> => {
    const byPesos = new Map<number, DepositMatchCandidate[]>();
    for (const d of right) byPesos.set(pesos(d), [...(byPesos.get(pesos(d)) ?? []), d]);
    const found = pairOnlyWay(left, {
      fits: (debit) =>
        (byPesos.get(pesos(debit)) ?? []).filter((d) => (debitMayFund(debit, d) || evidence.offered(debit, d)) && !evidence.ruledOut(debit, d)),
      names: evidence.names,
      compareLefts: (a, b) => a.occurred_on.localeCompare(b.occurred_on) || stated(a).localeCompare(stated(b)) || a.id - b.id,
      compareRights: (a, b) => a.occurred_on.localeCompare(b.occurred_on) || a.claim_key.localeCompare(b.claim_key),
      // Two deposits of one account take equal debits in the order of their days; of two debits the bank lists alike, either is right.
      decided: (a, b) => a.right.account_id === b.right.account_id || stated(a.left) === stated(b.left),
    });
    // What only the panel offers is its own to pair.
    for (const { left: debit, right: deposit } of found.pairs) if (debitMayFund(debit, deposit)) byDebit.set(debit.id, deposit);
    for (const group of found.open) {
      if (!group.edges.some((e) => debitMayFund(e.left, e.right))) continue;
      for (const deposit of group.rights) {
        if (deposit.checking_own_traspaso !== undefined) continue;
        open.push({ deposit, debits: group.edges.filter((e) => e.right === deposit && e.left.description != null).map((e) => e.left) });
      }
    }
    return found;
  };
  const dated = round(debits, deposits.filter((d) => !isMonthPrecision(d)));
  const taken = new Set([...dated.pairs.map((p) => p.left), ...dated.open.flatMap((g) => g.lefts)]);
  round(debits.filter((d) => !taken.has(d)), deposits.filter(isMonthPrecision));
  return { byDebit, open: open.filter((o) => o.debits.length > 0) };
}

/** {@link pairDebitsWithDeposits} for what is on file, with `deposits` as the deposits to explain. */
export function planDepositDebits(deposits: readonly DepositMatchCandidate[] = loadDepositMatchCandidates()): DebitDepositPlan {
  const ctx = loadPairingContext();
  const listed = new Map(listMovementBalanceCashAccountIds().flatMap((id) => listCheckingMovements(id, "out").map((r) => [r.id, r] as const)));
  const outs = new Map(ctx.outs.filter((o) => isHomeCurrency(o.currency)).map((o) => [o.id, o]));
  const debits = [...outs.values()]
    // A daily listing's row the cartola lists too is the same debit twice.
    .filter((o) => listed.has(o.id) || !ctx.checkingIds.has(o.account_id) || !isBankListedRow(o.id))
    .map((o): DebitToExplain => {
      const row = listed.get(o.id);
      return { id: o.id, account_id: o.account_id, occurred_on: o.occurred_on, amount_clp: o.amount, description: row?.description ?? null, document_no: row?.document_no ?? null };
    });
  const legOf = (debit: DebitToExplain) => {
    const out = outs.get(debit.id);
    if (out == null) throw new Error(`debit ${debit.id}: not among the outflows on file`);
    return out;
  };
  const verdict = (debit: DebitToExplain, deposit: DepositMatchCandidate) =>
    ctx.counterparts().verdict(counterpartLeg(legOf(debit), "out"), {
      movement_id: deposit.movement_id ?? -1,
      account_id: deposit.account_id,
      side: "in",
      printed: deposit.movement_id == null ? null : bankPrintedText(deposit.movement_id),
    });
  // What a person linked is answered on both sides (`ctx.outs` has no debit of theirs).
  const answered = new Set(handLinksOfDebits().map((l) => l.deposit_flow_id));
  const free = deposits.filter((d) => d.flow_id == null || !answered.has(d.flow_id));
  return pairDebitsWithDeposits(debits, free, {
    ruledOut: (debit, deposit) =>
      ctx.rejected.has(`${debit.id}|${deposit.movement_id}`) || ctx.termDeposits().isDepositLine(legOf(debit)) || verdict(debit, deposit) === "someone_else",
    names: (debit, deposit) => verdict(debit, deposit) === "names",
    offered: (debit, deposit) => {
      const inn = deposit.movement_id == null ? undefined : ctx.linkedOrFreeIns().get(deposit.movement_id);
      return inn != null && pairingWindow(ctx, legOf(debit), inn) != null;
    },
  });
}

/** The deposits a person has to say which debit paid, by movement. */
export function depositsWaitingForDebit(): ReadonlyMap<number, readonly DebitToExplain[]> {
  return dbStateMemo("depositDebitPairs:waiting", "", () =>
    new Map(planDepositDebits().open.flatMap(({ deposit, debits }) => (deposit.movement_id == null ? [] : [[deposit.movement_id, debits] as const])))
  );
}
