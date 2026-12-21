/**
 * The catalog page's groups: each broker's latest read, by issuer country and situs, with the SEC
 * facts, the corrections, a warrant through its base symbol, and a Santiago listing.
 */
import { afterEach, describe, expect, it } from "vitest";
import { buildBrokerCatalogIssuers } from "./brokerCatalogIssuers.js";
import { db } from "./db.js";
import { receiveIngest } from "./ingestHandlers.js";
import { setIssuerSitusOverride } from "./issuerSitus.js";

const OLD = "2098-01-01T00:00:00.000Z";
const READ_AT = "2098-02-01T00:00:00.000Z";
const SOURCE = { channel: "web_session" as const, ref: "vitest-catalog-issuers" };
const CIK_US = 9_900_000_201;
const CIK_IE = 9_900_000_202;

type Asset = { broker_id: string; symbol: string; name: string; buyable?: boolean; asset_type?: "EQUITY" | "ETF"; market?: "US" | "CL" };

function send(broker: "fintual" | "racional", readAt: string, assets: Asset[]) {
  receiveIngest("broker.catalog", { broker, read_at: readAt, assets: assets.map((a) => ({ buyable: true, ...a })) }, { source: SOURCE });
}

function seedSec() {
  const issuer = db.prepare(
    `INSERT INTO sec_issuers (cik, name, entity_type, sic_description, incorporation_code, incorporation_description, business_location, foreign_forms, fetched_at, read_at)
     VALUES (?, ?, NULL, NULL, ?, ?, NULL, 0, ?, ?)`
  );
  issuer.run(CIK_US, "Vitest Domestic", "DE", "DE", READ_AT, READ_AT);
  issuer.run(CIK_IE, "Vitest Irish", "L2", "Ireland", READ_AT, READ_AT);
  const ticker = db.prepare(`INSERT INTO sec_tickers (symbol, cik, exchange, fund, first_seen_at, last_seen_at) VALUES (?, ?, 'NYSE', ?, ?, ?)`);
  ticker.run("VCIUS", CIK_US, 0, READ_AT, READ_AT);
  ticker.run("VCIE", CIK_IE, 0, READ_AT, READ_AT);
  ticker.run("VCIF", CIK_US, 1, READ_AT, READ_AT);
}

afterEach(() => {
  db.prepare(`DELETE FROM broker_catalog_assets WHERE symbol LIKE 'VCI%'`).run();
  db.prepare(`DELETE FROM sec_tickers WHERE symbol LIKE 'VCI%'`).run();
  db.prepare(`DELETE FROM sec_issuers WHERE cik IN (?, ?)`).run(CIK_US, CIK_IE);
  db.prepare(`DELETE FROM issuer_situs_overrides WHERE ticker LIKE 'VCI%'`).run();
});

describe("buildBrokerCatalogIssuers", () => {
  it("groups each broker's latest read by issuer country and situs", () => {
    seedSec();
    setIssuerSitusOverride({ ticker: "VCIOV", situs: "foreign", country: "Switzerland", note: "vitest correction", recordedAt: READ_AT });
    send("fintual", OLD, [{ broker_id: "900100", symbol: "VCIGONE", name: "Vitest Delisted" }]);
    send("fintual", READ_AT, [
      { broker_id: "900101", symbol: "VCIUS", name: "Vitest Domestic" },
      { broker_id: "900102", symbol: "VCIE", name: "Vitest Irish" },
      { broker_id: "900103", symbol: "VCIEW", name: "Vitest Irish Warrant" },
      { broker_id: "900104", symbol: "VCINONE", name: "Vitest Unknown", buyable: false },
    ]);
    send("racional", READ_AT, [
      { broker_id: "VCIE", symbol: "VCIE", name: "Vitest Irish", asset_type: "EQUITY", market: "US" },
      { broker_id: "VCIF", symbol: "VCIF", name: "Vitest Fund", asset_type: "ETF", market: "US" },
      { broker_id: "VCIOV", symbol: "VCIOV", name: "Vitest Swiss", asset_type: "EQUITY", market: "US" },
      { broker_id: "VCICL", symbol: "VCICL", name: "Vitest Chilena", asset_type: "EQUITY", market: "CL" },
    ]);

    const out = buildBrokerCatalogIssuers({ market: "all", buyable: "all" });
    const group = (situs: string, country: string | null) => out.groups.find((g) => g.situs === situs && g.country === country);

    // The delisted asset is not in the latest read.
    expect(out.groups.flatMap((g) => g.assets).some((a) => a.symbol === "VCIGONE")).toBe(false);
    const us = group("us", "United States");
    expect(us?.counts).toEqual([
      { broker: "fintual", assets: 1 },
      { broker: "racional", assets: 1 },
    ]);
    expect(us?.assets).toEqual([]);
    const ie = group("foreign", "Ireland");
    expect(ie?.total).toBe(2);
    expect(ie?.assets.find((a) => a.symbol === "VCIE")?.brokers).toEqual(["fintual", "racional"]);
    expect(ie?.assets.find((a) => a.symbol === "VCIEW")).toMatchObject({ via_symbol: "VCIE", basis: "foreign_incorporation" });
    expect(group("foreign", "Switzerland")?.assets[0]).toMatchObject({ symbol: "VCIOV", basis: "override" });
    expect(group("foreign", "Chile")?.assets[0]).toMatchObject({ symbol: "VCICL", basis: "chile_listing", market: "CL" });
    expect(group("no_facts", null)?.assets.map((a) => a.symbol)).toEqual(["VCINONE"]);
    // Groups run us, foreign, unknown, no facts; the situs totals count distinct assets.
    expect(out.situs_totals.find((t) => t.situs === "foreign")?.total).toBe(4);

    const filtered = buildBrokerCatalogIssuers({ market: "CL", buyable: "buyable" });
    expect(filtered.groups.map((g) => g.country)).toEqual(["Chile"]);
    expect(buildBrokerCatalogIssuers({ market: "all", buyable: "buyable" }).groups.some((g) => g.situs === "no_facts")).toBe(false);
  });
});
