/**
 * Which bank debits paid a property's down payment («pie») and a loan's prepayments («prepago»), for
 * any lender and any bank. The cuotas have their own pairing (`expenseDepositLinks.ts`); these two
 * are paid by transfers and vales vista that print no lender, and the bank adds its fee to them.
 *
 * Two sources say what was paid:
 * - **a ledger row**: one or several debits of one account, within `loan_capital_debit`, that add up
 *   to it. What they add up to above it is the bank's fee, and is stated whole on the link (a
 *   `bank_fee` part per debit): nothing is left over in silence.
 * - **a lender's simulation** (`mortgage_prepayment_simulations`) of a prepayment the ledger lacks:
 *   one debit near its day and total. A simulation is not a payment, so it only ever suggests.
 *
 * The sync links by itself only what leaves nothing to assume: one combination fits, and it adds up
 * to the coin or to the fee this account is known to charge. That fee is learned from the links a
 * person made or confirmed ({@link knownFees}), never written in code. Everything else is a
 * suggestion for the loan's page: a fee nobody confirmed yet, several combinations, a debit two rows
 * want, a hand link the new debit would complete.
 *
 * Reading the plan writes nothing; the confirmations are in `loanCapitalPaymentsPayload.ts`.
 */
import { addBusinessDaysIso, daysBetweenIso } from "nw-tracker-contracts/formats/dates";
import { movementDescription } from "./bankRowFacts.js";
import { bankPostedOn } from "./movementBankPostings.js";
import { DEPOSITS_CC_EXPENSE_SLUG, getCcExpenseCategoryBySlug, UNCLASSIFIED_CC_EXPENSE_SLUG } from "./ccExpenseCategories.js";
import { lenderMerchantPatternsOfLoan, propertyLoanPairsWithLoan } from "./accountRoles.js";
import { db } from "./db.js";
import { DEPTO_PAYMENT_CURRENCY, isDeptoPieCuota, isDeptoPrepagoCuota, type DeptoMortgageSheetRow } from "./deptoDividendosLedger.js";
import { deptoLedgerForLoan, loadAllDeptoLedgers } from "./deptoLedgerFromMovements.js";
import { fromMinorIn, isHomeCurrency, toMinorIn } from "./displayUnits.js";
import type { FlowCcExpenseLineRow } from "./expenseLineTypes.js";
import { claimDebit } from "./flows/debitClaims.js";
import { WHOLE_FLOW_PIECE } from "./flows/flowKeyedAssignments.js";
import { putFlowCategory } from "./flows/flowCategories.js";
import { ensureFlowForKey, flowIdForKey, movementFlowId } from "./flows/flowIdentity.js";
import { resolveExpenseKey } from "./flows/flowKeyResolve.js";
import { cuotaMatcherPatternFromBankText } from "./loanCuotaLinks.js";
import { isRefusedCredit, loanHasLenderCredit, loanOfLenderCredit } from "./loanLenderCredits.js";
import { isChileBusinessDay } from "./marketHolidays.js";
import { MATCH_WINDOWS, type MatchWindow } from "./matching/windows.js";
import { minorAmountSql } from "./moneySql.js";
import { storedPairRate } from "./rates.js";
import { requireAt } from "./requireAt.js";

/** The most a debit's bank fee can be, in UF: above it the difference is other money, not a fee. */
const MAX_FEE_UF = 1;
/** A fee and its tax are each rounded to a peso, on both debits compared. */
const FEE_ROUNDING_PESOS = 2;
/** How many debits one payment is looked for in. */
const MAX_DEBITS = 3;
/** Debits further than this from every payment looked for are not read: wider than any window above, holidays included. */
const NEAR_CALENDAR_SPAN = 31;

export type CapitalBankLine = Pick<
  FlowCcExpenseLineRow,
  "source" | "account_id" | "purchase_key" | "category_slug" | "amount_clp" | "occurred_on" | "deposit_match"
>;

/** A checking debit that can have paid capital, in whole pesos. */
export type CapitalDebit = {
  flowId: number;
  accountId: number;
  purchaseKey: string;
  /** The bank's text, and its words as the matchers read them. */
  merchant: string;
  words: string;
  occurredOn: string;
  /** The day the bank charged it: the fee is priced at that day's UF. */
  postedOn: string;
  amount: number;
};

/** The property's deposit a ledger row wrote, as a link's target. */
export type CapitalRow = {
  loanAccountId: number;
  cuota: string;
  occurredOn: string;
  amount: number;
  /** The property leg's flow. */
  depositFlowId: number;
};

/** `exact`: to the coin; `known_fee`: plus the fee this account charges; `fee_assumed`: plus a fee nobody confirmed yet. */
export type CapitalEvidence = "exact" | "known_fee" | "fee_assumed";

export type LedgerFit = {
  id: string;
  row: CapitalRow;
  /** Every debit of the payment, the ones a person linked already included. */
  debits: CapitalDebit[];
  /** The flows of `debits` already linked by hand. */
  linkedFlowIds: number[];
  /** Each debit's fee, by flow; they add up to all the debits have above the row. */
  fees: Map<number, number>;
  evidence: CapitalEvidence;
};

export type PrepaymentSimulation = {
  id: number;
  lender: string;
  credit_number: string;
  quoted_on: string;
  loan_currency: string;
  original_loan: number;
  capital_loan: number;
  capital: number;
  commission: number;
  interest: number;
  other: number;
  unpaid: number;
  total: number;
};

export type SimulationFit = {
  id: string;
  loanAccountId: number;
  debit: CapitalDebit;
  simulation: PrepaymentSimulation;
  /** The bank fee of a debit that paid the simulation to the letter ({@link exactSimulationFee}); null otherwise. */
  exactFee: number | null;
};

export type CapitalPlan = { auto: LedgerFit[]; suggested: LedgerFit[]; simulated: SimulationFit[] };

function inWindow(anchor: string, debit: CapitalDebit, window: MatchWindow): boolean {
  const fits = (day: string): boolean =>
    day <= anchor
      ? addBusinessDaysIso(day, window.daysBefore, isChileBusinessDay) >= anchor
      : addBusinessDaysIso(anchor, window.daysAfter, isChileBusinessDay) >= day;
  return fits(debit.occurredOn) || fits(debit.postedOn);
}

/** Pesos per UF on a day, or null when none is on file: no fee is then assumed. */
const pesosPerUf = (ymd: string): number | null => storedPairRate("uf", "clp", ymd)?.mid ?? null;

const sum = (values: readonly number[]): number => values.reduce((a, b) => a + b, 0);

/** The flow of an expense line, whether or not its key is stamped on the flow yet; null when several rows carry the key. */
function flowIdOfLine(key: string): number | null {
  const stamped = flowIdForKey(key);
  if (stamped != null) return stamped;
  const [row, ...more] = resolveExpenseKey(db, key)?.rows ?? [];
  if (row?.table !== "movements" || more.length > 0) return null;
  return movementFlowId(row.id);
}

/**
 * The movement a flow is, as a debit of its account in pesos; null for anything else. `lineKey`: its
 * expense line's key, for a flow no write has named yet; one with a link carries its own.
 */
export function capitalDebitOfFlow(flowId: number, lineKey?: string): CapitalDebit | null {
  const m = db
    .prepare(
      `SELECT m.id, m.account_id, m.occurred_on, m.currency, f.legacy_key,
              ${minorAmountSql("m.amount_minor", "m.currency")} AS amount
       FROM movements m JOIN flows f ON f.id = m.flow_id
       WHERE m.flow_id = ? AND m.account_id IS NOT NULL ORDER BY m.id LIMIT 1`
    )
    .get(flowId) as
    | { id: number; account_id: number; occurred_on: string; currency: string; legacy_key: string | null; amount: number }
    | undefined;
  if (!m || !isHomeCurrency(m.currency) || !(m.amount < 0)) return null;
  const purchaseKey = m.legacy_key ?? lineKey;
  if (purchaseKey == null) throw new Error(`flow ${flowId} pays capital and carries no expense key`);
  const merchant = movementDescription(m.id);
  return {
    flowId,
    accountId: m.account_id,
    purchaseKey,
    merchant,
    words: cuotaMatcherPatternFromBankText(merchant),
    occurredOn: m.occurred_on,
    postedOn: bankPostedOn(m.id, m.account_id),
    amount: Math.round(-m.amount),
  };
}

/** The debits near one of `days` that nothing else explains: no category but «deposits», no pair, no link, not refused by a person, no pieces. */
function freeDebits(lines: readonly CapitalBankLine[], days: readonly string[]): CapitalDebit[] {
  const taken = new Set(
    (
      db
        .prepare(
          `SELECT flow_id FROM loan_cuota_links
           UNION SELECT flow_id FROM loan_prepayment_ties
           UNION SELECT flow_id FROM flow_refunds
           UNION SELECT flow_id FROM flow_parts WHERE kind = 'piece'
           UNION SELECT l.flow_id FROM flow_links l
             WHERE l.kind <> 'funded_deposit' OR l.link_source <> 'auto' OR NOT ${CAPITAL_LINK_SQL}`
        )
        .all() as { flow_id: number }[]
    ).map((r) => r.flow_id)
  );
  const out: CapitalDebit[] = [];
  for (const l of lines) {
    if (l.source !== "checking" || !(l.amount_clp > 0) || (l.deposit_match?.length ?? 0) > 0) continue;
    if (l.category_slug !== UNCLASSIFIED_CC_EXPENSE_SLUG && l.category_slug !== DEPOSITS_CC_EXPENSE_SLUG) continue;
    if (!days.some((d) => Math.abs(daysBetweenIso(d, l.occurred_on.slice(0, 10))) <= NEAR_CALENDAR_SPAN)) continue;
    const flowId = flowIdOfLine(l.purchase_key);
    if (flowId == null || taken.has(flowId)) continue;
    const debit = capitalDebitOfFlow(flowId, l.purchase_key);
    // A line that is only part of its movement (its other part paired with a deposit) is not a whole payment.
    if (debit && debit.amount === Math.round(l.amount_clp)) out.push(debit);
  }
  return out;
}

/** SQL: whether a `flow_links` row (alias `l`) is a down payment's or a prepayment's. */
const CAPITAL_LINK_SQL = `(COALESCE(l.depto_cuota, '') = 'pie' OR COALESCE(l.depto_cuota, '') LIKE 'prepago%')`;

/** The down payments and prepayments of every ledger charged in pesos (`flow_links` stores pesos). */
export function capitalRows(): CapitalRow[] {
  const depositFlow = db.prepare(
    `SELECT m.flow_id FROM loan_payments p JOIN movements m ON m.id = p.movement_id
     WHERE p.leg = 'property' AND p.loan_account_id = ? AND p.cuota = ? AND m.occurred_on = ?`
  );
  const out: CapitalRow[] = [];
  for (const { loanAccountId, rows } of loadAllDeptoLedgers()) {
    if (loanAccountId == null) continue;
    for (const row of rows) {
      if (!isHomeCurrency(row.payment_currency) || !(row.pago_clp > 0)) continue;
      if (!isDeptoPieCuota(row.cuota) && !isDeptoPrepagoCuota(row.cuota)) continue;
      const at = depositFlow.get(loanAccountId, row.cuota, row.occurred_on) as { flow_id: number } | undefined;
      if (!at) throw new Error(`loan ${loanAccountId}: ${row.cuota} of ${row.occurred_on} has no property leg on file`);
      out.push({ loanAccountId, cuota: row.cuota, occurredOn: row.occurred_on, amount: Math.round(row.pago_clp), depositFlowId: at.flow_id });
    }
  }
  return out;
}

const feeOfFlow = (flowId: number): number | null =>
  (
    db.prepare(`SELECT ${minorAmountSql("p.amount_minor", "f.currency")} AS fee FROM flow_parts p JOIN flows f ON f.id = p.flow_id WHERE p.flow_id = ? AND p.kind = 'bank_fee'`).get(flowId) as
      | { fee: number }
      | undefined
  )?.fee ?? null;

/** The debits linked to a deposit, with who linked them and the fee stated on each. */
export function capitalLinksOf(depositFlowId: number): { debit: CapitalDebit; source: "auto" | "manual"; fee: number | null }[] {
  const rows = db
    .prepare(`SELECT flow_id, link_source FROM flow_links WHERE kind = 'funded_deposit' AND counterpart_flow_id = ? ORDER BY flow_id`)
    .all(depositFlowId) as { flow_id: number; link_source: "auto" | "manual" }[];
  return rows.flatMap((r) => {
    const debit = capitalDebitOfFlow(r.flow_id);
    return debit ? [{ debit, source: r.link_source, fee: feeOfFlow(r.flow_id) }] : [];
  });
}

type KnownFee = { accountId: number; postedOn: string; fee: number };

/**
 * The fees stated on the capital links people made or confirmed: what each account's bank charges for
 * one. Not those of a prepayment known only by its balance: its fee was itself read from the others.
 */
function knownFees(): KnownFee[] {
  const rows = db
    .prepare(
      `SELECT DISTINCT l.flow_id FROM flow_links l JOIN flow_parts p ON p.flow_id = l.flow_id AND p.kind = 'bank_fee'
       WHERE l.kind = 'funded_deposit' AND l.link_source = 'manual' AND ${CAPITAL_LINK_SQL}
         AND NOT EXISTS (
           SELECT 1 FROM movements m JOIN loan_payments lp ON lp.movement_id = m.id
           WHERE m.flow_id = l.counterpart_flow_id AND l.depto_cuota LIKE 'prepago%'
             AND lp.principal_minor IS NULL AND lp.extra_principal_minor IS NULL)`
    )
    .all() as { flow_id: number }[];
  return rows.flatMap((r) => {
    const debit = capitalDebitOfFlow(r.flow_id);
    const fee = feeOfFlow(r.flow_id);
    return debit && fee != null ? [{ accountId: debit.accountId, postedOn: debit.postedOn, fee }] : [];
  });
}

/**
 * What the bank charges for `debit`, from the known fee of its account nearest in time, carried by
 * the UF (the fee is a fixed amount of UF, not a share of the money moved). Null when none is known.
 */
function expectedFee(debit: CapitalDebit, known: readonly KnownFee[]): number | null {
  const day = Date.parse(debit.postedOn);
  const nearest = known
    .filter((k) => k.accountId === debit.accountId)
    .sort((a, b) => Math.abs(Date.parse(a.postedOn) - day) - Math.abs(Date.parse(b.postedOn) - day))[0];
  if (!nearest) return null;
  const [then, now] = [pesosPerUf(nearest.postedOn), pesosPerUf(debit.postedOn)];
  return then == null || now == null ? null : (nearest.fee * now) / then;
}

/** The fee this account's bank is known to charge for `debit`, in whole pesos; 0 when none is known. */
export function knownFeeOf(debit: CapitalDebit): number {
  return Math.round(expectedFee(debit, knownFees()) ?? 0);
}

/** The fee `amount` can be for `debits` together: known, assumed, or none when it cannot be one. */
function feeEvidence(amount: number, debits: readonly CapitalDebit[], known: readonly KnownFee[]): CapitalEvidence | null {
  if (amount === 0) return "exact";
  if (amount < 0) return null;
  const expected = debits.map((d) => expectedFee(d, known));
  if (expected.every((e) => e != null) && Math.abs(amount - sum(expected)) <= FEE_ROUNDING_PESOS * debits.length) return "known_fee";
  const most = debits.map((d) => (pesosPerUf(d.postedOn) ?? 0) * MAX_FEE_UF);
  return amount <= sum(most) ? "fee_assumed" : null;
}

/** What `debit` has above the `paid` it is known to have paid, when that can be a bank fee; else null. */
export function feeAbove(debit: CapitalDebit, paid: number, known: readonly KnownFee[] = knownFees()): number | null {
  const fee = debit.amount - paid;
  return feeEvidence(fee, [debit], known) == null ? null : fee;
}

/** `total` over the debits, the same for each (the bank's fee is one amount per document, whatever it moves); the last takes the odd pesos. */
function sharedFees(total: number, debits: readonly CapitalDebit[]): Map<number, number> {
  const each = Math.floor(total / debits.length);
  return new Map(total === 0 ? [] : debits.map((d, i) => [d.flowId, i === debits.length - 1 ? total - each * (debits.length - 1) : each]));
}

/** Every set of 1 to `max` of `items`. */
function* combinations<T>(items: readonly T[], max: number, from = 0, chosen: readonly T[] = []): Generator<T[]> {
  if (chosen.length > 0) yield [...chosen];
  if (chosen.length === max) return;
  for (let i = from; i < items.length; i += 1) yield* combinations(items, max, i + 1, [...chosen, requireAt(items, i, "a debit to combine")]);
}

/** A row the debits a person linked do not cover yet, and what is left of it. */
type OpenRow = { row: CapitalRow; held: { debit: CapitalDebit; fee: number | null }[]; need: number };

function openRows(): OpenRow[] {
  return capitalRows().flatMap((row) => {
    const held = capitalLinksOf(row.depositFlowId).filter((l) => l.source === "manual");
    const need = row.amount - sum(held.map((h) => h.debit.amount - (h.fee ?? 0)));
    return need > 0 ? [{ row, held, need }] : [];
  });
}

/** The combinations of debits that pay what is left of a row. */
function fitsOfRow({ row, held, need }: OpenRow, free: readonly CapitalDebit[], known: readonly KnownFee[]): LedgerFit[] {
  const unstated = held.filter((h) => h.fee == null).map((h) => h.debit);
  const near = free.filter((d) => inWindow(row.occurredOn, d, MATCH_WINDOWS.loan_capital_debit) && held.every((h) => h.debit.accountId === d.accountId));
  const fits: LedgerFit[] = [];
  for (const extra of combinations(near, MAX_DEBITS)) {
    if (extra.some((d) => d.accountId !== extra[0]?.accountId)) continue;
    const priced = [...unstated, ...extra];
    const above = sum(extra.map((d) => d.amount)) - need;
    const evidence = feeEvidence(above, priced, known);
    if (evidence == null) continue;
    const debits = [...held.map((h) => h.debit), ...extra];
    // A fee is only read into debits of one kind: with a stranger among them the difference could be anything.
    if (evidence !== "exact" && new Set(debits.map((d) => d.words)).size > 1) continue;
    const fees = sharedFees(above, priced);
    if (priced.some((d) => (fees.get(d.flowId) ?? 0) >= d.amount)) continue;
    for (const h of held) if (h.fee != null) fees.set(h.debit.flowId, h.fee);
    fits.push({
      id: `ledger:${row.depositFlowId}:${debits.map((d) => d.flowId).join("+")}`,
      row,
      debits,
      linkedFlowIds: held.map((h) => h.debit.flowId),
      fees,
      evidence,
    });
  }
  // A small debit beside a set that already fits only makes its fee larger.
  const sets = fits.map((f) => new Set(f.debits.map((d) => d.flowId)));
  return fits.filter((f) => !sets.some((s) => s.size < f.debits.length && [...s].every((x) => f.debits.some((d) => d.flowId === x))));
}

type SimulationRow = {
  id: number; lender: string; credit_number: string; quoted_on: string; loan_currency: string; payment_currency: string; original_loan_minor: number;
  capital_loan_minor: number; capital_minor: number; commission_minor: number; interest_minor: number; other_minor: number;
  unpaid_minor: number; total_minor: number;
};

function simulationOf(r: SimulationRow): PrepaymentSimulation {
  const loan = (v: number) => fromMinorIn(v, r.loan_currency);
  const pay = (v: number) => fromMinorIn(v, r.payment_currency);
  return {
    id: r.id, lender: r.lender, credit_number: r.credit_number, quoted_on: r.quoted_on, loan_currency: r.loan_currency,
    original_loan: loan(r.original_loan_minor), capital_loan: loan(r.capital_loan_minor),
    capital: pay(r.capital_minor), commission: pay(r.commission_minor), interest: pay(r.interest_minor),
    other: pay(r.other_minor), unpaid: pay(r.unpaid_minor), total: pay(r.total_minor),
  };
}

const SIMULATION_COLUMNS = `id, lender, credit_number, quoted_on, loan_currency, payment_currency, original_loan_minor, capital_loan_minor,
  capital_minor, commission_minor, interest_minor, other_minor, unpaid_minor, total_minor`;

export function prepaymentSimulation(id: number): PrepaymentSimulation | null {
  const r = db.prepare(`SELECT ${SIMULATION_COLUMNS} FROM mortgage_prepayment_simulations WHERE id = ?`).get(id) as SimulationRow | undefined;
  return r ? simulationOf(r) : null;
}

/** The simulations of a part of the loan, charged in pesos. A payoff of the whole loan is kept and never matched. */
function partialSimulations(): PrepaymentSimulation[] {
  const rows = db
    .prepare(`SELECT ${SIMULATION_COLUMNS} FROM mortgage_prepayment_simulations WHERE kind = 'partial' ORDER BY quoted_on, id`)
    .all() as SimulationRow[];
  return rows.filter((r) => isHomeCurrency(r.payment_currency)).map(simulationOf);
}

/**
 * The loan a simulation is of: the one known by its credit or named by a `lender_pattern`; else the one whose
 * ledger opens at the granted amount; else the only loan stated in its currency that names no lender
 * (one entered by hand). Null while none fits, or several.
 */
export function loanOfSimulation(s: Pick<PrepaymentSimulation, "lender" | "credit_number" | "loan_currency" | "original_loan">): number | null {
  const loans = propertyLoanPairsWithLoan()
    .map((p) => ({ id: p.loanAccountId, rows: deptoLedgerForLoan(p.loanAccountId), patterns: lenderMerchantPatternsOfLoan(p.loanAccountId) }))
    .filter((l) => l.rows[0]?.loan_currency === s.loan_currency && !isRefusedCredit(l.id, s.lender, s.credit_number));
  const only = (fit: typeof loans): number | null => (fit.length === 1 ? (fit[0]?.id ?? null) : null);
  const known = loanOfLenderCredit(s.lender, s.credit_number);
  if (known != null && loans.some((l) => l.id === known)) return known;
  const named = loans.filter((l) => l.patterns.some((words) => words.includes(s.lender.toUpperCase())));
  if (named.length > 0) return only(named);
  const unnamed = loans.filter((l) => l.patterns.length === 0 && !loanHasLenderCredit(l.id));
  return only(unnamed.filter((l) => l.rows[0]?.credito_restante_uf === s.original_loan)) ?? only(unnamed);
}

const near = (amount: number, s: PrepaymentSimulation, slack = 0): boolean => {
  const own = s.total - s.unpaid;
  const band = MATCH_WINDOWS.loan_prepayment_simulation.toleranceFraction;
  return amount >= own * (1 - band) && amount <= s.total * (1 + band) + slack;
};

/** Whether the prepayment `s` simulates is already on file: a ledger row, or a debit a person confirmed. */
function simulationSettled(s: PrepaymentSimulation, loanAccountId: number, rows: readonly DeptoMortgageSheetRow[]): boolean {
  const window = MATCH_WINDOWS.loan_prepayment_simulation;
  const onDay = (day: string) => inWindow(s.quoted_on, { occurredOn: day, postedOn: day } as CapitalDebit, window);
  if (rows.some((r) => isDeptoPrepagoCuota(r.cuota) && onDay(r.occurred_on) && near(r.pago_clp, s))) return true;
  const ties = db.prepare(`SELECT flow_id FROM loan_prepayment_ties WHERE loan_account_id = ?`).all(loanAccountId) as { flow_id: number }[];
  return ties.some((t) => {
    const debit = capitalDebitOfFlow(t.flow_id);
    return debit != null && inWindow(s.quoted_on, debit, window) && near(debit.amount, s, pesosPerUf(debit.postedOn) ?? 0);
  });
}

/**
 * The bank fee of a debit that paid `s` to the letter: on its day (made or charged), at its total,
 * with no row the ledger has no column for and rows that add up to it. Null for any other debit: its split is not the simulation's.
 */
export function exactSimulationFee(debit: CapitalDebit, s: PrepaymentSimulation, known: readonly KnownFee[] = knownFees()): number | null {
  const onDay = debit.occurredOn === s.quoted_on || debit.postedOn === s.quoted_on;
  if (!onDay || s.other !== 0 || s.unpaid !== 0) return null;
  // The ledger takes parts that miss their payment by one coin at most (`loanPaymentParts.ts`).
  if (Math.abs(s.capital + s.interest + s.commission - s.total) > 1) return null;
  return feeAbove(debit, s.total, known);
}

type OpenSimulation = { simulation: PrepaymentSimulation; loanAccountId: number };

function openSimulations(): OpenSimulation[] {
  return partialSimulations().flatMap((simulation) => {
    const loanAccountId = loanOfSimulation(simulation);
    return loanAccountId == null || simulationSettled(simulation, loanAccountId, deptoLedgerForLoan(loanAccountId)) ? [] : [{ simulation, loanAccountId }];
  });
}

function simulationFits(open: readonly OpenSimulation[], free: readonly CapitalDebit[], known: readonly KnownFee[]): SimulationFit[] {
  const best = new Map<number, SimulationFit>();
  // Exact first, then the nearest amount, then the later simulation.
  const rank = (f: SimulationFit): [number, number, number] => [f.exactFee != null ? 0 : 1, Math.abs(f.debit.amount - f.simulation.total), -Date.parse(f.simulation.quoted_on)];
  const better = (a: SimulationFit, b: SimulationFit): boolean => {
    const [x, y] = [rank(a), rank(b)];
    const i = x.findIndex((v, k) => v !== y[k]);
    return i >= 0 && (x[i] ?? 0) < (y[i] ?? 0);
  };
  for (const { simulation: s, loanAccountId } of open) {
    for (const debit of free) {
      if (!inWindow(s.quoted_on, debit, MATCH_WINDOWS.loan_prepayment_simulation) || !near(debit.amount, s, pesosPerUf(debit.postedOn) ?? 0)) continue;
      const fit: SimulationFit = { id: `simulation:${s.id}:${debit.flowId}`, loanAccountId, debit, simulation: s, exactFee: exactSimulationFee(debit, s, known) };
      const other = best.get(debit.flowId);
      if (!other || better(fit, other)) best.set(debit.flowId, fit);
    }
  }
  return [...best.values()];
}

/** What pays what, from the expense lines and what is on file. The links the sync made are planned again, not read. */
export function planLoanCapitalPayments(lines: readonly CapitalBankLine[]): CapitalPlan {
  const rows = openRows();
  const simulations = openSimulations();
  if (rows.length === 0 && simulations.length === 0) return { auto: [], suggested: [], simulated: [] };
  const free = freeDebits(lines, [...rows.map((r) => r.row.occurredOn), ...simulations.map((s) => s.simulation.quoted_on)]);
  const known = knownFees();
  const byRow = rows.map((row) => fitsOfRow(row, free, known));
  const claims = new Map<number, number>();
  for (const fits of byRow) for (const flow of new Set(fits.flatMap((f) => f.debits.map((d) => d.flowId)))) claims.set(flow, (claims.get(flow) ?? 0) + 1);
  const auto: LedgerFit[] = [];
  const suggested: LedgerFit[] = [];
  for (const fits of byRow) {
    const [first] = fits;
    if (!first) continue;
    const certain = fits.length === 1 && first.evidence !== "fee_assumed" && first.linkedFlowIds.length === 0 && first.debits.every((d) => claims.get(d.flowId) === 1);
    if (certain) auto.push(first);
    else suggested.push(...fits);
  }
  return { auto, suggested, simulated: simulationFits(simulations, free.filter((d) => !claims.has(d.flowId)), known) };
}

/**
 * Links a payment's debits to the property's deposit: each carries what it paid of the row, and its
 * bank fee as a part. The lines are no longer spending: they are filed under «deposits».
 */
export function writeCapitalLinks(fit: Pick<LedgerFit, "row" | "debits" | "fees">, source: "auto" | "manual"): void {
  const deposits = getCcExpenseCategoryBySlug(DEPOSITS_CC_EXPENSE_SLUG);
  if (!deposits) throw new Error(`no «${DEPOSITS_CC_EXPENSE_SLUG}» expense category on file`);
  for (const d of fit.debits) {
    const fee = fit.fees.get(d.flowId) ?? 0;
    if (ensureFlowForKey(d.purchaseKey) !== d.flowId) throw new Error(`«${d.purchaseKey}» is no longer flow ${d.flowId}`);
    claimDebit({ flowId: d.flowId, portion: "deposit", pieceSeq: WHOLE_FLOW_PIECE, counterpartFlowId: fit.row.depositFlowId, paymentClp: d.amount - fee, source });
    db.prepare(
      `INSERT INTO flow_links (flow_id, portion, piece_seq, kind, counterpart_flow_id, account_id, payment_clp, amortization_clp, depto_cuota, depto_occurred_on, link_source)
       VALUES (@flow, 'deposit', -1, 'funded_deposit', @deposit, @account, @paid, @paid, @cuota, @on, @source)
       ON CONFLICT (flow_id, portion, piece_seq, counterpart_flow_id) WHERE kind = 'funded_deposit'
       DO UPDATE SET payment_clp = excluded.payment_clp, amortization_clp = excluded.amortization_clp, link_source = excluded.link_source`
    ).run({ flow: d.flowId, deposit: fit.row.depositFlowId, account: d.accountId, paid: d.amount - fee, cuota: fit.row.cuota, on: fit.row.occurredOn, source });
    db.prepare(`DELETE FROM flow_parts WHERE flow_id = ? AND kind = 'bank_fee'`).run(d.flowId);
    if (fee > 0) db.prepare(`INSERT INTO flow_parts (flow_id, seq, kind, amount_minor) VALUES (?, 0, 'bank_fee', ?)`).run(d.flowId, toMinorIn(fee, DEPTO_PAYMENT_CURRENCY));
    putFlowCategory(d.accountId, d.purchaseKey, deposits.id, source === "manual" ? "replace" : "coalesce", source === "manual" ? "person" : "automatic");
  }
}

/** Drops the fee parts of the links the sync made, before it plans them again. Call it before the links go. */
export function clearAutoCapitalFees(): void {
  db.prepare(
    `DELETE FROM flow_parts WHERE kind = 'bank_fee' AND flow_id IN
       (SELECT l.flow_id FROM flow_links l WHERE l.kind = 'funded_deposit' AND l.link_source = 'auto' AND ${CAPITAL_LINK_SQL})`
  ).run();
}

/** The sync's step: links what is certain and returns the plan, its suggestions for a person. */
export function syncLoanCapitalLinks(lines: readonly CapitalBankLine[]): CapitalPlan {
  const plan = planLoanCapitalPayments(lines);
  for (const fit of plan.auto) writeCapitalLinks(fit, "auto");
  return plan;
}

/** The flows a person confirmed as prepayments, settled or waiting. */
export function prepaymentTiedFlowIds(): Set<number> {
  return new Set((db.prepare(`SELECT flow_id FROM loan_prepayment_ties`).all() as { flow_id: number }[]).map((r) => r.flow_id));
}

/** A debit a person confirmed as a prepayment, whose split the ledger still lacks. */
export type WaitingPrepayment = { loanAccountId: number; debit: CapitalDebit; simulationId: number | null };

export function waitingPrepayments(loanAccountId: number): WaitingPrepayment[] {
  const rows = db
    .prepare(`SELECT flow_id, simulation_id FROM loan_prepayment_ties WHERE loan_account_id = ? AND property_movement_id IS NULL`)
    .all(loanAccountId) as { flow_id: number; simulation_id: number | null }[];
  return rows
    .map((r) => {
      const debit = capitalDebitOfFlow(r.flow_id);
      if (!debit) throw new Error(`loan ${loanAccountId}: flow ${r.flow_id} waits as a prepayment and is no debit in pesos`);
      return { loanAccountId, debit, simulationId: r.simulation_id };
    })
    .sort((a, b) => a.debit.occurredOn.localeCompare(b.debit.occurredOn));
}

/** Why a payment of `day` cannot be written yet: a confirmed prepayment before it has no balance on file. Null when none waits. */
export function prepaymentMissingBefore(loanAccountId: number, day: string): string | null {
  const first = waitingPrepayments(loanAccountId).find((w) => w.debit.occurredOn <= day);
  return first
    ? `the prepayment of ${first.debit.occurredOn} is not in the ledger yet, so the balance after this payment would be wrong: on the loan's page, enter the balance the lender states after it first`
    : null;
}
