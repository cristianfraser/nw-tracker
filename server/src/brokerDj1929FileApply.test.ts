import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isValidIsin } from "nw-tracker-contracts/formats/isin";
import type { BrokerDj1929FilePayload } from "nw-tracker-contracts";
import { db } from "./db.js";
import { applyBrokerDj1929File } from "./brokerDj1929FileApply.js";
import { instrumentIssuer, setInstrumentIssuer } from "./instrumentIssuers.js";
import { dj1929InterestPayer, setDj1929InterestPayer } from "./dj1929InterestPayers.js";
import { declareTestInstrument } from "./test/instrumentFixtures.js";

const YEAR = 2099;
const T_NEW = "ZZDJFNEW";
const T_SAME = "ZZDJFSAME";
const T_DIFF = "ZZDJFDIFF";
const CUSIPS = { [T_NEW]: "9ZZ000011", [T_SAME]: "9ZZ000012", [T_DIFF]: "9ZZ000013" } as const;
const TICKERS = Object.keys(CUSIPS) as (keyof typeof CUSIPS)[];
const T_IE = "ZZDJFIE";

function isinOf(cusip: string): string {
  for (let d = 0; d < 10; d++) if (isValidIsin(`US${cusip}${d}`)) return `US${cusip}${d}`;
  throw new Error("no check digit");
}

/** A synthetic Irish ISIN: no CUSIP inside, so its tax id is the ISIN itself. */
function ieIsin(): string {
  for (let d = 0; d < 10; d++) if (isValidIsin(`IE00ZZDJF01${d}`)) return `IE00ZZDJF01${d}`;
  throw new Error("no check digit");
}

const dividend = (taxId: string, domicile: string, city: string) =>
  ({ operation: 10 as const, name: `Issuer ${taxId}`, taxId, country: "US", domicile, city, dividendsClp: 1000, taxPaidClp: 150 });
const asset = { operation: 13 as const, name: "Some fund", taxId: "9ZZ000099", country: "US", valueDec31Clp: 5000, gainsClp: 10, lossesClp: 0 };

function payload(sha: string, rows: BrokerDj1929FilePayload["rows"]): BrokerDj1929FilePayload {
  return { broker: "fintual", tax_year: YEAR, file: { name: "dj1929.csv", sha256: sha.repeat(64).slice(0, 64) }, rows };
}

const cleanup = () => {
  db.prepare(`DELETE FROM broker_dj1929_files WHERE tax_year = ?`).run(YEAR);
  for (const t of [...TICKERS, T_IE]) {
    db.prepare(`DELETE FROM instrument_issuers WHERE ticker = ?`).run(t);
    db.prepare(`DELETE FROM market_symbols WHERE ticker = ?`).run(t);
  }
};

beforeAll(() => {
  cleanup();
  for (const t of TICKERS) declareTestInstrument(t, { isin: isinOf(CUSIPS[t]) });
  declareTestInstrument(T_IE, { isin: ieIsin() });
  setInstrumentIssuer(T_SAME, "1 Same St", "Same City");
  setInstrumentIssuer(T_DIFF, "1 Old St", "Old City");
});
afterAll(cleanup);

describe("broker.dj1929_file apply", () => {
  const rows: BrokerDj1929FilePayload["rows"] = [
    asset,
    dividend(CUSIPS[T_NEW], "9 New Rd", "Newtown"),
    dividend(CUSIPS[T_SAME], "1 Same St", "Same City"),
    dividend(CUSIPS[T_DIFF], "2 Other St", "Other City"),
    dividend("9ZZ000098", "3 Nowhere", "Nocity"),
    { ...dividend(ieIsin(), "4 Dock Rd", "Dublin"), country: "IE" },
  ];

  it("inserts the file, reports a missing issuer (a US CUSIP or another ISIN) without writing it, and same / differs / unmatched", () => {
    const d = applyBrokerDj1929File(payload("a", rows));
    expect(d.outcome).toBe("inserted");
    expect(d.rows).toBe(6);
    expect(d.issuers.map((i) => [i.ticker, i.outcome])).toEqual([
      [T_NEW, "missing"],
      [T_SAME, "same"],
      [T_DIFF, "differs"],
      [null, "unmatched"],
      [T_IE, "missing"],
    ]);
    expect(d.issuers[2]!.on_file).toEqual({ domicile: "1 Old St", city: "Old City" });
    expect(instrumentIssuer(T_NEW)).toBeNull();
    expect(instrumentIssuer(T_DIFF)?.domicile).toBe("1 Old St");
    const stored = db.prepare(`SELECT operation, value_dec31_minor, dividends_minor, currency FROM broker_dj1929_rows r JOIN broker_dj1929_files f ON f.id = r.file_id WHERE f.tax_year = ? ORDER BY ordinal`).all(YEAR);
    expect(stored[0]).toEqual({ operation: 13, value_dec31_minor: 5000, dividends_minor: null, currency: "clp" });
    expect(stored[1]).toEqual({ operation: 10, value_dec31_minor: null, dividends_minor: 1000, currency: "clp" });
  });

  it("is unchanged for the same bytes, still reporting the issuers", () => {
    const d = applyBrokerDj1929File(payload("a", rows));
    expect(d.outcome).toBe("unchanged");
    expect(d.issuers.map((i) => i.outcome)).toEqual(["missing", "same", "differs", "unmatched", "missing"]);
  });

  it("replaces the file's rows when other bytes arrive", () => {
    const d = applyBrokerDj1929File(payload("b", [asset]));
    expect(d.outcome).toBe("replaced");
    expect(d.issuers).toEqual([]);
    const count = db.prepare(`SELECT count(*) AS n FROM broker_dj1929_rows r JOIN broker_dj1929_files f ON f.id = r.file_id WHERE f.tax_year = ?`).get(YEAR) as { n: number };
    expect(count.n).toBe(1);
    expect(db.prepare(`SELECT count(*) AS n FROM broker_dj1929_files WHERE tax_year = ?`).get(YEAR)).toEqual({ n: 1 });
  });

  it("stores an interest row, reports a missing payer without writing it, and compares one on file", () => {
    const before = dj1929InterestPayer("broker:fintual");
    try {
      db.prepare(`DELETE FROM dj1929_interest_payers WHERE payer_key = 'broker:fintual'`).run();
      const row = { operation: 11 as const, name: "ZZ Clearing LLC", taxId: null, country: "US", domicile: null, city: null, interestClp: 4321, taxPaidClp: null };
      const d = applyBrokerDj1929File(payload("d", [asset, row]));
      expect(d.interest_payers).toEqual([{ name: "ZZ Clearing LLC", tax_id: null, country: "US", outcome: "missing", on_file: null }]);
      expect(dj1929InterestPayer("broker:fintual")).toBeNull();
      setDj1929InterestPayer("broker:fintual", { name: "ZZ Clearing LLC", taxId: null, country: "US" });
      const stored = db.prepare(`SELECT tax_id, interest_minor, tax_paid_minor FROM broker_dj1929_rows r JOIN broker_dj1929_files f ON f.id = r.file_id WHERE f.tax_year = ? AND operation = 11`).get(YEAR);
      expect(stored).toEqual({ tax_id: null, interest_minor: 4321, tax_paid_minor: null });
      const other = applyBrokerDj1929File(payload("e", [asset, { ...row, name: "ZZ Other Custodian" }]));
      expect(other.interest_payers?.[0]).toMatchObject({ outcome: "differs", on_file: { name: "ZZ Clearing LLC", tax_id: null, country: "US" } });
      expect(dj1929InterestPayer("broker:fintual")?.name).toBe("ZZ Clearing LLC");
    } finally {
      db.prepare(`DELETE FROM dj1929_interest_payers WHERE payer_key = 'broker:fintual'`).run();
      if (before) setDj1929InterestPayer("broker:fintual", before);
    }
  });

  it("throws when two registry tickers carry one CUSIP", () => {
    const dup = "ZZDJFDIFF"; // reuse T_DIFF's cusip on a second ticker
    declareTestInstrument("ZZDJFNEW", { isin: isinOf(CUSIPS[dup]) });
    expect(() => applyBrokerDj1929File(payload("c", [dividend(CUSIPS[dup], "x", "y")]))).toThrow(/several tickers/);
  });
});
