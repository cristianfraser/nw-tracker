import { describe, expect, it } from "vitest";
import { db } from "./db.js";
import { accountIdsWithAnyStaleSyncSource, inferSyncSourcesForAccount } from "./accountSyncSources.js";
import { AFP_UNO_CUOTA_SERIES_KEY } from "./afpUnoSeries.js";
import { insertMovement } from "./movementWrites.js";
import { APP_EVIDENCE } from "./flows/movementEvidence.js";

describe("accountSyncSources", () => {
  it("infers fintual for cert v2 notes", () => {
    expect(
      inferSyncSourcesForAccount({
        id: 1,
        import_key: "import:fintual|cert|key=apv_a",
        equity_ticker: null,
        fund_series_key: null,
      })
    ).toEqual(["fintual"]);
  });

  it("infers fintual from the declared series", () => {
    expect(
      inferSyncSourcesForAccount({
        id: 1,
        import_key: null,
        equity_ticker: null,
        fund_series_key: "fintual_risky_norris",
      })
    ).toEqual(["fintual"]);
  });

  it("infers afc_cic for an account declared on the AFC CIC series", () => {
    expect(
      inferSyncSourcesForAccount({
        id: 1,
        import_key: "import:excel|key=afc",
        equity_ticker: null,
        fund_series_key: "afc_cic",
      })
    ).toEqual(["afc_cic"]);
    expect(
      inferSyncSourcesForAccount({
        id: 1,
        import_key: "import:excel|key=afc",
        equity_ticker: null,
        fund_series_key: null,
      })
    ).toEqual([]);
  });

  it("infers stocks_santiago for Bolsa de Santiago (.SN) tickers", () => {
    expect(
      inferSyncSourcesForAccount({
        id: 3,
        import_key: "import:panel|ticker=VITEST.SN|key=z",
        equity_ticker: "VITEST.SN",
        fund_series_key: null,
      })
    ).toEqual(["stocks_santiago"]);
  });

  it("infers stocks_nyse and crypto_eod from equity_ticker", () => {
    expect(
      inferSyncSourcesForAccount({
        id: 1,
        import_key: "import:panel|ticker=SPY|key=x",
        equity_ticker: "SPY",
        fund_series_key: null,
      })
    ).toEqual(["stocks_nyse"]);
    expect(
      inferSyncSourcesForAccount({
        id: 2,
        import_key: "import:panel|ticker=BTC-USD|key=y",
        equity_ticker: "BTC-USD",
        fund_series_key: null,
      })
    ).toEqual(["crypto_eod"]);
  });

  it("returns no sources for book-value accounts", () => {
    expect(
      inferSyncSourcesForAccount({
        id: 1,
        import_key: "import:excel|key=checking",
        equity_ticker: null,
        fund_series_key: null,
      })
    ).toEqual([]);
  });

  it("names an account created after boot by the sources that keep it current", () => {
    // Own fixtures — one account per inference rule (fintual / afp_uno / equity ticker), written
    // straight into `accounts` as any creator does: nothing is seeded for them.
    const group = db.prepare(`SELECT id FROM asset_groups ORDER BY id LIMIT 1`).get() as {
      id: number;
    };
    const mk = (name: string, notes: string, ticker: string | null, seriesKey: string | null = null) =>
      Number(
        db
          .prepare(
            `INSERT INTO accounts (asset_group_id, name, notes, import_key, equity_ticker, fund_series_key)
             VALUES (?, ?, ?, ?, ?, ?)`
          )
          .run(group.id, name, notes, notes, ticker, seriesKey).lastInsertRowid
      );
    const fintualId = mk("Sync fixture fintual", "import:fintual|cert|key=apv_b", null);
    const afpId = mk("Sync fixture AFP", "test:sync-fixture-afp", null, AFP_UNO_CUOTA_SERIES_KEY);
    // A fund the money has left keeps its last price: no source follows it.
    const leftId = mk("Sync fixture AFP left", "test:sync-fixture-afp-left", null, "afp_modelo_cuota_c");
    for (const cuotas of [5, -5]) {
      insertMovement({ accountId: leftId, amount: 1000 * cuotas, currency: "clp", occurredOn: "2030-01-02", unitsDelta: cuotas, evidence: APP_EVIDENCE });
    }
    const equityId = mk("Sync fixture SPY", "test:sync-fixture-spy", "SPY");

    try {
      expect(accountIdsWithAnyStaleSyncSource(["fintual"]).has(fintualId)).toBe(true);
      expect(accountIdsWithAnyStaleSyncSource(["afp_uno"]).has(afpId)).toBe(true);
      expect(accountIdsWithAnyStaleSyncSource(["afp_uno"]).has(leftId)).toBe(false);
      expect(accountIdsWithAnyStaleSyncSource(["afp_uno"]).has(equityId)).toBe(false);
      expect(accountIdsWithAnyStaleSyncSource(["stocks_nyse"]).has(equityId)).toBe(true);
      expect(accountIdsWithAnyStaleSyncSource([]).size).toBe(0);
    } finally {
      for (const id of [fintualId, afpId, leftId, equityId]) db.prepare(`DELETE FROM accounts WHERE id = ?`).run(id);
    }
  });
});
