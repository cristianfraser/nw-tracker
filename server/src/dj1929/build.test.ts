import { describe, expect, it } from "vitest";
import { formatDj1929Csv } from "nw-tracker-contracts/formats/dj1929Csv";
import type { Dj1929AssetRow, Dj1929DividendRow } from "nw-tracker-contracts/dto/taxReturn";
import type { ForeignShareDisposalResult, ForeignShareYearResult } from "../f22/foreignShares.js";
import type { F22DividendLine } from "../f22/types.js";
import { assembleDj1929, dj1929CsvRows, type Dj1929Draft, type Dj1929Facts } from "./build.js";

// Synthetic securities: ZZA held at two brokers and paying, ZZB sold out during the year.
const ZZA_ISIN = "US78462F1030"; // a valid US ISIN; its CUSIP is 78462F103
const ZZB_ISIN = "US0378331005"; // CUSIP 037833100
const RATE = 900;

const sale = (movementId: number, accountId: number, usd31: number, clpIpc: number): ForeignShareDisposalResult => ({
  accountId,
  accountName: `acct ${accountId}`,
  date: "2025-06-10",
  movementId,
  units: 1,
  proceedsUsd: 0,
  costUsd: 0,
  gainUsd: 0,
  resultClp: { usd_31dic: usd31, clp_ipc: clpIpc },
});

const shares = (disposals: ForeignShareDisposalResult[], defaultMode: "usd_31dic" | "clp_ipc" = "usd_31dic"): ForeignShareYearResult => ({
  year: 2025,
  lotMethod: "fifo",
  disposals,
  totalClp: {
    usd_31dic: disposals.reduce((s, d) => s + d.resultClp.usd_31dic, 0),
    clp_ipc: disposals.reduce((s, d) => s + d.resultClp.clp_ipc, 0),
  },
  defaultMode,
  provisional: false,
  yearEndObservadoDate: "2025-12-31",
});

const dividend = (movementId: number, ticker: string | null, grossUsd: number | null, withholdingUsd: number | null): F22DividendLine => ({
  date: "2025-04-30",
  movementId,
  instrumentTicker: ticker,
  grossUsd,
  withholdingUsd,
  netUsd: (grossUsd ?? 0) - (withholdingUsd ?? 0),
});

const draft = (over: Partial<Dj1929Draft> = {}): Dj1929Draft => ({
  yearEndObservadoSubstitution: null,
  taxYear: 2026,
  incomeYear: 2025,
  provisional: false,
  regime: "resident",
  yearEndObservado: RATE,
  dividends: [dividend(1, "ZZA", 1.99, 0.29), dividend(2, "ZZA", 1.72, 0.25)],
  foreignShares: shares([sale(10, 3, 12_345.6, 20_000), sale(11, 3, -2_000.4, -1_000)]),
  foreignInterest: { lines: [], usd: 0, clp: 0 },
  ...over,
});

const facts = (over: Partial<Dj1929Facts> = {}): Dj1929Facts => ({
  valuedOn: "2025-12-31",
  tickerOfAccount: new Map([
    [1, "ZZA"],
    [2, "ZZA"],
    [3, "ZZB"],
  ]),
  holdings: [
    { accountId: 1, ticker: "ZZA", units: 1.5, priceUsd: 600, priceDate: "2025-12-31" },
    { accountId: 2, ticker: "ZZA", units: 0.25, priceUsd: 600, priceDate: "2025-12-31" },
  ],
  symbols: new Map([
    ["ZZA", { name: "ZZ Alpha Fund", isin: ZZA_ISIN }],
    ["ZZB", { name: "ZZ Beta Corp", isin: ZZB_ISIN }],
  ]),
  issuers: new Map([["ZZA", { domicile: "1 Test Street Springfield", city: "Springfield" }]]),
  interestPayers: new Map(),
  brokerFiles: [],
  compare: null,
  ...over,
});

describe("assembleDj1929", () => {
  it("sums a security across brokers, splits gains from losses and converts at the year-end observado", () => {
    const p = assembleDj1929(draft(), facts());
    expect(p.status).toBe("built");
    const [a, b, d] = p.rows as [Dj1929AssetRow, Dj1929AssetRow, Dj1929DividendRow];
    expect(a).toMatchObject({ operation: 13, ticker: "ZZA", tax_id: "78462F103", country: "US", account_ids: [1, 2], units: 1.75 });
    expect(a.value_dec31_clp).toBe(945_000); // 1,75 × 600 × 900
    expect([a.gains_clp, a.losses_clp]).toEqual([0, 0]);
    // A sold-out security keeps its asset row: value 0, each sale on its own side (default frame).
    expect(b).toMatchObject({ operation: 13, ticker: "ZZB", tax_id: "037833100", units: 0, value_dec31_clp: 0, gains_clp: 12_346, losses_clp: 2_000 });
    // Dividends: the dollars summed, then converted once (the F22's 1104 / 748 rule).
    expect(d).toMatchObject({ operation: 10, ticker: "ZZA", domicile: "1 Test Street Springfield", city: "Springfield" });
    expect(d.dividends_clp).toBe(Math.round((1.99 + 1.72) * RATE));
    expect(d.tax_paid_clp).toBe(Math.round((0.29 + 0.25) * RATE));
    expect(p.totals).toEqual({ value_dec31_clp: 945_000, gains_clp: 12_346, losses_clp: 2_000, dividends_clp: 3_339, tax_paid_clp: 486, interest_clp: 0 });
  });

  it("follows the F22's default frame for the sales", () => {
    const p = assembleDj1929(draft({ foreignShares: shares([sale(10, 3, 12_345.6, 20_000), sale(11, 3, -2_000.4, -1_000)], "clp_ipc") }), facts());
    expect(p.rows[1]).toMatchObject({ gains_clp: 20_000, losses_clp: 1_000 });
  });

  it("writes the importer's file from the rows", () => {
    const p = assembleDj1929(draft(), facts());
    expect(formatDj1929Csv(dj1929CsvRows(p))).toBe(
      "13;;ZZ Alpha Fund;78462F103;US;;;99;000.00;945000;0;;0;;;;;;\r\n" +
        "13;;ZZ Beta Corp;037833100;US;;;99;000.00;0;12346;;2000;;;;;;\r\n" +
        "10;;ZZ Alpha Fund;78462F103;US;1 Test Street Springfield;Springfield;99;000.00;;3339;;;;;;;;486\r\n"
    );
  });

  it("is blocked, naming every missing fact, before writing any row", () => {
    const p = assembleDj1929(
      draft({ dividends: [dividend(1, "ZZA", null, null), dividend(2, "ZZC", 1, 0.15), dividend(3, null, 1, 0)] }),
      facts({
        tickerOfAccount: new Map([
          [1, "ZZA"],
          [3, "ZZB"],
          [4, "ZZD"],
        ]),
        holdings: [
          { accountId: 1, ticker: "ZZA", units: 1, priceUsd: 600, priceDate: "2025-12-31" },
          { accountId: 4, ticker: "ZZD", units: 1, priceUsd: 10, priceDate: "2025-12-31" },
        ],
        symbols: new Map([
          ["ZZA", { name: "ZZ Alpha Fund", isin: ZZA_ISIN }],
          ["ZZB", { name: "ZZ Beta Corp", isin: null }],
          ["ZZC", { name: "ZZ Gamma plc", isin: "IE00B5BMR087" }],
          ["ZZD", { name: null, isin: ZZB_ISIN }],
        ]),
        issuers: new Map(),
      })
    );
    expect(p.status).toBe("blocked");
    expect(p.rows).toEqual([]);
    expect(p.problems).toEqual([
      { code: "dividend_instrument_missing", tickers: ["#3"] },
      { code: "dividend_detail_pending", tickers: ["ZZA"] },
      { code: "isin_missing", tickers: ["ZZB"] },
      { code: "name_missing", tickers: ["ZZD"] },
      // ZZA and ZZC paid, so they need an address; ZZD and ZZB only held or sold.
      { code: "issuer_missing", tickers: ["ZZA", "ZZC"] },
    ]);
  });

  it("prints a non-US security's ISIN as its tax id, with the ISIN's country", () => {
    const p = assembleDj1929(
      draft({ dividends: [], foreignShares: shares([]) }),
      facts({
        tickerOfAccount: new Map([[5, "ZZC"]]),
        holdings: [{ accountId: 5, ticker: "ZZC", units: 2, priceUsd: 100, priceDate: "2025-12-31" }],
        symbols: new Map([["ZZC", { name: "ZZ Gamma plc", isin: "IE00B5BMR087" }]]),
        issuers: new Map(),
      })
    );
    expect(p.status).toBe("built");
    expect(p.rows).toEqual([expect.objectContaining({ operation: 13, ticker: "ZZC", tax_id: "IE00B5BMR087", country: "IE", value_dec31_clp: 180_000 })]);
  });

  it("writes one interest row per payer, the dollars summed then converted, with no address or tax paid", () => {
    const line = (movementId: number, accountId: number, usd: number, payerKey: string) => ({ date: "2025-05-31", movementId, accountId, usd, payerKey });
    const lines = [line(20, 7, 1.11, "broker:zzbroker"), line(21, 7, 2.22, "broker:zzbroker"), line(22, 8, 0.5, "bank:zzbank")];
    const usd = 1.11 + 2.22 + 0.5;
    const p = assembleDj1929(
      draft({ foreignInterest: { lines, usd, clp: Math.round(usd * RATE) } }),
      facts({
        interestPayers: new Map([
          ["broker:zzbroker", { name: "ZZ Clearing LLC", taxId: "12-3456789", country: "US" }],
          ["bank:zzbank", { name: "ZZ Bank NA", taxId: null, country: "US" }],
        ]),
      })
    );
    expect(p.status).toBe("built");
    const interest = p.rows.filter((r) => r.operation === 11);
    expect(interest).toEqual([
      { operation: 11, payer_key: "bank:zzbank", name: "ZZ Bank NA", tax_id: null, country: "US", account_ids: [8], interest_usd: 0.5, interest_clp: 450 },
      expect.objectContaining({ payer_key: "broker:zzbroker", tax_id: "12-3456789", account_ids: [7], interest_clp: Math.round((1.11 + 2.22) * RATE) }),
    ]);
    expect(p.totals?.interest_clp).toBe(450 + Math.round((1.11 + 2.22) * RATE));
    expect(formatDj1929Csv(dj1929CsvRows(p))).toContain("11;;ZZ Bank NA;;US;;;99;000.00;;450;;;;;;;;\r\n");
  });

  it("is blocked when a payer of the year's interest has no payer on file", () => {
    const lines = [{ date: "2025-05-31", movementId: 20, accountId: 7, usd: 1, payerKey: "broker:zzbroker" }];
    const p = assembleDj1929(draft({ foreignInterest: { lines, usd: 1, clp: RATE } }), facts());
    expect(p.status).toBe("blocked");
    expect(p.problems).toEqual([{ code: "interest_payer_missing", tickers: ["broker:zzbroker"] }]);
  });

  it("has no 1929 in a non-resident year and builds none for a departure year", () => {
    expect(assembleDj1929(draft({ regime: "nonresident" }), null)).toMatchObject({ status: "not_required", reason: "nonresident", rows: [] });
    expect(assembleDj1929(draft({ regime: "split" }), null)).toMatchObject({ status: "not_built", reason: "departure_year", rows: [] });
  });

  it("throws when its rows would disagree with what the F22 declares", () => {
    const broken = { ...shares([sale(10, 3, 1_000, 1_000)]), totalClp: { usd_31dic: 999, clp_ipc: 1_000 } };
    expect(() => assembleDj1929(draft({ foreignShares: broken }), facts())).toThrow(/disagrees with the F22: sales/);
  });

  it("throws on a sale of an account it does not know", () => {
    expect(() => assembleDj1929(draft({ foreignShares: shares([sale(10, 99, 1, 1)]) }), facts())).toThrow(/account 99/);
  });
});
