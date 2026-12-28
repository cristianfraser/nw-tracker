import { minorAmountSql } from "./moneySql.js";
import type { BankRowText } from "./bankRowFacts.js";
import { loadCheckingExpenseRefunds } from "./checkingExpenseRefunds.js";
import { db } from "./db.js";
import { listMovementBalanceCashAccountIds } from "./movementBalanceCashAccounts.js";
import {
  buildFintualIncomingWireBatches,
  creditIsReversingMercadoCapitalesCargo,
  netWorthCapitalLedgerOutflowPairKey,
  outflowFlowClaimKey,
} from "./flowsCheckingGastos.js";
import {
  checkingGastosAccountCategorySlug,
  listCheckingMovements,
  loadCheckingWithdrawals,
  listCheckingRoleAccountIds,
  listForeignCheckingAccountIds,
  listForeignCheckingMovements,
  loadNetWorthCapitalOutflowCandidates,
  depositEventMovementId,
} from "./checkingCartolaLoaders.js";
import {
  checkingCreditLooksLikeFintualIncomingWire,
  checkingCreditLooksLikeMonthBucketCashReturn,
  checkingCreditMayAutoMatchNetWorthCapitalReturn,
  checkingWithdrawalFundsInvestmentCapital,
  isCheckingOwnTraspasoInflow,
  isExcludedCheckingInflow,
} from "./checkingDescriptionPredicates.js";
import { brokerByAccount, brokersPrintedOnFile } from "./brokerBankLines.js";
import { checkingCreditLooksLikeBudaRetiro, loadBudaBufferAccountId } from "./budaWallet.js";
import { assignCapitalReturns, type CapitalCredit, type CapitalOutflow, type CapitalOutflowDating } from "./matching/capitalReturns.js";
import { capitalReturnOffers, type OfferedWithdrawal } from "./matching/capitalReturnOffers.js";
import { MATCH_WINDOWS } from "./matching/windows.js";
import { creditsOfOtherPeople } from "./mirrorCounterparts.js";
import { MONTH_PRECISION_ACCOUNT_KIND_SLUGS } from "./monthPrecisionAccountKinds.js";
import { clpToUsdAtDate } from "./flowMoneyAtDate.js";
import { convertFlow } from "./rates.js";
import { flowLegsInUnit, type FlowLegs } from "./flowLegs.js";
import { listCashWithdrawals } from "./cashWithdrawals.js";
import { restOfLinkedCredits } from "./handReturnLinks.js";
import { addCalendarMonths, addDaysIso } from "nw-tracker-contracts";
import { monthEndUtcYmd } from "./calendarMonth.js";
import {
  mergedIncomeKindByMovementIdRecord,
  loadExcludedCheckingIncomeMovementIds,
  loadExcludedCheckingIncomeLines,
  loadForceIncludedCheckingIncomeMovementIds,
  type CheckingIncomeKind,
  type FlowExcludedCheckingIncomeLine,
} from "./flowsCheckingIncomeOverrides.js";
import { loadF22RefundMovements } from "./f22Settlements.js";
import { creditDescription, listOutsideDeposits } from "./outsideDeposits.js";
import {
  loadPayrollWorkEarnings,
  payrollPeriodByMovementIdRecord,
  type FlowWorkEarningRow,
} from "./flowsPayrollWorkEarnings.js";
import { compareSameDay } from "./sameDayOrder.js";

export type FlowCheckingIncomeLine = {
  movement_id: number;
  account_id: number;
  account_label: string;
  received_on: string;
  /** A dollar account's credit: its dollars at the day's `fx_daily` rate. */
  amount_clp: number;
  /**
   * The credit's own dollars (a dollar account's credit); null for a peso credit, whose dollars are
   * its pesos at the day's buy rate, read only when a unit asks ({@link incomeLineUsdLeg}).
   */
  amount_usd: number | null;
  /** A credit on a checking account in a currency other than pesos and dollars: its own amount (internal; the wire carries `amount`). */
  native?: { currency: string; amount: number };
  description: string;
  source: "checking";
};

export type FlowManualIncomeLine = {
  id: number;
  /** The entry's amount (`income_entries.amount` in its `currency`, migration 316) in pesos, as a flow of its day. */
  amount_clp: number;
  received_on: string;
  /** The entry's amount in dollars, as a flow of its day (its own dollars for a dollar entry). */
  amount_usd: number | null;
  source: string | null;
  note: string | null;
  origin: "manual";
};

export type IncomeAutoFilterReason =
  | "excluded_description"
  | "mercado_capitales_reversal"
  | "internal_withdrawal"
  | "afp_retiro_return"
  | "net_worth_capital_return";

export type FlowFilteredCheckingIncomeLine = {
  movement_id: number;
  account_id: number;
  account_label: string;
  received_on: string;
  amount_clp: number;
  /**
   * The credit's own dollars (a dollar account's credit); null for a peso credit, whose dollars are
   * its pesos at the day's buy rate, read only when a unit asks ({@link incomeLineUsdLeg}).
   */
  amount_usd: number | null;
  description: string;
  filter_reason: IncomeAutoFilterReason;
};

export type FlowsCheckingIncomePayload = {
  lines: FlowCheckingIncomeLine[];
  manual: FlowManualIncomeLine[];
  work_earnings: FlowWorkEarningRow[];
  income_kind_by_movement_id: Record<number, CheckingIncomeKind>;
  payroll_period_by_movement_id: Record<number, string>;
  excluded_lines: FlowExcludedCheckingIncomeLine[];
  filtered_lines: FlowFilteredCheckingIncomeLine[];
  /**
   * Credits marked as refunds of spending (`checkingExpenseRefunds.ts`): never income, so they are
   * never in `lines`; each is a negative gastos line in its category. Newest first.
   */
  refund_lines: (FlowCheckingIncomeLine & { category_slug: string })[];
};

type CheckingCreditWithId = BankRowText & {
  movement_id: number;
  account_id: number;
  occurred_on: string;
  amount_clp: number;
};

/** The account's bank-listed credits (never a ledger anchor: `listCheckingMovements` lists bank rows only). */
function loadCheckingCreditsWithId(accountId: number): CheckingCreditWithId[] {
  return listCheckingMovements(accountId, "in").map(({ id, occurred_on, amount_clp, ...text }) => ({
    movement_id: id,
    account_id: accountId,
    occurred_on,
    amount_clp,
    ...text,
  }));
}

function loadAccountLabels(accountIds: readonly number[]): Map<number, string> {
  if (accountIds.length === 0) return new Map();
  const placeholders = accountIds.map(() => "?").join(", ");
  const rows = db
    .prepare(`SELECT id, name FROM accounts WHERE id IN (${placeholders})`)
    .all(...accountIds) as { id: number; name: string }[];
  return new Map(rows.map((r) => [r.id, r.name]));
}

function loadManualIncomeEntries(): FlowManualIncomeLine[] {
  const rows = db
    .prepare(
      `SELECT id, ${minorAmountSql("amount_minor", "currency")} AS amount, currency, received_on, source, note
       FROM income_entries
       ORDER BY
 received_on DESC, id DESC`
    )
    .all() as { id: number; amount: number; currency: string; received_on: string; source: string | null; note: string | null }[];
  // An entry is income in its own currency; its pesos and dollars are flows of its day (convertFlow).
  return rows.map(({ amount, currency, ...row }) => ({
    ...row,
    amount_clp: Math.round(convertFlow(amount, currency, "clp", row.received_on)),
    amount_usd: convertFlow(amount, currency, "usd", row.received_on),
    origin: "manual" as const,
  }));
}

/** An income line's legs for {@link flowLegsInUnit}: its pesos, its dollars and, in a third currency, its own amount. */
export function incomeLineLegs(line: {
  amount_clp: number;
  amount_usd: number | null;
  received_on: string;
  native?: { currency: string; amount: number };
}): FlowLegs {
  const legs: FlowLegs = { clp: Math.round(line.amount_clp), usd: incomeLineUsdLeg(line) };
  if (line.native != null) {
    legs.native = line.native.currency;
    legs.native_amount = line.native.amount;
  }
  return legs;
}

/**
 * An income line's dollar leg for {@link flowLegsInUnit}: its own dollars, else its pesos at the
 * day's buy rate (read only when the unit is dollars).
 */
export function incomeLineUsdLeg(line: { amount_clp: number; amount_usd: number | null; received_on: string }) {
  return line.amount_usd ?? (() => clpToUsdAtDate(Math.round(line.amount_clp), line.received_on));
}

type UnexplainedOutflow = CapitalOutflow & { movement_id: number };

/** Peso withdrawals from an investment account whose other side nothing on file gives, as the search takes them. */
function unexplainedOutflows(): UnexplainedOutflow[] {
  const brokers = brokerByAccount();
  const budaWallet = loadBudaBufferAccountId();
  return loadNetWorthCapitalOutflowCandidates()
    .filter((o) => o.explained == null)
    .map((o) => {
      const movement_id = depositEventMovementId(o.claim_key);
      const known = o.account_id === budaWallet ? BUDA : brokers.get(o.account_id);
      const dating = o.category_slug === "afp" ? "afp" : MONTH_PRECISION_ACCOUNT_KIND_SLUGS.has(o.category_slug) ? "month" : "dated";
      return {
        key: netWorthCapitalLedgerOutflowPairKey(o),
        movement_id,
        institution: known ?? `account:${o.account_id}`,
        // A pension fund and a bank's savings account are at no broker.
        unplaced: known == null && dating === "dated",
        occurred_on: o.occurred_on,
        amount_clp: o.amount_clp,
        dating,
      };
    });
}

/** {@link CapitalOutflow.institution} of the Buda wallet. */
const BUDA = "buda";

/** The withdrawals a credit's text may be the arrival of. An AFP pays under any text the filter does not leave out by itself. */
function acceptedOutflows(description: string, named: string | null): Set<CapitalOutflowDating> {
  const accepts = new Set<CapitalOutflowDating>();
  if (named != null || checkingCreditLooksLikeFintualIncomingWire(description)) accepts.add("dated");
  if (checkingCreditLooksLikeMonthBucketCashReturn(description)) accepts.add("month");
  if (!isExcludedCheckingInflow(description)) accepts.add("afp");
  return accepts;
}

type RecordedReturn = { credit_id: number; account_id: number; key: string };

/** The money a deposit link says left one account (`account_id`, `key`: its claim) and is the credit `credit_id` of a checking one. */
function recordedReturns(checkingIds: readonly number[]): RecordedReturn[] {
  const rows = db
    .prepare(
      `SELECT c.id AS credit_id, c.account_id AS credit_account_id, o.account_id, o.flow_id FROM flow_links l
       JOIN movements o ON o.flow_id = l.flow_id AND o.account_id IS NOT NULL
       JOIN movements c ON c.flow_id = l.counterpart_flow_id
       WHERE l.kind = 'funded_deposit'`
    )
    .all() as { credit_id: number; credit_account_id: number | null; account_id: number; flow_id: number }[];
  return rows
    .filter((r) => r.credit_account_id != null && checkingIds.includes(r.credit_account_id))
    .map((r) => ({ credit_id: r.credit_id, account_id: r.account_id, key: outflowFlowClaimKey(r.account_id, r.flow_id) }));
}

type CapitalReturns = {
  /** Why each credit that came back from an own account is no income. */
  reasonByCredit: Map<number, IncomeAutoFilterReason>;
  offers: () => CapitalReturnOffers;
  claims: CapitalReturnClaims;
};

/**
 * The credits that are money of the client's own coming back, and the withdrawal each one is. What is on file goes
 * first: a withdrawal whose other side is recorded is that credit's or nobody's, and only the rest is searched by
 * amount and day (`matching/capitalReturns.ts`). `setAside` are the credits the user keeps out of income: they take
 * their withdrawal too, so that it is linked, after every credit that would be income without one.
 *
 * A credit of the pesos of a wire to a fund that funded no deposit may be that wire, sent back. Nothing recorded proves
 * it, so the credit stays income and the two are offered to a person ({@link CapitalReturnOffers}), as is every other
 * credit a withdrawal still without one could be.
 */
function matchCapitalReturns(credits: readonly CheckingCreditWithId[], setAside: readonly CheckingCreditWithId[], accountIds: readonly number[]): CapitalReturns {
  const recordedRows = recordedReturns(accountIds);
  const recorded = new Map(recordedRows.map((r) => [r.credit_id, r]));
  const reasonByCredit = new Map<number, IncomeAutoFilterReason>();
  const byCredit = new Map<number, string>();
  const checking = listCheckingRoleAccountIds();
  const accountOf = new Map([...credits, ...setAside].map((c) => [c.movement_id, c.account_id]));
  for (const { movement_id } of [...credits, ...setAside]) {
    const from = recorded.get(movement_id);
    if (from == null) continue;
    byCredit.set(movement_id, from.key);
    reasonByCredit.set(
      movement_id,
      checking.has(from.account_id) && from.account_id !== accountOf.get(movement_id)
        ? "internal_withdrawal"
        : checkingGastosAccountCategorySlug(from.account_id) === "afp"
          ? "afp_retiro_return"
          : "net_worth_capital_return"
    );
  }

  const printed = brokersPrintedOnFile();
  const asCredit = (c: CheckingCreditWithId, rank: number): CapitalCredit => {
    const named = checkingCreditLooksLikeBudaRetiro(c.description) ? BUDA : (printed.get(c.movement_id) ?? null);
    return {
      movement_ids: [c.movement_id],
      occurred_on: c.occurred_on,
      amount_clp: Math.round(c.amount_clp),
      named,
      accepts: acceptedOutflows(c.description, named),
      rank,
    };
  };
  // The bank says who sent the money: a person who is not the owner returns no investment, whatever the pesos.
  const thirdParties = creditsOfOtherPeople();
  const mayBeSearched = (c: CheckingCreditWithId) => !recorded.has(c.movement_id) && !thirdParties.has(c.movement_id);
  const searched = credits.filter(mayBeSearched);
  const outflows = unexplainedOutflows();
  const alone = new Map(searched.map((c) => [c.movement_id, asCredit(c, 1)]));
  /** Wires a person has to read: one withdrawal in parts, or some of them withdrawals by themselves. */
  const undecided = new Map<number, CapitalOutflow[]>();
  // Wires of one account, day, text and document may be one withdrawal the bank printed in parts, unless each is a
  // withdrawal by itself.
  const wiresInParts = buildFintualIncomingWireBatches(searched).flatMap((b): CapitalCredit[] => {
    const parts = b.movement_ids.flatMap((id) => alone.get(id) ?? []);
    const byParts = assignCapitalReturns(parts, outflows).byCredit;
    if (byParts.size === parts.length) return [];
    const whole: CapitalCredit = {
      movement_ids: b.movement_ids,
      occurred_on: b.occurred_on,
      amount_clp: b.total_clp,
      // They print one text, so they name one institution.
      named: parts.find((p) => p.named != null)?.named ?? null,
      accepts: new Set<CapitalOutflowDating>(["dated"]),
      rank: 0,
    };
    if (byParts.size === 0) return [whole];
    const asWhole = assignCapitalReturns([whole], outflows);
    const wholeFits = [...asWhole.byCredit.values(), ...[...asWhole.waiting.values()].flat()];
    if (wholeFits.length > 0) for (const id of b.movement_ids) undecided.set(id, [...wholeFits, ...byParts.values()]);
    return [];
  });
  const byThemselves = [...alone].flatMap(([id, c]) => (undecided.has(id) ? [] : [c]));
  const found = assignCapitalReturns(
    [...wiresInParts, ...byThemselves, ...setAside.filter(mayBeSearched).map((c) => asCredit(c, 2))],
    outflows
  );
  for (const [id, o] of found.byCredit) {
    byCredit.set(id, o.key);
    reasonByCredit.set(id, o.dating === "afp" ? "afp_retiro_return" : "net_worth_capital_return");
  }

  const taken = new Set([...found.byCredit.values()].map((o) => o.key));
  const waiting = new Map([...found.waiting, ...[...undecided].map(([id, os]) => [id, os.filter((o) => !taken.has(o.key))] as const)]);

  const offers = (): CapitalReturnOffers => {
    // One the user keeps out of income is answered for a wire; for a withdrawal it still says which credit it was.
    const kept = new Set(setAside.map((c) => c.movement_id));
    const free = [...credits, ...setAside]
      .filter((c) => mayBeSearched(c) && !byCredit.has(c.movement_id) && !isCheckingOwnTraspasoInflow(c.description))
      .map((c) => ({ ...asCredit(c, 1), movement_id: c.movement_id, account_id: c.account_id, wireBack: !kept.has(c.movement_id) && !isExcludedCheckingInflow(c.description) && checkingCreditMayAutoMatchNetWorthCapitalReturn(c.description) }));
    const refusals = new Set(
      (db.prepare(`SELECT out_movement_id, in_movement_id FROM movement_mirror_pair_rejections`).all() as { out_movement_id: number; in_movement_id: number }[]).map((r) => `${r.out_movement_id}|${r.in_movement_id}`)
    );
    const refused = (out: number, inn: number) => refusals.has(`${out}|${inn}`);
    const withdrawals = outflows
      .filter((o) => o.dating !== "afp" && !taken.has(o.key))
      .map((o) => {
        const month = o.occurred_on.slice(0, 7);
        const [from, to] = o.dating === "month" ? [`${month}-01`, monthEndUtcYmd(month)] : [o.occurred_on, o.occurred_on];
        return { ...o, from, to: addDaysIso(to, MATCH_WINDOWS.person_capital_return.daysAfter), account_id: null };
      });
    const linkedWires = new Set(db.prepare(`SELECT m.id FROM movements m JOIN flow_links l ON l.flow_id = m.flow_id AND l.kind = 'funded_deposit'`).pluck().all() as number[]);
    // The bank gives a wire back to the account it left.
    const wires = accountIds.flatMap((accountId) =>
      listCheckingMovements(accountId, "out")
        .filter((w) => checkingWithdrawalFundsInvestmentCapital(w.description) && !linkedWires.has(w.id))
        .map((w): OfferedWithdrawal => ({
          movement_id: w.id,
          amount_clp: Math.round(Math.abs(w.amount_clp)),
          from: w.occurred_on,
          to: addDaysIso(w.occurred_on, MATCH_WINDOWS.net_worth_capital_return.daysAfter),
          institution: printed.get(w.id) ?? "checking",
          unplaced: false,
          account_id: accountId,
        }))
    );
    const deposits = free.filter((c) => c.accepts.has("month")).sort((a, b) => a.occurred_on.localeCompare(b.occurred_on) || a.movement_id - b.movement_id);
    const choices = (movementId: number, month: string, notOf: number | null): CashDepositChoices => {
      const search = MATCH_WINDOWS.person_cash_deposit_search;
      const [from, to] = [`${addCalendarMonths(month, -search.daysBefore)}-01`, monthEndUtcYmd(addCalendarMonths(month, search.daysAfter))];
      const nearTo = addDaysIso(monthEndUtcYmd(month), MATCH_WINDOWS.person_capital_return.daysAfter);
      const isNear = (c: (typeof deposits)[number]) => c.occurred_on >= `${month}-01` && c.occurred_on <= nearTo;
      const found = deposits.filter((c) => c.occurred_on >= from && c.occurred_on <= to && !(isNear(c) && c.amount_clp === notOf) && !refused(movementId, c.movement_id));
      return {
        near: found.filter(isNear).map((c) => c.movement_id),
        search: { from, to, credits: found.map((c) => c.movement_id) },
      };
    };
    const cash = new Map([
      // Of its very pesos is an offer already.
      ...withdrawals.filter((w) => w.dating === "month").map((w) => [w.movement_id, choices(w.movement_id, w.occurred_on.slice(0, 7), w.amount_clp)] as const),
      // One answered takes another deposit while part of it is not deposited.
      ...listCashWithdrawals().filter((w) => w.spent_clp > 0).map((w) => [w.movement_id, choices(w.movement_id, w.occurred_on.slice(0, 7), null)] as const),
    ]);
    return { cash, withdrawals: capitalReturnOffers(withdrawals, free, refused), wires: capitalReturnOffers(wires, free.filter((c) => c.wireBack), refused) };
  };

  return {
    reasonByCredit,
    offers,
    claims: {
      outflowKeys: new Set([...recordedRows.map((r) => r.key), ...byCredit.values()]),
      byCredit,
      waitingOutflowKeys: new Set([...waiting.values()].flat().map((o) => o.key)),
    },
  };
}

function toFilteredIncomeLine(credit: CheckingCreditWithId, accountLabels: Map<number, string>): Omit<FlowFilteredCheckingIncomeLine, "filter_reason"> {
  const { source: _source, ...line } = toCheckingIncomeLine(credit, accountLabels);
  return line;
}

function toCheckingIncomeLine(
  credit: Pick<CheckingCreditWithId, "movement_id" | "account_id" | "occurred_on" | "amount_clp" | "description">,
  accountLabels: Map<number, string>
): FlowCheckingIncomeLine {
  const amount_clp = Math.round(credit.amount_clp);
  return {
    movement_id: credit.movement_id,
    account_id: credit.account_id,
    account_label: accountLabels.get(credit.account_id) ?? String(credit.account_id),
    received_on: credit.occurred_on,
    amount_clp,
    amount_usd: null,
    description: credit.description,
    source: "checking",
  };
}

/**
 * What this income build matched as capital returns, for the deposits reconciliation: the net-worth ledger outflows
 * it took (netWorthCapitalLedgerOutflowPairKey), for each checking credit the outflow it took (several credits of one
 * wire take one), and the outflows that wait for a person because a credit fits withdrawals of several institutions.
 */
type CapitalReturnClaims = { outflowKeys: ReadonlySet<string>; byCredit: ReadonlyMap<number, string>; waitingOutflowKeys: ReadonlySet<string> };

/** What a person may answer: by outgoing movement, each set of credits that may be its money. */
export type CapitalReturnOffers = {
  /** The withdrawals from an investment with no credit yet. A pension fund's are not here: the page does not list them. */
  withdrawals: ReadonlyMap<number, number[][]>;
  /** The wires to a fund that funded no deposit on file, which the bank may have sent back. */
  wires: ReadonlyMap<number, number[][]>;
  /** The withdrawals a person may say were taken in cash (a savings account's), or said so and part of it is not deposited. */
  cash: ReadonlyMap<number, CashDepositChoices>;
};

/** The cash deposits a person may say are part of a withdrawal taken in cash. Never an offer: no figure ties the two. */
export type CashDepositChoices = {
  /** Those inside the withdrawal's days, of other amounts than an offer's: what the page lists. */
  near: number[];
  /** What the person may search further (`person_cash_deposit_search`): every one from `from` to `to`, the near ones too. */
  search: { from: string; to: string; credits: number[] };
};

type CheckingIncomeComputation = {
  payload: FlowsCheckingIncomePayload;
  offers: () => CapitalReturnOffers;
  capitalReturnClaims: CapitalReturnClaims;
};

export function buildFlowsCheckingIncomePayload(): FlowsCheckingIncomePayload {
  return computeCheckingIncome().payload;
}

export function loadCapitalReturnClaims(): CapitalReturnClaims {
  return computeCheckingIncome().capitalReturnClaims;
}

export function loadCapitalReturnClaimsAndOffers(): { claims: CapitalReturnClaims; offers: CapitalReturnOffers } {
  const { capitalReturnClaims, offers } = computeCheckingIncome();
  return { claims: capitalReturnClaims, offers: offers() };
}

function computeCheckingIncome(): CheckingIncomeComputation {
  const accountIds = listMovementBalanceCashAccountIds();
  const accountLabels = loadAccountLabels(accountIds);
  const excludedMovementIds = loadExcludedCheckingIncomeMovementIds();
  const refundCategoryByMovementId = new Map(loadCheckingExpenseRefunds().map((r) => [r.movement_id, r.category_slug]));
  const forceIncludedMovementIds = loadForceIncludedCheckingIncomeMovementIds();
  const incomeKinds = mergedIncomeKindByMovementIdRecord();

  const credits = accountIds.flatMap(loadCheckingCreditsWithId);
  /** What the bank's own text says of a credit, whatever else fits it. */
  const textReasons = new Map<number, IncomeAutoFilterReason>();
  const withdrawals = new Map(accountIds.map((accountId) => [accountId, loadCheckingWithdrawals(accountId)]));
  for (const c of credits) {
    if (isExcludedCheckingInflow(c.description)) textReasons.set(c.movement_id, "excluded_description");
    else if (creditIsReversingMercadoCapitalesCargo(c, withdrawals.get(c.account_id) ?? [])) textReasons.set(c.movement_id, "mercado_capitales_reversal");
  }
  // A credit that is already explained is never searched for: the user's classification (a refund, an income kind, a
  // forced line), a payslip's pay, or the term deposit it returns.
  const rests = restOfLinkedCredits();
  const mayBeReturn = credits.filter(
    (c) =>
      !refundCategoryByMovementId.has(c.movement_id) &&
      !forceIncludedMovementIds.has(c.movement_id) &&
      incomeKinds[c.movement_id] == null &&
      textReasons.get(c.movement_id) !== "mercado_capitales_reversal" &&
      !((rests.get(c.movement_id) ?? 0) > 0)
  );
  const { reasonByCredit, claims: capitalReturnClaims, offers } = matchCapitalReturns(
    mayBeReturn.filter((c) => !excludedMovementIds.has(c.movement_id)),
    mayBeReturn.filter((c) => excludedMovementIds.has(c.movement_id)),
    accountIds
  );

  const lines: FlowCheckingIncomeLine[] = [];
  const filtered_lines: FlowFilteredCheckingIncomeLine[] = [];
  const refund_lines: (FlowCheckingIncomeLine & { category_slug: string })[] = [];

  for (const whole of credits) {
    if (excludedMovementIds.has(whole.movement_id)) continue;
    const rest = rests.get(whole.movement_id);
    const credit = rest == null ? whole : { ...whole, amount_clp: rest };
    if (rest != null) {
      const linked = { ...whole, amount_clp: Math.round(whole.amount_clp) - rest };
      filtered_lines.push({ ...toFilteredIncomeLine(linked, accountLabels), filter_reason: "net_worth_capital_return" });
      if (rest === 0) continue;
    }
    // The user's classification wins over the auto filters: a refund is neither income nor a
    // capital return, and must not consume a redemption another credit should claim.
    const refundCategory = refundCategoryByMovementId.get(credit.movement_id);
    if (refundCategory != null) {
      refund_lines.push({ ...toCheckingIncomeLine(credit, accountLabels), category_slug: refundCategory });
      continue;
    }

    const filterReason = forceIncludedMovementIds.has(credit.movement_id)
      ? null
      : (reasonByCredit.get(credit.movement_id) ?? textReasons.get(credit.movement_id) ?? null);

    if (filterReason != null) {
      filtered_lines.push({ ...toFilteredIncomeLine(credit, accountLabels), filter_reason: filterReason });
      continue;
    }

    lines.push(toCheckingIncomeLine(credit, accountLabels));
  }

  // A foreign checking account's bank-listed credits (a US salary) are income in its currency,
  // priced in pesos and dollars at the day's rate; one the user marked a refund of spending is
  // listed apart, like a peso refund. None of the peso matchers applies: a transfer between own
  // accounts is a transfer row there, never a listed credit.
  const dollarAccountIds = listForeignCheckingAccountIds();
  const dollarLabels = loadAccountLabels(dollarAccountIds);
  for (const accountId of dollarAccountIds) {
    for (const m of listForeignCheckingMovements(accountId, "in")) {
      if (excludedMovementIds.has(m.id)) continue;
      const base = {
        movement_id: m.id,
        account_id: accountId,
        account_label: dollarLabels.get(accountId) ?? String(accountId),
        received_on: m.occurred_on,
        amount_clp: m.amount_clp,
        amount_usd: m.amount_usd,
        ...(m.currency === "usd" ? {} : { native: { currency: m.currency, amount: m.amount_native } }), // convention-ok: a dollar credit is the own-dollars slot (amount_usd)
        description: m.description,
      };
      const refundCategory = refundCategoryByMovementId.get(m.id);
      if (refundCategory != null) {
        refund_lines.push({ ...base, source: "checking", category_slug: refundCategory });
        continue;
      }
      if (!forceIncludedMovementIds.has(m.id) && isExcludedCheckingInflow(base.description)) {
        filtered_lines.push({ ...base, filter_reason: "excluded_description" });
        continue;
      }
      lines.push({ ...base, source: "checking" });
    }
  }

  // A tax refund the Tesorería paid outside checking (e.g. cashed at BancoEstado and deposited into
  // the savings account) is income too; one paid into checking is already a credit above.
  const checkingAccountIds = new Set(accountIds);
  const outsideRefunds = loadF22RefundMovements().filter((r) => !checkingAccountIds.has(r.account_id));
  const refundAccountLabels = loadAccountLabels([...new Set(outsideRefunds.map((r) => r.account_id))]);
  for (const r of outsideRefunds) {
    const amount_clp = Math.round(r.amount);
    lines.push({
      movement_id: r.movement_id,
      account_id: r.account_id,
      account_label: refundAccountLabels.get(r.account_id) ?? String(r.account_id),
      received_on: r.occurred_on,
      amount_clp,
      amount_usd: null,
      description: `F22 AT${r.tax_year}`,
      source: "checking",
    });
  }

  // So is a savings deposit a person said someone else paid in; one they said refunds spending is listed apart.
  const outsideDeposits = listOutsideDeposits();
  const savingsLabels = loadAccountLabels([...new Set(outsideDeposits.map((d) => d.account_id))]);
  for (const d of outsideDeposits) {
    const line = toCheckingIncomeLine({ ...d, description: creditDescription(d.movement_id, d.account_id) }, savingsLabels);
    const refundCategory = refundCategoryByMovementId.get(d.movement_id);
    if (refundCategory != null) refund_lines.push({ ...line, category_slug: refundCategory });
    else lines.push(line);
  }

  lines.sort((a, b) => {
    const byDate = b.received_on.localeCompare(a.received_on);
    if (byDate !== 0) return byDate;
    return compareSameDay(b.movement_id, a.movement_id);
  });

  filtered_lines.sort((a, b) => {
    const byDate = b.received_on.localeCompare(a.received_on);
    if (byDate !== 0) return byDate;
    return compareSameDay(b.movement_id, a.movement_id);
  });

  refund_lines.sort((a, b) => {
    const byDate = b.received_on.localeCompare(a.received_on);
    if (byDate !== 0) return byDate;
    return compareSameDay(b.movement_id, a.movement_id);
  });

  return {
    payload: {
      lines,
      manual: loadManualIncomeEntries(),
      work_earnings: loadPayrollWorkEarnings(),
      income_kind_by_movement_id: incomeKinds,
      payroll_period_by_movement_id: payrollPeriodByMovementIdRecord(),
      excluded_lines: loadExcludedCheckingIncomeLines(),
      filtered_lines,
      refund_lines,
    },
    capitalReturnClaims,
    offers,
  };
}

// --- one display unit (`GET /api/income?unit=`) -----------------------------------------------

type InUnit<R> = Omit<R, "amount_clp" | "amount_usd"> & { amount: number | null };

/**
 * A work earning as served: the payslip's printed line items, and its net pay and the deposit that
 * paid it in the display unit only (the builder's peso and dollar legs stay on the server).
 */
export type FlowWorkEarningUnitRow = Omit<FlowWorkEarningRow, "liquido_clp" | "liquido_usd" | "linked_amount_clp"> & {
  liquido: number | null;
  linked_amount: number | null;
};

/** The income lists in one display unit: each line's `amount` its legs in the unit (`flowLegsInUnit`; pesos rounded). */
export type FlowsCheckingIncomeUnitLists = {
  lines: InUnit<FlowCheckingIncomeLine>[];
  manual: InUnit<FlowManualIncomeLine>[];
  work_earnings: FlowWorkEarningUnitRow[];
  excluded_lines: InUnit<FlowExcludedCheckingIncomeLine>[];
  filtered_lines: InUnit<FlowFilteredCheckingIncomeLine>[];
  refund_lines: InUnit<FlowCheckingIncomeLine & { category_slug: string }>[];
};

function incomeLineInUnit<
  R extends { amount_clp: number; amount_usd: number | null; received_on: string; native?: { currency: string; amount: number } },
>(r: R, unit: string): InUnit<R> {
  const { amount_clp: _clp, amount_usd: _usd, native: _native, ...rest } = r;
  return {
    ...rest,
    amount: flowLegsInUnit(incomeLineLegs(r), r.received_on, unit),
  } as InUnit<R>;
}

/** The day a work earning's pay reached the account: its deposit, its wire, else its month's end. */
function workEarningPayDay(row: FlowWorkEarningRow): string {
  return (row.linked_received_on ?? row.wire_received_on ?? monthEndUtcYmd(row.period_month)).slice(0, 10);
}

function workEarningInUnit(row: FlowWorkEarningRow, unit: string): FlowWorkEarningUnitRow {
  const day = workEarningPayDay(row);
  const clp = Math.round(row.liquido_clp);
  // A dollar contract's net pay is its own dollars (any other unit converts them, never their pesos).
  const liquido = flowLegsInUnit(
    { clp, usd: row.liquido_usd ?? clpToUsdAtDate(clp, day), native: row.liquido_usd != null ? "usd" : "clp" },
    day,
    unit
  );
  const linked_amount =
    row.linked_amount_clp == null
      ? null
      : flowLegsInUnit(
          { clp: row.linked_amount_clp, usd: clpToUsdAtDate(row.linked_amount_clp, day) },
          day,
          unit
        );
  const { liquido_clp: _clp, liquido_usd: _usd, linked_amount_clp: _linked, ...payslip } = row;
  return { ...payslip, liquido, linked_amount };
}

export function flowsCheckingIncomeListsInUnit(
  p: Pick<FlowsCheckingIncomePayload, "lines" | "manual" | "work_earnings" | "excluded_lines" | "filtered_lines" | "refund_lines">,
  unit: string
): FlowsCheckingIncomeUnitLists {
  return {
    lines: p.lines.map((l) => incomeLineInUnit(l, unit)),
    manual: p.manual.map((l) => incomeLineInUnit(l, unit)),
    work_earnings: p.work_earnings.map((r) => workEarningInUnit(r, unit)),
    excluded_lines: p.excluded_lines.map((l) => incomeLineInUnit(l, unit)),
    filtered_lines: p.filtered_lines.map((l) => incomeLineInUnit(l, unit)),
    refund_lines: p.refund_lines.map((l) => incomeLineInUnit(l, unit)),
  };
}
