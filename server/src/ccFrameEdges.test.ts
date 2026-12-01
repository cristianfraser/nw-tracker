import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EMPTY_CARD_STATEMENT_HEADER, type CardCanonicalLine, type CardCanonicalStatement } from "nw-tracker-contracts";
import { accountTodayValue, todayValueInUnit } from "./accountTodayValue.js";
import { accountValueAt } from "./accountValue.js";
import { clearAggregationCache } from "./cacheRegistry.js";
import { feedCloseStatementMismatches } from "./ccBillingCloses.js";
import { splitStatementFrameByCurrency } from "./ccBillingViews.js";
import { ccOwedByCurrencyAtYmd } from "./ccOwedWalk.js";
import { applyCanonicalCardStatements } from "./ccParsedStatementsApply.js";
import { reconcileBillingMonthMovements, type CcReconcileRow } from "./ccStatementImportReconcile.js";
import { listCcStatementsForAccount } from "./ccStatementsDb.js";
import { cardNativeValueInUnit } from "./cardValueInUnit.js";
import { insertLines } from "./cards/lineWrites.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { db } from "./db.js";
import { convertValue } from "./valueConvert.js";
import { createTempCardMaster, deleteTempCardMaster } from "./test/tempCardMaster.js";

/**
 * Edges of cards whose billing frame is not pesos (docs/card-billing-frame-plan.md, wave 5): a
 * dollar card with no walk valued in other units from its dollars; a card that sells cuotas, bills
 * in dollars and has no plan still anchored from its statements; the statement-frame split's
 * exactness bound; the reconcile's layout rules; the feed-close cross-check by frame.
 */

const TODAY = chileCalendarTodayYmd();
const UNITS = ["clp", "usd", "eur"] as const;
const addDays = (ymd: string, n: number) => new Date(Date.parse(`${ymd}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const ddmm = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;
const monthBefore = (ymd: string) => {
  const [y, m, d] = ymd.split("-").map(Number) as [number, number, number];
  const lastDay = new Date(Date.UTC(y, m - 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m - 2, Math.min(d, lastDay))).toISOString().slice(0, 10);
};
const CLOSE_2 = addDays(`${TODAY.slice(0, 7)}-01`, -1);
const CLOSE_1 = monthBefore(CLOSE_2);
const PAYMENT_DAY = addDays(CLOSE_1, 10);
const KEY = "vitest-frame-edges";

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
      baseline_match: null,
    },
  } as CardCanonicalLine;
}

function statement(o: {
  cardGroup: string;
  last4: string;
  currency: string;
  close: string;
  from: string;
  saldoAnterior: number;
  paid: number;
  facturado: number;
  lines: CardCanonicalLine[];
}): CardCanonicalStatement {
  return {
    document: `${KEY}-${o.cardGroup}-${o.currency}-${o.close}.pdf`,
    card_group: o.cardGroup,
    close: ddmm(o.close),
    period_from: ddmm(o.from),
    period_to: ddmm(o.close),
    pay_by: ddmm(addDays(o.close, 25)),
    card_last4: o.last4,
    card_product: "Vitest",
    currency: o.currency,
    layout: "international_usd",
    header: {
      ...EMPTY_CARD_STATEMENT_HEADER,
      saldo_anterior: o.saldoAnterior,
      abono: -o.paid,
      compras_cargos: o.facturado,
      monto_facturado: o.facturado,
      deuda_total: o.saldoAnterior - o.paid + o.facturado,
    },
    lines: o.lines,
  };
}

function importStatements(statements: CardCanonicalStatement[]): void {
  const details = applyCanonicalCardStatements(statements, { dryRun: false, full: true });
  expect(details.problems).toEqual([]);
  expect(details.applied).toBe(true);
}

let dollarNoWalk = 0;
let pesoNoWalk = 0;
let atlantic = 0;
let euronova = 0;

function removeFixture(): void {
  const cards = db.prepare(`SELECT id FROM accounts WHERE import_key LIKE ?`).all(`credit_card_master|%|${KEY}-%`) as { id: number }[];
  for (const c of cards) deleteTempCardMaster(c.id);
  clearAggregationCache();
}

beforeAll(() => {
  removeFixture();
  // A dollar card with only an open-cycle line: no statement, no anchor before today.
  dollarNoWalk = createTempCardMaster({ issuer: "lonestar", last4: "7711", key: `${KEY}-lonestar` });
  const listed = insertLines(dollarNoWalk, {
    lines: [{ transaction_date: TODAY, merchant: "CAFE VITEST", currency: "usd", amount: 130, raw_line: "vitest" }],
    errors: [],
  });
  expect(listed.inserted).toBe(1);
  // The write anchors the open month's end, which is today on a month's last day: drop what it
  // wrote, so the card is as on every other day — nothing on file on or before today.
  db.prepare(`DELETE FROM cc_owed_anchors WHERE account_id = ?`).run(dollarNoWalk);
  db.prepare(`DELETE FROM valuations WHERE account_id = ?`).run(dollarNoWalk);
  pesoNoWalk = createTempCardMaster({ issuer: "santander", last4: "7712", key: `${KEY}-santander` });

  // A dollar card with a euro side whose issuer sells cuotas, with statements and no plan.
  atlantic = createTempCardMaster({ issuer: "atlantic", last4: "7713", key: `${KEY}-atlantic` });
  const k = `${KEY}|atlantic`;
  const atl = (currency: string, close: string, from: string, saldo: number, paid: number, facturado: number, lines: CardCanonicalLine[]) =>
    statement({ cardGroup: "ATLANTIC", last4: "7713", currency, close, from, saldoAnterior: saldo, paid, facturado, lines });
  importStatements([
    atl("usd", CLOSE_1, addDays(CLOSE_1, -29), 0, 0, 50, [line("usd", addDays(CLOSE_1, -10), "DINER VITEST", 50, "card_purchase", `${k}|usd|1|0`)]),
    atl("eur", CLOSE_1, addDays(CLOSE_1, -29), 0, 0, 100, [line("eur", addDays(CLOSE_1, -9), "HOTEL VITEST", 100, "card_purchase", `${k}|eur|1|0`)]),
    atl("usd", CLOSE_2, addDays(CLOSE_1, 1), 50, 50, 20, [
      line("usd", PAYMENT_DAY, "PAGO", -50, "card_payment", `${k}|usd|2|0`),
      line("usd", addDays(CLOSE_2, -6), "TAXI VITEST", 20, "card_purchase", `${k}|usd|2|1`),
    ]),
    atl("eur", CLOSE_2, addDays(CLOSE_1, 1), 100, 100, 40, [
      line("eur", PAYMENT_DAY, "PAGO", -100, "card_payment", `${k}|eur|2|0`),
      line("eur", addDays(CLOSE_2, -4), "MUSEUM VITEST", 40, "card_purchase", `${k}|eur|2|1`),
    ]),
  ]);

  // A euro-only card with one statement.
  euronova = createTempCardMaster({ issuer: "euronova", last4: "7714", key: `${KEY}-euronova` });
  importStatements([
    statement({
      cardGroup: "EURONOVA",
      last4: "7714",
      currency: "eur",
      close: CLOSE_2,
      from: addDays(CLOSE_1, 1),
      saldoAnterior: 0,
      paid: 0,
      facturado: 60,
      lines: [line("eur", addDays(CLOSE_2, -3), "BAKERY VITEST", 60, "card_purchase", `${KEY}|euronova|1|0`)],
    }),
  ]);
  clearAggregationCache();
});

afterAll(() => {
  removeFixture();
});

describe("a card with no walk on file, valued in other units", () => {
  it("a dollar card reads its dollars in dollars, and its dollars at today's debt-side rate in pesos and euros", () => {
    expect(ccOwedByCurrencyAtYmd(dollarNoWalk, TODAY)).toBeNull();
    const v = accountTodayValue(dollarNoWalk)!;
    expect(v.native_currency).toBe("usd");
    expect(v.native_value).toBe(130);
    expect(todayValueInUnit(dollarNoWalk, v, "usd")).toBe(130);
    expect(todayValueInUnit(dollarNoWalk, v, "clp")).toBe(v.value_clp);
    expect(v.value_clp).toBe(convertValue(130, "usd", "clp", TODAY, "debt"));
    expect(todayValueInUnit(dollarNoWalk, v, "eur")).toBe(convertValue(130, "usd", "eur", TODAY, "debt"));
  });

  it("a peso card's value with no walk is its pesos as before: as they are in pesos, converted as pesos elsewhere", () => {
    expect(ccOwedByCurrencyAtYmd(pesoNoWalk, TODAY)).toBeNull();
    expect(cardNativeValueInUnit(pesoNoWalk, { value: 123_456, currency: "clp" }, TODAY, "clp")).toBe(123_456);
    for (const unit of ["usd", "eur"] as const) {
      expect(cardNativeValueInUnit(pesoNoWalk, { value: 123_456, currency: "clp" }, TODAY, unit)).toBe(
        convertValue(123_456, "clp", unit, TODAY, "debt")
      );
    }
  });
});

describe("a card billed in another frame than pesos has a billing ledger without a plan", () => {
  it("an atlantic card with statements and no plan is anchored, has a valuations row and a value in every unit", () => {
    const anchors = db
      .prepare(`SELECT currency, amount FROM cc_owed_anchors WHERE account_id = ? AND as_of_date = ? ORDER BY currency`)
      .all(atlantic, CLOSE_2) as { currency: string; amount: number }[];
    expect(anchors).toEqual([
      { currency: "eur", amount: 40 },
      { currency: "usd", amount: 20 },
    ]);
    const val = db.prepare(`SELECT currency FROM valuations WHERE account_id = ? AND as_of_date = ?`).get(atlantic, CLOSE_2) as
      | { currency: string }
      | undefined;
    expect(val?.currency).toBe("clp");
    for (const unit of UNITS) {
      const expected = convertValue(20, "usd", unit, CLOSE_2, "debt")! + convertValue(40, "eur", unit, CLOSE_2, "debt")!;
      // Pesos to the peso (the valuations cache is whole pesos), dollars and euros to the cent.
      expect(accountValueAt(atlantic, CLOSE_2, unit)!.value).toBeCloseTo(expected, unit === "clp" ? 0 : 2);
    }
    const today = accountTodayValue(atlantic)!;
    for (const unit of UNITS) expect(todayValueInUnit(atlantic, today, unit)).not.toBeNull();
  });
});

describe("the statement-frame split's exactness bound", () => {
  const mid = new Map([["2026-01", 1000]]);
  const leg = { currency: "uf", lo: new Map([["2026-01", 900]]), hi: new Map([["2026-01", 1100]]) };
  it("refuses a foreign currency with more minor digits than the frame's + 2", () => {
    expect(() => splitStatementFrameByCurrency("clp", mid, [leg], "vitest")).toThrow(/UF is counted in 4 minor digits/);
  });
  it("splits it in a frame counted to the cent", () => {
    expect(splitStatementFrameByCurrency("usd", mid, [leg], "vitest").get("2026-01")).toEqual({ usd: 0, uf: 1 });
  });
});

describe("the reconcile picks rules by statement layout, not by billing frame", () => {
  const row = (currency: string, amount: number, merchant: string): CcReconcileRow => ({
    currency,
    installment_flag: false,
    merchant,
    amount_clp: 0,
    amount_usd: amount,
    valor_cuota_mensual_clp: 0,
    valor_cuota_mensual_usd: 0,
    nro_cuota_current: null,
    nro_cuota_total: null,
    parser_layout: "international_usd",
    dedupe_key: null,
    row_id: `${KEY}-${merchant}`,
    transaction_date: CLOSE_2,
    posting_date: null,
    source_pdf: `${KEY}.pdf`,
  });
  for (const currency of ["usd", "eur"]) {
    it(`a ${currency.toUpperCase()} primary statement reconciles by the international layout`, () => {
      const header = {
        monto_facturado: 70,
        compras_cargos: 70,
        source_pdf: `${KEY}.pdf`,
        saldo_anterior: 10,
        abono: -10,
        deuda_total: 70,
      };
      const r = reconcileBillingMonthMovements(CLOSE_2.slice(0, 7), [row(currency, 30, "A"), row(currency, 40, "B")], header);
      expect(r.ok).toBe(true);
      expect(r.currency).toBe(currency);
      expect(r.checks.map((c) => c.code).sort()).toEqual(["header_compras_vs_operaciones", "monto_facturado", "usd_balance"]);
      const short = reconcileBillingMonthMovements(CLOSE_2.slice(0, 7), [row(currency, 30, "A")], header);
      expect(short.ok).toBe(false);
    });
  }
});

describe("the feed-close cross-check compares a foreign side's lines, never a frame statement's", () => {
  function withFeedClose(card: number, amounts: Record<string, number>, body: () => void): void {
    const billingMonth = CLOSE_2.slice(0, 7);
    const closeIso = CLOSE_2;
    const id = Number(
      db
        .prepare(`INSERT INTO cc_feed_billing_closes (account_id, billing_month, close_date, source_file) VALUES (?, ?, ?, 'vitest')`)
        .run(card, billingMonth, closeIso).lastInsertRowid
    );
    for (const [c, a] of Object.entries(amounts)) {
      db.prepare(`INSERT INTO cc_feed_billing_close_amounts (close_id, currency, amount) VALUES (?, ?, ?)`).run(id, c, a);
    }
    try {
      body();
    } finally {
      db.prepare(`DELETE FROM cc_feed_billing_closes WHERE id = ?`).run(id);
      clearAggregationCache();
    }
  }
  const unprinted = (card: number) =>
    listCcStatementsForAccount(card)
      .filter((s) => s.billing_month === CLOSE_2.slice(0, 7))
      .map((s) => ({ ...s, monto_facturado: null }));

  it("a dollar-primary card: its dollar statement with no printed total is not compared, its euro side is", () => {
    const statements = unprinted(atlantic);
    expect(statements.map((s) => s.currency).sort()).toEqual(["eur", "usd"]);
    withFeedClose(atlantic, { usd: 999, eur: 999 }, () => {
      const problems = feedCloseStatementMismatches(atlantic, statements);
      expect(problems).toHaveLength(1);
      expect(problems[0]).toMatch(/^EUR statement .* bills 40, the feed's SALDO INICIAL for that close is 999/);
    });
  });

  it("a euro-primary card: its euro statement with no printed total is not compared", () => {
    const statements = unprinted(euronova);
    expect(statements.map((s) => s.currency)).toEqual(["eur"]);
    withFeedClose(euronova, { eur: 999 }, () => {
      expect(feedCloseStatementMismatches(euronova, statements)).toEqual([]);
    });
  });
});
