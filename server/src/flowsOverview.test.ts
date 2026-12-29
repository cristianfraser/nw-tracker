import { foreignCashBalanceAt } from "./foreignCashAccounts.js";
import { describe, expect, it } from "vitest";
import { accountMarkClpAtYmd } from "./accountMarkClpAtYmd.js";
import { chileCalendarAddDays, chileCalendarTodayYmd } from "./chileDate.js";
import { listForeignCheckingAccountIds } from "./checkingCartolaLoaders.js";
import type { FlowCcExpenseLineRow } from "./flowsExpenses.js";
import { checkingCashByDay } from "./flowsOverviewCash.js";
import { accountIdsUnderCheckingAccounts } from "./movementBalanceCashAccounts.js";
import { convertValue } from "./valueConvert.js";
import { buildFlowsDepositsResponse } from "./flowsDeposits.js";
import { roundToCurrency } from "./displayUnits.js";
import { cachedMortgageCarryingEvents } from "./flowsMortgageCarrying.js";
import { buildFlowsPlPayload } from "./flowsPl.js";
import {
  aggregateFlowsOverviewDays,
  aggregateFlowsOverviewMonths,
  payslipSavingsCounted,
  buildFlowsIncomeAggregates,
  buildFlowsOverviewPayload,
  flowsOverviewRecent,
  flowsOverviewTotals,
  type FlowsOverviewDepositRow,
  type FlowsOverviewIncome,
  type FlowsOverviewMonthInputs,
  type FlowsOverviewPayload,
} from "./flowsOverview.js";
import { addCalendarMonths } from "nw-tracker-contracts";
import { withRefundPurchases } from "./cardRefundLinks.js";
import type { ExpenseLineShaped } from "./expenseLineTypes.js";
import { gastosMonthRows } from "./flowsExpensesGastos.js";
import { lineMoneyFromBuilderFields, lineValueIn } from "./lineMoney.js";
import { loadPayslipSavingsLines, type PayslipSavingsLine } from "./payslipExpenseLines.js";
import { monthEndUtcYmd } from "./calendarMonth.js";
import { incomeLineLegs } from "./flowsCheckingInflows.js";
import { requireFlowLegsInUnit } from "./flowLegs.js";
import { createIncomeRegime, deleteIncomeRegime, regimeDaysPaid, regimePensionFunds, regimeSalaryPayslipsOfMonth, simulatePayslipGroup } from "./incomeRegimes.js";

const TODAY = "2024-04-15";
const CHECKING_ID = 20;
const CHECKING = new Set([CHECKING_ID]);

/** Checking value per day over `from..TODAY`: `steps` sets the value from that day on. */
function checkingValue(steps: Record<string, number> = {}, from = "2023-12-01"): Map<string, number> {
  const out = new Map<string, number>();
  let value = 0;
  for (let d = from; d <= TODAY; d = chileCalendarAddDays(d, 1)) {
    if (steps[d] != null) value = steps[d]!;
    out.set(d, value);
  }
  return out;
}

/** A finished line: its money as the «line money» step writes it from the builder fields. */
function mortgageLine(overrides: Partial<FlowCcExpenseLineRow> = {}): FlowCcExpenseLineRow {
  const l = {
    source: "checking",
    statement_line_id: 1,
    account_id: 10,
    expense_month: "2024-03",
    billing_month: "2024-03",
    purchase_month: "2024-03",
    line_role: "purchase",
    occurred_on: "2024-03-11",
    purchase_on: "2024-03-11",
    statement_date: "",
    amount_clp: 1_000_000,
    amount_usd_at_expense: null,
    merchant: "TOKU METLIFE",
    merchant_key: "TOKU METLIFE",
    category_slug: "deposits",
    category_unique: true,
    installment_flag: 0,
    nro_cuota_current: null,
    nro_cuota_total: null,
    purchase_key: "checking-cartola:10:2024-03:2024-03-11:1000000:1",
    purchase_notes: "",
    big_group_slug: null,
    origin_label: "Cuenta corriente",
    expense_deposit_links: [
      {
        deposit_movement_id: 99,
        payment_clp: 1_000_000,
        amortization_clp: 600_000,
        carrying_clp: 400_000,
        depto_cuota: "7",
        depto_occurred_on: "2024-03-11",
        link_source: "auto",
      },
    ],
    ...overrides,
  } as FlowCcExpenseLineRow;
  return { ...l, ...lineMoneyFromBuilderFields(l) };
}

function incomePayload(): FlowsOverviewIncome {
  return {
    lines: [
      {
        movement_id: 1,
        account_id: 20,
        account_label: "Cuenta corriente",
        received_on: "2024-03-05",
        amount_clp: 2_000_000,
        amount_usd: null,
        description: "TRANSFERENCIA",
        source: "checking",
      },
    ],
    manual: [],
    work_earnings: [],
    income_kind_by_movement_id: {},
    payroll_period_by_movement_id: {},
  };
}

/** A deposit row in pesos: its `amount` (the unit's) is its pesos unless given. */
function depositRow(overrides: Partial<FlowsOverviewDepositRow> = {}): FlowsOverviewDepositRow {
  const row = { occurred_on: "2024-03-11", account_id: 30, kind_slug: "property", amount_clp: 1_000_000, ...overrides };
  return { ...row, amount: overrides.amount ?? row.amount_clp };
}

const NO_FX: ReadonlyMap<string, number> = new Map();
const DAY_EXTRA = { payslipSavings: [], checkingAccountIds: CHECKING, cardPayments: [], checkingValueByDay: checkingValue(), cashFxByDay: NO_FX };

/** A payslip savings deduction of March 2024, paid on the 29th, in pesos (dollars at 900). */
function savingsLine(o: { destination: PayslipSavingsLine["destination"]; amount_clp: number }): PayslipSavingsLine {
  return {
    payslip_id: 7,
    position: 3,
    destination: o.destination,
    expense_month: "2024-03",
    occurred_on: "2024-03-29",
    amount: { value: o.amount_clp, currency: "clp" },
    values: {
      clp: { value: o.amount_clp, rate_source: "native" },
      usd: { value: o.amount_clp / 900, rate_source: "day" },
    },
  };
}

const marchDeposits = [depositRow(), depositRow({ kind_slug: "spy", amount_clp: 500_000 })];

function gastosMonth(period_month: string, gastos_mes: number, gastos_real_mes = gastos_mes) {
  return { period_month, gastos_mes, gastos_real_mes };
}
/** One mortgageLine(): 1.000.000 paid, 400.000 of it carrying (the gasto). */
const MORTGAGE_MARCH = [gastosMonth("2024-03", 400_000, 1_000_000)];

function months(
  overrides: Partial<FlowsOverviewMonthInputs> = {},
  mode: "split" | "total" = "split",
  unit: "clp" | "usd" = "clp"
) {
  return aggregateFlowsOverviewMonths(
    {
      income: incomePayload(),
      lines: [],
      payslipSavings: [],
      gastosByMonth: [],
      deposits: marchDeposits,
      plMonthly: [],
      checkingAccountIds: CHECKING,
      cardPayments: [],
      checkingValueByDay: checkingValue(),
      cashFxByDay: NO_FX,
      ...overrides,
    },
    mode,
    unit,
    TODAY
  );
}

const march = (rows: ReturnType<typeof months>) => rows.find((r) => r.period_month === "2024-03")!;

function trailingRow(recent: FlowsOverviewPayload["recent"], months: number): FlowsOverviewPayload["recent"]["trailing"][number]["row"] {
  const window = recent.trailing.find((w) => w.months === months);
  if (!window) throw new Error(`no ${months}-month window`);
  return window.row;
}

describe("aggregateFlowsOverviewMonths", () => {
  it("a payslip deduction counted as a gasto is added back to income: net does not move", () => {
    const deduction = mortgageLine({
      source: "payslip",
      statement_line_id: 7_001,
      account_id: 0,
      category_slug: "healthcare",
      amount_clp: 80_000,
      amount_usd_at_expense: 90,
      occurred_on: "2024-03-29",
      purchase_on: "2024-03-29",
      purchase_key: "payslip:7001",
      expense_deposit_links: [],
    });
    const before = march(months());
    const after = march(months({ lines: [deduction], gastosByMonth: [gastosMonth("2024-03", 80_000)] }));
    expect(after.expenses - before.expenses).toBe(80_000);
    expect(after.income - before.income).toBe(80_000);
    expect(after.savings).toBe(before.savings);
    expect(after.net_worth_change).toBe(before.net_worth_change);
    const daily = aggregateFlowsOverviewDays(
      { income: incomePayload(), lines: [deduction], cuotaPayByIso: {}, deposits: marchDeposits, plDaily: [], ...DAY_EXTRA },
      "split",
      "clp"
    );
    const day = daily.find((r) => r.as_of_date === "2024-03-29")!;
    expect(day.income).toBe(80_000);
    expect(day.expenses).toBe(80_000);
  });

  it("splits a linked mortgage payment: carrying → expenses, amortización → deposits", () => {
    // The P/L input is the market P/L (`buildFlowsPlChartMonthly`: the property's carrying already
    // added back), so the property's UF revaluation alone; here none.
    const m = march(
      months({
        lines: [mortgageLine()],
        gastosByMonth: MORTGAGE_MARCH,
        plMonthly: [],
      })
    );
    expect(m.income).toBe(2_000_000);
    expect(m.expenses).toBe(400_000);
    expect(m.deposits).toBe(1_500_000 - 400_000);
    expect(m.pl).toBe(0);
    // The property gained its amortización, SPY the 500.000: deposits + P/L.
    expect(m.investments_change).toBe(600_000 + 500_000);
    expect(m.net_worth_change).toBe(m.savings);
  });

  it("subtracts carrying once when two lines share the same link", () => {
    const m = march(
      months({
        lines: [mortgageLine(), mortgageLine({ statement_line_id: 2 })],
        gastosByMonth: [gastosMonth("2024-03", 800_000, 2_000_000)],
      })
    );
    expect(m.deposits).toBe(1_500_000 - 400_000);
  });

  it("counts a card-financed dividendo's carrying once per installment mode", () => {
    const original = mortgageLine({ gastos_scope: "total_only" });
    const projection = (i: number) =>
      mortgageLine({
        statement_line_id: 100 + i,
        purchase_key: `financing-proj:1:${original.purchase_key}:2024-0${3 + i}`,
        gastos_scope: "split_only",
        expense_month: `2024-0${3 + i}`,
        amount_clp: 500_000,
        expense_deposit_links: [
          {
            deposit_movement_id: 99,
            payment_clp: 500_000,
            amortization_clp: 300_000,
            carrying_clp: 200_000,
            depto_cuota: "7",
            depto_occurred_on: "2024-03-11",
            link_source: "auto",
          },
        ],
      });
    const lines = [original, projection(1), projection(2)];
    for (const mode of ["split", "total"] as const) {
      expect(march(months({ lines, gastosByMonth: MORTGAGE_MARCH }, mode)).deposits).toBe(1_500_000 - 400_000);
    }
  });

  it("a payslip's pension deduction is income that went into a deposit; the fund's credit beyond it stays apart", () => {
    const afpCredit = depositRow({ kind_slug: "afp", amount_clp: 300_000, occurred_on: "2024-03-12" });
    const before = march(months({ deposits: [...marchDeposits, afpCredit] }));
    const after = march(
      months({
        deposits: [...marchDeposits, afpCredit],
        payslipSavings: [savingsLine({ destination: "payroll_account", amount_clp: 250_000 })],
      })
    );
    expect(after.income - before.income).toBe(250_000);
    expect(after.savings - before.savings).toBe(250_000);
    expect(after.deposits - before.deposits).toBe(250_000);
    // The fund credited 300.000: 50.000 came from outside the payslip (the employer's share).
    expect(before.contributions_outside_payslip).toBe(300_000);
    expect(after.contributions_outside_payslip).toBe(50_000);
    // What the accounts gained and what cash explains do not move.
    expect(after.investments_change).toBe(before.investments_change);
    expect(after.net_worth_change).toBe(before.net_worth_change);
    expect(after.cash_unexplained).toBe(before.cash_unexplained);
  });

  it("a payslip month the fund has not credited yet reads as a negative rest, undone the month it is credited", () => {
    const rows = months({
      deposits: [...marchDeposits, depositRow({ kind_slug: "afp", amount_clp: 250_000, occurred_on: "2024-04-08" })],
      payslipSavings: [savingsLine({ destination: "payroll_account", amount_clp: 250_000 })],
    });
    expect(march(rows).contributions_outside_payslip).toBe(-250_000);
    expect(rows.find((r) => r.period_month === "2024-04")!.contributions_outside_payslip).toBe(250_000);
    expect(flowsOverviewTotals(rows).contributions_outside_payslip).toBe(0);
  });

  it("a payslip's APV deduction is income; the APV account's own deposit event is the deposit", () => {
    const apvDeposit = depositRow({ kind_slug: "apv", amount_clp: 100_000 });
    const before = march(months({ deposits: [...marchDeposits, apvDeposit] }));
    const after = march(
      months({
        deposits: [...marchDeposits, apvDeposit],
        payslipSavings: [savingsLine({ destination: "voluntary_account", amount_clp: 100_000 })],
      })
    );
    expect(after.income - before.income).toBe(100_000);
    expect(after.deposits).toBe(before.deposits);
    expect(after.contributions_outside_payslip).toBe(before.contributions_outside_payslip);
    // The deposit never left checking: with the deduction in income, cash explains it.
    expect(after.cash_unexplained - before.cash_unexplained).toBe(-100_000);
    expect(after.net_worth_change - before.net_worth_change).toBe(100_000);
  });

  it("counts a payslip's APV deduction only with its deposit on file, each deposit once", () => {
    const apv = (amount_clp: number) => savingsLine({ destination: "voluntary_account", amount_clp });
    const afp = savingsLine({ destination: "payroll_account", amount_clp: 250_000 });
    const withDeposit = apv(100_000);
    const noDeposit = apv(70_000);
    const second = { ...apv(100_000), payslip_id: 8 };
    const deposits = [
      depositRow({ kind_slug: "apv", amount_clp: 100_000, occurred_on: "2024-04-09" }),
      // Too late for a March payslip, another kind, a withdrawal: none of them is its deposit.
      depositRow({ kind_slug: "apv", amount_clp: 70_000, occurred_on: "2024-06-03" }),
      depositRow({ kind_slug: "spy", amount_clp: 70_000 }),
      depositRow({ kind_slug: "apv", amount_clp: -70_000 }),
    ];
    expect(payslipSavingsCounted([afp, withDeposit, noDeposit, second], deposits)).toEqual([afp, withDeposit]);
  });

  it("a payslip's savings deduction sits on the day the pay arrived in the day rows", () => {
    const days = aggregateFlowsOverviewDays(
      {
        income: NO_INCOME,
        lines: [],
        cuotaPayByIso: {},
        deposits: [],
        plDaily: [],
        ...DAY_EXTRA,
        payslipSavings: [savingsLine({ destination: "payroll_account", amount_clp: 250_000 })],
      },
      "split",
      "clp"
    );
    expect(days).toEqual([
      expect.objectContaining({ as_of_date: "2024-03-29", income: 250_000, deposits: 250_000, contributions_outside_payslip: -250_000 }),
    ]);
  });

  it("keeps the payroll-funded accounts' credits apart from the deposits out of checking", () => {
    const m = march(
      months({
        deposits: [
          ...marchDeposits,
          depositRow({ kind_slug: "afp", amount_clp: 300_000 }),
          // Retiro: a negative afp event reached checking → stays in post-tax deposits.
          depositRow({ kind_slug: "afp", amount_clp: -200_000 }),
        ],
      })
    );
    expect(m.contributions_outside_payslip).toBe(300_000);
    expect(m.deposits).toBe(1_500_000 - 200_000);
    expect(m.net_worth_change).toBe(m.savings + 300_000);
  });

  it("buckets monthly P/L into the investments and net-worth changes", () => {
    const rows = months({
      plMonthly: [
        { as_of_date: "2024-03-31", total: 300_000 },
        { as_of_date: "2024-04-30", total: -100_000 },
      ],
    });
    expect(march(rows).pl).toBe(300_000);
    expect(march(rows).investments_change).toBe(march(rows).deposits + 300_000);
    expect(march(rows).net_worth_change).toBe(march(rows).savings + 300_000);
    expect(rows.find((r) => r.period_month === "2024-04")!.pl).toBe(-100_000);
  });

  it("puts salary on its payroll month and runs the months through today", () => {
    const income = incomePayload();
    income.income_kind_by_movement_id = { 1: "salary" };
    income.payroll_period_by_movement_id = { 1: "2024-02" };
    const rows = months({ income });
    expect(rows.map((r) => r.period_month)).toEqual(["2024-02", "2024-03", "2024-04"]);
    expect(rows[0]!.income).toBe(2_000_000);
    expect(march(rows).income).toBe(0);
    // Day grain: the day it arrived.
    const days = aggregateFlowsOverviewDays(
      { income, lines: [], cuotaPayByIso: {}, deposits: [], plDaily: [], ...DAY_EXTRA },
      "split",
      "clp"
    );
    expect(days).toEqual([expect.objectContaining({ as_of_date: "2024-03-05", income: 2_000_000 })]);
  });

  it("totals and the current month / last twelve months come from the month rows", () => {
    const rows = months({
      lines: [mortgageLine()],
      gastosByMonth: MORTGAGE_MARCH,
      plMonthly: [{ as_of_date: "2024-04-30", total: 25_000 }],
    });
    const totals = flowsOverviewTotals(rows);
    expect(totals.income).toBe(2_000_000);
    expect(totals.pl).toBe(25_000);
    expect(totals.savings).toBe(totals.income - totals.expenses);
    expect(totals.net_worth_change).toBe(totals.savings + totals.contributions_outside_payslip + totals.pl);
    // April (today's month) is in progress and counts: it is the current month.
    const recent = flowsOverviewRecent(rows, TODAY);
    expect(recent.current_month).toMatchObject({ period_month: "2024-04", pl: 25_000 });
    expect(trailingRow(recent, 12)).toEqual({
      period_month: "2024-04",
      as_of_date: "2024-04-30",
      ...flowsOverviewTotals(rows.filter((r) => r.period_month <= "2024-04")),
    });
    expect(trailingRow(recent, 12).pl).toBe(25_000);
    const empty = flowsOverviewRecent([], TODAY);
    expect(empty.current_month).toMatchObject({ period_month: "2024-04", as_of_date: "2024-04-30", savings: 0, cash_unexplained: 0, projected_income: 0, expected_income: 0 });
    expect(empty.trailing.map((w) => w.months)).toEqual([1, 3, 6, 12]);
    expect(trailingRow(empty, 12)).toMatchObject({ period_month: "2024-04", income: 0, expected_income: 0 });
    expect(trailingRow(empty, 1)).toMatchObject({ period_month: "2024-03", as_of_date: "2024-03-31", income: 0 });
  });

  describe("income projection", () => {
    const PROJECTION = { income: 2_400_000, expenses: 300_000, deposits: 250_000 };
    // April carries some real income and gastos already.
    const aprilIncome = (): FlowsOverviewIncome => {
      const income = incomePayload();
      income.lines.push({
        movement_id: 2,
        account_id: 20,
        account_label: "Cuenta corriente",
        received_on: "2024-04-10",
        amount_clp: 500_000,
        amount_usd: null,
        description: "TRANSFERENCIA",
        source: "checking",
      });
      return income;
    };
    const aprilGastos = [gastosMonth("2024-04", 100_000)];
    const april = (rows: ReturnType<typeof months>) => rows.find((r) => r.period_month === "2024-04")!;

    it("adds the projection to today's month only, as expected_*, leaving every real leg as it was", () => {
      const base = months({ income: aprilIncome(), gastosByMonth: aprilGastos });
      const proj = months({ income: aprilIncome(), gastosByMonth: aprilGastos, projection: PROJECTION });
      expect(april(base).income).toBe(500_000);
      expect(april(base).expenses).toBeGreaterThan(0);
      const a = april(proj);
      expect(a).toMatchObject({ projected_income: 2_400_000, projected_expenses: 300_000, projected_deposits: 250_000 });
      expect(a.expected_income).toBe(a.income + 2_400_000);
      expect(a.expected_expenses).toBe(a.expenses + 300_000);
      expect(a.expected_savings).toBe(a.expected_income - a.expected_expenses);
      expect(a.expected_deposits).toBe(a.deposits + 250_000);
      for (const k of ["income", "expenses", "savings", "deposits", "cash_unexplained", "net_worth_change", "investments_change"] as const) {
        expect(a[k]).toBe(april(base)[k]);
      }
      expect(proj.length).toBe(base.length);
      for (const r of proj.filter((r) => r.period_month !== "2024-04")) {
        expect(r).toMatchObject({ projected_income: 0, projected_expenses: 0, projected_deposits: 0 });
        expect(r.expected_income).toBe(r.income);
        expect(r.expected_expenses).toBe(r.expenses);
        expect(r.expected_savings).toBe(r.savings);
        expect(r.expected_deposits).toBe(r.deposits);
        expect(r).toEqual(base.find((b) => b.period_month === r.period_month));
      }
    });

    it("opens today's month row when nothing else happened in it yet", () => {
      const rows = months({ projection: PROJECTION });
      expect(april(rows)).toMatchObject({
        income: 0,
        expenses: 0,
        projected_income: 2_400_000,
        expected_income: 2_400_000,
        expected_expenses: 300_000,
        expected_savings: 2_100_000,
        expected_deposits: 250_000,
      });
    });

    it("recent: the current month plus the eleven before it, summing the projection", () => {
      const rows = months({ income: aprilIncome(), gastosByMonth: aprilGastos, projection: PROJECTION });
      const recent = flowsOverviewRecent(rows, TODAY);
      expect(recent.current_month).toEqual(april(rows));
      const year = trailingRow(recent, 12);
      expect(year.period_month).toBe("2024-04");
      expect(year).toMatchObject({
        projected_income: 2_400_000,
        projected_expenses: 300_000,
        projected_deposits: 250_000,
        income: 2_500_000,
        expected_income: 2_500_000 + 2_400_000,
      });
      expect(year.expected_savings).toBe(year.expected_income - year.expected_expenses);
      expect(year.expected_deposits).toBe(year.deposits + 250_000);
    });

    it("recent windows: an older month and a month after today are excluded", () => {
      const row = (ym: string, income: number) => ({ period_month: ym, as_of_date: monthEndUtcYmd(ym), ...flowsOverviewTotals([]), income, expected_income: income });
      const rows = [row("2023-04", 1), row("2023-05", 10), row("2024-01", 10_000), row("2024-02", 20_000), row("2024-03", 40_000), row("2024-04", 100), row("2024-05", 1000)];
      const recent = flowsOverviewRecent(rows, TODAY);
      expect(trailingRow(recent, 12).income).toBe(70_110);
      expect(trailingRow(recent, 6).income).toBe(70_100);
      expect(trailingRow(recent, 3).income).toBe(60_100);
      // The 1-month window is the last whole month, not the month in progress.
      expect(trailingRow(recent, 1)).toMatchObject({ period_month: "2024-03", income: 40_000 });
      expect(recent.current_month.income).toBe(100);
    });

    it("day rows carry no projection: projected_* are 0 and expected_* equal the real figures", () => {
      const days = aggregateFlowsOverviewDays(
        { income: aprilIncome(), lines: [], cuotaPayByIso: {}, deposits: marchDeposits, plDaily: [], ...DAY_EXTRA },
        "split",
        "clp"
      );
      expect(days.length).toBeGreaterThan(0);
      for (const d of days) {
        expect(d).toMatchObject({ projected_income: 0, projected_expenses: 0, projected_deposits: 0 });
        expect(d.expected_income).toBe(d.income);
        expect(d.expected_expenses).toBe(d.expenses);
        expect(d.expected_savings).toBe(d.savings);
        expect(d.expected_deposits).toBe(d.deposits);
      }
    });
  });
});

describe("buildFlowsIncomeAggregates", () => {
  /** Salary on its payroll month, a gift, a manual entry and a dollar wire with no movement. */
  function mixedIncome(): FlowsOverviewIncome {
    const income = incomePayload();
    income.lines[0]!.amount_usd = 2_105.26;
    income.lines.push({
      ...income.lines[0]!,
      movement_id: 2,
      received_on: "2024-03-20",
      amount_clp: 150_000.4,
      amount_usd: 157.89,
    });
    income.lines.push({
      ...income.lines[0]!,
      movement_id: 3,
      received_on: "2024-03-02",
      amount_clp: 380_000,
      amount_usd: 400,
      description: "TRANSFERENCIA ARRIENDO",
    });
    income.income_kind_by_movement_id = { 1: "salary", 2: "parent_gift", 3: "rent" };
    income.payroll_period_by_movement_id = { 1: "2024-02" };
    income.manual = [
      { id: 7, amount_clp: 30_000, received_on: "2024-01-10", amount_usd: 31.6, source: null, note: null, origin: "manual" },
    ];
    income.work_earnings = [
      {
        id: 55,
        earning_type: "salary",
        liquido_clp: 900_000.6,
        liquido_usd: 950.25,
        movement_id: null,
        period_month: "2024-03",
        wire_received_on: "2024-03-28",
      } as FlowsOverviewIncome["work_earnings"][number],
    ];
    return income;
  }

  for (const unit of ["clp", "usd"] as const) {
    it(`each month's income is the overview's income (${unit})`, () => {
      const income = mixedIncome();
      const agg = buildFlowsIncomeAggregates(income, unit, TODAY);
      const overview = months({ income, deposits: [] }, "split", unit);
      for (const row of agg.months) {
        const o = overview.find((r) => r.period_month === row.period_month);
        expect(o?.income ?? 0).toBe(row.total);
      }
      expect(agg.total).toBe(flowsOverviewTotals(overview).income);
      const days = aggregateFlowsOverviewDays(
        { income, lines: [], cuotaPayByIso: {}, deposits: [], plDaily: [], ...DAY_EXTRA },
        "split",
        unit
      );
      for (const p of agg.days) {
        expect(days.find((r) => r.as_of_date === p.as_of_date)!.income).toBeCloseTo(p.total, 6);
      }
    });
  }

  it("splits by kind, counts legs and runs the months through today", () => {
    const agg = buildFlowsIncomeAggregates(mixedIncome(), "clp", TODAY);
    expect(agg.months.map((m) => m.period_month)).toEqual(["2024-01", "2024-02", "2024-03", "2024-04"]);
    expect(agg.months[1]).toMatchObject({ salary: 2_000_000, total: 2_000_000, line_count: 1 });
    // A rent credit lands in its own bucket, on the month it arrived, and never in «other».
    expect(agg.months[2]).toMatchObject({
      salary: 900_001,
      parent_gift: 150_000,
      rent: 380_000,
      other: 0,
      total: 1_430_001,
      line_count: 3,
    });
    expect(agg.months[3]).toMatchObject({ total: 0, line_count: 0, cumulative: 3_460_001 });
    expect(agg.total).toBe(3_460_001);
    expect(agg.days.map((d) => d.as_of_date)).toEqual(["2024-01-10", "2024-03-02", "2024-03-05", "2024-03-20", "2024-03-28"]);
    expect(agg.days[1]).toMatchObject({ rent: 380_000, other: 0, total: 380_000 });
    expect(agg.days[2]).toMatchObject({ salary: 2_000_000, total: 2_000_000 });
  });

  it("lists each month's legs newest first, the salary on its payroll month", () => {
    const agg = buildFlowsIncomeAggregates(mixedIncome(), "clp", TODAY);
    expect(agg.months[0]!.lines).toEqual([
      { source: "manual", id: 7, received_on: "2024-01-10", income_kind: "other", amount: 30_000 },
    ]);
    // Paid in March for February: listed under February with its arrival day.
    expect(agg.months[1]!.lines).toEqual([
      { source: "checking", id: 1, received_on: "2024-03-05", income_kind: "salary", amount: 2_000_000 },
    ]);
    expect(agg.months[2]!.lines).toEqual([
      { source: "work_earning", id: 55, received_on: "2024-03-28", income_kind: "salary", amount: 900_001 },
      { source: "checking", id: 2, received_on: "2024-03-20", income_kind: "parent_gift", amount: 150_000 },
      { source: "checking", id: 3, received_on: "2024-03-02", income_kind: "rent", amount: 380_000 },
    ]);
    expect(agg.months[3]!.lines).toEqual([]);
    for (const m of agg.months) expect(m.lines).toHaveLength(m.line_count);
  });
});

describe("aggregateFlowsOverviewDays", () => {
  it("buckets each leg on its own day and keeps the monthly accounting rules", () => {
    const rows = aggregateFlowsOverviewDays(
      {
        income: incomePayload(),
        lines: [mortgageLine()],
        cuotaPayByIso: {},
        deposits: marchDeposits,
        plDaily: [{ as_of_date: "2024-03-20", total: 75_000 }],
        ...DAY_EXTRA,
      },
      "split",
      "clp"
    );
    expect(rows.find((r) => r.as_of_date === "2024-03-05")!.income).toBe(2_000_000);
    const payDay = rows.find((r) => r.as_of_date === "2024-03-11")!;
    expect(payDay.expenses).toBe(400_000);
    expect(payDay.deposits).toBe(1_000_000 + 500_000 - 400_000);
    const plDay = rows.find((r) => r.as_of_date === "2024-03-20")!;
    expect(plDay.pl).toBe(75_000);
    expect(plDay.savings).toBe(0);
    for (const r of rows) expect(r.investments_change).toBe(r.deposits + r.contributions_outside_payslip + r.pl);
  });

  it("day totals reconcile with the month row over the same month", () => {
    const lines = [mortgageLine()];
    const dayRows = aggregateFlowsOverviewDays(
      {
        income: incomePayload(),
        lines,
        cuotaPayByIso: {},
        deposits: marchDeposits,
        plDaily: [{ as_of_date: "2024-03-20", total: 75_000 }],
        ...DAY_EXTRA,
      },
      "split",
      "clp"
    );
    const m = march(
      months({ lines, gastosByMonth: MORTGAGE_MARCH, plMonthly: [{ as_of_date: "2024-03-31", total: 75_000 }] })
    );
    const dayTotals = flowsOverviewTotals(dayRows.filter((r) => r.as_of_date.startsWith("2024-03")));
    expect(dayTotals.income).toBe(m.income);
    expect(dayTotals.expenses).toBe(m.expenses);
    expect(dayTotals.deposits).toBe(m.deposits);
    expect(dayTotals.pl).toBe(m.pl);
    expect(dayTotals.card_spent).toBe(m.card_spent);
  });

  it("puts a cuota on its facturación's pay-by", () => {
    const cuota = mortgageLine({
      source: "cc",
      line_role: "installment_cuota",
      category_slug: "shopping",
      amount_clp: 30_000,
      billing_month: "2024-03",
      purchase_key: "installment-h:1",
      expense_deposit_links: [],
    });
    const rows = aggregateFlowsOverviewDays(
      {
        income: incomePayload(),
        lines: [cuota],
        cuotaPayByIso: { "10|2024-03": "2024-04-10" },
        deposits: [],
        plDaily: [],
        ...DAY_EXTRA,
      },
      "split",
      "clp"
    );
    expect(rows.find((r) => r.as_of_date === "2024-04-10")!.expenses).toBe(30_000);
  });
});

/** A one-shot card purchase line. */
function cardLine(overrides: Partial<FlowCcExpenseLineRow> = {}): FlowCcExpenseLineRow {
  return mortgageLine({
    source: "cc",
    statement_line_id: 500,
    account_id: 10,
    expense_month: "2024-02",
    billing_month: "2024-02",
    purchase_month: "2024-02",
    occurred_on: "2024-02-10",
    purchase_on: "2024-02-10",
    amount_clp: 200_000,
    amount_usd_at_expense: 210,
    merchant: "TIENDA",
    merchant_key: "TIENDA",
    category_slug: "clothes",
    purchase_key: "line-pr:500",
    expense_deposit_links: [],
    ...overrides,
  });
}

const NO_INCOME = { ...incomePayload(), lines: [] };

describe("cash model", () => {
  it("savings moved into checking from a savings account: negative deposit, cash grows by it", () => {
    // 300.000 out of a savings account (id 31) into checking: the checking leg is cash, not a deposit.
    const deposits = [
      depositRow({ account_id: 31, kind_slug: "cuenta_ahorro", amount_clp: -300_000 }),
      depositRow({ account_id: CHECKING_ID, kind_slug: "cuenta_corriente", amount_clp: 300_000 }),
    ];
    const m = march(
      months({
        deposits,
        gastosByMonth: [gastosMonth("2024-03", 500_000)],
        checkingValueByDay: checkingValue({ "2024-03-05": 2_000_000, "2024-03-11": 1_800_000 }),
      })
    );
    expect(m.deposits).toBe(-300_000);
    expect(m.savings).toBe(2_000_000 - 500_000);
    expect(m.cash_change).toBe(1_800_000);
    expect(m.cash_unexplained).toBe(0);
    expect(m.investments_change).toBe(-300_000);
    expect(m.net_worth_change).toBe(1_500_000);
  });

  it("a card purchase in one month paid the next: cash moves only when the card is paid", () => {
    const rows = months({
      income: NO_INCOME,
      deposits: [],
      lines: [cardLine()],
      gastosByMonth: [gastosMonth("2024-02", 200_000)],
      cardPayments: [{ occurred_on: "2024-03-05", amount: 200_000 }],
      checkingValueByDay: checkingValue({ "2024-01-01": 500_000, "2024-03-05": 300_000 }),
    });
    const feb = rows.find((r) => r.period_month === "2024-02")!;
    expect(feb).toMatchObject({ savings: -200_000, card_spent: 200_000, card_paid: 0, cash_change: 0, cash_unexplained: 0 });
    expect(feb.net_worth_change).toBe(-200_000);
    expect(march(rows)).toMatchObject({ card_spent: 0, card_paid: 200_000, cash_change: -200_000, cash_unexplained: 0 });
    expect(march(rows).net_worth_change).toBe(0);
  });

  it("a purchase in cuotas: «Total» spends it at purchase, «Por cuota» as each cuota bills", () => {
    const total = cardLine({
      line_role: "installment_purchase_total",
      statement_line_id: -9,
      amount_clp: 300_000,
      purchase_key: "installment-h:10:2024-02-10:3:300000:TIENDA",
    });
    const cuota = (n: number, ym: string) =>
      cardLine({
        line_role: "installment_cuota",
        statement_line_id: 600 + n,
        amount_clp: 100_000,
        billing_month: ym,
        expense_month: ym,
        nro_cuota_current: n,
        nro_cuota_total: 3,
        purchase_key: "installment-h:10:2024-02-10:3:300000:TIENDA",
      });
    const lines = [total, cuota(1, "2024-02"), cuota(2, "2024-03"), cuota(3, "2024-04")];
    const cardPayments = [
      { occurred_on: "2024-03-05", amount: 100_000 },
      { occurred_on: "2024-04-05", amount: 100_000 },
    ];
    const value = checkingValue({ "2024-01-01": 500_000, "2024-03-05": 400_000, "2024-04-05": 300_000 });
    const split = months(
      {
        income: NO_INCOME,
        deposits: [],
        lines,
        cardPayments,
        checkingValueByDay: value,
        gastosByMonth: [gastosMonth("2024-02", 100_000), gastosMonth("2024-03", 100_000), gastosMonth("2024-04", 100_000)],
      },
      "split"
    );
    expect(split.map((r) => [r.period_month, r.card_spent, r.card_paid, r.cash_unexplained])).toEqual([
      ["2024-02", 100_000, 0, 0],
      ["2024-03", 100_000, 100_000, 0],
      ["2024-04", 100_000, 100_000, 0],
    ]);
    const tot = months(
      {
        income: NO_INCOME,
        deposits: [],
        lines,
        cardPayments,
        checkingValueByDay: value,
        gastosByMonth: [gastosMonth("2024-02", 300_000)],
      },
      "total"
    );
    expect(tot.map((r) => [r.period_month, r.savings, r.card_spent, r.card_paid, r.cash_change, r.cash_unexplained])).toEqual([
      ["2024-02", -300_000, 300_000, 0, 0, 0],
      ["2024-03", 0, 0, 100_000, -100_000, 0],
      ["2024-04", 0, 0, 100_000, -100_000, 0],
    ]);
  });

  it("a card refund lowers the card's spend; a card payment line is not spend", () => {
    const refund = cardLine({ statement_line_id: 501, amount_clp: -30_000, card_refund: true, purchase_key: "line-pr:501" });
    const payment = cardLine({ statement_line_id: 502, amount_clp: -170_000, merchant: "PAGO", category_slug: "unclassified", purchase_key: "line-pr:502" });
    const feb = months({
      income: NO_INCOME,
      deposits: [],
      lines: [cardLine(), refund, payment],
      gastosByMonth: [gastosMonth("2024-02", 170_000)],
    }).find((r) => r.period_month === "2024-02")!;
    expect(feb.card_spent).toBe(170_000);
    expect(feb.expenses).toBe(170_000);
  });

  it("a card refund linked to last month's purchase: spending falls there, the card's debt when the money came", () => {
    const day = { expense_month: "2024-03", billing_month: "2024-03", purchase_month: "2024-03", occurred_on: "2024-03-12", purchase_on: "2024-03-12", first_seen_on: "2024-03-12" };
    const refund = cardLine({ statement_line_id: 501, amount_clp: -30_000, card_refund: true, purchase_key: "line-pr:501", flow_id: 902, ...day });
    const links = new Map([[902, [{ purchase_flow_id: 901, amount_minor: null, currency: null }]]]);
    const lines = withRefundPurchases([cardLine({ flow_id: 901 }), refund] as ExpenseLineShaped[], links, () => null, TODAY);
    const asReceived = gastosMonthRows(lines.map(({ spending_lines: _s, ...l }) => l), "split", "clp");
    const rows = months({ income: NO_INCOME, deposits: [], lines, gastosByMonth: gastosMonthRows(lines, "split", "clp"), gastosAsReceivedByMonth: asReceived });
    const zero = { cash_unexplained: 0, cash_change: 0 };
    expect(rows.find((r) => r.period_month === "2024-02")).toMatchObject({ expenses: 170_000, refunds_moved: -30_000, card_spent: 200_000, net_worth_change: -200_000, ...zero });
    // Nothing else was spent in March: its row still says the card's debt fell.
    expect(march(rows)).toMatchObject({ expenses: 0, refunds_moved: 30_000, card_spent: -30_000, net_worth_change: 30_000, ...zero });
  });

  it("a mortgage dividendo paid by card: the card spends it whole, carrying in expenses, amortización in deposits", () => {
    const line = mortgageLine({ source: "cc", line_role: "purchase" });
    const m = march(
      months({
        income: NO_INCOME,
        lines: [line],
        gastosByMonth: MORTGAGE_MARCH,
        deposits: [depositRow()],
        cardPayments: [{ occurred_on: "2024-03-20", amount: 1_000_000 }],
        checkingValueByDay: checkingValue({ "2024-01-01": 3_000_000, "2024-03-20": 2_000_000 }),
      })
    );
    expect(m).toMatchObject({ expenses: 400_000, deposits: 600_000, card_spent: 1_000_000, card_paid: 1_000_000 });
    expect(m.cash_change).toBe(-1_000_000);
    expect(m.cash_unexplained).toBe(0);
  });

  it("a transfer between two investments nets to zero", () => {
    const deposits = [
      depositRow({ account_id: 40, kind_slug: "spy", amount_clp: -1_000_000 }),
      depositRow({ account_id: 41, kind_slug: "fintual", amount_clp: 1_000_000 }),
    ];
    const m = march(months({ deposits, plMonthly: [{ as_of_date: "2024-03-31", total: 50_000 }] }));
    expect(m.deposits).toBe(0);
    expect(m.investments_change).toBe(50_000);
  });

  it("what no leg explains stays visible", () => {
    // The checking ledger fell 12.000 more than the legs say (a dollar payment's spread, say).
    const m = march(
      months({
        income: NO_INCOME,
        deposits: [],
        cardPayments: [{ occurred_on: "2024-03-08", amount: 100_000 }],
        checkingValueByDay: checkingValue({ "2024-01-01": 500_000, "2024-03-08": 388_000 }),
      })
    );
    expect(m.cash_change).toBe(-112_000);
    expect(m.cash_unexplained).toBe(-12_000);
  });

  it("the month in progress reads the ledger on today, day rows carry each day's change", () => {
    const value = checkingValue({ "2024-04-03": 80_000, "2024-04-12": 50_000 });
    const april = months({ checkingValueByDay: value }).find((r) => r.period_month === "2024-04")!;
    expect(april.cash_change).toBe(50_000);
    const dayRows = aggregateFlowsOverviewDays(
      { income: incomePayload(), lines: [], cuotaPayByIso: {}, deposits: [], plDaily: [], ...DAY_EXTRA, checkingValueByDay: value },
      "split",
      "clp"
    );
    expect(dayRows.find((r) => r.as_of_date === "2024-04-03")!.cash_change).toBe(80_000);
    expect(dayRows.find((r) => r.as_of_date === "2024-04-12")!.cash_change).toBe(-30_000);
  });

  it("throws when the checking value map misses a month boundary", () => {
    expect(() => months({ checkingValueByDay: checkingValue({}, "2024-03-01") })).toThrow(/checking value not computed/);
  });

  it("the cash fx leg: a month is its days' Σ, the day rows carry each day's, and it enters the identities", () => {
    // Dollars held in checking across a rate move: the ledger value rose 30.000 with no flow.
    const value = checkingValue({ "2024-01-01": 1_000_000, "2024-03-07": 1_020_000, "2024-03-20": 1_030_000 });
    const fx = new Map([
      ["2024-03-07", 20_000],
      ["2024-03-20", 10_000],
      ["2024-03-21", 0],
    ]);
    const m = march(months({ income: NO_INCOME, deposits: [], checkingValueByDay: value, cashFxByDay: fx }));
    expect(m.cash_fx).toBe(30_000);
    expect(m.cash_change).toBe(30_000);
    expect(m.cash_unexplained).toBe(0);
    expect(m.net_worth_change).toBe(30_000);
    expect(m.investments_change).toBe(0);
    const days = aggregateFlowsOverviewDays(
      { income: NO_INCOME, lines: [], cuotaPayByIso: {}, deposits: [], plDaily: [], ...DAY_EXTRA, checkingValueByDay: value, cashFxByDay: fx },
      "split",
      "clp"
    );
    expect(days.find((r) => r.as_of_date === "2024-03-07")).toMatchObject({ cash_fx: 20_000, cash_change: 20_000, cash_unexplained: 0 });
    expect(days.find((r) => r.as_of_date === "2024-03-20")).toMatchObject({ cash_fx: 10_000, cash_unexplained: 0 });
    // A day the rate did not move opens no row.
    expect(days.find((r) => r.as_of_date === "2024-03-21")).toBeUndefined();
    expect(flowsOverviewTotals(days.filter((r) => r.period_month.startsWith("2024-03"))).cash_fx).toBe(m.cash_fx);
  });
});

describe("buildFlowsOverviewPayload", () => {
  it("reads its P/L from the /flows P/L page's builder: the same total every month", () => {
    const today = chileCalendarTodayYmd();
    for (const unit of ["clp", "usd"] as const) {
      const overview = buildFlowsOverviewPayload(unit, "split", null);
      const page = buildFlowsPlPayload(unit);
      const pageByMonth = new Map(page.chart_monthly.map((p) => [p.as_of_date.slice(0, 7), p.total]));
      for (const r of overview.months) {
        if (r.period_month > today.slice(0, 7)) continue;
        const pageTotal = pageByMonth.get(r.period_month) ?? 0;
        expect(r.pl).toBeCloseTo(roundToCurrency(pageTotal, unit), 6);
      }
    }
  });

  for (const unit of ["clp", "usd"] as const) {
    it(`deposits + pre-tax equal the /flows/deposits page, month by month (${unit})`, () => {
      const overview = buildFlowsOverviewPayload(unit, "split", null);
      const page = buildFlowsDepositsResponse(unit, {
        excludeCheckingAccounts: true,
        withMortgageCarrying: { clp: cachedMortgageCarryingEvents("clp"), unit: cachedMortgageCarryingEvents(unit) },
      });
      const byMonth = new Map<string, number>();
      for (const r of page.rows) byMonth.set(r.occurred_on.slice(0, 7), (byMonth.get(r.occurred_on.slice(0, 7)) ?? 0) + r.amount);
      // The overview rounds deposits and pre-tax deposits apart, each to the unit's coin.
      const coin = unit === "clp" ? 1 : 0.01;
      for (const r of overview.months) {
        const page_ = byMonth.get(r.period_month) ?? 0;
        if (unit === "clp") expect(r.deposits + r.contributions_outside_payslip).toBe(Math.round(page_));
        else expect(Math.abs(r.deposits + r.contributions_outside_payslip - page_)).toBeLessThanOrEqual(coin);
      }
      // What the payroll-funded accounts were credited, less the payslips' deductions into them.
      const fromPayslips = payslipSavingsCounted(loadPayslipSavingsLines(), [])
        .filter((l) => l.destination === "payroll_account")
        .reduce((sum, l) => sum + lineValueIn(l, unit)!, 0);
      expect(
        Math.abs(page.pre_tax_total - fromPayslips - overview.totals.contributions_outside_payslip)
      ).toBeLessThanOrEqual(coin * overview.months.length);
    });
  }

  it("serves month rows with consistent totals and the recent periods, day rows on request", () => {
    const today = chileCalendarTodayYmd();
    const p = buildFlowsOverviewPayload("clp", "split", 30);
    expect(p.totals).toEqual(flowsOverviewTotals(p.months));
    const currentYm = today.slice(0, 7);
    expect(p.recent.current_month.period_month).toBe(currentYm);
    expect(trailingRow(p.recent, 12).period_month).toBe(currentYm);
    // No income regime is declared in the test database.
    expect(p.income_projection).toBeNull();
    for (const r of [...p.months, ...p.days!]) {
      expect(r.savings).toBe(r.income - r.expenses);
      expect(r.cash_unexplained).toBe(r.cash_change - (r.savings - r.deposits + r.card_spent - r.card_paid + r.cash_fx));
      expect(r.investments_change).toBe(r.deposits + r.contributions_outside_payslip + r.pl);
      expect(r.net_worth_change).toBe(r.savings + r.contributions_outside_payslip + r.pl + r.cash_fx);
    }
    const windowStart = chileCalendarAddDays(today, -29);
    for (const r of p.days!) expect(r.as_of_date >= windowStart).toBe(true);
    expect(buildFlowsOverviewPayload("clp", "split", null).days).toBeNull();
  });

  it("the cash fx leg is the holdings in the other currency × the rate's move, by the asset-side rate, days adding up to months", () => {
    const today = chileCalendarTodayYmd();
    const checking = accountIdsUnderCheckingAccounts();
    const dollar = listForeignCheckingAccountIds();
    const peso = checking.filter((id) => !dollar.includes(id));
    expect(dollar.length).toBeGreaterThan(0);
    const usdInClp = (d: string) => convertValue(1, "usd", "clp", d, "asset")!;
    const clpInUsd = (d: string) => convertValue(1, "clp", "usd", d, "asset")!;
    const pesosAt = (id: number, d: string) => accountMarkClpAtYmd(id, d)?.value_clp ?? 0;

    // Pesos: the dollar accounts' dollars at the end of the previous day × the sell rate's move.
    const clp = buildFlowsOverviewPayload("clp", "split", 0);
    let moved = 0;
    for (const r of clp.days!) {
      if (r.as_of_date >= today) continue; // today's rate may be live; the past is pinned
      const prev = chileCalendarAddDays(r.as_of_date, -1);
      let expected = 0;
      for (const id of dollar) expected += foreignCashBalanceAt(id, prev) * (usdInClp(r.as_of_date) - usdInClp(prev));
      expect(r.cash_fx).toBe(Math.round(expected));
      if (r.cash_fx !== 0) moved++;
    }
    expect(moved).toBeGreaterThan(0);
    // Dollars: the symmetric leg on the peso accounts (pesos held × the move of a peso's dollar value).
    const usd = buildFlowsOverviewPayload("usd", "split", 0);
    for (const r of usd.days!) {
      if (r.as_of_date >= today) continue;
      const prev = chileCalendarAddDays(r.as_of_date, -1);
      let expected = 0;
      for (const id of peso) expected += pesosAt(id, prev) * (clpInUsd(r.as_of_date) - clpInUsd(prev));
      expect(Math.abs(r.cash_fx - expected)).toBeLessThanOrEqual(0.0051); // rounded to the cent
    }
    // A month's leg is the Σ of its days' (the day rows round apart; the unrounded days add up).
    const start = monthEndUtcYmd(addCalendarMonths(clp.months[0]!.period_month, -1));
    const cash = checkingCashByDay(checking, start, today, "clp");
    const byMonth = new Map<string, number>();
    for (const [day, fx] of cash.fx) byMonth.set(day.slice(0, 7), (byMonth.get(day.slice(0, 7)) ?? 0) + fx);
    for (const r of clp.months) expect(r.cash_fx).toBe(Math.round(byMonth.get(r.period_month) ?? 0));
    expect(clp.totals.cash_fx).toBe(clp.months.reduce((s, r) => s + r.cash_fx, 0));
  });
});

describe("buildFlowsOverviewPayload with a declared income regime", () => {
  const EMPLOYER = "VITEST OVERVIEW REGIMEN SPA";

  it("serves the month in progress' projection in every unit, each peso figure read as a peso credit of today", () => {
    const today = chileCalendarTodayYmd();
    const month = today.slice(0, 7);
    // Precondition: no payslip of this month is on file (with one regime active, any would clear it).
    expect(regimeSalaryPayslipsOfMonth(month)).toEqual([]);
    const regime = createIncomeRegime({
      jurisdiction: "cl",
      employer_name: EMPLOYER,
      starts_on: `${month}-01`,
      contract_type: "indefinite",
      base_salary: 1_000_000,
      currency: "clp",
      gratification: "none",
      pension_fund: regimePensionFunds()[0]!,
    });
    try {
      const pesos = simulatePayslipGroup({ regimes: [regime], days: [regimeDaysPaid(regime, month)] }, month);
      for (const unit of ["clp", "usd", "eur"] as const) {
        const p = buildFlowsOverviewPayload(unit, "split", null);
        expect(p.income_projection, unit).not.toBeNull();
        expect(p.income_projection!.errors).toEqual([]);
        const salary = p.income_projection!.salaries.find((s) => s.regime_id === regime.id)!;
        const inUnit = (x: number) =>
          roundToCurrency(requireFlowLegsInUnit(incomeLineLegs({ amount_clp: x, amount_usd: null, received_on: today }), today, unit, "test"), unit);
        expect(salary.net, unit).toBe(inUnit(pesos.net));
        expect(salary.deposits, unit).toBe(inUnit(pesos.payroll_savings));
        expect(salary.net, unit).toBeGreaterThan(0);
        if (unit === "clp") expect(salary.net).toBe(pesos.net);
        expect(p.recent.current_month.projected_income, unit).toBe(salary.income);
      }
    } finally {
      deleteIncomeRegime(regime.id);
    }
  });
});
