/**
 * What must hold after a synthetic database is generated. A failure throws (the build fails; the live demo
 * keeps its previous version). The report is printed by the generate script.
 */
import { minorAmountSql } from "../moneySql.js";
import { checkDemoIncomeRegime } from "./incomeRegimes.js";
import { foreignCashBalanceAt } from "../foreignCashAccounts.js";
import type { EmploymentPayslipsApplyDetails } from "nw-tracker-contracts";
import { db } from "../db.js";
import { accountMarkClpAtYmd } from "../accountMarkClpAtYmd.js";
import { checkingMovementBalanceClpAt } from "../checkingCartolaBalances.js";
import { listForeignCheckingAccountIds, listForeignCheckingMovements } from "../checkingCartolaLoaders.js";
import { buildCheckingGastosLinesForAccounts } from "../flowsCheckingGastos.js";
import { signedNativeDeltaForAccountMovement, type MovementTransferRow } from "../movementTransfer.js";
import { buildPayslipChecks } from "../payslipChecks.js";
import { buildFlowsOverviewPayload } from "../flowsOverview.js";
import { listCreditCardMasterAccountIds } from "../creditCardTree.js";
import { storedPairRate } from "../rates.js";
import { accountIdsUnderCheckingAccounts } from "../movementBalanceCashAccounts.js";
import { convertValue } from "../valueConvert.js";
import { listRealEstatePlaces } from "../flowsRealEstateExpenses.js";
import { f1040Settlement, filedF1040 } from "../us1040/filed.js";
import { buildF22Draft } from "../f22/draft.js";
import { CHILE_US_TREATY_FIRST_INCOME_YEAR } from "../legalParameters.js";
import { accountIdsInPortfolioGroup } from "../portfolioGroupTree.js";
import { optionContractsThroughDate } from "../optionPosition.js";
import { MONEY_MARKET_SERIES_KEY, cardClose, cardPayBy, mortgageBalanceUf } from "./simulate.js";
import type { MarketReader } from "./market.js";
import { addDays, addMonths, type Ymd } from "./person.js";
import { cardBillingCurrency } from "../cards/cardCurrencies.js";
import { cardStoppedBilling } from "../cards/lifecycle.js";
import { cuotaSplitRuleOfIssuer } from "../ccIssuers.js";
import { printedCuotaFitsPlan, splitPrincipalIntoCuotaAmounts } from "../cards/cuotaSplit.js";
import { ccInstallmentsDbApiPayload } from "../ccInstallmentLedgerDb.js";
import { ccInstallmentInterestForAccount } from "../ccInstallmentInterest.js";
import { currencyMinorDigits } from "../displayUnits.js";
import { ccBilledCuotasIdentity } from "../../scripts/lib/ccBilledCuotasIdentity.js";
import { groupDailySeriesResponse } from "../groupDailySeriesResponse.js";
import { buildLatestMovements } from "../latestMovements.js";
import { cardPaymentMoney, loadCardPaymentTransfers } from "../latestCardPayments.js";
import type { Acct, Ledger } from "./simulate.js";
import { creditCardInstallmentsResponse } from "../creditCardInstallments.js";
import { buildCcGlanceForAccount } from "../ccGlance.js";
import { ccGroupLanesResponse } from "../ccGroupLanes.js";
import { CREDIT_CARD_GROUP_SLUG } from "../liabilitiesGlance.js";
import { buildDashboardCcUpcomingPayments } from "../dashboardCcUpcomingPayments.js";
import { ccOwedByCurrency } from "../ccOwedByCurrency.js";
import { chileCalendarTodayYmd } from "../chileDate.js";
import { HOME_CURRENCY } from "../displayUnits.js";
import { PAYSLIP_LINES_SQL } from "../payslipLines.js";

/** A UF figure as the generator stores it: 4 decimals. */
export const roundStoredUf = (v: number): number => Math.round(v * 1e4) / 1e4;

export type DemoDbReport = {
  today: Ymd;
  movements: number;
  cartolas: number;
  statements: number;
  statementLines: number;
  installmentPlans: number;
  payslips: { contract: number; contractor: number; us: number; linked: number; unmatched: number };
  /** Each property: its loan's cuotas on file, the cuota card lines linked, the rents marked. */
  properties: { key: string; equityClp: number; loanClp: number; cuotas: number; linkedCardLines: number; rents: number; bills: number }[];
  /** The US chapter's cards (the dollar and the euro card): statements, lines, payments, plans. */
  abroadCards: { card: string; currency: string; statements: number; lines: number; payments: number; plans: number }[];
  /** The story's plans checked against the ledger, every card. */
  plansChecked: number;
  /** The largest month of the flows overview's «sin explicar» after the story's own conversion costs (CLP). */
  cashUnexplainedWorstClp: number;
  /** The US chapter: the US checking account's statement rows and its gastos lines, and the savings account's balance. */
  us: { statementRows: number; gastosLines: number; balanceUsd: number; savingsUsd: number | null } | null;
  /** The Chilean money-market fund today (null without one). */
  savingsFundClp: number | null;
  /**
   * The returns across the border: each filed 1040 (lines 24 / 35a / 37 and the movement that
   * settled it) and each filed F22 with a US salary (1030, 748, 1018, 304, 305).
   */
  returns: {
    f1040: { taxYear: number; line24: number; line35a: number; line37: number; settlementMovementId: number | null }[];
    f22: {
      taxYear: number;
      regime: "resident" | "nonresident" | "split";
      c1030: number;
      c748: number;
      c1018: number;
      c32: number;
      c34: number;
      c304: number;
      c305: number;
      creditApplied: number;
    }[];
  };
  netWorthClp: number;
  netWorthUsd: number;
  byAccount: { name: string; clp: number }[];
  /** Months the cushion (the fund, else the whole cash) sat above one and a half times the savings band's top. */
  monthsOutsideBand: number;
};

/** How far net worth may land from the person's target before the build complains. */
export const NET_WORTH_TOLERANCE = 0.25;

export function assertDemoInvariants(
  ledger: Ledger,
  ids: Map<Acct, number>,
  market: MarketReader,
  today: Ymd,
  extra: { payslips: EmploymentPayslipsApplyDetails | null }
): DemoDbReport {
  const problems: string[] = [];
  // The declared US income regime projects the month's pays still to come as the story pays them.
  problems.push(...checkDemoIncomeRegime(ledger.person, today));

  // The app's checking balances equal the ones the story kept.
  for (const acct of ["vista", "checking"] as const) {
    const expected = ledger.bank.filter((r) => r.account === acct).reduce((a, r) => a + r.amount, 0);
    const actual = checkingMovementBalanceClpAt(ids.get(acct)!, today);
    if (Math.round(actual) !== Math.round(expected)) problems.push(`${acct}: app balance ${actual}, story balance ${expected}`);
  }
  // Every chronological day of every cartola account stays at or above zero.
  for (const acct of ["vista", "checking"] as const) {
    const rows = ledger.bank.filter((r) => r.account === acct).sort((a, b) => a.date.localeCompare(b.date) || b.amount - a.amount);
    let bal = 0;
    let worst: { day: string; bal: number } | null = null;
    const byDay = new Map<string, number>();
    for (const r of rows) byDay.set(r.date, (byDay.get(r.date) ?? 0) + r.amount);
    for (const [day, delta] of [...byDay].sort()) {
      bal += delta;
      if (bal < 0 && (worst == null || bal < worst.bal)) worst = { day, bal };
    }
    if (worst) problems.push(`${acct} goes negative: ${worst.bal} on ${worst.day}`);
  }
  // Payslips pair with the deposits that paid them.
  if (extra.payslips && extra.payslips.unmatched.length + extra.payslips.ambiguous.length > 0) {
    problems.push(
      `payslips not paired: ${extra.payslips.unmatched.map((u) => u.document).join(", ")} ${extra.payslips.ambiguous.map((a) => a.document).join(", ")}`
    );
  }
  // Card payment debits all became transfers.
  const unpaired = (
    db
      .prepare(
        `SELECT COUNT(*) AS n FROM movements WHERE account_id = ? AND from_account_id IS NULL AND (note LIKE '%PAGO TARJETA CREDITO%' OR note LIKE '%COMPRA DE DIVISAS%')`
      )
      .get(ids.get("checking")!) as { n: number }
  ).n;
  if (unpaired > 0) problems.push(`${unpaired} card payment debit(s) were not paired with their card's evidence`);

  const usReport = checkUsChapter(ledger, ids, today, problems);
  const savingsFundClp = checkSavingsFund(ledger, ids, market, today, problems);
  const properties = checkProperties(ledger, ids, market, today, problems);
  const abroadCards = checkAbroadCards(ledger, ids, problems);
  const plansChecked = checkCardPlans(ledger, ids, today, problems);
  const cashUnexplainedWorstClp = checkCashExplained(problems);
  const returns = checkReturnsAcrossTheBorder(ledger, today, problems);
  checkOptionsWheel(ledger, ids, today, problems);

  // Net worth near the target.
  const byAccount: DemoDbReport["byAccount"] = [];
  let nw = 0;
  for (const [key, id] of ids) {
    const mark = accountMarkClpAtYmd(id, today);
    const v = mark?.value_clp ?? 0;
    const name = (db.prepare(`SELECT name FROM accounts WHERE id = ?`).get(id) as { name: string }).name;
    const liability = key.startsWith("loan:") || key.startsWith("card:");
    // A property account is marked as equity (value − its loan): the loan is already netted.
    const signed = key.startsWith("loan:") ? 0 : liability ? -v : v;
    nw += signed;
    byAccount.push({ name, clp: Math.round(liability ? -v : v) });
  }
  const fx = market.fx(today);
  const nwUsd = nw / fx;
  const target = ledger.person.netWorthTargetUsd;
  if (target != null && Math.abs(nwUsd / target - 1) > NET_WORTH_TOLERANCE) {
    problems.push(`net worth US$${Math.round(nwUsd)} is more than ${NET_WORTH_TOLERANCE * 100} % from US$${target}`);
  }

  const count = (sql: string) => (db.prepare(sql).get() as { n: number }).n;
  const report: DemoDbReport = {
    today,
    movements: count(`SELECT COUNT(*) AS n FROM movements`),
    cartolas: count(`SELECT COUNT(*) AS n FROM checking_cartola_imports`),
    statements: count(`SELECT COUNT(*) AS n FROM cc_statements`),
    statementLines: count(`SELECT COUNT(*) AS n FROM cc_statement_lines`),
    installmentPlans: count(`SELECT COUNT(*) AS n FROM cc_installment_purchases`),
    payslips: {
      contract: ledger.payslips.length,
      contractor: ledger.contractorPayslips.length,
      us: ledger.usPayslips.length,
      linked: extra.payslips?.linked ?? 0,
      unmatched: extra.payslips?.unmatched.length ?? 0,
    },
    netWorthClp: Math.round(nw),
    netWorthUsd: Math.round(nwUsd),
    byAccount,
    monthsOutsideBand: ledger.months.filter((m) => m.cushionClp > m.band[1] * 1.5).length,
    us: usReport,
    savingsFundClp,
    properties,
    abroadCards,
    plansChecked,
    cashUnexplainedWorstClp,
    returns,
  };
  if (problems.length > 0) {
    throw new Error(`demo invariants failed:\n  - ${problems.join("\n  - ")}\n${JSON.stringify(report, null, 1)}`);
  }
  return report;
}

/**
 * The US chapter: the US checking account's app balance is the story's and never dips below zero;
 * every pay stub is paired with the credit that paid it and checks clean against the federal law
 * (FICA, the percentage method); every debit the US statement lists is a gastos line; the W-2s
 * add up from the stored stubs; and the Retirement tree reads Chile / US.
 */
function checkUsChapter(ledger: Ledger, ids: Map<Acct, number>, today: Ymd, problems: string[]): DemoDbReport["us"] {
  const usId = ids.get("usChecking");
  if (usId == null) {
    if (ledger.usPayslips.length > 0 || ledger.usBank.length > 0) problems.push("US pay stubs or statement rows without a US checking account");
    return null;
  }
  const cents = (v: number) => Math.round(v * 100) / 100;
  const expected = cents(ledger.usCheckingBalanceUsd);
  const actual = cents(foreignCashBalanceAt(usId, today));
  if (Math.abs(actual - expected) > 0.005) problems.push(`US checking: app balance US$ ${actual}, story balance US$ ${expected}`);
  // Day by day, every movement the app reads on the account (statement rows and transfers).
  const rows = db
    .prepare(
      `SELECT id, account_id, from_account_id, to_account_id, ${minorAmountSql("amount_minor", "currency")} AS amount, currency, ${minorAmountSql("counter_amount_minor", "counter_currency")} AS counter_amount, counter_currency, occurred_on, note, units_delta, flow_kind
       FROM movements WHERE account_id = ? OR from_account_id = ? OR to_account_id = ?`
    )
    .all(usId, usId, usId) as MovementTransferRow[];
  const byDay = new Map<string, number>();
  for (const r of rows) byDay.set(r.occurred_on, (byDay.get(r.occurred_on) ?? 0) + signedNativeDeltaForAccountMovement(r, usId, "usd"));
  let bal = 0;
  for (const [day, delta] of [...byDay].sort()) {
    bal += delta;
    if (bal < -0.005) {
      problems.push(`US checking goes negative: US$ ${cents(bal)} on ${day}`);
      break;
    }
  }

  const stored = db
    .prepare(
      `SELECT COUNT(*) AS n, COALESCE(SUM(CASE WHEN movement_id IS NULL THEN 0 ELSE 1 END), 0) AS linked
         FROM payroll_work_earnings WHERE jurisdiction = 'us'`
    )
    .get() as { n: number; linked: number };
  if (stored.n !== ledger.usPayslips.length) problems.push(`${ledger.usPayslips.length} US pay stubs generated, ${stored.n} stored`);
  if (stored.linked !== stored.n) problems.push(`${stored.n - stored.linked} US pay stub(s) not paired with their credit`);
  const unclean = buildPayslipChecks().filter((c) => c.jurisdiction === "us" && (c.pending || c.differences.length > 0));
  if (unclean.length > 0) {
    problems.push(`${unclean.length} US pay stub(s) do not check clean: ${JSON.stringify(unclean.slice(0, 2).map((c) => c.differences))}`);
  }

  const debits = listForeignCheckingMovements(usId, "out");
  const lines = buildCheckingGastosLinesForAccounts([usId], {});
  if (debits.length === 0) problems.push("the US checking account lists no debits");
  if (lines.length !== debits.length) problems.push(`US checking: ${debits.length} debits, ${lines.length} gastos lines`);
  // A transfer to or from savings is a transfer leg, never a listed row (the statement prints it).
  const transferRows = ledger.usBank.filter((r) => r.transfer).length;
  const listed = listForeignCheckingMovements(usId, "in").length + debits.length;
  if (listed !== ledger.usBank.length - transferRows) problems.push(`US checking: ${ledger.usBank.length - transferRows} statement rows to write, ${listed} listed`);

  // The savings account: the app's balance is the story's, and it never dips below zero.
  const savingsId = ids.get("usSavings");
  let savingsUsd: number | null = null;
  if (savingsId != null) {
    if (ledger.usSavingsBalanceUsd == null) problems.push("a US savings account with no balance in the story");
    const expectedSavings = cents(ledger.usSavingsBalanceUsd ?? 0);
    savingsUsd = cents(foreignCashBalanceAt(savingsId, today));
    if (Math.abs(savingsUsd - expectedSavings) > 0.005) problems.push(`US savings: app balance US$ ${savingsUsd}, story balance US$ ${expectedSavings}`);
    const savingsRows = db
      .prepare(
        `SELECT id, account_id, from_account_id, to_account_id, ${minorAmountSql("amount_minor", "currency")} AS amount, currency, ${minorAmountSql("counter_amount_minor", "counter_currency")} AS counter_amount, counter_currency, occurred_on, note, units_delta, flow_kind
         FROM movements WHERE account_id = ? OR from_account_id = ? OR to_account_id = ?`
      )
      .all(savingsId, savingsId, savingsId) as MovementTransferRow[];
    const byDaySavings = new Map<string, number>();
    for (const r of savingsRows) byDaySavings.set(r.occurred_on, (byDaySavings.get(r.occurred_on) ?? 0) + signedNativeDeltaForAccountMovement(r, savingsId, "usd"));
    let sBal = 0;
    for (const [d, delta] of [...byDaySavings].sort()) {
      sBal += delta;
      if (sBal < -0.005) {
        problems.push(`US savings goes negative: US$ ${cents(sBal)} on ${d}`);
        break;
      }
    }
    if (ledger.usBank.length > 0 && transferRows === 0) problems.push("a US savings account, but the statement prints no transfer to or from it");
  } else if (ledger.usSavingsBalanceUsd != null) problems.push("a US savings balance in the story without a savings account");

  const totals = new Map(
    (
      db
        .prepare(
          `SELECT SUBSTR(w.pay_date, 1, 4) AS year, l.kind AS kind, SUM(l.amount) AS total
             FROM ${PAYSLIP_LINES_SQL} l JOIN payroll_work_earnings w ON w.id = l.payslip_id
            WHERE w.jurisdiction = 'us' GROUP BY year, l.kind`
        )
        .all() as { year: string; kind: string; total: number }[]
    ).map((r) => [`${r.year}|${r.kind}`, cents(r.total)])
  );
  for (const w of ledger.usW2s) {
    const boxes: [string, number][] = [
      ["federal_income_tax", w.federalWithheld],
      ["social_security_tax", w.socialSecurityTax],
      ["medicare_tax", w.medicareTax],
      ["retirement_401k_pretax", w.box12D],
      ["hsa", w.box12W],
    ];
    for (const [kind, v] of boxes) {
      const got = totals.get(`${w.year}|${kind}`) ?? 0;
      if (Math.abs(got - v) > 0.005) problems.push(`W-2 ${w.year}: ${kind} US$ ${v}, the stored stubs US$ ${got}`);
    }
  }

  if (ids.has("k401")) {
    const groups = db.prepare(`SELECT slug FROM portfolio_groups WHERE slug IN ('retirement_cl', 'retirement_us')`).all() as { slug: string }[];
    if (groups.length !== 2) problems.push(`the Retirement tree does not split into Chile and US (${groups.map((g) => g.slug).join(", ")})`);
    else {
      // Each retirement account sits on its own side of the split, and no account on both.
      const side = (slug: string) => new Set(accountIdsInPortfolioGroup(slug));
      const us = side("retirement_us");
      const cl = side("retirement_cl");
      for (const key of ["k401", "hsa", "rothIra"] as const) {
        const id = ids.get(key);
        if (id != null && !us.has(id)) problems.push(`${key} is not under Retirement › US`);
        if (id != null && cl.has(id)) problems.push(`${key} is under Retirement › Chile`);
      }
      for (const key of ["afpModelo", "afpUno", "afc", "apvA", "apvB"] as const) {
        const id = ids.get(key);
        if (id != null && !cl.has(id)) problems.push(`${key} is not under Retirement › Chile`);
        if (id != null && us.has(id)) problems.push(`${key} is under Retirement › US`);
      }
    }
  }
  return { statementRows: ledger.usBank.length, gastosLines: lines.length, balanceUsd: actual, savingsUsd };
}

/**
 * The options wheel (`optionsWheel.ts`): every series is an account that holds −1 contract from its
 * sale until its expiry and 0 from the expiry on (−1 today only while still open); the premiums and
 * the assignment legs on the ledger are the story's, to the cent; every assignment is linked to a
 * share leg of 100 shares at the strike; and the broker's dollar cash never dips below zero on any
 * day that moves it. Holds for zero, one or several assignments.
 */
function checkOptionsWheel(ledger: Ledger, ids: Map<Acct, number>, today: Ymd, problems: string[]): void {
  const cs = ledger.optionContracts;
  const cents = (n: number) => Math.round(n * 100);
  for (const c of cs) {
    const id = ids.get(c.key);
    if (id == null) {
      problems.push(`options: no account for ${c.occ}`);
      continue;
    }
    if (c.expiry < today) {
      if (optionContractsThroughDate(id, c.expiry) !== 0) problems.push(`options: ${c.occ} still holds contracts on its expiry ${c.expiry}`);
      if (c.outcome === "open") problems.push(`options: ${c.occ} expired ${c.expiry} but the story left it open`);
    }
    const heldToday = optionContractsThroughDate(id, today);
    const expected = c.outcome === "open" ? -1 : 0;
    if (heldToday !== expected) problems.push(`options: ${c.occ} holds ${heldToday} contracts today, the story ${expected}`);
    const dayBefore = optionContractsThroughDate(id, addDays(c.soldOn, -1));
    if (dayBefore !== 0 || optionContractsThroughDate(id, c.soldOn) !== -1) problems.push(`options: ${c.occ} is not short one contract from its sale day ${c.soldOn}`);
  }
  const sum = (sql: string) => (db.prepare(sql).get() as { s: number | null }).s ?? 0;
  const premiums = sum(`SELECT SUM(${minorAmountSql("amount_minor", "currency")}) AS s FROM movements WHERE flow_kind = 'option_sell_open'`);
  if (cents(premiums) !== cents(cs.reduce((a, c) => a + c.premiumUsd, 0))) problems.push(`options: premiums on the ledger ${premiums}, the story's ${cs.reduce((a, c) => a + c.premiumUsd, 0)}`);
  const assigned = cs.filter((c) => c.outcome === "assigned");
  const links = db.prepare(`SELECT ${minorAmountSql("s.amount_minor", "s.currency")} AS amount, s.units_delta AS units, s.flow_kind AS kind FROM option_assignments l JOIN movements s ON s.id = l.stock_movement_id`).all() as {
    amount: number;
    units: number;
    kind: string;
  }[];
  if (links.length !== assigned.length) problems.push(`options: ${links.length} assignment links, ${assigned.length} assigned series in the story`);
  const legs = links.reduce((a, l) => a + cents(l.amount) * (l.kind === "stock_buy" ? -1 : 1), 0);
  const storyLegs = assigned.reduce((a, c) => a + cents(c.strike * 100) * (c.right === "P" ? -1 : 1), 0);
  if (legs !== storyLegs) problems.push(`options: assignment legs on the ledger ${legs / 100}, the story's ${storyLegs / 100}`);
  if (links.some((l) => l.units !== 100)) problems.push("options: an assignment share leg is not 100 shares");
  const expires = sum(`SELECT COUNT(*) AS s FROM movements WHERE flow_kind = 'option_expire'`);
  if (expires !== cs.filter((c) => c.outcome === "expired").length) problems.push(`options: ${expires} expiry rows, ${cs.filter((c) => c.outcome === "expired").length} expired series in the story`);
  const ibkr = ids.get("ibkrUsd");
  if (ibkr != null) {
    const days = db
      .prepare(`SELECT DISTINCT occurred_on AS d FROM movements WHERE account_id = ? OR from_account_id = ? OR to_account_id = ? ORDER BY d`)
      .all(ibkr, ibkr, ibkr) as { d: string }[];
    for (const { d } of days) {
      if (d >= today) continue;
      const bal = foreignCashBalanceAt(ibkr, d);
      if (bal < -0.005) {
        problems.push(`options: IBKR dollar cash is ${bal} on ${d}`);
        break;
      }
    }
  }
}

/**
 * The Chilean money-market fund: the app values it at the cuotas held × the series' value today,
 * the cuotas being what the story holds (deposits less redemptions), and its cuotas never go below zero.
 */
function checkSavingsFund(ledger: Ledger, ids: Map<Acct, number>, market: MarketReader, today: Ymd, problems: string[]): number | null {
  const id = ids.get("savingsClp");
  if (id == null) {
    if (ledger.savingsClpUnits != null) problems.push("money-market cuotas in the story without a fund account");
    return null;
  }
  if (ledger.savingsClpUnits == null) {
    problems.push("a money-market fund account with no cuotas in the story");
    return null;
  }
  let units = 0;
  for (const m of [...ledger.direct].filter((d) => d.type === "transfer" && (d.from === "savingsClp" || d.to === "savingsClp")).sort((a, b) => a.date.localeCompare(b.date))) {
    if (m.type !== "transfer" || m.units == null) throw new Error("demo: a money-market transfer without cuotas");
    units = Math.round((units + (m.to === "savingsClp" ? m.units : -m.units)) * 1e4) / 1e4;
    if (units < -0.00005) problems.push(`money-market fund: cuotas below zero on ${m.date} (${units})`);
  }
  if (Math.abs(units - ledger.savingsClpUnits) > 0.00005) problems.push(`money-market fund: ${units} cuotas from the transfers, ${ledger.savingsClpUnits} in the story`);
  const expected = Math.round(units * market.fundUnit(MONEY_MARKET_SERIES_KEY, today));
  const actual = accountMarkClpAtYmd(id, today)?.value_clp ?? NaN;
  if (Math.abs(actual - expected) > 2) problems.push(`money-market fund: the app's value ${Math.round(actual)}, the story's ${expected}`);
  return Math.round(actual);
}

/**
 * Every US tax year whose April has passed has its 1040 filed and its refund or payment linked to the
 * US checking movement (to the dollar); every filed F22 of a year with a US salary declares it in
 * 1030 with its credit in 748 and 1018 — and the credit is the draft's (the filed 1040's tax).
 */
function checkReturnsAcrossTheBorder(ledger: Ledger, today: Ymd, problems: string[]): DemoDbReport["returns"] {
  const f1040: DemoDbReport["returns"]["f1040"] = [];
  // Every US payroll year whose April has passed was filed in the story (the loop below then checks the stored return).
  for (const year of new Set(ledger.usPayslips.map((p) => Number(p.payDate.slice(0, 4))))) {
    const filedOn = ledger.usAprilSettlements.get(year)?.filedOn;
    if (today >= `${year + 1}-04-30` && filedOn == null) problems.push(`1040 ${year}: US pay stubs in the year, no return filed in the story`);
  }
  for (const [year, s] of [...ledger.usAprilSettlements].sort((a, b) => a[0] - b[0])) {
    if (s.filedOn > today) continue;
    const filed = filedF1040(year);
    if (!filed) {
      problems.push(`1040 ${year}: filed on ${s.filedOn} in the story, not stored`);
      continue;
    }
    const settlement = f1040Settlement(year)!;
    const owed = (filed.lines["37"] ?? 0) - (filed.lines["35a"] ?? 0);
    if (owed !== s.usd) problems.push(`1040 ${year}: the filed return settles US$${owed}, the story booked US$${s.usd}`);
    if (settlement.expected && s.settledOn <= today) {
      if (settlement.links.length !== 1 || settlement.difference !== 0) {
        problems.push(`1040 ${year}: settlement links ${settlement.links.length}, difference ${settlement.difference}`);
      }
    }
    f1040.push({
      taxYear: year,
      line24: filed.lines["24"] ?? 0,
      line35a: filed.lines["35a"] ?? 0,
      line37: filed.lines["37"] ?? 0,
      settlementMovementId: settlement.links[0]?.movement_id ?? null,
    });
  }
  const f22: DemoDbReport["returns"]["f22"] = [];
  const usYears = new Set(ledger.usPayslips.map((p) => Number(p.payDate.slice(0, 4))));
  for (const year of [...usYears].sort()) {
    const taxYear = year + 1;
    const filedRows = db.prepare(`SELECT code, amount FROM sii_f22_filed WHERE tax_year = ?`).all(taxYear) as { code: number; amount: number }[];
    if (filedRows.length === 0) continue;
    const filed = new Map(filedRows.map((r) => [r.code, r.amount]));
    if (year < CHILE_US_TREATY_FIRST_INCOME_YEAR) problems.push(`F22 AT${taxYear}: a US salary before the treaty`);
    const d = buildF22Draft(taxYear, today);
    const applied = d.foreignSalaryCredit?.appliedClp ?? 0;
    const stubsInYear = ledger.usPayslips.filter((p) => p.payDate.startsWith(`${year}-`)).length;
    // The stubs of the resident part are declared (1030, credited); those of a non-resident window are
    // not — they must be in the excluded list, with their count (the declared residency, taxResidency.ts).
    // A non-resident year's display block is the non-resident window's: nothing of it is declared.
    const declaredStubs = d.regime === "nonresident" ? 0 : d.foreignSalary.stubs.length;
    if (declaredStubs > 0) {
      if (!((filed.get(1030) ?? 0) > 0)) problems.push(`F22 AT${taxYear}: a US salary in ${year} but no code 1030`);
      if (!(applied > 0)) problems.push(`F22 AT${taxYear}: no credit for the US tax on the salary`);
      if ((filed.get(1018) ?? 0) < applied) problems.push(`F22 AT${taxYear}: 1018 ${filed.get(1018)} below the salary credit ${applied}`);
      if (d.foreignSalary.usTaxSource !== "filed") problems.push(`F22 AT${taxYear}: the credit reads the ${d.foreignSalary.usTaxSource} 1040, not the filed one`);
    } else if (filed.has(1030)) {
      problems.push(`F22 AT${taxYear}: code 1030 filed while the US salary falls in the non-resident window`);
    }
    const excludedStubs = d.excluded.find((x) => x.kind === "us_salary")?.count ?? 0;
    if (declaredStubs + excludedStubs !== stubsInYear) {
      problems.push(`F22 AT${taxYear}: ${stubsInYear} US stubs, ${declaredStubs} declared + ${excludedStubs} excluded`);
    }
    if ((filed.get(1030) ?? 0) !== (d.draft[1030] ?? 0)) problems.push(`F22 AT${taxYear}: filed 1030 ${filed.get(1030)} vs draft ${d.draft[1030]}`);
    if (d.regime !== "resident") {
      if ((filed.get(34) ?? 0) !== (d.draft[34] ?? 0)) problems.push(`F22 AT${taxYear}: filed 34 ${filed.get(34)} vs draft ${d.draft[34]}`);
      if ((d.nonresident?.rentals.taxableRentClp ?? 0) > 0 && !((d.draft[34] ?? 0) > 0)) {
        problems.push(`F22 AT${taxYear}: taxable rent in the non-resident part but no Impuesto Adicional (34)`);
      }
    }
    f22.push({
      taxYear,
      regime: d.regime,
      c1030: filed.get(1030) ?? 0,
      c748: filed.get(748) ?? 0,
      c1018: filed.get(1018) ?? 0,
      c32: filed.get(32) ?? 0,
      c34: filed.get(34) ?? 0,
      c304: filed.get(304) ?? 0,
      c305: filed.get(305) ?? 0,
      creditApplied: applied,
    });
  }
  return { f1040, f22 };
}

/**
 * Every house: the app's loan balance and property equity are the story's, every cuota and prepago is
 * a `loan_payments` row of its own loan, every regular cuota's card line is linked to the deposit it
 * funded, every rent credit is the rent of its place, every bill a bill row of its place, and a DFL-2
 * place's contribuciones are halved exactly the years the app says the halving lasts.
 */
function checkProperties(ledger: Ledger, ids: Map<Acct, number>, market: MarketReader, today: Ymd, problems: string[]): DemoDbReport["properties"] {
  const out: DemoDbReport["properties"] = [];
  const places = new Map(listRealEstatePlaces().map((p) => [p.slug, p]));
  for (const m of ledger.mortgages) {
    const h = m.house;
    const propertyId = ids.get(`property:${h.key}`)!;
    const loanId = ids.get(`loan:${h.key}`)!;
    const uf = market.uf(today);
    const balanceUf = mortgageBalanceUf(m, today);
    const loanClp = accountMarkClpAtYmd(loanId, today)?.value_clp ?? NaN;
    // The app values the balance as stored (4 decimals of UF, `roundStoredUf`), so the story's balance is
    // compared rounded the same way; what is left is the app's rounding of pesos, at most 1 peso.
    const storedLoanClp = roundStoredUf(balanceUf) * uf;
    if (Math.abs(loanClp - storedLoanClp) > 1) problems.push(`${h.key}: the app's loan ${Math.round(loanClp)}, the story's ${Math.round(storedLoanClp)}`);
    const last = [...m.cuotas].filter((c) => c.date <= today).sort((a, b) => a.date.localeCompare(b.date)).at(-1);
    const appraisalDay = last?.date ?? m.pieDate;
    const valueUf = Math.round(h.valueUf * Math.pow(1 + h.monthlyAppreciation, Math.max(0, (Date.parse(appraisalDay) - Date.parse(m.pieDate)) / (30.44 * 86_400_000))) * 1e4) / 1e4;
    const equityClp = accountMarkClpAtYmd(propertyId, today)?.value_clp ?? NaN;
    const storyEquity = (valueUf - balanceUf) * uf;
    if (Math.abs(equityClp - storyEquity) > 5) problems.push(`${h.key}: the app's equity ${Math.round(equityClp)}, the story's ${Math.round(storyEquity)}`);

    const count = (sql: string, ...args: unknown[]) => (db.prepare(sql).get(...args) as { n: number }).n;
    const payments = count(`SELECT COUNT(*) AS n FROM loan_payments WHERE loan_account_id = ? AND leg = 'loan'`, loanId);
    const cuotas = m.cuotas.filter((c) => c.date <= today).length;
    if (payments !== cuotas) problems.push(`${h.key}: ${cuotas} cuotas and prepagos, ${payments} loan_payments rows`);
    const linked = count(
      `SELECT COUNT(*) AS n FROM flow_links l JOIN movements d ON d.flow_id = l.counterpart_flow_id
        WHERE l.kind = 'funded_deposit' AND l.depto_cuota IS NOT NULL AND d.account_id = ?`,
      propertyId
    );
    const regular = m.cuotas.filter((c) => c.n != null && c.date <= today).length;
    if (linked !== regular) problems.push(`${h.key}: ${regular} regular cuotas, ${linked} cuota card lines linked to their deposit`);

    const place = places.get(h.key);
    if (!place) {
      problems.push(`${h.key}: no real-estate place`);
      continue;
    }
    const rents = ledger.rents.filter((r) => r.house === h.key);
    const marked = count(
      `SELECT COUNT(*) AS n FROM flow_income_overrides o JOIN expense_accounts a ON a.id = o.rent_place_id WHERE o.income_kind = 'rent' AND a.slug = ?`,
      h.key
    );
    if (marked !== rents.length) problems.push(`${h.key}: ${rents.length} rent credits, ${marked} marked as its rent`);
    const bills = ledger.placeBills.filter((b) => b.house === h.key);
    const rows = count(`SELECT COUNT(*) AS n FROM expense_entries WHERE expense_account_id = ?`, place.id);
    if (rows !== bills.length) problems.push(`${h.key}: ${bills.length} bills paid, ${rows} bill rows`);
    if ((h.dfl2 != null) !== place.dfl2) problems.push(`${h.key}: DFL-2 in the story ${h.dfl2 != null}, in the app ${place.dfl2}`);
    for (const b of bills) {
      if (b.kind !== "contribuciones") continue;
      const through = place.dfl2_contribuciones_halved_through;
      const appHalves = through != null && Number(b.date.slice(0, 4)) <= through;
      if (Boolean(b.halved) !== appHalves) problems.push(`${h.key}: contribuciones of ${b.date} halved ${Boolean(b.halved)}, the app's window says ${appHalves}`);
    }
    out.push({ key: h.key, equityClp: Math.round(equityClp), loanClp: Math.round(loanClp), cuotas: payments, linkedCardLines: linked, rents: marked, bills: rows });
  }
  return out;
}

/**
 * The cards of the US chapter (the dollar card and the euro card), each in its issuer's one
 * currency: every statement bills exactly its charges (the purchases less a store's credits, the
 * issuer's fees and the cuotas it prints, a 00/N row billing nothing) and carries the previous one's payment as a line,
 * and every payment is a transfer from US checking to the card on the payment day for the payment
 * (the euro card's in dollars, its counter leg the euros paid).
 */
function checkAbroadCards(ledger: Ledger, ids: Map<Acct, number>, problems: string[]): DemoDbReport["abroadCards"] {
  const out: DemoDbReport["abroadCards"] = [];
  for (const card of ledger.person.cards) {
    if (card.issuer !== "lonestar" && card.issuer !== "euronova") continue;
    const label = `${card.displayName}`;
    const cardId = ids.get(`card:${card.key}`)!;
    const usId = ids.get("usChecking");
    if (usId == null) {
      problems.push(`${label}: no US checking account to pay it`);
      continue;
    }
    const frame = cardBillingCurrency(cardId);
    const statements = db
      .prepare(
        `SELECT s.id, s.statement_date, ${minorAmountSql("s.monto_facturado_minor", "s.currency")} AS monto_facturado,
                COALESCE((SELECT ${minorAmountSql("SUM(l.amount_minor)", "s.currency")} FROM cc_statement_lines l WHERE l.statement_id = s.id AND l.currency = s.currency AND l.installment_flag = 0 AND l.kind <> 'card_payment'), 0) AS charges,
                COALESCE((SELECT ${minorAmountSql("SUM(l.cuota_amount_minor)", "s.currency")} FROM cc_statement_lines l WHERE l.statement_id = s.id AND l.currency = s.currency AND l.installment_flag = 1 AND l.nro_cuota_current >= 1), 0) AS cuotas,
                (SELECT COUNT(*) FROM cc_statement_lines l WHERE l.statement_id = s.id) AS lines
           FROM cc_statements s WHERE s.account_id = ? AND s.source_kind != 'listing_open'`
      )
      .all(cardId) as { id: number; statement_date: string; monto_facturado: number; charges: number; cuotas: number; lines: number }[];
    const story = ledger.statements.filter((s) => s.card === card.key);
    if (statements.length !== story.length) problems.push(`${label}: ${story.length} statements closed, ${statements.length} on file`);
    if (story.some((s) => s.currency !== frame)) problems.push(`${label}: a statement in another currency than its frame ${frame}`);
    for (const s of statements) {
      if (Math.abs(s.monto_facturado - s.charges - s.cuotas) > 0.005) {
        problems.push(`${label} ${s.statement_date}: billed ${s.monto_facturado}, its charges ${s.charges} and cuotas ${s.cuotas}`);
      }
    }
    const paymentLines = db
      .prepare(
        `SELECT l.transaction_date AS day, ${minorAmountSql("l.amount_minor", "l.currency")} AS amount FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id
          WHERE s.account_id = ? AND l.currency = ? AND l.installment_flag = 0 AND l.kind = 'card_payment'`
      )
      .all(cardId, frame) as { day: string; amount: number }[];
    // What reached the card in its own currency: the transfer's amount, or its counter leg (the euros a dollar autopay bought).
    const transfers = db
      .prepare(
        `SELECT occurred_on AS day, CASE WHEN currency = ? THEN ${minorAmountSql("amount_minor", "currency")} ELSE ${minorAmountSql("counter_amount_minor", "counter_currency")} END AS amount
           FROM movements WHERE from_account_id = ? AND to_account_id = ? AND flow_kind = 'pago_tarjeta' AND (currency = ? OR counter_currency = ?)`
      )
      .all(frame, usId, cardId, frame, frame) as { day: string; amount: number }[];
    const otherPayments = (
      db.prepare(`SELECT COUNT(*) AS n FROM movements WHERE to_account_id = ? AND (from_account_id IS NULL OR from_account_id <> ?)`).get(cardId, usId) as { n: number }
    ).n;
    if (otherPayments > 0) problems.push(`${label}: ${otherPayments} movement(s) into the card from elsewhere than US checking`);
    // A statement line prints its day as dd/mm/yyyy, a movement as ISO.
    const iso = (day: string) => (/^\d{2}\/\d{2}\/\d{4}$/.test(day) ? `${day.slice(6, 10)}-${day.slice(3, 5)}-${day.slice(0, 2)}` : day);
    const key = (day: string, amount: number) => `${iso(day)}|${Math.round(Math.abs(amount) * 100)}`;
    const paid = new Set(transfers.map((t) => key(t.day, t.amount)));
    const unpaired = paymentLines.filter((l) => !paid.has(key(l.day, l.amount)));
    if (unpaired.length > 0) problems.push(`${label}: ${unpaired.length} payment line(s) with no transfer from US checking (${unpaired.slice(0, 3).map((u) => `${u.day} ${u.amount}`).join(", ")})`);
    const settledInStory = story.filter((s) => s.paidPrevious > 0).length;
    if (paymentLines.length !== settledInStory) problems.push(`${label}: ${settledInStory} payments in the story, ${paymentLines.length} payment lines`);
    // A payment made after the last close is the next statement's line; every other one is printed.
    const lastClose = story.map((s) => s.close).sort().at(-1) ?? null;
    const printed = new Set(paymentLines.map((l) => key(l.day, l.amount)));
    const unprinted = transfers.filter((t) => !printed.has(key(t.day, t.amount)) && (lastClose == null || t.day <= lastClose));
    if (unprinted.length > 0) problems.push(`${label}: ${unprinted.length} transfer(s) from US checking no statement prints (${unprinted.slice(0, 3).map((u) => `${u.day} ${u.amount}`).join(", ")})`);
    checkSingleFrameCard(cardId, label, frame, problems);
    out.push({
      card: card.key,
      currency: frame,
      statements: statements.length,
      lines: statements.reduce((a, s) => a + s.lines, 0),
      payments: transfers.length,
      plans: ledger.plans.filter((p) => p.card === card.key).length,
    });
  }
  return out;
}

/**
 * A card that bills in one currency, its frame (docs/card-billing-frame-plan.md): its facturaciones,
 * cupo, lane and upcoming payments are in it, and no other side appears in its payloads or its
 * stored billing rows (its peso `valuations` are its value, not a billing figure).
 */
function checkSingleFrameCard(cardId: number, label: string, frame: string, problems: string[]): void {
  const fail = (what: string) => problems.push(`${label} frame: ${what}`);
  const ledger = creditCardInstallmentsResponse(cardId);
  if (ledger.billing_currency !== frame) fail(`billing currency ${ledger.billing_currency}`);
  for (const f of ledger.facturaciones ?? []) {
    const [own, ...others] = f.streams;
    if (own?.currency !== frame || own.facturado == null || others.length > 0) {
      fail(`facturación ${f.billing_month} bills ${own?.facturado ?? "nothing"} in ${own?.currency ?? "no stream"} with other streams ${others.map((x) => x.currency).join(",") || "none"}`);
    }
  }
  const cupos = db.prepare(`SELECT currency FROM credit_card_cupos WHERE account_id = ?`).all(cardId) as { currency: string }[];
  if (cupos.map((c) => c.currency).join() !== frame) fail(`cupos in ${cupos.map((c) => c.currency).join(",") || "none"}`);
  if (ledger.cupo?.total == null || ledger.cupo.used == null) fail(`no cupo in ${frame} on its payload`);
  const glance = buildCcGlanceForAccount(cardId);
  if (glance == null || glance.billing_currency !== frame || glance.sides.some((s) => s.currency !== frame)) {
    fail(`glance sides ${glance?.sides.map((s) => s.currency).join(",") ?? "none"}`);
  }
  const lane = ccGroupLanesResponse(CREDIT_CARD_GROUP_SLUG, HOME_CURRENCY).cards.find((c) => c.account_id === cardId);
  if (lane == null) fail("no lane on the credit-card group");
  else if (lane.billing_currency !== frame || lane.owed.some((o) => o.currency !== frame)) {
    fail(`lane in ${lane.billing_currency} owing ${lane.owed.map((o) => `${o.currency} ${o.amount}`).join(" + ")}`);
  }
  const upcoming = buildDashboardCcUpcomingPayments()
    .months.flatMap((m) => m.payments)
    .filter((p) => p.account_id === cardId);
  for (const p of upcoming) {
    if (p.row.currency !== frame || Object.keys(p.row.owed).some((c) => c !== frame)) {
      fail(`upcoming payment ${p.row.billing_month} in ${p.row.currency} owing ${Object.keys(p.row.owed).join(",")}`);
    }
  }
  const owed = ccOwedByCurrency(cardId, chileCalendarTodayYmd());
  if (owed.frame_currency !== frame || owed.streams.some((st) => st.currency !== frame)) {
    fail(`owed in ${owed.frame_currency} with streams ${owed.streams.map((st) => st.currency).join(",")}`);
  }
  for (const table of ["cc_owed_anchors", "cc_billing_month_metrics"]) {
    const other = db.prepare(`SELECT DISTINCT currency FROM ${table} WHERE account_id = ? AND currency <> ?`).all(cardId, frame) as { currency: string }[];
    if (other.length > 0) fail(`${table} rows in ${other.map((r) => r.currency).join(",")}`);
  }
}

/** The net-worth daily series' window the invariants build (the US chapter's cards' whole history). */
const NET_WORTH_SERIES_DAYS = 1_100;
/** «Últimos movimientos» as the home page asks for it. */
const LATEST_MOVEMENTS_LIMIT = 100;

/**
 * Every card's purchases in cuotas, whatever its currency: each plan of the story is one plan on
 * file in its currency with the story's count, price and total; every cuota a statement printed fits
 * its plan by the issuer's split of the total (exactly, `printedCuotaFitsPlan` with no printed
 * cuotas to lean on); the cuotas each closed facturación's statements bill are the ledger's cuota a
 * pagar of that stream (`ccBilledCuotasIdentity`, nothing unexplained); a plan whose last cuota has
 * billed is settled and a live one has the story's cuotas left; an interest plan's interest is the
 * story's (Σ cuotas − price, in its currency); the card's glance and its lane on the credit-card
 * group build in pesos, dollars and euros; and the net-worth daily series builds in each.
 */
function checkCardPlans(ledger: Ledger, ids: Map<Acct, number>, today: Ymd, problems: string[]): number {
  let checked = 0;
  for (const card of ledger.person.cards) {
    const cardId = ids.get(`card:${card.key}`)!;
    const label = card.displayName;
    // A plan is on file once a statement prints it (its 00/N row, else cuota 1): one bought in an
    // open cycle is the next statement's.
    const story = ledger.plans.filter((p) => p.card === card.key && (p.preambleClose ?? p.firstClose) <= today);
    const rows = db
      .prepare(`SELECT id, merchant, purchase_date, ${minorAmountSql("total_amount_minor", "currency")} AS total_amount, currency, cuotas_totales FROM cc_installment_purchases WHERE account_id = ?`)
      .all(cardId) as { id: number; merchant: string; purchase_date: string; total_amount: number; currency: string; cuotas_totales: number }[];
    if (rows.length !== story.length) problems.push(`${label}: ${story.length} plans in the story, ${rows.length} on file`);
    const split = cuotaSplitRuleOfIssuer(card.issuer);
    const payload = ccInstallmentsDbApiPayload(cardId);
    const interest = new Map(ccInstallmentInterestForAccount(cardId).map((i) => [i.purchase_id, i]));
    for (const p of story) {
      const row = rows.find((r) => r.merchant === p.merchant && r.purchase_date === p.purchaseDate);
      if (!row) {
        problems.push(`${label}: plan ${p.merchant} ${p.purchaseDate} not on file`);
        continue;
      }
      checked++;
      const coin = 10 ** currencyMinorDigits(p.currency);
      const same = (a: number, b: number) => Math.round(a * coin) === Math.round(b * coin);
      if (row.currency !== p.currency || row.cuotas_totales !== p.cuotas || !same(row.total_amount, p.total)) {
        problems.push(`${label} ${p.merchant}: on file ${row.currency} ${row.total_amount} in ${row.cuotas_totales}, story ${p.currency} ${p.total} in ${p.cuotas}`);
      }
      const printed = db
        .prepare(`SELECT cuota_current, ${minorAmountSql("amount_minor", "currency")} AS amount, currency FROM cc_installment_payments WHERE purchase_id = ? AND cuota_current >= 1`)
        .all(row.id) as { cuota_current: number; amount: number; currency: string }[];
      const issuerSplit = splitPrincipalIntoCuotaAmounts(p.total, p.cuotas, currencyMinorDigits(p.currency), split.split);
      for (const c of printed) {
        const fits = printedCuotaFitsPlan({ total: p.total, cuotas: p.cuotas, split, printedCuotas: [] }, c.amount, currencyMinorDigits(p.currency));
        if (!split.evidenced || !fits || c.currency !== p.currency || !same(c.amount, issuerSplit[c.cuota_current - 1]!)) {
          problems.push(
            `${label} ${p.merchant}: cuota ${c.cuota_current} printed ${c.currency} ${c.amount}, the issuer's ${split.evidenced ? "" : "unevidenced "}split (${split.split}) gives ${issuerSplit[c.cuota_current - 1]}`
          );
        }
      }
      const billedByToday = p.cuotaAmounts.filter((_, i) => cardCloseOfCuota(p, i + 1) <= today).length;
      // A plan with cuotas still to bill is active; one whose last cuota billed is completed once
      // that facturación's pay-by has passed (earlier when its payment is on file: either list until then).
      const settled = billedByToday === p.cuotas;
      const finalPayBy = cardPayBy(cardOf(p), cardCloseOfCuota(p, p.cuotas));
      const active = payload.purchases.find((x) => x.purchase_db_id === row.id);
      const completed = payload.purchases_completed.find((x) => x.purchase_db_id === row.id);
      const plan = active ?? completed;
      if (!plan) problems.push(`${label} ${p.merchant}: in neither of the card's plan lists`);
      else if (!settled && !active) problems.push(`${label} ${p.merchant}: cuotas left to bill, not among the active plans`);
      else if (settled && today >= finalPayBy && !completed) problems.push(`${label} ${p.merchant}: its last facturación's pay-by ${finalPayBy} passed, not among the completed plans`);
      else if (plan.installments_paid !== billedByToday || plan.remaining_installments !== p.cuotas - billedByToday) {
        problems.push(`${label} ${p.merchant}: ${plan.installments_paid} cuotas billed and ${plan.remaining_installments} left on file, ${billedByToday} billed by today in the story`);
      } else if (settled && plan.remaining_principal !== 0) {
        problems.push(`${label} ${p.merchant}: settled in the story, ${plan.remaining_principal} left on file`);
      }
      const storyInterest = Math.round((p.total - p.principal) * coin) / coin;
      const onFile = interest.get(row.id);
      if (storyInterest > 0 && billedByToday > 0 ? onFile == null || !same(onFile.interest, storyInterest) : onFile != null) {
        problems.push(`${label} ${p.merchant}: interest ${onFile ? onFile.interest : "none"} on file, ${storyInterest} in the story`);
      }
    }
    const unexplained = ccBilledCuotasIdentity(cardId).filter((m) => Math.abs(m.unexplained) > 0);
    for (const m of unexplained.slice(0, 5)) {
      problems.push(`${label} ${m.billing_month}${m.currency ? ` (${m.currency})` : ""}: statements bill ${m.billed} in cuotas, the ledger ${m.cuota_a_pagar}`);
    }
    if (cardStoppedBilling(cardId)) continue;
    if (buildCcGlanceForAccount(cardId) == null) problems.push(`${label}: no glance`);
    for (const unit of ["clp", "usd", "eur"] as const) { // convention-ok: the demo's lanes are checked in every core display unit
      const lane = ccGroupLanesResponse(CREDIT_CARD_GROUP_SLUG, unit).cards.find((c) => c.account_id === cardId);
      if (lane == null) problems.push(`${label}: no lane on the credit-card group in ${unit}`);
      else if (lane.billing_currency !== cardBillingCurrency(cardId)) problems.push(`${label}: lane in ${lane.billing_currency} (unit ${unit})`);
    }
  }
  // Every card payment as «Últimos movimientos» states it (the list shows the latest only).
  for (const t of loadCardPaymentTransfers()) {
    try {
      cardPaymentMoney(t);
    } catch (e) {
      problems.push(`card payment ${t.movement_id}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  // What the cards feed outside the card pages: the net-worth series nets the cards from their
  // opening (a card billing in another currency than pesos, before its first anchor too), and
  // «Últimos movimientos» lists the card payments (a dollar autopay buying a euro card's euros).
  for (const unit of ["clp", "usd", "eur"] as const) { // convention-ok: the payloads are checked in every core display unit
    for (const [what, build] of [
      ["net-worth daily series", () => groupDailySeriesResponse("net_worth", unit, NET_WORTH_SERIES_DAYS, false)],
      ["latest movements", () => buildLatestMovements(LATEST_MOVEMENTS_LIMIT, unit)],
    ] as const) {
      try {
        build();
      } catch (e) {
        problems.push(`${what} in ${unit}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }
  return checked;

  function cardOf(p: Ledger["plans"][number]) {
    return ledger.person.cards.find((c) => c.key === p.card)!;
  }
  /** The close that bills cuota `n` of a plan: one card close a month from its first. */
  function cardCloseOfCuota(p: Ledger["plans"][number], n: number): Ymd {
    return cardClose(cardOf(p), addMonths(p.firstClose.slice(0, 7), n - 1));
  }
}

/** How far a month of the flows overview's «sin explicar» may sit from the story's own conversion costs (CLP). */
export const CASH_UNEXPLAINED_TOLERANCE_CLP = 1_000;

/**
 * The flows overview's «sin explicar» every month: what checking moved that no leg of the overview
 * accounts for. The overview carries the fx result of the dollars held in the checking accounts
 * (`cash_fx`), so what is left is two frame costs the story states and no leg counts, both
 * computed here from the movements and the app's own rates:
 * - the bank's spread on each conversion between two checking accounts (a dollar sale at
 *   `fx × 0,992`, a purchase at `÷ fx × 0,995`, `simulate.ts`): the value that entered less the
 *   value that left, dollars at the sell rate the app holds them at;
 * - the half spread on every dollar flow the legs count at the day's mid (`fx_daily`: the US
 *   salary and the other single-leg rows of a dollar checking account, its card autopays — the
 *   income lines, the gastos lines and `loadCardPaymentsFromChecking` price them so) while the
 *   dollars are held at the sell rate: signed dollars × (sell − mid).
 * What those two leave is rounding (3 pesos on 2026-11-10); anything beyond is a bug (a cuota
 * counted as a gasto and as a deposit, a payment no leg sees).
 */
function checkCashExplained(problems: string[]): number {
  const checking = new Set(accountIdsUnderCheckingAccounts());
  const dollar = listForeignCheckingAccountIds();
  const cards = new Set(listCreditCardMasterAccountIds());
  const sell = (day: string) => {
    const r = convertValue(1, "usd", "clp", day, "asset");
    if (r == null) throw new Error(`demo invariants: no USD sell rate on or before ${day}`);
    return r;
  };
  const mid = (day: string) => {
    const r = storedPairRate("usd", "clp", day);
    if (!r) throw new Error(`demo invariants: no fx_daily row on or before ${day}`);
    return r.mid;
  };
  const inClp = (amount: number, currency: string, day: string) => {
    if (currency === "clp") return amount; // convention-ok: the demo story's money is in pesos and dollars
    if (currency === "usd") return amount * sell(day); // convention-ok: the demo story's money is in pesos and dollars
    throw new Error(`demo invariants: unexpected currency ${currency} on ${day}`);
  };
  const knownByMonth = new Map<string, number>();
  const add = (month: string, clp: number) => knownByMonth.set(month, (knownByMonth.get(month) ?? 0) + clp);
  // The conversions between two checking accounts: what the receiving leg is worth less what left.
  const conversions = db
    .prepare(`SELECT from_account_id, to_account_id, ${minorAmountSql("amount_minor", "currency")} AS amount, currency, ${minorAmountSql("counter_amount_minor", "counter_currency")} AS counter_amount, counter_currency, occurred_on FROM movements WHERE from_account_id IS NOT NULL AND counter_currency IS NOT NULL`)
    .all() as { from_account_id: number; to_account_id: number; amount: number; currency: string; counter_amount: number; counter_currency: string; occurred_on: string }[];
  for (const t of conversions) {
    if (!checking.has(t.from_account_id) || !checking.has(t.to_account_id)) continue;
    add(t.occurred_on.slice(0, 7), inClp(t.counter_amount, t.counter_currency, t.occurred_on) - inClp(t.amount, t.currency, t.occurred_on));
  }
  // The dollar flows the legs count at the mid, held at the sell rate.
  for (const id of dollar) {
    const rows = db
      .prepare(
        `SELECT id, account_id, from_account_id, to_account_id, ${minorAmountSql("amount_minor", "currency")} AS amount, currency, ${minorAmountSql("counter_amount_minor", "counter_currency")} AS counter_amount, counter_currency, occurred_on, note, units_delta, flow_kind
           FROM movements WHERE account_id = ? OR from_account_id = ?`
      )
      .all(id, id) as MovementTransferRow[];
    for (const r of rows) {
      // Its own rows, and its payments into a card master (a transfer elsewhere is a deposit leg).
      if (r.from_account_id != null && (r.to_account_id == null || !cards.has(r.to_account_id))) continue;
      add(r.occurred_on.slice(0, 7), signedNativeDeltaForAccountMovement(r, id, "usd") * (sell(r.occurred_on) - mid(r.occurred_on)));
    }
  }
  let worst = 0;
  const off: string[] = [];
  for (const r of buildFlowsOverviewPayload("clp", "total", null).months) {
    const residual = r.cash_unexplained - (knownByMonth.get(r.period_month) ?? 0);
    worst = Math.max(worst, Math.abs(residual));
    if (Math.abs(residual) > CASH_UNEXPLAINED_TOLERANCE_CLP) {
      off.push(`${r.period_month} ${Math.round(r.cash_unexplained)} (fx ${Math.round(r.cash_fx)}, known costs ${Math.round(knownByMonth.get(r.period_month) ?? 0)})`);
    }
  }
  if (off.length > 0) problems.push(`flows overview «sin explicar» beyond ${CASH_UNEXPLAINED_TOLERANCE_CLP} after the story's conversion costs: ${off.slice(0, 8).join("; ")}${off.length > 8 ? ` … ${off.length} months` : ""}`);
  return Math.round(worst);
}
