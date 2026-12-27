/**
 * Which checking debit paid each deposit: the one answer the expense lines, their links, the deposits reconciliation and
 * (through the links) the mirrors panel read. It is judged over every debit and deposit on file at once, one to one,
 * so neither the order the documents arrived in nor the one the lines are read in changes it.
 *
 * A debit may have paid a deposit of its pesos when its text is a transfer's that names no one else and the days fit
 * (`debitMayFund`), or when the mirrors panel would offer the two (`pairingWindow`): the panel's reach only adds
 * competitors, the match itself is always within the first. No pair is one a person refused, nor one whose bank line or
 * mail names someone else. With one way to pair them they are paired (`matching/onlyWay.ts`), a debit that names the
 * deposit's account before those that say nothing, and of several that nothing tells apart (`interchangeableRows.ts`) the
 * first its statement lists: whichever it is, the figures are the same. Any other deposit is a person's to answer
 * ({@link depositsWaitingForDebit}).
 *
 * A deposit no debit is left for may still have been paid by one whose line or mail names someone else, or a payee the
 * app cannot place: those are offered to the person too, and never paired by the app.
 *
 * A deposit dated only by its month waits for the dated ones: a debit one of those could be is not offered to it.
 */
import { daysBetweenIso } from "nw-tracker-contracts";
import { isBankListedRow } from "./bankRowFacts.js";
import { checkingDebitPrintsBuda, loadBudaBufferAccountId } from "./budaWallet.js";
import { monthKeyFromYmd } from "./calendarMonth.js";
import { isForeignCashKindSlug } from "./cashCurrency.js";
import { listCheckingMovements, loadDepositMatchCandidates, type DepositMatchCandidate } from "./checkingCartolaLoaders.js";
import {
  bankPrintsTransfer,
  CHECKING_GASTOS_CASH_GROUP,
  checkingOutflowIsAtmWithdrawal,
  checkingWithdrawalMayAutoMatchDeposit,
  isCheckingOwnTraspasoOutflow,
  isInvestmentDepositTarget,
  stripCheckingBranchPrefix,
} from "./checkingDescriptionPredicates.js";
import { handLinksOfDebits } from "./flows/debitClaims.js";
import { db } from "./db.js";
import { dbStateMemo } from "./dbStateMemo.js";
import { isHomeCurrency } from "./displayUnits.js";
import { interchangeableRows, statementPosition, type SameRow } from "./interchangeableRows.js";
import { pairOnlyWay, type OnlyWayPairs } from "./matching/onlyWay.js";
import { MATCH_WINDOWS } from "./matching/windows.js";
import { bankPrintedText } from "./mirrorCounterparts.js";
import { MONTH_PRECISION_ACCOUNT_KIND_SLUGS } from "./monthPrecisionAccountKinds.js";
import { bankPostedOn } from "./movementBankPostings.js";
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
  /** The bank prints the deposit's institution as whom the debit paid. */
  prints: (debit: DebitToExplain, deposit: DepositMatchCandidate) => boolean;
  /** The debit is not to be offered for the deposit: a person refused the pair, or it paid a term deposit or a bill. */
  refused: (debit: DebitToExplain, deposit: DepositMatchCandidate) => boolean;
  /** Nothing on file tells the rows apart. */
  alikeDebits: (debits: readonly DebitToExplain[]) => boolean;
  alikeDeposits: (deposits: readonly DepositMatchCandidate[]) => boolean;
  /** The row's place in its statement, of rows that state the same. */
  position: (movementId: number) => number;
};

const NO_EVIDENCE: DebitDepositEvidence = {
  ruledOut: () => false,
  names: () => false,
  offered: () => false,
  prints: () => false,
  refused: () => false,
  alikeDebits: () => false,
  alikeDeposits: () => false,
  position: () => 0,
};

export type DebitDepositPlan = {
  byDebit: ReadonlyMap<number, DepositMatchCandidate>;
  /** The deposits several debits may have paid, or whose debit may have paid another, with the debits of each. */
  open: readonly DepositQuestion[];
  /** The deposits no debit is left for, with the ones only a person can say paid them. */
  unproved: readonly DepositQuestion[];
};

type DepositQuestion = { deposit: DepositMatchCandidate; debits: readonly DebitToExplain[] };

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
function debitMayFund(debit: DebitToExplain, deposit: DepositMatchCandidate, evidence: DebitDepositEvidence): boolean {
  const text = debit.description;
  if (text == null || deposit.account_id === debit.account_id) return false;
  if (checkingOutflowIsAtmWithdrawal(text) || !(checkingWithdrawalMayAutoMatchDeposit(text) || evidence.prints(debit, deposit))) return false;
  if (deposit.group_slug !== CHECKING_GASTOS_CASH_GROUP && !depositIsInvestmentTarget(deposit)) return false;
  if (deposit.checking_own_traspaso !== undefined && !(deposit.checking_own_traspaso && isCheckingOwnTraspasoOutflow(text))) return false;
  return depositMatchesDebitTiming(debit, deposit);
}

/** Whether a person may be asked if `debit` paid `deposit`, though its text or its mail does not let the app say so. */
function debitMayBeOffered(debit: DebitToExplain, deposit: DepositMatchCandidate): boolean {
  const text = debit.description;
  if (text == null || deposit.account_id === debit.account_id || deposit.checking_own_traspaso !== undefined) return false;
  if (deposit.group_slug !== CHECKING_GASTOS_CASH_GROUP && !depositIsInvestmentTarget(deposit)) return false;
  return bankPrintsTransfer(stripCheckingBranchPrefix(text)) && !isCheckingOwnTraspasoOutflow(text) && depositMatchesDebitTiming(debit, deposit);
}

const pesos = (r: { amount_clp: number }) => Math.round(Math.abs(r.amount_clp));

export function pairDebitsWithDeposits(
  debits: readonly DebitToExplain[],
  deposits: readonly DepositMatchCandidate[],
  evidence: DebitDepositEvidence = NO_EVIDENCE
): DebitDepositPlan {
  const byDebit = new Map<number, DepositMatchCandidate>();
  const open: DepositQuestion[] = [];
  const stated = (d: DebitToExplain) => JSON.stringify([d.account_id, d.occurred_on, d.description, d.document_no ?? null]);
  const mayFund = (debit: DebitToExplain, deposit: DepositMatchCandidate) => debitMayFund(debit, deposit, evidence);
  const round = (left: readonly DebitToExplain[], right: readonly DepositMatchCandidate[]): OnlyWayPairs<DebitToExplain, DepositMatchCandidate> => {
    const byPesos = new Map<number, DepositMatchCandidate[]>();
    for (const d of right) byPesos.set(pesos(d), [...(byPesos.get(pesos(d)) ?? []), d]);
    const found = pairOnlyWay(left, {
      fits: (debit) =>
        (byPesos.get(pesos(debit)) ?? []).filter((d) => (mayFund(debit, d) || evidence.offered(debit, d)) && !evidence.ruledOut(debit, d)),
      names: evidence.names,
      compareLefts: (a, b) => a.occurred_on.localeCompare(b.occurred_on) || stated(a).localeCompare(stated(b)) || evidence.position(a.id) - evidence.position(b.id) || a.id - b.id,
      compareRights: (a, b) => a.occurred_on.localeCompare(b.occurred_on) || a.claim_key.localeCompare(b.claim_key),
      alikeLefts: evidence.alikeDebits,
      alikeRights: evidence.alikeDeposits,
      // Two deposits of one account take equal debits in the order of their days; of two debits the bank lists alike, either is right.
      decided: (a, b) => a.right.account_id === b.right.account_id || stated(a.left) === stated(b.left),
    });
    // What only the panel offers is its own to pair.
    for (const { left: debit, right: deposit } of found.pairs) if (mayFund(debit, deposit)) byDebit.set(debit.id, deposit);
    for (const group of found.open) {
      if (!group.edges.some((e) => mayFund(e.left, e.right))) continue;
      for (const deposit of group.rights) {
        if (deposit.checking_own_traspaso !== undefined) continue;
        open.push({ deposit, debits: group.edges.filter((e) => e.right === deposit && e.left.description != null).map((e) => e.left) });
      }
    }
    return found;
  };
  const dated = round(debits, deposits.filter((d) => !isMonthPrecision(d)));
  const taken = new Set([...dated.pairs.map((p) => p.left), ...dated.open.flatMap((g) => g.lefts)]);
  const byMonth = round(debits.filter((d) => !taken.has(d)), deposits.filter(isMonthPrecision));
  const settled = new Set<DebitToExplain | DepositMatchCandidate>([dated, byMonth].flatMap((f) => [...f.pairs.flatMap((p) => [p.left, p.right]), ...f.open.flatMap((g) => [...g.lefts, ...g.rights])]));
  const free = debits.filter((d) => !settled.has(d));
  const unproved = deposits
    .filter((d) => !settled.has(d))
    .map((deposit) => ({ deposit, debits: free.filter((d) => pesos(d) === pesos(deposit) && debitMayBeOffered(d, deposit) && !evidence.refused(d, deposit)) }));
  const asked = (questions: readonly DepositQuestion[]) => questions.filter((q) => q.debits.length > 0);
  return { byDebit, open: asked(open), unproved: asked(unproved) };
}

/** The debits a bill is linked to: a person's link explains the debit; the app's own only keeps it from being offered. */
function debitsOfBills(source: "auto" | "manual"): ReadonlySet<number> {
  return new Set(
    db.prepare(`SELECT m.id FROM flow_links l JOIN movements m ON m.flow_id = l.flow_id WHERE l.kind = 'bill' AND l.link_source = ? AND m.account_id IS NOT NULL`).pluck().all(source) as number[]
  );
}

/** {@link pairDebitsWithDeposits} for what is on file, with `deposits` as the deposits to explain. The lines, the page and the conditions of one state read one plan. */
export function planDepositDebits(deposits = loadDepositMatchCandidates()): DebitDepositPlan {
  return deposits === loadDepositMatchCandidates() ? dbStateMemo("depositDebitPairs:plan", "", () => planOnFile(deposits)) : planOnFile(deposits);
}

function planOnFile(deposits: readonly DepositMatchCandidate[]): DebitDepositPlan {
  const ctx = loadPairingContext();
  const listed = new Map(listMovementBalanceCashAccountIds().flatMap((id) => listCheckingMovements(id, "out").map((r) => [r.id, r] as const)));
  const outs = new Map(ctx.outs.filter((o) => isHomeCurrency(o.currency)).map((o) => [o.id, o]));
  const billsOfPerson = debitsOfBills("manual");
  const billsOfApp = debitsOfBills("auto");
  const debits = [...outs.values()]
    .filter((o) => !billsOfPerson.has(o.id))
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
  const refused = (debit: DebitToExplain, deposit: DepositMatchCandidate) =>
    ctx.rejected.has(`${debit.id}|${deposit.movement_id}`) || ctx.termDeposits().isDepositLine(legOf(debit));
  const buda = loadBudaBufferAccountId();
  const prints = (debit: DebitToExplain, deposit: DepositMatchCandidate) => deposit.account_id === buda && checkingDebitPrintsBuda(debit.description ?? "");
  const rowOf = db.prepare(`SELECT id, account_id, occurred_on, units_delta, note FROM movements WHERE id = ?`);
  const sameRows = (ids: readonly number[], statedOf: (row: SameRow) => string | null) => interchangeableRows(ids.map((id) => rowOf.get(id) as SameRow), statedOf);
  // What a person linked is answered on both sides (`ctx.outs` has no debit of theirs).
  const answered = new Set(handLinksOfDebits().map((l) => l.deposit_flow_id));
  const free = deposits.filter((d) => d.flow_id == null || !answered.has(d.flow_id));
  return pairDebitsWithDeposits(debits, free, {
    ruledOut: (debit, deposit) => refused(debit, deposit) || verdict(debit, deposit) === "someone_else",
    names: (debit, deposit) => verdict(debit, deposit) === "names" || prints(debit, deposit),
    prints,
    refused: (debit, deposit) => billsOfApp.has(debit.id) || refused(debit, deposit),
    alikeDebits: (rows) => {
      const lines = new Map(rows.map((d) => [d.id, d]));
      return rows.every((d) => d.description != null) && sameRows([...lines.keys()], ({ id }) => {
        const d = lines.get(id);
        if (d == null) throw new Error(`debit ${id}: not among the rows compared`);
        return JSON.stringify([d.description, d.document_no ?? null, bankPostedOn(id, d.account_id), ctx.counterparts().statedBy(counterpartLeg(legOf(d), "out"))]);
      });
    },
    alikeDeposits: (rows) => rows.every((d) => d.movement_id != null) && sameRows(rows.flatMap((d) => (d.movement_id == null ? [] : [d.movement_id])), () => null),
    position: statementPosition,
    offered: (debit, deposit) => {
      const inn = deposit.movement_id == null ? undefined : ctx.linkedOrFreeIns().get(deposit.movement_id);
      return inn != null && pairingWindow(ctx, legOf(debit), inn) != null;
    },
  });
}

/** The deposits a person has to say which debit paid, by movement. */
export function depositsWaitingForDebit(): ReadonlyMap<number, readonly DebitToExplain[]> {
  return dbStateMemo("depositDebitPairs:waiting", "", () => {
    const { open, unproved } = planDepositDebits();
    return new Map([...open, ...unproved].flatMap(({ deposit, debits }) => (deposit.movement_id == null ? [] : [[deposit.movement_id, debits] as const])));
  });
}
