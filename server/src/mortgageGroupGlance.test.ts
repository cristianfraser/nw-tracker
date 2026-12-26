import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addCalendarMonths } from "nw-tracker-contracts";
import { db } from "./db.js";
import { loanAccountImportKey, propertyAccountImportKey } from "./accountIdentityKeys.js";
import { propertyLoanPairs } from "./accountRoles.js";
import { cachedAccountDetailBundle } from "./accountDetailBundle.js";
import { clearAggregationCache } from "./cacheRegistry.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import {
  deptoPaymentHumanNote,
  insertLoanPaymentRow,
  loanPaymentColumnsFromPaymentRow,
  upsertPropertyAppraisalUf,
  type DeptoDividendosPaymentRow,
} from "./deptoDividendosLedger.js";
import { setLoanFields } from "./mortgageCompleteness.js";
import { buildMortgageGroupGlance, MORTGAGE_GROUP_SLUG } from "./mortgageGroupGlance.js";

/**
 * Two synthetic properties, each with its own loan, paid inside the test person's market window
 * (so every day has its UF and dollar): the group page lists each loan with its own page's
 * figures and sums them in the request's unit. Cleaned up.
 */
const KEYS = ["vitest_group_a", "vitest_group_b"] as const;

function paymentRow(overrides: Partial<DeptoDividendosPaymentRow>): DeptoDividendosPaymentRow {
  return {
    cuota: "1",
    occurred_on: "",
    amount_clp: 0,
    credito_restante_uf: null,
    min_uf: null,
    max_uf: null,
    amortizacion_clp: null,
    amortizacion_ext_clp: null,
    interes_clp: null,
    incendio_clp: null,
    desgravamen_clp: null,
    ...overrides,
  };
}

describe("mortgage group glance with no loan", () => {
  it("says there is none, and whether a lender's documents wait for it", async (ctx) => {
    if (propertyLoanPairs().length > 0) ctx.skip();
    db.exec("BEGIN");
    try {
      db.prepare(`DELETE FROM mortgage_payment_receipts`).run();
      db.prepare(`DELETE FROM mortgage_prepayment_simulations`).run();
      db.prepare(`DELETE FROM mortgage_lender_readings`).run();
      expect((await buildMortgageGroupGlance(MORTGAGE_GROUP_SLUG, "clp"))?.no_loan).toEqual({ documents_waiting: false, missing: [] });
      const read_at = `${chileCalendarTodayYmd()}T10:00:00-03:00`;
      db.prepare(
        `INSERT INTO mortgage_lender_readings (lender, credit_number, read_at, payload_json, waiting_reason)
         VALUES ('vitest_lender', 'VITEST-NL-1', @read_at, @payload, 'vitest')`
      ).run({
        read_at,
        payload: JSON.stringify({
          lender: "vitest_lender", credit_number: "VITEST-NL-1", read_at, pending: [], history: [],
          credit: { balance_uf: 900, original_debt_uf: 1000, total_cuotas: null, last_paid_cuota: null, last_paid_on: null, last_paid_pesos: null },
        }),
      });
      // The lender states the debt and not the property, the down payment or the day it was granted.
      expect((await buildMortgageGroupGlance(MORTGAGE_GROUP_SLUG, "clp"))?.no_loan).toEqual({
        documents_waiting: true,
        missing: ["property.name", "property.valued_on", "property.value", "property.value_currency", "loan.name", "loan.starts_on", "loan.payment_type", "loan.grace_cuotas", "loan.charged_outside_balance", "down_payment.paid_on", "down_payment.amount"],
      });
    } finally {
      db.exec("ROLLBACK");
      clearAggregationCache();
    }
  });
});

describe("mortgage group glance", () => {
  const props: number[] = [];
  const loans: number[] = [];
  let skip = false;

  beforeAll(() => {
    // A DB with a depto of its own (a dev copy) keeps it; the fixture runs on the lean test DB.
    skip = propertyLoanPairs().length > 0;
    if (skip) return;
    const group = (slug: string) => {
      const g = db.prepare(`SELECT id FROM asset_groups WHERE slug = ?`).get(slug) as { id: number } | undefined;
      if (!g) throw new Error(`test DB lacks asset group ${slug}`);
      return g.id;
    };
    const ins = db.prepare(`INSERT INTO accounts (asset_group_id, name, notes, import_key) VALUES (?, ?, 'vitest', ?)`);
    KEYS.forEach((key, i) => {
      props[i] = Number(ins.run(group("real_estate__property"), `Group ${i}`, propertyAccountImportKey(key)).lastInsertRowid);
      loans[i] = Number(ins.run(group("liabilities__mortgage"), `Group loan ${i}`, loanAccountImportKey(key)).lastInsertRowid);
    });
    // Filed under Pasivos › mortgage, as the boot seed files a loan.
    const mortgageGroup = db.prepare(`SELECT id FROM liability_groups WHERE slug = ?`).get(MORTGAGE_GROUP_SLUG) as { id: number } | undefined;
    if (!mortgageGroup) throw new Error("test DB lacks the mortgage liability group");
    const file = db.prepare(`INSERT INTO liability_group_items (group_id, item_kind, account_id, sort_order) VALUES (?, 'account', ?, ?)`);
    loans.forEach((id, i) => file.run(mortgageGroup.id, id, 90 + i));
    const insMov = db.prepare(
      `INSERT INTO movements (account_id, amount_minor, currency, occurred_on, note, flow_kind) VALUES (?, ?, 'clp', ?, ?, ?)`
    );
    const month = (back: number) => `${addCalendarMonths(chileCalendarTodayYmd().slice(0, 7), -back)}-11`;
    [0, 1].forEach((i) => {
      const scale = i === 0 ? 1 : 2;
      const cuota = (n: number, back: number, balance: number): DeptoDividendosPaymentRow =>
        paymentRow({
          cuota: String(n),
          occurred_on: month(back),
          amount_clp: 1_215_000,
          credito_restante_uf: balance,
          amortizacion_clp: 558_400,
          amortizacion_ext_clp: 0,
          interes_clp: 616_500,
          incendio_clp: 20_050,
          desgravamen_clp: 20_050,
          min_uf: 30,
          max_uf: 80,
        });
      const rows = [
        paymentRow({ cuota: "pie", occurred_on: month(5), amount_clp: 72_000_000 * scale, credito_restante_uf: 3000 * scale }),
        cuota(1, 4, 3000 * scale - 14),
        cuota(2, 3, 3000 * scale - 28),
        cuota(3, 2, 3000 * scale - 42),
      ];
      upsertPropertyAppraisalUf(props[i]!, month(5), 6000 * scale);
      for (const r of rows) {
        const prop = insMov.run(props[i], r.amount_clp, r.occurred_on, deptoPaymentHumanNote("property", r.cuota, false), null);
        insertLoanPaymentRow({ movement_id: Number(prop.lastInsertRowid), loan_account_id: loans[i]!, leg: "property", origin: "import", ...loanPaymentColumnsFromPaymentRow(r) });
        if (r.cuota !== "pie") {
          const mort = insMov.run(loans[i], r.amount_clp, r.occurred_on, deptoPaymentHumanNote("loan", r.cuota, false), "pago_cuota_hipotecario");
          insertLoanPaymentRow({ movement_id: Number(mort.lastInsertRowid), loan_account_id: loans[i]!, leg: "loan", origin: "import", ...loanPaymentColumnsFromPaymentRow(r) });
        }
      }
    });
    const variable = { payment_type: "variable", cuota_day: 11, grace_cuotas: 0, charged_outside_balance_loan: 0 } as const;
    setLoanFields(loans[0]!, { ...variable, annual_rate: 0.03, term_cuotas: 240 });
    setLoanFields(loans[1]!, { ...variable, annual_rate: 0.06, term_cuotas: 360 });
    clearAggregationCache();
  });

  afterAll(() => {
    if (skip) return;
    for (const id of loans) db.prepare(`DELETE FROM liability_group_items WHERE account_id = ?`).run(id);
    for (const id of [...props, ...loans]) {
      db.prepare(`DELETE FROM movements WHERE account_id = ?`).run(id);
      db.prepare(`DELETE FROM valuations WHERE account_id = ?`).run(id);
      db.prepare(`DELETE FROM accounts WHERE id = ?`).run(id);
    }
    clearAggregationCache();
  });

  it("lists a loan whose rate is not on file without its minimum and payoff, and never a partial sum of the minimums", async () => {
    if (skip) return;
    const group = async () => (await buildMortgageGroupGlance(MORTGAGE_GROUP_SLUG, "clp"))!;
    const minimums = (await group()).loans.map((l) => l.next?.min_loan);
    expect(minimums.every((m) => m != null && m > 0)).toBe(true);
    expect((await group()).next?.min).toBeGreaterThan(0);
    setLoanFields(loans[1]!, { annual_rate: null });
    try {
      const g = await group();
      expect(g.loans.map((l) => l.next?.min_loan)).toEqual([minimums[0], null]);
      expect(g.loans[1]).toMatchObject({ payoff: null, next: { min: null } });
      expect(g.next).toMatchObject({ count: 2, min: null });
      expect(g.total?.next_min).toBeNull();
      expect(g.payments!.next.map((n) => n.min_share == null).sort()).toEqual([false, true]);
    } finally {
      setLoanFields(loans[1]!, { annual_rate: 0.06 });
    }
  });

  it("a loan paid off stays listed with the day it was, and the next payments are the other's", async () => {
    if (skip) return;
    db.exec("SAVEPOINT paid_off");
    try {
      const before = (await buildMortgageGroupGlance(MORTGAGE_GROUP_SLUG, "clp"))!;
      expect(before.loans.map((l) => l.paid_off_on)).toEqual([null, null]);
      db.prepare(`UPDATE loan_payments SET balance_after_minor = 0 WHERE loan_account_id = ? AND cuota = '3'`).run(loans[1]!);
      clearAggregationCache();
      const g = (await buildMortgageGroupGlance(MORTGAGE_GROUP_SLUG, "clp"))!;
      expect(g.loans[1]).toMatchObject({ paid_off_on: `${addCalendarMonths(chileCalendarTodayYmd().slice(0, 7), -2)}-11`, next: null, payoff: null, paid_share: 1 });
      expect(g.next).toMatchObject({ count: 1, min: g.loans[0]!.next!.min });
      expect(g.payments!.next).toHaveLength(1);
    } finally {
      db.exec("ROLLBACK TO paid_off");
      db.exec("RELEASE paid_off");
      clearAggregationCache();
    }
  });

  it("a variable loan nobody stated the grace data of has no payoff", async () => {
    if (skip) return;
    const group = async () => (await buildMortgageGroupGlance(MORTGAGE_GROUP_SLUG, "clp"))!;
    const before = (await group()).loans[1]!;
    expect(before.payoff).not.toBeNull();
    try {
      setLoanFields(loans[1]!, { grace_cuotas: null });
      expect((await group()).loans[1]).toMatchObject({ payoff: null, annual_rate: before.annual_rate });
      // The rate its cuotas were charged at is read over the amount beyond the balance too.
      setLoanFields(loans[1]!, { grace_cuotas: 0, charged_outside_balance_loan: null });
      expect((await group()).loans[1]).toMatchObject({ payoff: null, annual_rate: null });
    } finally {
      setLoanFields(loans[1]!, { grace_cuotas: 0, charged_outside_balance_loan: 0 });
    }
  });

  it("a fixed loan beside a variable one: the agreed payment for the one, the minimum for the other, and their sum", async () => {
    if (skip) return;
    const group = async () => (await buildMortgageGroupGlance(MORTGAGE_GROUP_SLUG, "clp"))!;
    const before = await group();
    setLoanFields(loans[1]!, { payment_type: "fixed", agreed_payment_loan: 25.5 });
    try {
      const g = await group();
      expect(g.loans[0]).toEqual(before.loans[0]);
      // Its page's end: cuotas 4 to 360 of its term.
      const page = (await cachedAccountDetailBundle(loans[1]!, "clp", "monthly"))?.depto_glance;
      if (page?.kind !== "mortgage") throw new Error("not the mortgage page");
      expect(g.loans[1]).toMatchObject({
        payoff: { date: page.mortgage.projection!.lines[0]!.payoff.end_date, cuotas: 357 },
        next: { min_loan: null, min: null, agreed: { loan: 25.5 } },
      });
      expect(g.next!.min).toBeCloseTo(g.loans[0]!.next!.min! + g.loans[1]!.next!.agreed!.value, 6);
      // The rate its last cuota paid, as a variable loan's.
      expect(g.loans[1]!.annual_rate).toBeCloseTo(before.loans[1]!.annual_rate!, 12);
      const own = g.payments!.next.find((n) => n.loan?.account_id === loans[1])!;
      expect(own.agreed!.share).toBeCloseTo(25.5 / g.payments!.bar_scale_loan, 9);
      expect(g.payments!.fixed_payment).toBeUndefined();
      const minimums = (id: number) => g.payments!.rows.filter((r) => r.loan?.account_id === id).map((r) => r.min_loan);
      expect(minimums(loans[0]!)).toEqual([30, 30, 30]);
      expect(minimums(loans[1]!)).toEqual([null, null, null]);

      // Stated before a prepayment, it is not what is due, and the sum is not partial.
      db.exec("SAVEPOINT outdated");
      try {
        db.prepare(`UPDATE loan_payments SET cuota = 'prepago 1' WHERE loan_account_id = ? AND cuota = '3'`).run(loans[1]!);
        db.prepare(`UPDATE loan_field_statements SET stated_on = ? WHERE loan_account_id = ? AND field = 'loan.agreed_payment'`).run(`${addCalendarMonths(chileCalendarTodayYmd().slice(0, 7), -3)}-01`, loans[1]!);
        clearAggregationCache();
        const waits = await group();
        expect(waits.loans[1]!.next).toMatchObject({ agreed: null });
        expect(waits.loans[1]!.payoff).not.toBeNull();
        expect(waits.next!.min).toBeNull();
      } finally {
        db.exec("ROLLBACK TO outdated; RELEASE outdated");
        clearAggregationCache();
      }

      setLoanFields(loans[0]!, { payment_type: "fixed", agreed_payment_loan: 31 });
      const both = await group();
      expect(both.payments!.fixed_payment).toBe(true);
      // Nothing to range over: what is due.
      expect(both.next).toMatchObject({ count: 2, max: null });
    } finally {
      for (const id of loans) setLoanFields(id, { payment_type: "variable", agreed_payment_loan: null });
    }
  });

  it("a loan with no payment type leaves the group's next sum unknown", async () => {
    if (skip) return;
    setLoanFields(loans[1]!, { payment_type: null });
    try {
      const g = (await buildMortgageGroupGlance(MORTGAGE_GROUP_SLUG, "clp"))!;
      expect(g.loans[1]!.next).toBeNull();
      expect(g.next!.min).toBeNull();
      expect(g.next!.max).toBeNull();
      expect(g.total?.next_min).toBeNull();
    } finally {
      setLoanFields(loans[1]!, { payment_type: "variable" });
    }
  });

  it("is only the mortgage group's", async () => {
    expect(await buildMortgageGroupGlance("liabilities", "clp")).toBeNull();
  });

  it.each(["clp", "usd"] as const)("lists each loan with its page's figures and sums them in %s", async (unit) => {
    if (skip) return;
    const g = await buildMortgageGroupGlance(MORTGAGE_GROUP_SLUG, unit);
    if (g == null) throw new Error("no glance");
    expect(g.unit).toBe(unit);
    expect(g.no_loan).toBeNull();
    expect(g.loans.map((l) => l.account_id)).toEqual(loans);

    let balance = 0;
    let total = 0;
    let costTotal = 0;
    let paymentRows = 0;
    const days: (number | null)[] = [];
    let paidPay = 0;
    for (const loan of g.loans) {
      const page = (await cachedAccountDetailBundle(loan.account_id, unit, "monthly"))?.depto_glance;
      if (page?.kind !== "mortgage") throw new Error(`account ${loan.account_id} has no mortgage glance`);
      expect(loan.balance_loan).toBe(page.header.hero_loan);
      expect(loan.balance).toBe(page.header.hero ?? page.header.hero_loan);
      expect(loan.paid_share).toBe(page.mortgage.balance.paid_share);
      expect(loan.next?.date ?? null).toBe(page.mortgage.payments.next?.date ?? null);
      expect(loan.payoff?.date ?? null).toBe(page.mortgage.projection?.lines[0]?.payoff.end_date ?? null);
      balance += loan.balance;
      total += page.header.strip.total;
      costTotal += page.mortgage.balance.financing_cost.total;
      paymentRows += page.mortgage.payments.rows.length;
      days.push(page.header.strip.day);
      paidPay += page.mortgage.payments.totals.paid_pay;
      // Each loan's rows are its page's, keyed by account, tagged with the loan.
      const mine = g.payments!.rows.filter((r) => r.loan?.account_id === loan.account_id);
      expect(mine.map((r) => r.key)).toEqual(page.mortgage.payments.rows.map((r) => `${loan.account_id}:${r.key}`));
      expect(mine.map((r) => r.paid_pay)).toEqual(page.mortgage.payments.rows.map((r) => r.paid_pay));
    }
    // One list: newest first, every payment once, one Σ row, each loan's next cuota.
    const dates = g.payments!.rows.map((r) => r.date);
    expect(dates).toEqual([...dates].sort().reverse());
    expect(g.payments!.rows).toHaveLength(paymentRows);
    expect(g.payments!.totals.count).toBe(paymentRows);
    expect(g.payments!.totals.paid_pay).toBeCloseTo(paidPay, 6);
    expect(g.balance).toBeCloseTo(balance, 6);
    expect(g.strip.total).toBeCloseTo(total, 6);
    // The day: Σ the loans' when every loan has one, else unknown (never a partial sum).
    if (days.some((d) => d == null)) expect(g.strip.day).toBeNull();
    else expect(g.strip.day).toBeCloseTo(days.reduce<number>((a, d) => a + d!, 0), 6);
    expect(g.payments_mixed_currencies).toBe(false);
    expect(g.rail.financing_cost.total).toBeCloseTo(costTotal, 6);
    expect(g.rail.financing_cost.years.reduce((a, y) => a + y.cost, 0)).toBeCloseTo(costTotal, 4);
    expect(g.rail.paid + g.rail.left).toBeCloseTo(g.rail.original, 4);
    expect(g.total?.balance).toBeCloseTo(balance, 6);

    // One value per loan per chart date, ending today; a loan carries nothing before its pie.
    expect(g.chart.dates.at(-1)).toBe(g.as_of);
    for (const s of g.chart.series) expect(s.values).toHaveLength(g.chart.dates.length);
    expect(g.chart.series[0]!.values[0]).toBeGreaterThan(0);
  });
});
