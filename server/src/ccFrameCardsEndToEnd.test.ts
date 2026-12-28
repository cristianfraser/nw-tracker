import { minorAmountSql } from "./moneySql.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addDaysIso } from "nw-tracker-contracts/formats/dates";
import { EMPTY_CARD_STATEMENT_HEADER, type CardCanonicalLine, type CardCanonicalStatement } from "nw-tracker-contracts";
import { accountValueAt } from "./accountValue.js";
import { clearAggregationCache } from "./cacheRegistry.js";
import { judgeBankCupo } from "./ccBankCupoCheck.js";
import { billingDetailCacheForAccount } from "./ccBillingDetailCache.js";
import { buildBillingDetailByMonthWithOwed, facturadoOtherStreamIn, type CcFacturacionRow } from "./ccBillingViews.js";
import { buildCcGlanceForAccount } from "./ccGlance.js";
import { ccGroupLanesResponse } from "./ccGroupLanes.js";
import { createManualCcInstallmentPurchase, setStatementLineCuotas } from "./ccInstallmentManual.js";
import { ccOwedByCurrency, owedFrameStream } from "./ccOwedByCurrency.js";
import { ccOwedByCurrencyAtYmd, ccRevaluationCostByDate } from "./ccOwedWalk.js";
import { applyCanonicalCardStatements } from "./ccParsedStatementsApply.js";
import { requireCardCurrency } from "./cards/cardCurrencies.js";
import { insertLines } from "./cards/lineWrites.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { createPanelAccount } from "./createPanelAccount.js";
import { buildInstallmentProxy, creditCardInstallmentsResponse } from "./creditCardInstallments.js";
import { creditCardGroupLedgerResponse, resolveCcMasterAccountIds } from "./creditCardGroupLedger.js";
import { db } from "./db.js";
import { roundToCurrency, toMinorIn } from "./displayUnits.js";
import { cachedFlowsExpenseLinesList } from "./flowsExpenseLineLists.js";
import { buildLiabilitiesGlance } from "./liabilitiesGlance.js";
import { CREDIT_CARD_GROUP_SLUG } from "./navTreeModel.js";
import { convertCurrency } from "./rates.js";
import { buildUpcomingPayments } from "./upcomingPayments.js";
import { listCcPaymentEvidenceRows } from "./ccPaymentMirrorEvidence.js";
import { expectedCardToCardParts, syncCardToCardPaymentTransfers } from "./cardToCardPayments.js";
import { mergeInstallmentLedgerFromStatements } from "./ccInstallmentLedgerMerge.js";
import { recordPlanPrepayments } from "./ccPlanPrepayments.js";
import { backfillMissingInstallmentPaymentsForPlans } from "./ccInstallmentPaymentBackfill.js";
import { planRows } from "./cards/purchases.js";
import { convertValue } from "./valueConvert.js";
import { createTempCardMaster, deleteTempCardMaster } from "./test/tempCardMaster.js";
import { getVitestSantanderCcMasterAccountId } from "./test/vitestDbSeed.js";

/**
 * Cards whose billing frame is not pesos (docs/history/card-billing-frame-plan.md, wave 3), end to end
 * through the import every card's statements go through (`applyCanonicalCardStatements`): a
 * dollar-only card (`lonestar`) and a euro-only card (`euronova`) read every billing figure in their
 * own currency with no peso side, while their value in pesos, dollars and euros is the owed walk
 * converted at the date's rate; a dollar card with a euro side (`atlantic`) splits its statement
 * frame, rates its euro facturaciones into dollars, books the euro side's fx move as P/L and writes
 * its cuota plans in its dollars (wave 4; the full plan walk is `ccAtlanticPlans.test.ts`); a
 * credit-card group holding a peso, a dollar and a euro card totals them in each display unit.
 */

const TODAY = chileCalendarTodayYmd();
const UNITS = ["clp", "usd", "eur"] as const;
const ddmm = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;
const monthAfter = (ymd: string) => {
  const [y, m] = ymd.split("-").map(Number) as [number, number];
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`;
};
const monthEndOf = (ymd: string) => addDaysIso(`${monthAfter(ymd)}-01`, -1);

// Two closes on consecutive month-ends, the later on last month's last day, before today, and the
// open cycle this month. Each close is a month-end anchor day on every day of the year (the owed
// walk has no value on a day before its first anchor, so a close on e.g. the 30th of a 31-day month
// reads null; the same day a month earlier clamps 30 November to 30 October).
const CLOSE_2 = addDaysIso(`${TODAY.slice(0, 7)}-01`, -1);
const CLOSE_1 = addDaysIso(`${CLOSE_2.slice(0, 7)}-01`, -1);
const PAYMENT_DAY = addDaysIso(CLOSE_1, 10);
/** The first facturación is paid in two parts: the rest the next day. */
const PAYMENT_DAY_2 = addDaysIso(PAYMENT_DAY, 1);
const OPEN_DAY = `${TODAY.slice(0, 7)}-01`;
const CUPO = 5000;

// The dollar and euro cards' amounts carry awkward cents on purpose: sums of them carry binary
// float noise (1643,28 + 37,1 is 1680,3799999999999), which a peso fixture never shows, and every
// billing figure must still add up to the cent (the glance threw on exactly that sum).
/** First close: two purchases, paid in two parts (120,34 then 0,1). */
const BAKERY = 100.45;
const BOOKSHOP = 19.99;
const F1 = 120.44;
const PAID_1 = 120.34;
const PAID_2 = 0.1;
/** Second close: a purchase and an interest charge, unpaid. */
const MARKET = 1643.08;
const INTEREST = 0.2;
const F2 = 1643.28;
/** The open cycle's one line. */
const CAFE = 37.1;
/** What the card owes today: the unpaid facturación and the open cycle. */
const USED = 1680.38;

function line(currency: string, day: string, merchant: string, amount: number, kind: CardCanonicalLine["kind"], id: string): CardCanonicalLine {
  return {
    kind,
    transaction_date: day,
    posting_date: null,
    printed_transaction_date: ddmm(day),
    printed_posting_date: null,
    merchant,
    description: merchant,
    place: null,
    country: null,
    currency,
    amount,
    origin_amount: null,
    installment: null,
    origin_card_last4: null,
    cuota_purchase: null,
    document: {
      line_id: id,
      dedupe_key: id,
      section: "international_usd",
      raw_text: `${ddmm(day)} ${merchant}`,
      duplicate_across_statements: false,
    },
  } as CardCanonicalLine;
}

function statement(opts: {
  key: string;
  cardGroup: string;
  last4: string;
  currency: string;
  close: string;
  from: string;
  saldoAnterior: number;
  paid: number;
  facturado: number;
  /** The section-3 charges (interest) inside `facturado`: not purchases. */
  interest?: number;
  lines: CardCanonicalLine[];
}): CardCanonicalStatement {
  return {
    document: `${opts.key}-${opts.currency}-${opts.close}.pdf`,
    card_group: opts.cardGroup,
    close: ddmm(opts.close),
    period_from: ddmm(opts.from),
    period_to: ddmm(opts.close),
    pay_by: ddmm(addDaysIso(opts.close, 25)),
    card_last4: opts.last4,
    card_product: "Vitest",
    currency: opts.currency,
    layout: "international_usd",
    header: {
      ...EMPTY_CARD_STATEMENT_HEADER,
      saldo_anterior: opts.saldoAnterior,
      abono: -opts.paid,
      compras_cargos: opts.facturado - (opts.interest ?? 0),
      monto_facturado: opts.facturado,
      deuda_total: opts.saldoAnterior - opts.paid + opts.facturado,
      next_period_from: ddmm(addDaysIso(opts.close, 1)),
      next_period_to: ddmm(monthEndOf(addDaysIso(opts.close, 1))),
    },
    lines: opts.lines,
  };
}

function importStatements(statements: CardCanonicalStatement[]): void {
  const details = applyCanonicalCardStatements(statements, { dryRun: false });
  expect(details.problems).toEqual([]);
  expect(details.applied).toBe(true);
}

/** A cash account of the file's own in `currency`, holding `deposit` from long before the cards. */
function cashAccount(currency: string, slug: string, deposit: number): number {
  const cash = createPanelAccount({
    account: {
      account_type: "foreign_cash",
      currency,
      name: `Vitest frame cards cash ${currency}`,
      bucket_slug: "cash_savings",
      category_slug: slug,
      exclude_from_group_totals: true,
    },
  });
  db.prepare(`INSERT INTO movements (account_id, amount_minor, currency, occurred_on, note, flow_kind) VALUES (?, ?, ?, ?, ?, 'deposit')`).run(
    cash.account_id,
    toMinorIn(deposit, currency),
    currency,
    addDaysIso(CLOSE_1, -60),
    NOTE
  );
  return cash.account_id;
}

function cardPayment(from: number, card: number, day: string, amount: number, currency: string, counter?: { amount: number; currency: string }): void {
  db.prepare(
    `INSERT INTO movements (from_account_id, to_account_id, amount_minor, currency, counter_amount_minor, counter_currency, occurred_on, note, flow_kind)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pago_tarjeta')`
  ).run(from, card, toMinorIn(amount, currency), currency, counter ? toMinorIn(counter.amount, counter.currency) : null, counter?.currency ?? null, day, NOTE);
}

const NOTE = "vitest-frame-cards-e2e";
const CASH_SLUG = "vitest_frame_cards_cash";
const GROUP_SLUG = "vitest_frame_cards_group";

type FrameCard = { label: string; issuer: "lonestar" | "euronova"; currency: "usd" | "eur"; cardGroup: string; last4: string; id: number; cash: number };
const FRAME_CARDS: FrameCard[] = [
  { label: "a dollar-only card", issuer: "lonestar", currency: "usd", cardGroup: "LONESTAR", last4: "7701", id: 0, cash: 0 },
  { label: "a euro-only card", issuer: "euronova", currency: "eur", cardGroup: "EURONOVA", last4: "7702", id: 0, cash: 0 },
];
let atlantic = 0;
let atlanticUsdCash = 0;
let atlanticEurCash = 0;
let pesoCard = 0;

function removeFixture(): void {
  db.prepare(`DELETE FROM liability_group_items WHERE group_id IN (SELECT id FROM liability_groups WHERE slug = ?)`).run(GROUP_SLUG);
  db.prepare(`DELETE FROM liability_groups WHERE slug = ?`).run(GROUP_SLUG);
  const cards = db.prepare(`SELECT id FROM accounts WHERE import_key LIKE ?`).all(`credit_card_master|%|${NOTE}-%`) as { id: number }[];
  for (const c of cards) {
    db.prepare(`DELETE FROM liability_group_items WHERE account_id = ?`).run(c.id);
    db.prepare(`DELETE FROM movements WHERE to_account_id = ? OR from_account_id = ?`).run(c.id, c.id);
    deleteTempCardMaster(c.id);
  }
  db.prepare(`DELETE FROM movements WHERE note = ?`).run(NOTE);
  const groups = db.prepare(`SELECT id FROM asset_groups WHERE slug LIKE ?`).all(`%${CASH_SLUG}%`) as { id: number }[];
  for (const g of groups) {
    db.prepare(`DELETE FROM movements WHERE account_id IN (SELECT id FROM accounts WHERE asset_group_id = ?)`).run(g.id);
    db.prepare(`DELETE FROM accounts WHERE asset_group_id = ?`).run(g.id);
    db.prepare(`DELETE FROM asset_groups WHERE id = ?`).run(g.id);
  }
  clearAggregationCache();
}

beforeAll(() => {
  removeFixture();
  for (const c of FRAME_CARDS) {
    c.id = createTempCardMaster({ issuer: c.issuer, last4: c.last4, key: `${NOTE}-${c.issuer}` });
    db.prepare(`INSERT INTO credit_card_cupos (account_id, currency, amount_minor) VALUES (?, ?, ?)`).run(c.id, c.currency, toMinorIn(CUPO, c.currency));
    c.cash = cashAccount(c.currency, `${CASH_SLUG}_${c.currency}`, 10_000);
    const k = `${NOTE}|${c.issuer}`;
    importStatements([
      statement({
        key: k,
        cardGroup: c.cardGroup,
        last4: c.last4,
        currency: c.currency,
        close: CLOSE_1,
        from: addDaysIso(CLOSE_1, -29),
        saldoAnterior: 0,
        paid: 0,
        facturado: F1,
        lines: [
          line(c.currency, addDaysIso(CLOSE_1, -12), "BAKERY VITEST", BAKERY, "card_purchase", `${k}|1|0`),
          line(c.currency, addDaysIso(CLOSE_1, -5), "BOOKSHOP VITEST", BOOKSHOP, "card_purchase", `${k}|1|1`),
        ],
      }),
      statement({
        key: k,
        cardGroup: c.cardGroup,
        last4: c.last4,
        currency: c.currency,
        close: CLOSE_2,
        from: addDaysIso(CLOSE_1, 1),
        saldoAnterior: F1,
        paid: F1,
        facturado: F2,
        interest: INTEREST,
        lines: [
          line(c.currency, PAYMENT_DAY, "PAGO", -PAID_1, "card_payment", `${k}|2|0`),
          line(c.currency, PAYMENT_DAY_2, "PAGO", -PAID_2, "card_payment", `${k}|2|3`),
          line(c.currency, addDaysIso(CLOSE_2, -8), "MARKET VITEST", MARKET, "card_purchase", `${k}|2|1`),
          line(c.currency, addDaysIso(CLOSE_2, -1), "INTERESES", INTEREST, "financing_charge", `${k}|2|2`),
        ],
      }),
    ]);
    // The first facturación paid from a cash account in the card's own currency, in two parts.
    cardPayment(c.cash, c.id, PAYMENT_DAY, PAID_1, c.currency);
    cardPayment(c.cash, c.id, PAYMENT_DAY_2, PAID_2, c.currency);
    // The open cycle: a listing line of this month.
    const listed = insertLines(c.id, {
      lines: [{ transaction_date: OPEN_DAY, merchant: "CAFE VITEST", currency: c.currency, amount: CAFE, raw_line: "vitest" }],
      errors: [],
    });
    expect(listed.inserted).toBe(1);
  }

  // A dollar card with a euro side.
  atlantic = createTempCardMaster({ issuer: "atlantic", last4: "7703", key: `${NOTE}-atlantic` });
  atlanticUsdCash = cashAccount("usd", `${CASH_SLUG}_atl_usd`, 10_000);
  atlanticEurCash = cashAccount("eur", `${CASH_SLUG}_atl_eur`, 10_000);
  const k = `${NOTE}|atlantic`;
  const atl = (currency: string, close: string, from: string, saldoAnterior: number, paid: number, facturado: number, lines: CardCanonicalLine[]) =>
    statement({ key: k, cardGroup: "ATLANTIC", last4: "7703", currency, close, from, saldoAnterior, paid, facturado, lines });
  importStatements([
    atl("usd", CLOSE_1, addDaysIso(CLOSE_1, -29), 0, 0, 50, [line("usd", addDaysIso(CLOSE_1, -10), "DINER VITEST", 50, "card_purchase", `${k}|usd|1|0`)]),
    atl("eur", CLOSE_1, addDaysIso(CLOSE_1, -29), 0, 0, 100, [line("eur", addDaysIso(CLOSE_1, -9), "HOTEL VITEST", 100, "card_purchase", `${k}|eur|1|0`)]),
    atl("usd", CLOSE_2, addDaysIso(CLOSE_1, 1), 50, 50, 20, [
      line("usd", PAYMENT_DAY, "PAGO", -50, "card_payment", `${k}|usd|2|0`),
      line("usd", addDaysIso(CLOSE_2, -6), "TAXI VITEST", 20, "card_purchase", `${k}|usd|2|1`),
    ]),
    atl("eur", CLOSE_2, addDaysIso(CLOSE_1, 1), 100, 100, 40, [
      line("eur", PAYMENT_DAY, "PAGO", -100, "card_payment", `${k}|eur|2|0`),
      line("eur", addDaysIso(CLOSE_2, -4), "MUSEUM VITEST", 40, "card_purchase", `${k}|eur|2|1`),
    ]),
  ]);
  // (i) The euro facturación of the first close paid from the dollar account buying the euros:
  // 108 dollars left for 100 euros, a paid rate into the dollar frame.
  cardPayment(atlanticUsdCash, atlantic, PAYMENT_DAY, 50, "usd");
  cardPayment(atlanticUsdCash, atlantic, PAYMENT_DAY, 108, "usd", { amount: 100, currency: "eur" });
  // (ii) The euro facturación of the second close paid with euros from the euro account: no paid rate.
  cardPayment(atlanticEurCash, atlantic, OPEN_DAY, 40, "eur");

  // A credit-card group of the file's own: the Vitest person's peso card, the dollar and the euro card.
  pesoCard = getVitestSantanderCcMasterAccountId()!;
  const groupId = Number(
    db
      .prepare(`INSERT INTO liability_groups (slug, label, sort_order, liability_kind) VALUES (?, 'Vitest frame cards', 999, 'credit_card')`)
      .run(GROUP_SLUG).lastInsertRowid
  );
  const item = db.prepare(`INSERT INTO liability_group_items (group_id, item_kind, account_id, sort_order) VALUES (?, 'account', ?, ?)`);
  for (const [i, id] of [pesoCard, ...FRAME_CARDS.map((c) => c.id)].entries()) item.run(groupId, id, i);
  // The frame cards in the Liabilities credit-card group too (the Liabilities glance reads it).
  const ccGroup = (db.prepare(`SELECT id FROM liability_groups WHERE slug = ?`).get(CREDIT_CARD_GROUP_SLUG) as { id: number }).id;
  for (const c of FRAME_CARDS) item.run(ccGroup, c.id, 990);
  clearAggregationCache();
});

afterAll(() => {
  removeFixture();
});

const rowOf = (card: number, close: string): CcFacturacionRow =>
  billingDetailCacheForAccount(card).facturaciones.find((r) => r.close_date_iso === close)!;
const monthOf = (card: number, close: string) => rowOf(card, close).billing_month;

describe("a card accepts only the currencies its issuer declares", () => {
  it("refuses pesos on a dollar card and dollars on a euro card; a Chilean card takes both", () => {
    const [usdCard, eurCard] = FRAME_CARDS;
    expect(requireCardCurrency("usd", usdCard!.id, "vitest")).toBe("usd");
    expect(() => requireCardCurrency("clp", usdCard!.id, "vitest")).toThrow(/CLP is not a currency the card's issuer \(lonestar\) bills in/);
    expect(() => requireCardCurrency("usd", eurCard!.id, "vitest")).toThrow(/USD is not a currency the card's issuer \(euronova\) bills in/);
    expect(requireCardCurrency("clp", pesoCard, "vitest")).toBe("clp");
    expect(requireCardCurrency("usd", pesoCard, "vitest")).toBe("usd");
  });
});

for (const c of FRAME_CARDS) {
  describe(`${c.label} through the real import`, () => {
    it("bills its facturaciones in its own currency, with no other-stream entry", () => {
      const first = rowOf(c.id, CLOSE_1);
      const second = rowOf(c.id, CLOSE_2);
      expect([first.facturado, first.facturado_total, first.facturado_other_streams]).toEqual([F1, F1, []]);
      expect([second.facturado, second.facturado_total, second.facturado_other_streams]).toEqual([F2, F2, []]);
      const open = billingDetailCacheForAccount(c.id).facturaciones.find((r) => r.is_open_month)!;
      expect([open.facturado, open.facturado_other_streams]).toEqual([CAFE, []]);
    });

    it("details each month in its own currency", () => {
      const detail = billingDetailCacheForAccount(c.id).detail;
      expect(detail.find((r) => r.billing_month === monthOf(c.id, CLOSE_1))!.total_facturado).toBe(F1);
      expect(detail.find((r) => r.billing_month === monthOf(c.id, CLOSE_2))!.total_facturado).toBe(F2);
      // The statement frame is all in the card's currency.
      expect(buildBillingDetailByMonthWithOwed(c.id, []).owedByMonth.get(monthOf(c.id, CLOSE_2))).toEqual({ [c.currency]: F2 });
    });

    it("serves its card payload in its currency: cupo, an empty cuota schedule, the historial, no proxy", () => {
      const ledger = creditCardInstallmentsResponse(c.id);
      expect(ledger.billing_currency).toBe(c.currency);
      expect(ledger.cupo).toMatchObject({ total: CUPO, used: USED, available: roundToCurrency(CUPO - USED, c.currency) });
      expect(ledger.months).toEqual([]);
      expect(ledger.has_installment_ledger).toBe(false);
      // A card whose frame is not the proxy fund's currency has no facturación proxy («—»).
      expect(ledger).not.toHaveProperty("facturacion_proxy");
      expect(buildInstallmentProxy(c.id, [], billingDetailCacheForAccount(c.id).facturaciones, ["any"], TODAY)).toBeNull();
      const bar = (close: string) => ledger.historial_chart!.find((p) => p.month === monthOf(c.id, close))!;
      expect(bar(CLOSE_1)).toMatchObject({ facturado_total: F1, other_streams_total: null });
      expect(bar(CLOSE_2)).toMatchObject({ facturado_total: F2, other_streams_total: null });
      // «Saldo total» at the second close's month-end: the owed walk in the frame.
      expect(bar(CLOSE_2).balance_total).toBe(F2);
    });

    it("judges the bank's cupo in its currency", () => {
      const owed = ccOwedByCurrency(c.id, TODAY);
      expect(F2 + CAFE).not.toBe(USED);
      expect(owed.frame_currency).toBe(c.currency);
      expect(owed.streams).toHaveLength(1);
      expect(owedFrameStream(owed)).toMatchObject({ currency: c.currency, facturado: F2, open_cycle_lines: CAFE, total: USED });
      const snapshot = {
        id: 0,
        account_id: c.id,
        currency: c.currency,
        observed_at: `${TODAY}T12:00:00Z`,
        plastic_last4: c.last4,
        cupo_total: CUPO,
        cupo_utilizado: USED,
        cupo_disponible: roundToCurrency(CUPO - USED, c.currency),
        feed_close_iso: null,
      };
      // The bank's figure equal to the cent is ok; a cent off is a mismatch of a cent.
      expect(judgeBankCupo(snapshot, owed)).toMatchObject({ status: "ok", app_owed: USED, diff: 0 });
      expect(judgeBankCupo({ ...snapshot, cupo_utilizado: 1680.37 }, owed)).toMatchObject({ status: "mismatch", diff: 0.01 });
    });

    it("shows its glance in its currency, one side, no peso", () => {
      const g = buildCcGlanceForAccount(c.id)!;
      expect(g.billing_currency).toBe(c.currency);
      expect(g.sides).toHaveLength(1);
      expect(g.sides[0]).toMatchObject({ currency: c.currency, used: USED, total: CUPO, free: roundToCurrency(CUPO - USED, c.currency) });
      // The segments add up to the used cupo to the cent (1643,28 + 37,1 is not 1680,38 in floats).
      expect(g.sides[0]!.segments!.map((s) => [s.kind, s.amount])).toEqual([
        ["previous", F2],
        ["purchases", CAFE],
      ]);
      expect(g.total_owed).toBeNull();
      expect(g.previous).toMatchObject({ billing_month: monthOf(c.id, CLOSE_2), total: F2, paid: false, owed: [{ currency: c.currency, amount: F2 }] });
      expect(g.open).toMatchObject({ total: CAFE, amounts: [{ currency: c.currency, amount: CAFE }] });
    });

    it("lists its unpaid facturación in «Upcoming» in its currency, the month total in each unit", () => {
      for (const unit of UNITS) {
        const block = buildUpcomingPayments(TODAY, unit);
        // The card's row: its closed facturación, owing in its currency alone.
        const mine = (i: (typeof block.months)[number]["items"][number]) =>
          i.card != null && i.card.close_date_iso === CLOSE_2 && Object.keys(i.card.owed).join() === c.currency;
        const month = block.months.find((m) => m.items.some(mine));
        expect(month).toBeDefined();
        const item = month!.items.find(mine)!;
        expect(item.card!.owed).toEqual({ [c.currency]: F2 });
        expect(item.amount).toEqual({ value: F2, currency: c.currency });
        const mid = unit === c.currency ? F2 : roundToCurrency(convertCurrency(F2, c.currency, unit, TODAY, { side: "mid" })!, unit);
        expect(item.amount_in_unit).toBe(mid);
        expect(month!.total).toBe(roundToCurrency(month!.items.reduce((a, i) => a + i.amount_in_unit!, 0), unit));
      }
    });

    it("gives its expense lines their value in its currency; the facturación totals add up to the row", () => {
      for (const unit of UNITS) {
        const res = cachedFlowsExpenseLinesList(unit, { kind: "facturacion", account_id: c.id, billing_month: monthOf(c.id, CLOSE_2) });
        const market = res.lines.find((l) => l.name.kind === "text" && l.name.text === "MARKET VITEST")!;
        expect(market.amount).toEqual({ value: MARKET, currency: c.currency });
        expect(market.billing_value).toEqual({ value: MARKET, currency: c.currency });
        expect(res.facturacion_totals).toEqual({
          gastos: { value: MARKET, currency: c.currency },
          financing_cost: { value: INTEREST, currency: c.currency },
          abonos: { value: -F1, currency: c.currency },
        });
        expect(market.converted!.currency).toBe(unit);
        // Gastos and financing cost are what the facturación billed.
        expect(roundToCurrency(res.facturacion_totals!.gastos.value + res.facturacion_totals!.financing_cost.value, c.currency)).toBe(
          rowOf(c.id, CLOSE_2).facturado_total!
        );
        // In the frame unit the rows add up to the totals, each its billing value.
        if (unit === c.currency) {
          for (const l of res.lines) expect(l.converted).toMatchObject({ value: l.billing_value!.value, currency: unit });
          const sum = res.lines.reduce((a, l) => a + l.converted!.value, 0);
          const t = res.facturacion_totals!;
          expect(roundToCurrency(sum, unit)).toBe(roundToCurrency(t.gastos.value + t.financing_cost.value + t.abonos.value, unit));
        }
      }
    });

    it("lists its frame payment line and frame header payment as payment evidence in its currency, a header its own line carries once", () => {
      const line = listCcPaymentEvidenceRows(c.id).filter((r) => r.kind === "line");
      expect(line).toHaveLength(2);
      expect(line[0]).toMatchObject({ pago_iso: PAYMENT_DAY, currency: c.currency, amount: PAID_1, key: `${c.id}|${PAYMENT_DAY}|${c.currency}|12034` });
      expect(line[1]).toMatchObject({ pago_iso: PAYMENT_DAY_2, currency: c.currency, amount: PAID_2, key: `${c.id}|${PAYMENT_DAY_2}|${c.currency}|10` });
      // The second close's header states the same payment its body line carries: one payment, the line.
      const stmt = db
        .prepare(`SELECT id, ${minorAmountSql("monto_pagado_anterior_minor", "currency")} AS amt, monto_pagado_anterior_date AS day FROM cc_statements WHERE account_id = ? AND statement_date = ?`)
        .get(c.id, ddmm(CLOSE_2)) as { id: number; amt: number | null; day: string | null };
      expect(line[0]!.statement_id).toBe(stmt.id);
      db.prepare(`UPDATE cc_statements SET monto_pagado_anterior_minor = ?, monto_pagado_anterior_date = ? WHERE id = ?`).run(toMinorIn(PAID_1, c.currency), PAYMENT_DAY, stmt.id);
      try {
        const rows = listCcPaymentEvidenceRows(c.id);
        expect(rows.filter((r) => r.kind === "header")).toEqual([]);
        expect(rows.filter((r) => r.key === line[0]!.key).map((r) => r.kind)).toEqual(["line"]);
        // A header payment no line carries is listed, in the frame currency, after every line.
        db.prepare(`UPDATE cc_statements SET monto_pagado_anterior_minor = ?, monto_pagado_anterior_date = ? WHERE id = ?`).run(toMinorIn(-7, c.currency), PAYMENT_DAY, stmt.id);
        const withHeader = listCcPaymentEvidenceRows(c.id);
        const header = withHeader.filter((r) => r.kind === "header");
        expect(header).toEqual([expect.objectContaining({ id: stmt.id, pago_iso: PAYMENT_DAY, currency: c.currency, amount: 7 })]);
        expect(withHeader.at(-1)!.kind).toBe("header");
      } finally {
        db.prepare(`UPDATE cc_statements SET monto_pagado_anterior_minor = ?, monto_pagado_anterior_date = ? WHERE id = ?`).run(stmt.amt == null ? null : toMinorIn(stmt.amt, c.currency), stmt.day, stmt.id);
      }
    });

    it("names its payment line by the cash account that paid it", () => {
      const res = cachedFlowsExpenseLinesList(c.currency, { kind: "facturacion", account_id: c.id, billing_month: monthOf(c.id, CLOSE_2) });
      for (const paid of [PAID_1, PAID_2]) {
        const pago = res.lines.find((l) => l.amount.value === -paid)!;
        expect(pago.name).toEqual({ kind: "paid_from_account", account_name: `Vitest frame cards cash ${c.currency}` });
      }
    });

    it("stores its anchors and month metrics in its currency alone", () => {
      const anchors = db.prepare(`SELECT DISTINCT currency FROM cc_owed_anchors WHERE account_id = ?`).all(c.id) as { currency: string }[];
      expect(anchors.map((a) => a.currency)).toEqual([c.currency]);
      const metrics = db.prepare(`SELECT DISTINCT currency FROM cc_billing_month_metrics WHERE account_id = ?`).all(c.id) as { currency: string }[];
      expect(metrics.map((m) => m.currency)).toEqual([c.currency]);
      // Its peso valuations are its value at each date's rate (the group charts' cache).
      const vals = db.prepare(`SELECT DISTINCT currency FROM valuations WHERE account_id = ?`).all(c.id) as { currency: string }[];
      expect(vals.map((v) => v.currency)).toEqual(["clp"]);
    });

    it("is worth what it owes at each date's rate, in pesos, dollars and euros", () => {
      expect(ccOwedByCurrencyAtYmd(c.id, CLOSE_2)!.owed).toEqual({ [c.currency]: F2 });
      // Paid to the cent in two parts: the walk owes exactly nothing (120,44 − 120,34 − 0,1 is
      // −5,7e−15 in floats), and the card is worth exactly 0 in every unit.
      expect(F1 - PAID_1 - PAID_2).not.toBe(0);
      expect(ccOwedByCurrencyAtYmd(c.id, PAYMENT_DAY)!.owed).toEqual({ [c.currency]: PAID_2 });
      expect(ccOwedByCurrencyAtYmd(c.id, PAYMENT_DAY_2)!.owed).toEqual({ [c.currency]: 0 });
      for (const unit of UNITS) {
        // Pesos are the card's value cache (`valuations`): whole pesos.
        const digits = unit === "clp" ? 0 : 6;
        const value = (owed: number, day: string) => (unit === c.currency ? owed : convertValue(owed, c.currency, unit, day, "debt")!);
        expect(accountValueAt(c.id, CLOSE_2, unit)!.value).toBeCloseTo(value(F2, CLOSE_2), digits);
        expect(accountValueAt(c.id, CLOSE_1, unit)!.value).toBeCloseTo(value(F1, CLOSE_1), digits);
        expect(accountValueAt(c.id, TODAY, unit)!.value).toBeCloseTo(value(USED, TODAY), digits);
        expect(accountValueAt(c.id, PAYMENT_DAY_2, unit)!.value).toBe(0);
      }
    });
  });
}

describe("a dollar card with a euro side (atlantic)", () => {
  it("keeps its statement frame per stream: the dollars, the euros their own side (the figures the affine split gave)", () => {
    const owed = buildBillingDetailByMonthWithOwed(atlantic, []).owedByMonth;
    expect(owed.get(monthOf(atlantic, CLOSE_1))).toEqual({ usd: 50, eur: 100 });
    expect(owed.get(monthOf(atlantic, CLOSE_2))).toEqual({ usd: 20, eur: 40 });
  });

  it("bills the euros paid from the dollar account at the rate that was paid", () => {
    const row = rowOf(atlantic, CLOSE_1);
    expect(row.facturado).toBe(50);
    expect(facturadoOtherStreamIn(row, "eur")).toEqual({ currency: "eur", amount: 100, billing_amount: 108, rate: 1.08, rate_source: "paid" });
    expect(row.facturado_total).toBe(158);
  });

  it("bills the euros paid with euros at no paid rate: the pay-by's while it has passed, else today's", () => {
    const row = rowOf(atlantic, CLOSE_2);
    expect(row.facturado).toBe(20);
    const eur = facturadoOtherStreamIn(row, "eur")!;
    expect(eur.amount).toBe(40);
    expect(eur.rate_source).not.toBe("paid");
    const payByPassed = row.pay_by_iso! < TODAY;
    expect(eur.rate_source).toBe(payByPassed ? "pay_by" : "live");
    const day = payByPassed ? addDaysIso(row.pay_by_iso!, -1) : TODAY;
    expect(eur.rate).toBeCloseTo(convertCurrency(1, "eur", "usd", day, { side: "mid" })!, 6);
    expect(eur.billing_amount).toBe(roundToCurrency(40 * eur.rate!, "usd"));
  });

  it("books the euro side's fx move as the card's P/L in dollars", () => {
    // A card off a peso frame has a billing ledger (`cardHasBillingLedger`): the import wrote its
    // first close's anchor, as the statement frame splits it.
    expect(ccOwedByCurrencyAtYmd(atlantic, addDaysIso(CLOSE_1, 3))!.owed).toEqual({ usd: 50, eur: 100 });
    const cost = ccRevaluationCostByDate(atlantic, "usd");
    // Between the first close and the payment, 100 euros owed and nothing else moving them; the
    // dollars, the unit, have no fx move.
    let moved = 0;
    for (let d = addDaysIso(CLOSE_1, 2); d < PAYMENT_DAY; d = addDaysIso(d, 1)) {
      const expected = 100 * (convertValue(1, "eur", "usd", d, "debt")! - convertValue(1, "eur", "usd", addDaysIso(d, -1), "debt")!);
      expect(cost.get(d) ?? 0).toBeCloseTo(expected, 6);
      moved += Math.abs(expected);
    }
    expect(moved).toBeGreaterThan(0);
  });

  it("gives each line its own money, its pesos at the day's mid and its frame value as the facturación counts it", () => {
    const res = (unit: string) => cachedFlowsExpenseLinesList(unit, { kind: "facturacion", account_id: atlantic, billing_month: monthOf(atlantic, CLOSE_1) });
    const named = (unit: string, text: string) => res(unit).lines.find((l) => l.name.kind === "text" && l.name.text === text)!;
    const dinerDay = addDaysIso(CLOSE_1, -10);
    const hotelDay = addDaysIso(CLOSE_1, -9);
    const mid = (amount: number, from: string, to: string, day: string) => convertCurrency(amount, from, to, day, { side: "mid" })!;

    // The dollar line: in the frame, its own dollars everywhere the frame counts.
    expect(named("usd", "DINER VITEST")).toMatchObject({
      amount: { value: 50, currency: "usd" },
      billing_value: { value: 50, currency: "usd" },
      converted: { value: 50, currency: "usd", rate_source: "native" },
    });
    expect(named("clp", "DINER VITEST").converted).toEqual({ value: roundToCurrency(mid(50, "usd", "clp", dinerDay), "clp"), currency: "clp", rate_source: "day" });
    const dinerEur = named("eur", "DINER VITEST").converted!;
    expect(dinerEur.rate_source).toBe("day");
    expect(dinerEur.value).toBeCloseTo(mid(50, "usd", "eur", dinerDay), 6);

    // The euro line: its own euros; in the frame the dollars its facturación paid for them; its
    // pesos are its euros at the day's mid (never the frame's dollars converted back).
    expect(named("usd", "HOTEL VITEST")).toMatchObject({
      amount: { value: 100, currency: "eur" },
      billing_value: { value: 108, currency: "usd" },
      converted: { value: 108, currency: "usd", rate_source: "paid" },
    });
    expect(named("eur", "HOTEL VITEST").converted).toEqual({ value: 100, currency: "eur", rate_source: "native" });
    expect(named("clp", "HOTEL VITEST").converted).toEqual({ value: roundToCurrency(mid(100, "eur", "clp", hotelDay), "clp"), currency: "clp", rate_source: "day" });
  });

  it("adds its facturación rows up to the totals in its frame unit", () => {
    for (const close of [CLOSE_1, CLOSE_2]) {
      const res = cachedFlowsExpenseLinesList("usd", { kind: "facturacion", account_id: atlantic, billing_month: monthOf(atlantic, close) });
      const t = res.facturacion_totals!;
      expect(t.gastos.currency).toBe("usd");
      for (const l of res.lines) expect(l.converted).toMatchObject({ value: l.billing_value!.value, currency: "usd" });
      const sum = roundToCurrency(res.lines.reduce((a, l) => a + l.converted!.value, 0), "usd");
      expect(sum).toBe(roundToCurrency(t.gastos.value + t.financing_cost.value + t.abonos.value, "usd"));
      // Gastos are what the facturación billed.
      expect(roundToCurrency(t.gastos.value + t.financing_cost.value, "usd")).toBeCloseTo(rowOf(atlantic, close).facturado_total!, 6);
    }
  });

  it("writes a cuota plan in its statement's currency at every plan writer, and refuses one the issuer does not bill in", () => {
    const k = `${NOTE}|atlantic-plan`;
    const cuota = (currency: string, n: number): CardCanonicalLine => ({
      ...line(currency, addDaysIso(CLOSE_2, -3), "PLAN STORE VITEST", 100.01, "card_purchase", `${k}|${currency}|${n}`),
      installment: { number: n, count: 3, cuota_amount: 100.01, total_amount: 300.03, interest_rate_text: null, cuota_type: null, plan_id: `${k}|${currency}|plan` },
    });
    const stmt = (currency: string) =>
      statement({ key: k, cardGroup: "ATLANTIC", last4: "7703", currency, close: CLOSE_2, from: addDaysIso(CLOSE_1, 1), saldoAnterior: 0, paid: 0, facturado: 100.01, lines: [cuota(currency, 1)] });
    // A plan's currency is its statement's (docs/history/card-statement-streams-plan.md §C): the euro side's
    // cuota line is a euro plan of the card (S3b), removed again before the dollar one is written.
    const euro = mergeInstallmentLedgerFromStatements(atlantic, [stmt("eur")], { keepManualPlanLines: false });
    expect(planRows([atlantic]).map((p) => [p.total_amount, p.currency])).toEqual([[300.03, "eur"]]);
    for (const c of euro.chain_plans) db.prepare(`DELETE FROM cc_installment_purchases WHERE id = ?`).run(c.plan_id);
    // A currency the issuer does not bill in is refused, nothing written.
    expect(() => mergeInstallmentLedgerFromStatements(atlantic, [stmt("clp")], { keepManualPlanLines: false })).toThrow(/CLP is not a currency the card's issuer \(atlantic\) bills in/);
    expect(planRows([atlantic])).toEqual([]);

    const merged = mergeInstallmentLedgerFromStatements(atlantic, [stmt("usd")], { keepManualPlanLines: false });
    const planIds = merged.chain_plans.map((c) => c.plan_id);
    try {
      expect(planRows([atlantic]).map((p) => [p.total_amount, p.currency, p.cuotas_totales])).toEqual([[300.03, "usd", 3]]);
      expect(db.prepare(`SELECT ${minorAmountSql("amount_minor", "currency")} AS amount, currency FROM cc_installment_payments WHERE purchase_id = ?`).all(planIds[0])).toEqual([
        { amount: 100.01, currency: "usd" },
      ]);
      // The feed's prepayment of a dollar plan is a dollar row: written in the plan's currency.
      const plan = planRows([atlantic])[0]!;
      const feed = { transaction_date: OPEN_DAY, merchant: "PREPAGO EN CUOTAS", currency: "usd", amount: 200.02, raw_line: "vitest", plan_prepayment: true as const };
      recordPlanPrepayments(atlantic, [feed], [{ feed, plan }], () => null);
      expect(db.prepare(`SELECT ${minorAmountSql("amount_minor", "currency")} AS amount, currency FROM cc_plan_prepayments WHERE purchase_id = ?`).get(plan.id)).toEqual({ amount: 200.02, currency: "usd" });
      // A plan row on file in a currency none of the card's streams is in (bad stored state): the gap
      // fill and the plan readers refuse it.
      db.prepare(`UPDATE cc_installment_purchases SET currency = 'clp' WHERE id = ?`).run(plan.id);
      expect(() => backfillMissingInstallmentPaymentsForPlans([plan.id])).toThrow(/installment gap fill \(plan \d+\): CLP is not a currency the card's issuer \(atlantic\) bills in/);
      expect(() => planRows([atlantic])).toThrow(/a cuota plan in CLP, a currency none of the card's streams is in/);
    } finally {
      for (const id of planIds) db.prepare(`DELETE FROM cc_installment_purchases WHERE id = ?`).run(id);
      clearAggregationCache();
    }
  });

  it("writes a hand-made plan in the card's dollars and converts a euro line to a euro plan", () => {
    const { id } = createManualCcInstallmentPurchase(atlantic, {
      purchase_date: OPEN_DAY,
      total_amount: 300.5,
      cuotas_totales: 3,
      merchant: "VITEST PLAN",
    });
    try {
      expect(db.prepare(`SELECT ${minorAmountSql("total_amount_minor", "currency")} AS total_amount, currency FROM cc_installment_purchases WHERE id = ?`).get(id)).toEqual({ total_amount: 300.5, currency: "usd" });
    } finally {
      db.prepare(`DELETE FROM cc_installment_purchases WHERE id = ?`).run(id);
      clearAggregationCache();
    }
    // The euro hotel line converts in its own currency, a euro plan (a plan's currency is its
    // statement's); undone again, the card keeps no plan.
    const hotel = db
      .prepare(`SELECT l.id FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id WHERE s.account_id = ? AND l.merchant = 'HOTEL VITEST'`)
      .get(atlantic) as { id: number };
    const euroPlan = setStatementLineCuotas(atlantic, hotel.id, 3)!;
    try {
      expect(db.prepare(`SELECT currency FROM cc_installment_purchases WHERE id = ?`).get(euroPlan)).toEqual({ currency: "eur" });
    } finally {
      setStatementLineCuotas(atlantic, hotel.id, null);
      clearAggregationCache();
    }
    expect(planRows([atlantic])).toEqual([]);
  });
});

describe("a peso card's lines keep their pesos", () => {
  it("states a peso line's own pesos and a dollar line's pesos at its facturación's rate, both its billing value", () => {
    // The Vitest person's peso card with the most statement lines.
    const card = (
      db
        .prepare(
          `SELECT s.account_id AS id FROM cc_statements s JOIN cc_statement_lines l ON l.statement_id = s.id
            JOIN accounts a ON a.id = s.account_id WHERE a.import_key LIKE 'credit_card_master|santander|%'
            GROUP BY s.account_id ORDER BY COUNT(*) DESC LIMIT 1`
        )
        .get() as { id: number }
    ).id;
    const closed = billingDetailCacheForAccount(card).facturaciones.filter((r) => !r.is_open_month).slice(-6);
    let pesoLines = 0;
    for (const row of closed) {
      const res = cachedFlowsExpenseLinesList("clp", { kind: "facturacion", account_id: card, billing_month: row.billing_month });
      for (const l of res.lines) {
        expect(l.billing_value!.currency).toBe("clp");
        expect(l.converted!.value).toBe(l.billing_value!.value);
        if (l.amount.currency === "clp") {
          pesoLines++;
          expect(l.amount.value).toBe(l.billing_value!.value);
          expect(l.converted!.rate_source).toBe("native");
        }
      }
    }
    expect(pesoLines).toBeGreaterThan(0);
  });
});

describe("a card-to-card payment across billing frames", () => {
  it("throws on a charge that is not in the paid card's frame", () => {
    const usdCard = FRAME_CARDS[0]!.id;
    const flow = (
      db
        .prepare(
          `SELECT l.flow_id FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id
            WHERE s.account_id = ? AND l.merchant = 'MARKET VITEST'`
        )
        .get(usdCard) as { flow_id: number }
    ).flow_id;
    // A record as stored state, past the writer's own refusal (`recordCcFacturadoPayment`): the
    // peso card's facturado paid by a dollar charge.
    const linkId = Number(
      db.prepare(`INSERT INTO cc_facturado_financing_links (financed_account_id, financed_billing_month) VALUES (?, '2035-07')`).run(pesoCard).lastInsertRowid
    );
    db.prepare(`INSERT INTO cc_facturado_payment_charges (financing_link_id, flow_id, account_id, amount_minor, currency) VALUES (?, ?, ?, 94, 'clp')`).run(linkId, flow, usdCard);
    try {
      const message = new RegExp(`facturado payment ${linkId}: charge flow ${flow} is a USD charge — a card-to-card payment is in the paid card's frame currency \\(CLP\\) only`);
      expect(() => expectedCardToCardParts()).toThrow(message);
      expect(() => syncCardToCardPaymentTransfers()).toThrow(message);
    } finally {
      db.prepare(`DELETE FROM cc_facturado_payment_charges WHERE financing_link_id = ?`).run(linkId);
      db.prepare(`DELETE FROM cc_facturado_financing_links WHERE id = ?`).run(linkId);
      clearAggregationCache();
    }
  });
});

describe("a credit-card group of a peso, a dollar and a euro card", () => {
  const debtToUnit = (amount: number, from: string, unit: string) =>
    from === unit ? amount : convertValue(amount, from, unit, TODAY, amount < 0 ? "asset" : "debt")!;
  const midToUnit = (amount: number, from: string, unit: string, day: string = TODAY) =>
    from === unit ? amount : roundToCurrency(convertCurrency(amount, from, unit, day, { side: "mid" })!, unit);

  it("holds the three cards", () => {
    expect(resolveCcMasterAccountIds(GROUP_SLUG).sort((a, b) => a - b)).toEqual([pesoCard, ...FRAME_CARDS.map((c) => c.id)].sort((a, b) => a - b));
  });

  it("keeps each lane native and totals the cards in each unit", () => {
    for (const unit of UNITS) {
      const lanes = ccGroupLanesResponse(GROUP_SLUG, unit);
      expect(lanes.unit).toBe(unit);
      expect(lanes.cards).toHaveLength(3);
      for (const c of FRAME_CARDS) {
        const lane = lanes.cards.find((l) => l.account_id === c.id)!;
        expect(lane.billing_currency).toBe(c.currency);
        // One amount in the frame, no «$0 +» peso side.
        expect(lane.owed).toEqual([{ currency: c.currency, amount: USED }]);
        expect(lane.owed_total).toBe(USED);
        expect(lane.cupo).toMatchObject({ used: USED, total: CUPO });
        expect(lane.owed_in_unit).toBe(unit === c.currency ? null : roundToCurrency(debtToUnit(USED, c.currency, unit), unit));
      }
      const peso = lanes.cards.find((l) => l.account_id === pesoCard)!;
      expect(peso.billing_currency).toBe("clp");
      // Owed: each card at today's debt side; cuotas ahead at today's mid.
      expect(lanes.total.owed_total).toBe(
        roundToCurrency(lanes.cards.reduce((a, l) => a + (l.billing_currency === unit ? l.owed_total : l.owed_in_unit!), 0), unit)
      );
      expect(lanes.total.cuotas_ahead).toBe(
        roundToCurrency(lanes.cards.reduce((a, l) => a + midToUnit(l.cuotas_ahead, l.billing_currency, unit), 0), unit)
      );
      for (const m of lanes.upcoming_months) {
        for (const b of m.by_card) expect(b.amount_in_unit).toBe(midToUnit(b.amount, b.currency, unit));
        expect(m.total).toBe(roundToCurrency(m.by_card.reduce((a, b) => a + b.amount_in_unit, 0), unit));
      }
    }
  });

  it("merges the group ledger in each unit: closed facturaciones at each member's close-date mid", () => {
    const members = resolveCcMasterAccountIds(GROUP_SLUG).map((id) => creditCardInstallmentsResponse(id));
    for (const unit of UNITS) {
      const g = creditCardGroupLedgerResponse(GROUP_SLUG, unit);
      expect(g).toMatchObject({ unit, billing_currency: unit });
      const month = monthOf(FRAME_CARDS[0]!.id, CLOSE_1);
      const expected = members.reduce((a, m) => {
        const row = (m.facturaciones ?? []).find((f) => f.billing_month === month);
        if (row?.facturado_total == null) return a;
        const day = row.close_date_iso < TODAY ? row.close_date_iso : TODAY;
        return a + midToUnit(row.facturado_total, m.billing_currency, unit, day);
      }, 0);
      expect(g.facturaciones!.find((f) => f.billing_month === month)!.facturado_total).toBeCloseTo(expected, 6);
      // Every merged figure is on its currency's coin: summed cents carry no float noise.
      const onCoin = (v: number | null, currency: string) => expect(v == null || v === roundToCurrency(v, currency)).toBe(true);
      for (const f of g.facturaciones!) {
        for (const v of [f.facturado_total, f.cuota_a_pagar, f.deuda_en_cuotas]) onCoin(v, unit);
        for (const x of f.streams) {
          for (const v of [x.facturado, x.cuota_a_pagar, x.deuda_en_cuotas]) onCoin(v, x.currency);
          onCoin(x.billing_amount, unit);
        }
      }
      for (const p of g.historial_chart ?? []) for (const x of p.other_streams ?? []) onCoin(x.amount, x.currency);
    }
  });

  it("agrees with the Liabilities glance, which totals the cards with the lanes", async () => {
    for (const unit of UNITS) {
      const glance = await buildLiabilitiesGlance("liabilities", unit);
      const lanes = ccGroupLanesResponse(CREDIT_CARD_GROUP_SLUG, unit);
      expect(lanes.cards.map((l) => l.account_id)).toEqual(expect.arrayContaining(FRAME_CARDS.map((c) => c.id)));
      expect(glance!.cards!.owed).toBe(lanes.total.owed_total);
    }
  });
});
