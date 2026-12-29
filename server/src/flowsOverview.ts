/**
 * Flows overview (`GET /api/flows/overview`): per calendar month (and per calendar day for the
 * Diario chart) what came in, what was spent, where the rest went, plus full-history totals and
 * the recent periods the home card reads. Built from the same sources as the flows pages — the
 * income payload, the expense lines and their gastos views, the deposit events — plus the
 * checking ledger, so the /flows overview and the home dashboard only pick rows.
 *
 * «Caja» = the accounts under Checking accounts (`accountIdsUnderCheckingAccounts`).
 * - income: cartola abonos + manual income (salary/severance on their payroll month) + what the
 *   payslips deducted before the pay reached the account: the deductions counted as gastos and
 *   the ones that are saving (`loadPayslipSavingsLines`: the pension contribution, the
 *   unemployment insurance, a 401(k), an HSA, and an APV whose deposit is on file,
 *   `payslipSavingsCounted`), on the payslip's month;
 * - expenses: gasto del mes of the installment mode; a mortgage-linked payment counts only its
 *   carrying (interés + seguros); refunds count negatively;
 * - savings = income − expenses;
 * - refunds_moved = expenses − what they would be with every refund counted on the day its money came: a refund a
 *   person linked to its purchases lowers spending where the purchases are (`refundPlacement.ts`), its money
 *   moved cash or a card's debt when it arrived. Below zero where the purchase is, above where the money came;
 * - deposits: net deposits of every account NOT under Checking accounts (a transfer between two
 *   such accounts nets to zero; money back into checking is negative; the linked mortgage deposit
 *   keeps only its amortización), plus the payslips' savings deductions into the accounts only
 *   payroll funds (AFP, AFC, 401(k), HSA: money that was income and went straight in);
 * - contributions_outside_payslip: what those payroll-funded accounts were credited (their own
 *   positive deposit events) less the payslips' deductions into them: the employer's share, a
 *   contribution paid outside payroll, a month with no payslip on file, and the shift between a
 *   payslip's month and the day the fund credits it. It raises net worth without being income;
 * - card_spent: the card lines' part of the expenses, plus the amortización of a mortgage payment
 *   a card paid (it is in deposits, on the payment day); card_paid: what the cards were paid out of checking, net
 *   of card top-ups into it (`flowsOverviewCash.ts`). Cash leaves when a card is paid, not when
 *   it is used: the card line is card_spent − card_paid;
 * - cash_change: the checking ledger's change over the period (the balances the app shows);
 * - cash_fx: what the checking accounts' holdings in another currency than the unit gained or
 *   lost from the rate's move — Σ over the days of (what was held at the end of the previous day
 *   × the day's change of its rate into the unit), the card's revaluation rule on the asset side
 *   (`flowsOverviewCash.ts`): in pesos the dollar checking accounts at the sell rate, in dollars
 *   the peso ones. It is the checking accounts' own P/L, which `pl` leaves out by design;
 * - cash_unexplained = cash_change − (savings + refunds_moved − deposits + card_spent − card_paid + cash_fx): what
 *   the other legs do not account for (the spread between a dollar flow's mid rate and the sell
 *   rate the dollars are held at, a movement in no leg). Shown, never forced to zero;
 * - pl: market P/L of the deposit accounts outside checking (`flowsPl.ts`), with the
 *   property's mortgage carrying added back (it is in expenses already);
 * - investments_change = deposits + contributions_outside_payslip + pl;
 * - net_worth_change = savings + refunds_moved + contributions_outside_payslip + pl + cash_fx;
 * - projected_income / projected_expenses / projected_deposits: what a declared income regime is
 *   still expected to pay in the month in progress (`incomeProjection.ts`: the simulated payslip's
 *   net pay until it lands, its deductions until the payslip is on file; projected deposits are its
 *   payroll savings only — an APV is income, its real deposit counts it). An estimate, 0 on every
 *   other month and on day rows, never part of the legs above: nothing beside a measured balance
 *   reads it. expected_income / expected_expenses / expected_savings / expected_deposits are the
 *   real figure plus its projected part: what the headline surfaces show (the home card, the
 *   period rows' headline, the charts' income line, dashed over the projected part).
 */
import { lineAmount } from "./lineMoney.js";
import { DTO_SCHEMA_VERSIONS } from "nw-tracker-contracts/dto/schemaVersions";
import { FLOWS_OVERVIEW_TRAILING_MONTHS, type FlowsOverviewTrailingWindow } from "nw-tracker-contracts/dto/flows";
import type { RegimeSimulationErrorCode } from "nw-tracker-contracts/dto/incomeRegimes";
import { monthEndUtcYmd, ymCompare } from "./calendarMonth.js";
import { chileCalendarAddDays, chileCalendarTodayYmd } from "./chileDate.js";
import { gastosSumMonthForLine, type CcInstallmentGastosMode } from "./ccExpensePeriodMonth.js";
import { buildFlowsCheckingIncomePayload, incomeLineLegs, type FlowsCheckingIncomePayload } from "./flowsCheckingInflows.js";
import { flowDepositRowsInUnit, isPreTaxDepositRow, type FlowDepositRow } from "./flowsDeposits.js";
import { requireFlowLegsInUnit } from "./flowLegs.js";
import { convertFlow } from "./rates.js";
import { isHomeCurrency } from "nw-tracker-contracts/dto/apiConstants";
import {
  cuotaPayByIsoByAccountBillingMonth,
  listCreditCardMasterAccountIds,
  type FlowCcExpenseLineRow,
  type FlowCcExpenseMonthRow,
} from "./flowsExpenses.js";
import {
  countsTowardGastosMes,
  expenseLineGastosAmount,
  gastosMonthRows,
  isGastosRefundLine,
  mortgageLinkCarryingAmount,
  mortgageLinkedLineCountsInMode,
  splittableMortgageLinkOf,
  type GastosUnit,
} from "./flowsExpensesGastos.js";
import { cacheKeyFlowsInputs, cacheKeyFlowsOverview as cacheKeyFlowsOverviewPayload } from "./cacheFamilies.js";
import { getAggregationCached } from "./cacheRegistry.js";
import { accountIdsUnderCheckingAccounts } from "./movementBalanceCashAccounts.js";
import {
  cardPaymentInUnit,
  checkingCashByDay,
  loadCardPaymentsFromChecking,
  type CardPaymentFromChecking,
} from "./flowsOverviewCash.js";
import { buildFlowsPlChartMonthly, buildFlowsPlDailyChartSeries } from "./flowsPl.js";
import {
  cachedFlowsExpenseLines,
  syncFlowsInputsWithLiveUsdRates,
  cachedMortgageCarryingEvents,
  mortgageCarryingEvents,
  sumMortgageCarryingBy,
} from "./flowsMortgageCarrying.js";
import { addCalendarMonths } from "nw-tracker-contracts";
import { roundToCurrency } from "./displayUnits.js";
import { lineValueIn } from "./lineMoney.js";
import { loadPayslipSavingsLines, type PayslipSavingsLine } from "./payslipExpenseLines.js";
import { currentMonthIncomeProjection, type IncomeProjection } from "./incomeProjection.js";
import type { SimulatedPayslipSegment } from "./simulatedPayslip.js";
import { compareSameDay } from "./sameDayOrder.js";
import { spendingLines } from "./refundPlacement.js";

export type FlowsOverviewRow = {
  /** YYYY-MM (month rows) or YYYY-MM-DD (day rows). */
  period_month: string;
  /** Month-end (month rows) or the day itself (day rows): the chart's x key. */
  as_of_date: string;
  income: number;
  expenses: number;
  /** income − expenses. */
  savings: number;
  /** expenses less what they would be with every linked refund on the day its money came (see the module comment). */
  refunds_moved: number;
  /** Deposits of the accounts outside Checking accounts, the payslips' savings deductions included. */
  deposits: number;
  /** Credited to the payroll-funded accounts beyond the payslips' deductions (see the module comment). */
  contributions_outside_payslip: number;
  /** The card lines' part of expenses, plus the amortización of a mortgage payment a card paid. */
  card_spent: number;
  /** Card payments out of checking, net of card top-ups into it. */
  card_paid: number;
  /** card_spent − card_paid: the card line («Tarjetas: gastado − pagado»). */
  card_net: number;
  /** The checking ledger's change over the period. */
  cash_change: number;
  /** The fx result on the checking accounts' holdings in another currency than the unit (see the module comment). */
  cash_fx: number;
  /** cash_change − (savings + refunds_moved − deposits + card_spent − card_paid + cash_fx). */
  cash_unexplained: number;
  pl: number;
  /** deposits + contributions_outside_payslip + pl. */
  investments_change: number;
  /** savings + refunds_moved + contributions_outside_payslip + pl + cash_fx. */
  net_worth_change: number;
  /** Income still expected in the month in progress (see the module comment); 0 elsewhere. */
  projected_income: number;
  /** The part of `projected_income` that will be gastos (the simulated payslip's spending deductions). */
  projected_expenses: number;
  /** The part of `projected_income` that will be deposits (its savings deductions). */
  projected_deposits: number;
  /** income + projected_income. */
  expected_income: number;
  /** expenses + projected_expenses. */
  expected_expenses: number;
  /** expected_income − expected_expenses. */
  expected_savings: number;
  /** deposits + projected_deposits. */
  expected_deposits: number;
};

export type FlowsOverviewTotals = Omit<FlowsOverviewRow, "period_month" | "as_of_date">;

export type FlowsOverviewPayload = {
  schema_version: (typeof DTO_SCHEMA_VERSIONS)["flows_overview"];
  unit: GastosUnit;
  installment_mode: CcInstallmentGastosMode;
  /** Month rows, oldest first, contiguous from the first month with data through Chile today. */
  months: FlowsOverviewRow[];
  /** Full history (Σ of `months`). */
  totals: FlowsOverviewTotals;
  /**
   * The month in progress (Chile clock, through today) and the trailing windows the home summary
   * offers (`FLOWS_OVERVIEW_TRAILING_MONTHS`, `flowsOverviewRecent`); zeros when nothing moved.
   * Until its salary lands the month in progress reads its income from the projection (`expected_*`).
   */
  recent: { current_month: FlowsOverviewRow; trailing: FlowsOverviewTrailingWindow[] };
  /** The month in progress' expected salaries still projected, in the unit; null when none. */
  income_projection: FlowsOverviewIncomeProjection | null;
  /**
   * Day rows (Diario), only when `days` was asked: days that carry something, oldest first,
   * from the window's first day (`days` = 0: full history).
   */
  days: FlowsOverviewRow[] | null;
};

/** One expected salary of the month in progress, amounts in the payload's unit. */
export type FlowsOverviewProjectedSalary = {
  /** The payroll: `cl` one employer's monthly payslip, `us` one biweekly pay of a US W-2 regime. */
  jurisdiction: "cl" | "us";
  /** The regime in force at pay day (the last of `regime_ids`). */
  regime_id: number;
  /** Every regime of the employer the month's one payslip pays, in start order (a US pay: its regime). */
  regime_ids: number[];
  employer_name: string;
  /** The employer as a person is shown it (short name, else the legal `employer_name`). */
  display_name: string;
  /** The expected pay day: a Chilean payslip's is the month's last Chile bank day (its last calendar day when the first regime starts after it); a US pay's is its pay date. */
  expected_on: string;
  /** The currency the pay is simulated in (the amounts are in the payload's unit). */
  currency: string;
  /** The days of the month the payslip pays, on the 30-day payroll month (30 = a full month; a count, not money); null for a US pay. */
  days_paid: number | null;
  /** Its contracts and their days, in start order; null for a US pay. */
  segments: SimulatedPayslipSegment[] | null;
  /** Past its pay day with no salary credit and no payslip. */
  late: boolean;
  /** The salary credit is in the bank; only the payslip's deductions are still projected. */
  net_received: boolean;
  /** The credit that paid its net (null until one does): its movement, its day and its own amount (never converted). */
  received: { movement_id: number; on: string; amount: { value: number; currency: string } } | null;
  /** The simulated payslip's gross, deductions and net pay. */
  gross: number;
  deductions: number;
  net: number;
  /** What of it is still projected (the row's `projected_*` are the sums of these). */
  income: number;
  expenses: number;
  deposits: number;
};

/** An employer's payslip of the month the data cannot simulate (`RegimeSimulationError`): left out of `salaries`, named by its regime in force at pay day. */
export type FlowsOverviewProjectionError = { regime_id: number; employer_name: string; display_name: string; code: RegimeSimulationErrorCode; message: string };

export type FlowsOverviewIncomeProjection = {
  period_month: string;
  salaries: FlowsOverviewProjectedSalary[];
  errors: FlowsOverviewProjectionError[];
};

/** The parts of the income payload the overview reads. */
export type FlowsOverviewIncome = Pick<
  FlowsCheckingIncomePayload,
  "lines" | "manual" | "work_earnings" | "income_kind_by_movement_id" | "payroll_period_by_movement_id"
>;

/** A deposit row in the overview's unit (`amount`); its pesos (`amount_clp`) feed the pre-tax rule. */
export type FlowsOverviewDepositRow = Pick<
  FlowDepositRow,
  "occurred_on" | "account_id" | "kind_slug" | "amount_clp" | "amount" | "pension_switch"
>;

/** The gastos view's month rows for the installment mode, in the unit. */
export type FlowsOverviewGastosMonth = Pick<
  FlowCcExpenseMonthRow,
  "period_month" | "gastos_mes" | "gastos_real_mes"
>;

type PlPoint = { as_of_date: string; total: number };

/** A card payment out of checking in the unit (positive; a top-up into checking negative). */
export type FlowsOverviewCardPayment = { occurred_on: string; amount: number };


type Bucket = {
  income: number;
  projectedIncome: number;
  projectedExpenses: number;
  projectedDeposits: number;
  expenses: number;
  refundsMoved: number;
  deposits: number;
  contributionsOutsidePayslip: number;
  cardSpent: number;
  cardPaid: number;
  cashChange: number;
  cashFx: number;
  pl: number;
};

function emptyBucket(): Bucket {
  return { income: 0, projectedIncome: 0, projectedExpenses: 0, projectedDeposits: 0, expenses: 0, refundsMoved: 0, deposits: 0, contributionsOutsidePayslip: 0, cardSpent: 0, cardPaid: 0, cashChange: 0, cashFx: 0, pl: 0 };
}

function bucketMap(): { map: Map<string, Bucket>; touch: (key: string) => Bucket } {
  const map = new Map<string, Bucket>();
  return {
    map,
    touch: (key) => {
      const existing = map.get(key);
      if (existing) return existing;
      const fresh = emptyBucket();
      map.set(key, fresh);
      return fresh;
    },
  };
}

/** Payslip deductions counted as gastos (health, AFP commission, tax, fees): taken from gross pay. */
function payslipGastosLines(lines: readonly FlowCcExpenseLineRow[]): FlowCcExpenseLineRow[] {
  return lines.filter(
    (ln) => ln.source === "payslip" && lineAmount(ln).value > 0 && countsTowardGastosMes(ln, "split")
  );
}

/**
 * What one expense line adds to gasto del mes and to the card's charges, by the rules of the
 * gastos aggregation (`aggregateGastosFromLines`): null when it adds nothing. A mortgage-linked
 * payment counts its carrying as gasto (and, on a card, as a card charge); the amortización a card
 * paid is a card charge on the deposit's day ({@link mortgageCardAmortizationByKey}).
 */
function lineGastosParts(
  ln: FlowCcExpenseLineRow,
  mode: CcInstallmentGastosMode,
  unit: GastosUnit
): { gasto: number; card: number } | null {
  if (ln.nota_credito_role === "annulled_purchase" || ln.nota_credito_role === "matched_nota") return null;
  const amount = expenseLineGastosAmount(ln, unit);
  if (!(amount > 0 || isGastosRefundLine(ln))) return null;
  const onCard = ln.source === "cc";
  const link = splittableMortgageLinkOf(ln);
  if (link) {
    if (!mortgageLinkedLineCountsInMode(ln, mode)) return null;
    const carrying = mortgageLinkCarryingAmount(ln, link, unit);
    return { gasto: carrying, card: onCard ? carrying : 0 };
  }
  if (!countsTowardGastosMes(ln, mode)) return null;
  return { gasto: amount, card: onCard ? amount : 0 };
}

/**
 * What the linked refunds add to `refunds_moved`: each one's parts where they count, less the whole refund where its
 * money came. `keyOf` null = a line the rows leave out, as in the expenses.
 */
function eachRefundMoved(
  lines: readonly FlowCcExpenseLineRow[],
  mode: CcInstallmentGastosMode,
  unit: GastosUnit,
  keyOf: (line: FlowCcExpenseLineRow) => string | null,
  add: (key: string, amount: number) => void
): void {
  const count = (line: FlowCcExpenseLineRow, sign: number) => {
    const parts = gastosSumMonthForLine(line, mode) ? lineGastosParts(line, mode, unit) : null;
    const key = parts && keyOf(line);
    if (key) add(key, sign * parts.gasto);
  };
  for (const ln of lines) {
    if (!ln.spending_lines) continue;
    count(ln, -1);
    for (const part of ln.spending_lines) count(part, 1);
  }
}

/**
 * The amortización share of a mortgage payment a card paid, keyed (`keyOf`) on the depto payment
 * day — where the deposits count it — whatever the installment mode: the card charged it then,
 * even when a financing projection spreads the gasto over later months. Read from the card's own
 * line (a financing projection, `split_only`, re-presents the same charge), once per link.
 */
function mortgageCardAmortizationByKey(
  lines: readonly FlowCcExpenseLineRow[],
  unit: GastosUnit,
  keyOf: (deptoOccurredOn: string) => string
): Map<string, number> {
  const seen = new Set<string>();
  const out = new Map<string, number>();
  for (const ln of lines) {
    if (ln.source !== "cc") continue;
    const scope = ln.gastos_scope ?? "both";
    if (scope === "split_only" || scope === "excluded") continue;
    if (ln.line_role !== "purchase") continue;
    const link = splittableMortgageLinkOf(ln);
    if (!link) continue;
    const key = `${ln.purchase_key}|${link.deposit_movement_id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (!link.depto_occurred_on) {
      throw new Error(`mortgage expense deposit link without depto_occurred_on: ${ln.purchase_key}`);
    }
    const amortization = expenseLineGastosAmount(ln, unit) - mortgageLinkCarryingAmount(ln, link, unit);
    const bucket = keyOf(link.depto_occurred_on);
    out.set(bucket, (out.get(bucket) ?? 0) + amortization);
  }
  return out;
}

/** Account kinds a payslip's voluntary pension deduction is deposited into. */
const VOLUNTARY_PENSION_KINDS: ReadonlySet<string> = new Set(["apv"]);
/** How many months after its payslip's month a voluntary deduction's deposit may be credited. */
const VOLUNTARY_DEPOSIT_MONTHS_AFTER = 2;

/**
 * The savings deductions the overview counts. One into a payroll-funded account always counts. A
 * voluntary one (an APV) counts only with its deposit on file: a positive deposit event of exactly
 * its pesos on a voluntary pension account, from the payslip's month to two months after, each
 * event taken once (earliest first). Without that event the account's balance rose with no
 * deposit, so the money is already in its P/L, and counting the deduction as income would count
 * it twice.
 */
export function payslipSavingsCounted(
  savings: readonly PayslipSavingsLine[],
  deposits: readonly FlowsOverviewDepositRow[]
): PayslipSavingsLine[] {
  const candidates = deposits
    .filter((d) => VOLUNTARY_PENSION_KINDS.has(d.kind_slug) && d.amount_clp > 0)
    .sort((a, b) => a.occurred_on.localeCompare(b.occurred_on));
  const used = new Set<FlowsOverviewDepositRow>();
  const voluntary = savings
    .filter((l) => l.destination === "voluntary_account")
    .sort((a, b) => a.expense_month.localeCompare(b.expense_month) || a.payslip_id - b.payslip_id || a.position - b.position);
  const counted = new Set<PayslipSavingsLine>();
  for (const line of voluntary) {
    const pesos = lineValueIn(line, "clp"); // convention-ok: a deduction and its deposit are matched in the pesos both are recorded in
    if (pesos == null) throw new Error(`payslip ${line.payslip_id} line ${line.position}: its savings deduction has no pesos`);
    const last = addCalendarMonths(line.expense_month, VOLUNTARY_DEPOSIT_MONTHS_AFTER);
    const deposit = candidates.find((d) => {
      const ym = d.occurred_on.slice(0, 7);
      return !used.has(d) && ym >= line.expense_month && ym <= last && Math.abs(d.amount_clp - pesos) < 0.5;
    });
    if (!deposit) continue;
    used.add(deposit);
    counted.add(line);
  }
  return savings.filter((l) => l.destination === "payroll_account" || counted.has(l));
}

/**
 * A payslip's savings deduction: income that went straight into a deposit. Into an account only
 * payroll funds it is a deposit here too, and comes off what that account was credited outside
 * the payslip; into a voluntary account (an APV) the account's own deposit event already counts.
 */
function addPayslipSavings(bucket: Bucket, line: PayslipSavingsLine, unit: GastosUnit): void {
  const amount = lineValueIn(line, unit);
  if (amount == null) {
    throw new Error(`payslip ${line.payslip_id} line ${line.position}: its savings deduction has no value in ${unit}`);
  }
  bucket.income += amount;
  if (line.destination === "payroll_account") {
    bucket.deposits += amount;
    bucket.contributionsOutsidePayslip -= amount;
  }
}

function addDeposits(
  rows: readonly FlowsOverviewDepositRow[],
  checkingAccountIds: ReadonlySet<number>,
  touch: (key: string) => Bucket,
  keyOf: (occurredOn: string) => string
): void {
  for (const row of rows) {
    // A checking account's own events (a card payment's cash leg, a wire it received) are cash,
    // not deposits: they are in the cash change.
    if (checkingAccountIds.has(row.account_id)) continue;
    const amount = row.amount;
    const bucket = touch(keyOf(row.occurred_on));
    if (isPreTaxDepositRow(row)) {
      bucket.contributionsOutsidePayslip += amount;
    } else {
      bucket.deposits += amount;
    }
  }
}

/** The mortgage carrying leaves the property's deposit (it is a gasto; the P/L input adds it back). */
function subtractMortgageCarrying(carryingByKey: ReadonlyMap<string, number>, touch: (key: string) => Bucket): void {
  for (const [key, carrying] of carryingByKey) touch(key).deposits -= carrying;
}

/** Checking value on `ymd` from the per-day map; a day outside it is a caller bug. */
function checkingValueOn(byDay: ReadonlyMap<string, number>, ymd: string): number {
  const v = byDay.get(ymd);
  if (v == null) throw new Error(`flows overview: checking value not computed for ${ymd}`);
  return v;
}

// --- income ---------------------------------------------------------------------------------

/** The income chart's series: the payroll kinds, a gift, a tracked place's rent, the rest. */
type IncomeKindBucket = "salary" | "severance" | "parent_gift" | "rent" | "other";

function periodMonthFromYmd(ymd: string): string | null {
  const m = /^(\d{4}-\d{2})-\d{2}$/.exec(String(ymd ?? "").trim());
  return m ? m[1]! : null;
}

function incomeKindForMovement(income: FlowsOverviewIncome, movementId: number): string {
  return income.income_kind_by_movement_id[movementId] ?? "other";
}

function kindBucket(kind: string): IncomeKindBucket {
  return kind === "salary" || kind === "severance" || kind === "parent_gift" || kind === "rent" ? kind : "other";
}

function incomeLineAmount(
  line: { amount_clp: number; amount_usd: number | null; received_on: string; native?: { currency: string; amount: number } },
  unit: GastosUnit,
  what: string
): number {
  return requireFlowLegsInUnit(incomeLineLegs(line), line.received_on, unit, what);
}

/** A USD wire with no checking movement (the dollar contract): income on its own row. */
function usdSyntheticSalaryRows(income: FlowsOverviewIncome) {
  return income.work_earnings.filter(
    (row) => row.earning_type === "salary" && row.liquido_usd != null && row.movement_id == null
  );
}

function workEarningSalaryAmount(row: FlowsOverviewIncome["work_earnings"][number], unit: GastosUnit, day: string): number {
  return requireFlowLegsInUnit(
    { clp: Math.round(row.liquido_clp), usd: row.liquido_usd, native: "usd" },
    day,
    unit,
    `work earning ${row.id}`
  );
}

/** Which record an income leg is: a checking credit, a manual entry, or a dollar wire's payslip. */
type IncomeEntryRef = { source: "checking" | "manual" | "work_earning"; id: number; received_on: string };

/** Every income leg as (bucket key, kind, amount), keyed by `keyOf` of its date / month. */
function eachIncomeEntry(
  income: FlowsOverviewIncome,
  unit: GastosUnit,
  grain: "month" | "day",
  visit: (key: string, kind: IncomeKindBucket, amount: number, ref: IncomeEntryRef) => void
): void {
  for (const line of income.lines) {
    const kind = incomeKindForMovement(income, line.movement_id);
    let key: string | null;
    if (grain === "day") {
      key = line.received_on.slice(0, 10);
    } else {
      // Salary and severance on their payroll month; everything else on the month it arrived.
      const payrollMonth =
        kind === "salary" || kind === "severance"
          ? income.payroll_period_by_movement_id[line.movement_id]
          : undefined;
      key = payrollMonth ?? periodMonthFromYmd(line.received_on);
    }
    if (!key) continue;
    visit(key, kindBucket(kind), incomeLineAmount(line, unit, `checking income movement ${line.movement_id}`), {
      source: "checking",
      id: line.movement_id,
      received_on: line.received_on.slice(0, 10),
    });
  }
  for (const line of income.manual) {
    const key = grain === "day" ? line.received_on.slice(0, 10) : periodMonthFromYmd(line.received_on);
    if (!key) continue;
    visit(key, "other", incomeLineAmount(line, unit, `manual income entry ${line.id}`), {
      source: "manual",
      id: line.id,
      received_on: line.received_on.slice(0, 10),
    });
  }
  for (const row of usdSyntheticSalaryRows(income)) {
    const key =
      grain === "day"
        ? (row.wire_received_on ?? monthEndUtcYmd(row.period_month)).slice(0, 10)
        : row.period_month;
    const day = (row.wire_received_on ?? monthEndUtcYmd(row.period_month)).slice(0, 10);
    visit(key, "salary", workEarningSalaryAmount(row, unit, day), { source: "work_earning", id: row.id, received_on: day });
  }
}

type IncomeKindTotals = Record<IncomeKindBucket, number> & { line_count: number };

/**
 * Income per bucket and kind: each kind is summed, then rounded to the unit's minor digits (the
 * income page's month rows and day points). `line_count` counts the legs.
 */
function incomeKindTotals(
  income: FlowsOverviewIncome,
  unit: GastosUnit,
  grain: "month" | "day"
): Map<string, IncomeKindTotals> {
  const byKey = new Map<string, IncomeKindTotals>();
  eachIncomeEntry(income, unit, grain, (key, kind, amount) => {
    let b = byKey.get(key);
    if (!b) {
      b = { salary: 0, severance: 0, parent_gift: 0, rent: 0, other: 0, line_count: 0 };
      byKey.set(key, b);
    }
    b[kind] += amount;
    b.line_count += 1;
  });
  const round = (v: number) => roundToCurrency(v, unit);
  for (const b of byKey.values()) {
    b.salary = round(b.salary);
    b.severance = round(b.severance);
    b.parent_gift = round(b.parent_gift);
    b.rent = round(b.rent);
    b.other = round(b.other);
  }
  return byKey;
}

function incomeKindSum(b: IncomeKindTotals): number {
  return b.salary + b.severance + b.parent_gift + b.rent + b.other;
}

/** Income per bucket: the rounded kinds added. */
function incomeTotals(
  income: FlowsOverviewIncome,
  unit: GastosUnit,
  grain: "month" | "day"
): Map<string, number> {
  const out = new Map<string, number>();
  for (const [key, b] of incomeKindTotals(income, unit, grain)) out.set(key, incomeKindSum(b));
  return out;
}

/** One income month row (amounts in the aggregates' unit, rounded to its minor digits). */
export type FlowsIncomeMonthRow = {
  period_month: string;
  as_of_date: string;
  salary: number;
  severance: number;
  parent_gift: number;
  rent: number;
  other: number;
  total: number;
  line_count: number;
  cumulative: number;
  /** The month's legs, newest first: what `line_count` counts and the kinds sum. */
  lines: FlowsIncomeMonthLine[];
};

/** One income leg of a month row: the record it is, its kind, and its amount in the aggregates' unit. */
export type FlowsIncomeMonthLine = IncomeEntryRef & { income_kind: IncomeKindBucket; amount: number };

/** One income chart point (a month-end or a day). */
export type FlowsIncomeChartPoint = {
  as_of_date: string;
  salary: number;
  severance: number;
  parent_gift: number;
  rent: number;
  other: number;
  total: number;
};

/**
 * The income page's figures in the unit, from the same legs and rounding as the overview's
 * income (`incomeKindTotals`): month rows oldest first, carried through Chile today with zero
 * months after the last arrival (salary and severance on their payroll month); day points by
 * arrival date, days carrying income only; the full-history total.
 */
export type FlowsIncomeAggregates = {
  unit: GastosUnit;
  months: FlowsIncomeMonthRow[];
  days: FlowsIncomeChartPoint[];
  total: number;
};

export function buildFlowsIncomeAggregates(
  income: FlowsOverviewIncome,
  unit: GastosUnit,
  todayYmd: string = chileCalendarTodayYmd()
): FlowsIncomeAggregates {
  const byMonth = incomeKindTotals(income, unit, "month");
  const linesByMonth = new Map<string, FlowsIncomeMonthLine[]>();
  eachIncomeEntry(income, unit, "month", (key, income_kind, amount, ref) => {
    const list = linesByMonth.get(key) ?? [];
    list.push({ ...ref, income_kind, amount: roundToCurrency(amount, unit) });
    linesByMonth.set(key, list);
  });
  for (const list of linesByMonth.values()) {
    list.sort((a, b) => b.received_on.localeCompare(a.received_on) || (a.source === "checking" && b.source === "checking" ? compareSameDay(b.id, a.id) : a.source.localeCompare(b.source) || b.amount - a.amount || b.id - a.id));
  }
  const monthsAsc = [...byMonth.keys()].sort(ymCompare);
  const months: FlowsIncomeMonthRow[] = [];
  let running = 0;
  for (const ym of monthsAsc) {
    const b = byMonth.get(ym)!;
    const total = roundToCurrency(incomeKindSum(b), unit);
    running += total;
    months.push({
      period_month: ym,
      as_of_date: monthEndUtcYmd(ym),
      salary: b.salary,
      severance: b.severance,
      parent_gift: b.parent_gift,
      rent: b.rent,
      other: b.other,
      total,
      line_count: b.line_count,
      cumulative: roundToCurrency(running, unit),
      lines: linesByMonth.get(ym) ?? [],
    });
  }
  const total = running;
  const todayYm = todayYmd.slice(0, 7);
  if (monthsAsc.length > 0) {
    for (
      let ym = addCalendarMonths(monthsAsc[monthsAsc.length - 1]!, 1);
      ymCompare(ym, todayYm) <= 0;
      ym = addCalendarMonths(ym, 1)
    ) {
      months.push({
        period_month: ym,
        as_of_date: monthEndUtcYmd(ym),
        salary: 0,
        severance: 0,
        parent_gift: 0,
        rent: 0,
        other: 0,
        total: 0,
        line_count: 0,
        cumulative: roundToCurrency(running, unit),
        lines: [],
      });
    }
  }
  const byDay = incomeKindTotals(income, unit, "day");
  const days: FlowsIncomeChartPoint[] = [...byDay.keys()].sort().map((day) => {
    const b = byDay.get(day)!;
    return {
      as_of_date: day,
      salary: b.salary,
      severance: b.severance,
      parent_gift: b.parent_gift,
      rent: b.rent,
      other: b.other,
      total: roundToCurrency(incomeKindSum(b), unit),
    };
  });
  return { unit, months, days, total: roundToCurrency(total, unit) };
}

// --- rows -----------------------------------------------------------------------------------

/** The derived fields from the base legs (see the module comment). */
export function derivedFlowsOverviewFields(p: {
  income: number;
  expenses: number;
  refunds_moved: number;
  deposits: number;
  contributions_outside_payslip: number;
  card_spent: number;
  card_paid: number;
  cash_change: number;
  cash_fx: number;
  pl: number;
  projected_income: number;
  projected_expenses: number;
  projected_deposits: number;
}): FlowsOverviewTotals {
  const savings = p.income - p.expenses;
  const expectedIncome = p.income + p.projected_income;
  const expectedExpenses = p.expenses + p.projected_expenses;
  return {
    income: p.income,
    expenses: p.expenses,
    savings,
    refunds_moved: p.refunds_moved,
    deposits: p.deposits,
    contributions_outside_payslip: p.contributions_outside_payslip,
    card_spent: p.card_spent,
    card_paid: p.card_paid,
    card_net: p.card_spent - p.card_paid,
    cash_change: p.cash_change,
    cash_fx: p.cash_fx,
    cash_unexplained: p.cash_change - (savings + p.refunds_moved - p.deposits + p.card_spent - p.card_paid + p.cash_fx),
    pl: p.pl,
    investments_change: p.deposits + p.contributions_outside_payslip + p.pl,
    net_worth_change: savings + p.refunds_moved + p.contributions_outside_payslip + p.pl + p.cash_fx,
    projected_income: p.projected_income,
    projected_expenses: p.projected_expenses,
    projected_deposits: p.projected_deposits,
    expected_income: expectedIncome,
    expected_expenses: expectedExpenses,
    expected_savings: expectedIncome - expectedExpenses,
    expected_deposits: p.deposits + p.projected_deposits,
  };
}

function rowFromBucket(periodKey: string, asOfDate: string, b: Bucket, unit: GastosUnit): FlowsOverviewRow {
  const round = (v: number) => roundToCurrency(v, unit);
  return {
    period_month: periodKey,
    as_of_date: asOfDate,
    ...derivedFlowsOverviewFields({
      income: round(b.income),
      expenses: round(b.expenses),
      // Between two rounded figures, so the cash and net worth rows stay where they were (a month's dollar row to
      // the cent: its expenses come rounded).
      refunds_moved: round(round(b.expenses) - round(b.expenses - b.refundsMoved)),
      deposits: round(b.deposits),
      contributions_outside_payslip: round(b.contributionsOutsidePayslip),
      card_spent: round(b.cardSpent),
      card_paid: round(b.cardPaid),
      cash_change: round(b.cashChange),
      cash_fx: round(b.cashFx),
      pl: round(b.pl),
      projected_income: round(b.projectedIncome),
      projected_expenses: round(b.projectedExpenses),
      projected_deposits: round(b.projectedDeposits),
    }),
  };
}

function latestNonEmptyGastosMonth(byMonth: readonly FlowsOverviewGastosMonth[]): string | null {
  let latest: string | null = null;
  for (const row of byMonth) {
    if (row.gastos_real_mes !== 0 && (latest == null || row.period_month > latest)) {
      latest = row.period_month;
    }
  }
  return latest;
}

export type FlowsOverviewMonthInputs = {
  income: FlowsOverviewIncome;
  lines: readonly FlowCcExpenseLineRow[];
  /** The payslips' savings deductions that count (`payslipSavingsCounted`). */
  payslipSavings: readonly PayslipSavingsLine[];
  gastosByMonth: readonly FlowsOverviewGastosMonth[];
  deposits: readonly FlowsOverviewDepositRow[];
  plMonthly: readonly PlPoint[];
  checkingAccountIds: ReadonlySet<number>;
  cardPayments: readonly FlowsOverviewCardPayment[];
  /**
   * The checking accounts' value in the unit per Chile day; must hold every month-end from the
   * month before the first row through the last, and today.
   */
  checkingValueByDay: ReadonlyMap<string, number>;
  /** The checking accounts' fx leg per Chile day in the unit (`checkingCashByDay`); a day not listed moved nothing. */
  cashFxByDay: ReadonlyMap<string, number>;
  /** What the month in progress is still expected to receive, in the unit (the sums of the projection's salaries). */
  projection?: { income: number; expenses: number; deposits: number } | null;
};

/** Month rows, oldest first, through Chile today (future cuota months stay on the expenses page). */
export function aggregateFlowsOverviewMonths(
  inputs: FlowsOverviewMonthInputs,
  installmentMode: CcInstallmentGastosMode,
  unit: GastosUnit,
  todayYmd: string
): FlowsOverviewRow[] {
  const todayYm = todayYmd.slice(0, 7);
  const { map: byMonth, touch } = bucketMap();

  const incomeByMonth = incomeTotals(inputs.income, unit, "month");
  const incomeMonths = [...incomeByMonth.keys()].sort(ymCompare);
  for (const ym of incomeMonths) touch(ym).income += incomeByMonth.get(ym)!;
  // The income page carries its months through today (zero months after the last arrival).
  if (incomeMonths.length > 0) {
    for (
      let ym = addCalendarMonths(incomeMonths[incomeMonths.length - 1]!, 1);
      ymCompare(ym, todayYm) <= 0;
      ym = addCalendarMonths(ym, 1)
    ) {
      touch(ym);
    }
  }

  // The month a linked refund's money came is in, though its spending went to another month.
  const latestGastosMonth = [
    latestNonEmptyGastosMonth(inputs.gastosByMonth),
    ...inputs.lines.flatMap((l) => (l.spending_lines ? [l.expense_month] : [])),
  ].reduce((latest, ym) => (ym != null && (latest == null || ym > latest) ? ym : latest), null);
  for (const row of inputs.gastosByMonth) {
    if (latestGastosMonth != null && row.period_month > latestGastosMonth) continue;
    touch(row.period_month).expenses += row.gastos_mes;
  }
  // Payroll deductions never reached the account: income here is the net pay received plus them.
  // The ones counted as gastos are in expenses, so savings does not count them twice; the ones
  // that are saving are deposits.
  for (const ln of payslipGastosLines(inputs.lines)) {
    if (latestGastosMonth != null && ln.expense_month > latestGastosMonth) continue;
    touch(ln.expense_month).income += expenseLineGastosAmount(ln, unit);
  }
  for (const ln of inputs.payslipSavings) {
    if (latestGastosMonth != null && ln.expense_month > latestGastosMonth) continue;
    addPayslipSavings(touch(ln.expense_month), ln, unit);
  }
  for (const ln of inputs.lines) {
    if (ln.source !== "cc") continue;
    const month = gastosSumMonthForLine(ln, installmentMode);
    if (!month) continue;
    if (latestGastosMonth != null && month > latestGastosMonth) continue;
    const parts = lineGastosParts(ln, installmentMode, unit);
    if (parts && parts.card !== 0) touch(month).cardSpent += parts.card;
  }
  eachRefundMoved(
    inputs.lines,
    installmentMode,
    unit,
    (ln) => gastosSumMonthForLine(ln, installmentMode),
    (month, amount) => (touch(month).refundsMoved += amount)
  );

  addDeposits(inputs.deposits, inputs.checkingAccountIds, touch, (d) => d.slice(0, 7));
  subtractMortgageCarrying(
    sumMortgageCarryingBy(mortgageCarryingEvents(inputs.lines, unit), (d) => d.slice(0, 7)),
    touch
  );
  for (const [month, amortization] of mortgageCardAmortizationByKey(inputs.lines, unit, (d) => d.slice(0, 7))) {
    touch(month).cardSpent += amortization;
  }
  for (const p of inputs.cardPayments) touch(p.occurred_on.slice(0, 7)).cardPaid += p.amount;

  for (const point of inputs.plMonthly) touch(point.as_of_date.slice(0, 7)).pl += point.total;
  // The month's fx leg is its days' (the day map ends today, like the cash change's window).
  for (const [day, fx] of inputs.cashFxByDay) if (fx !== 0) touch(day.slice(0, 7)).cashFx += fx;

  if (inputs.projection) {
    const current = touch(todayYm);
    current.projectedIncome += inputs.projection.income;
    current.projectedExpenses += inputs.projection.expenses;
    current.projectedDeposits += inputs.projection.deposits;
  }

  const months = [...byMonth.keys()].sort(ymCompare);
  if (months.length === 0) return [];
  const lastDataYm = months[months.length - 1]!;
  const last = ymCompare(lastDataYm, todayYm) > 0 ? todayYm : lastDataYm;
  const rows: FlowsOverviewRow[] = [];
  for (let ym = months[0]!; ymCompare(ym, last) <= 0; ym = addCalendarMonths(ym, 1)) {
    const bucket = byMonth.get(ym) ?? emptyBucket();
    const endYmd = ymCompare(ym, todayYm) === 0 ? todayYmd : monthEndUtcYmd(ym);
    const startYmd = monthEndUtcYmd(addCalendarMonths(ym, -1));
    bucket.cashChange =
      checkingValueOn(inputs.checkingValueByDay, endYmd) - checkingValueOn(inputs.checkingValueByDay, startYmd);
    rows.push(rowFromBucket(ym, monthEndUtcYmd(ym), bucket, unit));
  }
  return rows;
}


/**
 * The calendar day a gastos line lands on: one-shots on the day the money moved (`purchase_on`
 * for card lines, `occurred_on` otherwise), cuotas on their facturación's pay-by, a linked refund's
 * part with the line it counts with.
 */
function gastosDayForLine(line: FlowCcExpenseLineRow, payByIso: Record<string, string> | undefined): string | null {
  if (line.share_of) return gastosDayForLine(line.share_of.line, payByIso);
  if (line.line_role === "installment_cuota") {
    return payByIso?.[`${line.account_id}|${line.billing_month}`] ?? null;
  }
  if (line.source === "cc") {
    if (!line.purchase_on) {
      throw new Error(`gastos Diario: credit-card line ${line.statement_line_id} has no purchase_on`);
    }
    return line.purchase_on.slice(0, 10);
  }
  return line.occurred_on ? line.occurred_on.slice(0, 10) : null;
}


export type FlowsOverviewDayInputs = {
  income: FlowsOverviewIncome;
  lines: readonly FlowCcExpenseLineRow[];
  /** The payslips' savings deductions that count (`payslipSavingsCounted`). */
  payslipSavings: readonly PayslipSavingsLine[];
  cuotaPayByIso: Record<string, string> | undefined;
  deposits: readonly FlowsOverviewDepositRow[];
  plDaily: readonly PlPoint[];
  checkingAccountIds: ReadonlySet<number>;
  cardPayments: readonly FlowsOverviewCardPayment[];
  /** The checking accounts' value in the unit per Chile day, contiguous: each day after the first carries its change. */
  checkingValueByDay: ReadonlyMap<string, number>;
  /** The checking accounts' fx leg per Chile day in the unit (`checkingCashByDay`); a day not listed moved nothing. */
  cashFxByDay: ReadonlyMap<string, number>;
};

/**
 * Day rows (Diario): the day grain of {@link aggregateFlowsOverviewMonths}. Income on the day it
 * arrived (not payroll-month attribution: a payslip's deductions too, so a month's day rows need
 * not add up to its month row when the pay arrives after the month), expenses on
 * {@link gastosDayForLine}, deposits and card
 * payments on the event day, P/L from the per-day series, cash from the ledger's day change. Only
 * days that carry something.
 */
export function aggregateFlowsOverviewDays(
  inputs: FlowsOverviewDayInputs,
  installmentMode: CcInstallmentGastosMode,
  unit: GastosUnit
): FlowsOverviewRow[] {
  const { map: byDay, touch } = bucketMap();

  for (const [day, amount] of incomeTotals(inputs.income, unit, "day")) touch(day).income += amount;
  for (const ln of payslipGastosLines(inputs.lines)) {
    const day = gastosDayForLine(ln, inputs.cuotaPayByIso);
    if (day) touch(day).income += expenseLineGastosAmount(ln, unit);
  }
  // On the day the pay reached the account, like the payslip's expense lines.
  for (const ln of inputs.payslipSavings) addPayslipSavings(touch(ln.occurred_on.slice(0, 10)), ln, unit);

  const eachCounted = (lines: readonly FlowCcExpenseLineRow[], add: (b: Bucket, parts: { gasto: number; card: number }) => void) => {
    for (const ln of lines) {
      const parts = gastosSumMonthForLine(ln, installmentMode) ? lineGastosParts(ln, installmentMode, unit) : null;
      const day = parts && gastosDayForLine(ln, inputs.cuotaPayByIso);
      if (day) add(touch(day), parts);
    }
  };
  eachCounted(spendingLines(inputs.lines), (b, parts) => (b.expenses += parts.gasto));
  // What the cards charged moves with the money: a linked refund on its own day.
  eachCounted(inputs.lines, (b, parts) => (b.cardSpent += parts.card));
  eachRefundMoved(
    inputs.lines,
    installmentMode,
    unit,
    (ln) => gastosDayForLine(ln, inputs.cuotaPayByIso),
    (day, amount) => (touch(day).refundsMoved += amount)
  );

  addDeposits(inputs.deposits, inputs.checkingAccountIds, touch, (d) => d.slice(0, 10));
  subtractMortgageCarrying(
    sumMortgageCarryingBy(mortgageCarryingEvents(inputs.lines, unit), (d) => d.slice(0, 10)),
    touch
  );
  for (const [day, amortization] of mortgageCardAmortizationByKey(inputs.lines, unit, (d) => d.slice(0, 10))) {
    touch(day).cardSpent += amortization;
  }
  for (const p of inputs.cardPayments) touch(p.occurred_on.slice(0, 10)).cardPaid += p.amount;

  for (const point of inputs.plDaily) touch(point.as_of_date).pl += point.total;
  for (const [day, fx] of inputs.cashFxByDay) if (fx !== 0) touch(day).cashFx += fx;

  let prevDay: string | null = null;
  for (const day of [...inputs.checkingValueByDay.keys()].sort()) {
    if (prevDay != null) {
      if (chileCalendarAddDays(prevDay, 1) !== day) {
        throw new Error(`flows overview: checking value days not contiguous (${prevDay} → ${day})`);
      }
      const change = inputs.checkingValueByDay.get(day)! - inputs.checkingValueByDay.get(prevDay)!;
      if (change !== 0) touch(day).cashChange += change;
    }
    prevDay = day;
  }

  return [...byDay.keys()]
    .sort((a, b) => a.localeCompare(b))
    .map((day) => rowFromBucket(day, day, byDay.get(day)!, unit));
}

/** Σ of rows (unrounded beyond the rows' own rounding); the derived fields re-derived from the sums. */
export function flowsOverviewTotals(rows: readonly FlowsOverviewRow[]): FlowsOverviewTotals {
  const t = {
    income: 0, expenses: 0, refunds_moved: 0, deposits: 0, contributions_outside_payslip: 0, card_spent: 0, card_paid: 0, cash_change: 0, cash_fx: 0, pl: 0,
    projected_income: 0, projected_expenses: 0, projected_deposits: 0,
  };
  for (const row of rows) {
    t.income += row.income;
    t.expenses += row.expenses;
    t.refunds_moved += row.refunds_moved;
    t.deposits += row.deposits;
    t.contributions_outside_payslip += row.contributions_outside_payslip;
    t.card_spent += row.card_spent;
    t.card_paid += row.card_paid;
    t.cash_change += row.cash_change;
    t.cash_fx += row.cash_fx;
    t.pl += row.pl;
    t.projected_income += row.projected_income;
    t.projected_expenses += row.projected_expenses;
    t.projected_deposits += row.projected_deposits;
  }
  return derivedFlowsOverviewFields(t);
}

/**
 * The row of the month in progress and the Σ of each trailing window (zeros when none). A window
 * of n > 1 months is the month in progress and the n − 1 whole months before it; the 1-month
 * window is the last whole month (the month before the one in progress), since the month in
 * progress is already its own column. A window's `period_month` is its last month.
 */
export function flowsOverviewRecent(
  months: readonly FlowsOverviewRow[],
  todayYmd: string
): FlowsOverviewPayload["recent"] {
  const currentYm = todayYmd.slice(0, 7);
  const currentMonth =
    months.find((r) => r.period_month === currentYm) ?? {
      period_month: currentYm,
      as_of_date: monthEndUtcYmd(currentYm),
      ...flowsOverviewTotals([]),
    };
  const trailing = FLOWS_OVERVIEW_TRAILING_MONTHS.map((n): FlowsOverviewTrailingWindow => {
    const lastYm = n === 1 ? addCalendarMonths(currentYm, -1) : currentYm;
    const firstYm = addCalendarMonths(lastYm, -(n - 1));
    const window = months.filter(
      (r) => ymCompare(r.period_month, firstYm) >= 0 && ymCompare(r.period_month, lastYm) <= 0
    );
    return {
      months: n,
      row: { period_month: lastYm, as_of_date: monthEndUtcYmd(lastYm), ...flowsOverviewTotals(window) },
    };
  });
  return { current_month: { ...currentMonth }, trailing };
}

/**
 * The month in progress' projection in the unit: a peso item's figures as a peso income credit of
 * today reads (`incomeLineLegs`: dollars at the buy rate on or before today, other units at the mid),
 * an item in another currency (a US pay, in dollars) as a flow of today in that currency
 * (`convertFlow`); each rounded to the unit's coin.
 */
function incomeProjectionInUnit(
  projection: IncomeProjection | null,
  unit: GastosUnit,
  todayYmd: string
): FlowsOverviewIncomeProjection | null {
  if (!projection) return null;
  const inUnit = (value: number, currency: string, what: string) =>
    roundToCurrency(
      isHomeCurrency(currency)
        ? requireFlowLegsInUnit(incomeLineLegs({ amount_clp: value, amount_usd: null, received_on: todayYmd }), todayYmd, unit, `income projection ${what}`)
        : convertFlow(value, currency, unit, todayYmd),
      unit
    );
  return {
    period_month: projection.period_month,
    salaries: projection.items.map((item) => ({
      jurisdiction: item.jurisdiction,
      regime_id: item.regime_id,
      regime_ids: item.regime_ids,
      employer_name: item.employer_name,
      display_name: item.display_name,
      expected_on: item.expected_on,
      currency: item.currency,
      days_paid: item.jurisdiction === "cl" ? item.payslip.days_paid : null,
      segments: item.jurisdiction === "cl" ? item.payslip.segments : null,
      late: item.late,
      net_received: item.net_received,
      received: item.received,
      gross: inUnit(item.gross, item.currency, "gross"),
      deductions: inUnit(item.deductions, item.currency, "deductions"),
      net: inUnit(item.net, item.currency, "net"),
      income: inUnit(item.income, item.currency, "income"),
      expenses: inUnit(item.expenses, item.currency, "expenses"),
      deposits: inUnit(item.deposits, item.currency, "deposits"),
    })),
    errors: projection.errors.map((e) => ({ regime_id: e.regime_id, employer_name: e.employer_name, display_name: e.display_name, code: e.code, message: e.message })),
  };
}

// --- payload + cache ------------------------------------------------------------------------

/**
 * The expensive non-market inputs: income, expense lines (+ pay-by map), the gastos view months,
 * the deposit rows and the card payments out of checking. Cached apart from the payload
 * (`flows.overview.inputs|`) so a live-quote tick, which only moves the P/L and the dollar
 * account's value, does not rebuild them.
 */
type OverviewSourceInputs = {
  income: FlowsOverviewIncome;
  lines: FlowCcExpenseLineRow[];
  payslipSavings: PayslipSavingsLine[];
  cuotaPayByIso: Record<string, string> | undefined;
  /** The deposit rows per unit, built on first use (`depositsInUnit`). */
  depositsByUnit: Map<string, FlowsOverviewDepositRow[]>;
  checkingAccountIds: number[];
  cardPayments: CardPaymentFromChecking[];
  gastosByMonthByUnitMode: Map<string, FlowsOverviewGastosMonth[]>;
};

function overviewSourceInputs(): OverviewSourceInputs {
  syncFlowsInputsWithLiveUsdRates();
  return getAggregationCached(cacheKeyFlowsInputs(""), () => {
    const accountIds = listCreditCardMasterAccountIds();
    const lines = cachedFlowsExpenseLines();
    const checkingAccountIds = accountIdsUnderCheckingAccounts();
    return {
      income: buildFlowsCheckingIncomePayload(),
      lines,
      payslipSavings: loadPayslipSavingsLines(),
      cuotaPayByIso: accountIds.length > 0 ? cuotaPayByIsoByAccountBillingMonth(accountIds) : undefined,
      depositsByUnit: new Map(),
      checkingAccountIds,
      cardPayments: loadCardPaymentsFromChecking(checkingAccountIds, accountIds),
      gastosByMonthByUnitMode: new Map(),
    };
  });
}

/** The finalized expense lines the overview reads (`flowsMortgageCarrying.ts` holds the cache). */
export { cachedFlowsExpenseLines };

/** The income the overview counts (checking credits, manual entries, their kinds), from the cached inputs. */
export function cachedFlowsIncome(): FlowsOverviewIncome {
  return overviewSourceInputs().income;
}

/** The deposit rows in `unit`, each event at its own day's rate (built once per unit). */
function depositsInUnit(src: OverviewSourceInputs, unit: GastosUnit): FlowsOverviewDepositRow[] {
  const cached = src.depositsByUnit.get(unit);
  if (cached) return cached;
  const rows = flowDepositRowsInUnit(unit);
  src.depositsByUnit.set(unit, rows);
  return rows;
}

function gastosByMonth(
  src: OverviewSourceInputs,
  unit: GastosUnit,
  mode: CcInstallmentGastosMode
): FlowsOverviewGastosMonth[] {
  const key = `${unit}|${mode}`;
  const cached = src.gastosByMonthByUnitMode.get(key);
  if (cached) return cached;
  const rows = gastosMonthRows(src.lines, mode, unit);
  src.gastosByMonthByUnitMode.set(key, rows);
  return rows;
}

/**
 * The month-end before the earliest month any leg can open a row on (the month rows' first cash
 * change reads it), never after today.
 */
function checkingGridStart(
  src: OverviewSourceInputs,
  deposits: readonly FlowsOverviewDepositRow[],
  gastosMonths: readonly FlowsOverviewGastosMonth[],
  plMonthly: readonly PlPoint[],
  todayYmd: string
): string {
  let earliestYm = todayYmd.slice(0, 7);
  const consider = (ym: string | null | undefined) => {
    if (ym && /^\d{4}-\d{2}$/.test(ym) && ymCompare(ym, earliestYm) < 0) earliestYm = ym;
  };
  eachIncomeEntry(src.income, "clp", "month", (key) => consider(key));
  for (const row of gastosMonths) consider(row.period_month);
  for (const ln of payslipGastosLines(src.lines)) consider(ln.expense_month);
  for (const ln of src.payslipSavings) consider(ln.expense_month);
  for (const ln of src.lines) if (ln.source === "cc") consider(ln.expense_month);
  for (const row of deposits) consider(row.occurred_on.slice(0, 7));
  for (const p of src.cardPayments) consider(p.occurred_on.slice(0, 7));
  for (const point of plMonthly) consider(point.as_of_date.slice(0, 7));
  return monthEndUtcYmd(addCalendarMonths(earliestYm, -1));
}

export function cacheKeyFlowsOverview(unit: GastosUnit, mode: CcInstallmentGastosMode, days: number | null): string {
  return cacheKeyFlowsOverviewPayload(`${unit}|${mode}|${days ?? "m"}`);
}

/** @heavy First build reads every expense line, income line, deposit event and checking mark; cached after. */
export function buildFlowsOverviewPayload(
  unit: GastosUnit,
  installmentMode: CcInstallmentGastosMode,
  days: number | null
): FlowsOverviewPayload {
  return getAggregationCached(cacheKeyFlowsOverview(unit, installmentMode, days), () => {
    const today = chileCalendarTodayYmd();
    const src = overviewSourceInputs();
    const gastosMonths = gastosByMonth(src, unit, installmentMode);
    const deposits = depositsInUnit(src, unit);
    const payslipSavings = payslipSavingsCounted(src.payslipSavings, deposits);
    const checkingAccountIds = new Set(src.checkingAccountIds);
    const carrying = cachedMortgageCarryingEvents(unit);
    const plMonthly = buildFlowsPlChartMonthly(unit, carrying).map((p) => ({ as_of_date: p.as_of_date, total: p.total }));
    const cash = checkingCashByDay(
      src.checkingAccountIds,
      checkingGridStart(src, deposits, gastosMonths, plMonthly, today),
      today,
      unit
    );
    const cardPayments = src.cardPayments.map((p) => ({ occurred_on: p.occurred_on, amount: cardPaymentInUnit(p, unit) }));
    const incomeProjection = incomeProjectionInUnit(currentMonthIncomeProjection(today, src.income.lines), unit, today);
    const projection = incomeProjection
      ? incomeProjection.salaries.reduce(
          (sum, s) => ({ income: sum.income + s.income, expenses: sum.expenses + s.expenses, deposits: sum.deposits + s.deposits }),
          { income: 0, expenses: 0, deposits: 0 }
        )
      : null;
    const months = aggregateFlowsOverviewMonths(
      {
        income: src.income,
        lines: src.lines,
        payslipSavings,
        gastosByMonth: gastosMonths,
        deposits,
        plMonthly,
        checkingAccountIds,
        cardPayments,
        checkingValueByDay: cash.value,
        cashFxByDay: cash.fx,
        projection,
      },
      installmentMode,
      unit,
      today
    );
    let dayRows: FlowsOverviewRow[] | null = null;
    if (days != null) {
      const all = aggregateFlowsOverviewDays(
        {
          income: src.income,
          lines: src.lines,
          payslipSavings,
          cuotaPayByIso: src.cuotaPayByIso,
          deposits,
          plDaily: buildFlowsPlDailyChartSeries(unit, days, carrying).map((p) => ({ as_of_date: p.as_of_date, total: p.total })),
          checkingAccountIds,
          cardPayments,
          checkingValueByDay: cash.value,
          cashFxByDay: cash.fx,
        },
        installmentMode,
        unit
      );
      const windowStart = days > 0 ? chileCalendarAddDays(today, -(days - 1)) : null;
      dayRows = windowStart ? all.filter((r) => r.as_of_date >= windowStart) : all;
    }
    return {
      schema_version: DTO_SCHEMA_VERSIONS.flows_overview,
      unit,
      installment_mode: installmentMode,
      months,
      totals: flowsOverviewTotals(months),
      recent: flowsOverviewRecent(months, today),
      income_projection: incomeProjection,
      days: dayRows,
    };
  });
}
