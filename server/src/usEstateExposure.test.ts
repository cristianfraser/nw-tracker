/**
 * The US estate-exposure meter: its classes, its refusal of a stock without an ISIN or (under a US
 * ISIN) without SEC facts on its issuer, the residency
 * that turns it off, and the §2001(c) table it taxes with. Synthetic far-future fixture (no
 * collision with the seeded history): a stored close on 2099-01-06, Chile today 2099-01-07.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearAggregationCache } from "./cacheRegistry.js";
import { createPanelAccount } from "./createPanelAccount.js";
import { db } from "./db.js";
import { toMinorIn } from "./displayUnits.js";
import { declareTestInstrument } from "./test/instrumentFixtures.js";
import { DEMO_US_BANK_ISSUER } from "./taxFacts/payers.js";
import { setIssuerSitusOverride } from "./issuerSitus.js";
import { buildUsEstateExposure, UsEstateIsinMissingError, UsEstateSecFactsMissingError } from "./usEstateExposure.js";
import {
  US_ESTATE_NRA_FILING_THRESHOLD,
  US_ESTATE_NRA_UNIFIED_CREDIT,
  US_ESTATE_TAX_BRACKETS,
  usEstateNraTax,
  usEstateTentativeTax,
} from "./usEstateTaxLaw.js";

const PAST = "2099-01-06";
const NOW = new Date("2099-01-07T15:00:00.000Z");
const PREFIX = "Vitest · US estate";
const T = {
  us: "VTESTATEUS",
  ie: "VTESTATEIE",
  adr: "VTESTATEADR",
  mmf: "VTESTATEMMF",
  none: "VTESTATENONE",
  otc: "VTESTATEOTC",
};
/** Synthetic SEC registrants for the fixture's tickers. */
const CIK_US = 9_900_000_101;
const CIK_ADR = 9_900_000_102;

function seedSecFacts() {
  const issuer = db.prepare(
    `INSERT OR REPLACE INTO sec_issuers (cik, name, entity_type, sic_description, incorporation_code, incorporation_description, business_location, foreign_forms, fetched_at, read_at)
     VALUES (?, ?, 'operating', NULL, ?, ?, ?, ?, '2098-12-01T00:00:00.000Z', '2098-12-01T00:00:00.000Z')`
  );
  issuer.run(CIK_US, "Vitest Domestic Corp", "DE", "DE", "NY", 0);
  // A foreign private issuer with no incorporation on file (TSM's shape).
  issuer.run(CIK_ADR, "Vitest Foreign Ltd", null, null, "Taiwan", 1);
  const ticker = db.prepare(
    `INSERT OR REPLACE INTO sec_tickers (symbol, cik, exchange, fund, first_seen_at, last_seen_at) VALUES (?, ?, 'NYSE', 0, '2098-12-01T00:00:00.000Z', '2098-12-01T00:00:00.000Z')`
  );
  ticker.run(T.us, CIK_US);
  ticker.run(T.adr, CIK_ADR);
}
const CLOSE = 50;

const created = { accounts: [] as number[], groups: [] as number[], residency: [] as number[] };

function leafId(slug: string): number {
  const r = db.prepare(`SELECT id FROM asset_groups WHERE slug = ?`).get(slug) as { id: number } | undefined;
  if (!r) throw new Error(`no asset group ${slug} in the test DB`);
  return r.id;
}

function stockAccount(name: string, ticker: string, shares: number): number {
  const id = Number(
    db
      .prepare(`INSERT INTO accounts (asset_group_id, name, equity_ticker) VALUES (?, ?, ?)`)
      .run(leafId("brokerage_acciones__aapl"), `${PREFIX} ${name}`, ticker).lastInsertRowid
  );
  created.accounts.push(id);
  if (shares !== 0) move(id, "2099-01-02", 0, "usd", "stock_buy", shares);
  return id;
}

function optionAccount(name: string, right: "C" | "P", strike: number, contracts: number): number {
  const id = Number(
    db
      .prepare(`INSERT INTO accounts (asset_group_id, name) VALUES (?, ?)`)
      .run(leafId("brokerage_acciones__aapl"), `${PREFIX} ${name}`).lastInsertRowid
  );
  created.accounts.push(id);
  db.prepare(
    `INSERT INTO option_contracts (account_id, underlying_ticker, "right", strike, expiry, multiplier, occ_symbol)
     VALUES (?, ?, ?, ?, '2099-06-19', 100, ?)`
  ).run(id, T.us, right, strike, `VTESTATE990619${right}${strike}`);
  move(id, "2099-01-02", 0, "usd", contracts > 0 ? "option_buy_open" : "option_sell_open", contracts);
  return id;
}

function usdCash(name: string, dollars: number): number {
  const panel = createPanelAccount({
    account: { account_type: "usd_cash", name: `${PREFIX} ${name}`, bucket_slug: "cash_savings", exclude_from_group_totals: false },
  });
  created.accounts.push(panel.account_id);
  if (panel.created_leaf_bucket) created.groups.push(panel.asset_group_id);
  move(panel.account_id, "2099-01-02", dollars, "usd", "fx_purchase", null);
  return panel.account_id;
}

function move(accountId: number, on: string, amount: number, currency: string, flowKind: string | null, units: number | null) {
  db.prepare(
    `INSERT INTO movements (account_id, amount_minor, currency, occurred_on, flow_kind, units_delta) VALUES (?, ?, ?, ?, ?, ?)`
  ).run(accountId, toMinorIn(amount, currency), currency, on, flowKind, units);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  declareTestInstrument(T.us, { isin: "US00000002Z0" });
  declareTestInstrument(T.ie, { isin: "IE00000000Z9", market_kind: "london" });
  declareTestInstrument(T.adr, { isin: "US00000004Z6" });
  declareTestInstrument(T.otc, { isin: "US00000005Z3" });
  seedSecFacts();
  declareTestInstrument(T.mmf, { isin: "US00000003Z8", instrument_type: "MONEYMARKET" });
  declareTestInstrument(T.none);
  db.prepare(`INSERT OR REPLACE INTO fx_daily (date, clp_per_usd) VALUES (?, 900)`).run(PAST);
  for (const t of Object.values(T)) {
    db.prepare(`INSERT OR REPLACE INTO equity_daily (ticker, trade_date, close, currency) VALUES (?, ?, ?, 'usd')`).run(t, PAST, CLOSE);
  }
  clearAggregationCache();
});

afterEach(() => {
  for (const id of created.accounts.splice(0)) {
    db.prepare(`DELETE FROM movements WHERE account_id = ?`).run(id);
    db.prepare(`DELETE FROM bank_account_numbers WHERE account_id = ?`).run(id);
    db.prepare(`DELETE FROM account_roles WHERE account_id = ?`).run(id);
    db.prepare(`DELETE FROM accounts WHERE id = ?`).run(id);
  }
  for (const id of created.groups.splice(0)) db.prepare(`DELETE FROM asset_groups WHERE id = ?`).run(id);
  for (const id of created.residency.splice(0)) db.prepare(`DELETE FROM tax_residency_periods WHERE id = ?`).run(id);
  db.prepare(`DELETE FROM fx_daily WHERE date = ?`).run(PAST);
  for (const t of Object.values(T)) db.prepare(`DELETE FROM equity_daily WHERE ticker = ?`).run(t);
  clearAggregationCache();
});

afterAll(() => {
  for (const t of Object.values(T)) db.prepare(`DELETE FROM market_symbols WHERE ticker = ?`).run(t);
  for (const t of Object.values(T)) db.prepare(`DELETE FROM sec_tickers WHERE symbol = ?`).run(t);
  db.prepare(`DELETE FROM sec_issuers WHERE cik IN (?, ?)`).run(CIK_US, CIK_ADR);
});

describe("buildUsEstateExposure", () => {
  it("counts a US issuer, sets apart what may or may not be US-situs, and leaves out the rest", () => {
    const us = stockAccount("us", T.us, 1_000); // US$50.000
    const ie = stockAccount("ie", T.ie, 100);
    const adr = stockAccount("adr", T.adr, 10);
    const mmf = stockAccount("mmf", T.mmf, 20);
    const sold = stockAccount("sold", T.none, 0); // held nothing: never read, so no ISIN is asked
    const longCall = optionAccount("long call", "C", 40, 1); // (50 − 40) × 100
    const shortPut = optionAccount("short put", "P", 60, -1); // −(60 − 50) × 100
    const cash = usdCash("cash", 2_500); // no bank or broker on file
    const ids = [us, ie, adr, mmf, sold, longCall, shortPut, cash];

    const out = buildUsEstateExposure({ accountIds: ids });
    expect(out.residency).toEqual({ mode: "meter", jurisdiction: "cl", declared: false, since: null });
    const byAccount = new Map(out.rows.map((r) => [r.account_id, r]));
    expect(byAccount.get(us)).toMatchObject({ class: "counted", reason: "us_issuer", value: 50_000, isin: "US00000002Z0" });
    expect(byAccount.get(ie)).toMatchObject({ class: "excluded", reason: "foreign_issuer", value: 5_000 });
    expect(byAccount.get(adr)).toMatchObject({ class: "excluded", reason: "foreign_issuer_us_isin", issuer_country: "Taiwan", value: 500 });
    expect(byAccount.get(mmf)).toMatchObject({ class: "ambiguous", reason: "money_market_fund", value: 1_000 });
    expect(byAccount.has(sold)).toBe(false);
    expect(byAccount.get(longCall)).toMatchObject({ class: "ambiguous", reason: "option_contract", value: 1_000 });
    expect(byAccount.get(shortPut)).toMatchObject({ class: "excluded", reason: "short_option", value: -1_000 });
    expect(byAccount.get(cash)).toMatchObject({ class: "ambiguous", reason: "cash_holder_unknown", value: 2_500 });
    expect(out.rows.map((r) => r.class)).toEqual(["counted", "ambiguous", "ambiguous", "ambiguous", "excluded", "excluded", "excluded"]);

    expect(out.totals).toMatchObject({
      counted: 50_000,
      ambiguous: 4_500,
      counted_with_ambiguous: 54_500,
      excluded: 4_500,
      tax_counted: 0,
      tax_with_ambiguous: 0,
      over_threshold_counted: false,
      over_threshold_with_ambiguous: false,
      counts: { counted: 1, ambiguous: 3, excluded: 3 },
    });
    expect(out.totals?.threshold_share_counted).toBeCloseTo(50_000 / 60_000, 12);
  });

  it("reads dollar cash by who holds it: a US bank's is not US-situs, a broker's may be", () => {
    const usBank = usdCash("us bank", 100);
    const clBank = usdCash("chilean bank", 200);
    const broker = usdCash("broker", 300);
    db.prepare(`INSERT INTO bank_account_numbers (account_id, issuer, number, currency) VALUES (?, ?, 'vitest-estate-1', 'usd')`).run(
      usBank,
      DEMO_US_BANK_ISSUER
    );
    db.prepare(`INSERT INTO bank_account_numbers (account_id, issuer, number, currency) VALUES (?, 'vitest_cl_bank', 'vitest-estate-2', 'usd')`).run(
      clBank
    );
    db.prepare(`INSERT INTO account_roles (account_id, role, param) VALUES (?, 'broker_cash', 'ibkr|usd')`).run(broker);
    const byAccount = new Map(buildUsEstateExposure({ accountIds: [usBank, clBank, broker] }).rows.map((r) => [r.account_id, r]));
    expect(byAccount.get(usBank)).toMatchObject({ class: "excluded", reason: "us_bank_deposit", value: 100 });
    expect(byAccount.get(clBank)).toMatchObject({ class: "excluded", reason: "foreign_bank_deposit", value: 200 });
    expect(byAccount.get(broker)).toMatchObject({ class: "ambiguous", reason: "broker_cash", value: 300 });
  });

  it("taxes what passes the threshold", () => {
    const us = stockAccount("us big", T.us, 2_000); // US$100.000
    const out = buildUsEstateExposure({ accountIds: [us] });
    // 23.800 + 30 % × 0 − 13.000
    expect(out.totals).toMatchObject({ counted: 100_000, tax_counted: 10_800, over_threshold_counted: true });
  });

  it("refuses a held stock without an ISIN, naming every such ticker", () => {
    const none = stockAccount("none", T.none, 1);
    const us = stockAccount("us", T.us, 1);
    expect(() => buildUsEstateExposure({ accountIds: [none, us] })).toThrow(UsEstateIsinMissingError);
    try {
      buildUsEstateExposure({ accountIds: [none, us] });
    } catch (e) {
      expect((e as UsEstateIsinMissingError).tickers).toEqual([T.none]);
    }
  });

  it("refuses a held stock under a US ISIN with no SEC facts on its issuer, until a correction says where it is", () => {
    const otc = stockAccount("otc", T.otc, 2);
    const us = stockAccount("us", T.us, 1);
    try {
      buildUsEstateExposure({ accountIds: [otc, us] });
      expect.unreachable("the meter must refuse");
    } catch (e) {
      expect(e).toBeInstanceOf(UsEstateSecFactsMissingError);
      expect((e as UsEstateSecFactsMissingError).tickers).toEqual([T.otc]);
    }
    setIssuerSitusOverride({ ticker: T.otc, situs: "foreign", country: "Switzerland", note: "unsponsored OTC ADR", recordedAt: "2099-01-07T00:00:00.000Z" });
    try {
      const row = buildUsEstateExposure({ accountIds: [otc] }).rows[0];
      expect(row).toMatchObject({ class: "excluded", reason: "foreign_issuer_us_isin", issuer_country: "Switzerland", value: 100 });
    } finally {
      db.prepare(`DELETE FROM issuer_situs_overrides WHERE ticker = ?`).run(T.otc);
    }
  });

  it("lists nothing while a US residency period is open today", () => {
    const none = stockAccount("none under us", T.none, 1);
    created.residency.push(
      Number(db.prepare(`INSERT INTO tax_residency_periods (jurisdiction, from_date) VALUES ('us', '2098-03-01')`).run().lastInsertRowid)
    );
    const out = buildUsEstateExposure({ accountIds: [none] });
    expect(out.residency).toEqual({ mode: "us_domicile", jurisdiction: "us", declared: true, since: "2098-03-01" });
    expect(out.totals).toBeNull();
    expect(out.rows).toEqual([]);
  });
});

describe("usEstateTaxLaw", () => {
  it("each bracket's base is the tax at its lower edge", () => {
    for (let i = 1; i < US_ESTATE_TAX_BRACKETS.length; i++) {
      const prev = US_ESTATE_TAX_BRACKETS[i - 1]!;
      const b = US_ESTATE_TAX_BRACKETS[i]!;
      expect(prev.base + (b.over - prev.over) * prev.rate).toBeCloseTo(b.base, 9);
      expect(usEstateTentativeTax(b.over)).toBeCloseTo(b.base, 9);
    }
  });

  it("the credit is the tax on the filing threshold, so nothing is due up to it", () => {
    expect(usEstateTentativeTax(US_ESTATE_NRA_FILING_THRESHOLD)).toBe(US_ESTATE_NRA_UNIFIED_CREDIT);
    expect(usEstateNraTax(US_ESTATE_NRA_FILING_THRESHOLD)).toBe(0);
    expect(usEstateNraTax(0)).toBe(0);
    expect(usEstateNraTax(1_000_000)).toBeCloseTo(345_800 - 13_000, 9);
    expect(usEstateNraTax(2_000_000)).toBeCloseTo(345_800 + 400_000 - 13_000, 9);
  });
});
