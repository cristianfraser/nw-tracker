import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { saveSetupConfig } from "../setup/setupConfig.js";
import { exchangeTickerCiks, issuerFactsFromSubmissions, mergeSecTickerFiles, secContact, secContactNotices } from "./edgar.js";

const exchangeFile = (rows: [number, string, string, string | null][]) =>
  JSON.stringify({ fields: ["cik", "name", "ticker", "exchange"], data: rows });
const mfFile = (rows: [number, string, string, string | null][]) => JSON.stringify({ fields: ["cik", "seriesId", "classId", "symbol"], data: rows });

describe("SEC ticker files", () => {
  it("keys share classes with a dash, flags fund-list symbols and keeps the first listing", () => {
    const tickers = mergeSecTickerFiles(
      exchangeFile([
        [11, "Synthetic Holdings", "SYNA", "Nasdaq"],
        [12, "Synthetic Class Co", "SYN.B", "NYSE"],
        [13, "Later Row", "SYNA", "OTC"],
        [14, "Trust ETF", "SYNE", null],
      ]),
      mfFile([
        [21, "S1", "C1", "SYNE"],
        [22, "S2", "C2", "SYNMX"],
        [23, "S3", "C3", null],
      ])
    );
    expect(tickers).toEqual([
      { symbol: "SYNA", cik: 11, exchange: "Nasdaq", fund: false },
      { symbol: "SYN-B", cik: 12, exchange: "NYSE", fund: false },
      { symbol: "SYNE", cik: 14, exchange: null, fund: true },
      { symbol: "SYNMX", cik: 22, exchange: null, fund: true },
    ]);
    // Fund-list symbols need no registrant record: the flag decides.
    expect(exchangeTickerCiks(tickers)).toEqual([11, 12]);
  });

  it("reads a fund symbol typed in parentheses and drops one stated as n/a", () => {
    const tickers = mergeSecTickerFiles(
      exchangeFile([]),
      mfFile([
        [21, "S1", "C1", "(SYNKX)"],
        [22, "S2", "C2", "n/a"],
        [23, "S3", "C3", "synlx"],
      ])
    );
    expect(tickers.map((t) => t.symbol)).toEqual(["SYNKX", "SYNLX"]);
  });

  it("refuses a file whose columns changed", () => {
    expect(() => mergeSecTickerFiles(JSON.stringify({ fields: ["cik", "ticker"], data: [] }), mfFile([]))).toThrow(/company_tickers_exchange/);
  });
});

describe("SEC submissions record", () => {
  const record = (over: Record<string, unknown>) =>
    JSON.stringify({
      cik: "0000000011",
      name: "Synthetic Holdings Ltd",
      entityType: "operating",
      sicDescription: "Semiconductors",
      stateOfIncorporation: "",
      stateOfIncorporationDescription: "",
      addresses: { business: { stateOrCountryDescription: "Taiwan" } },
      filings: { recent: { form: ["6-K", "20-F", "SC 13G"] } },
      ...over,
    });

  it("keeps the facts the server reads, blanks as null, and whether it files as a foreign private issuer", () => {
    expect(issuerFactsFromSubmissions(record({}), 11, "2097-01-01T00:00:00.000Z")).toEqual({
      cik: 11,
      name: "Synthetic Holdings Ltd",
      entity_type: "operating",
      sic_description: "Semiconductors",
      incorporation_code: null,
      incorporation_description: null,
      business_location: "Taiwan",
      foreign_forms: true,
      fetched_at: "2097-01-01T00:00:00.000Z",
    });
    const domestic = issuerFactsFromSubmissions(
      record({ stateOfIncorporation: "DE", stateOfIncorporationDescription: "DE", filings: { recent: { form: ["10-K", "8-K"] } } }),
      11,
      "2097-01-01T00:00:00.000Z"
    );
    expect(domestic).toMatchObject({ incorporation_code: "DE", foreign_forms: false });
  });

  it("refuses a record for another registrant", () => {
    expect(() => issuerFactsFromSubmissions(record({}), 12, "2097-01-01T00:00:00.000Z")).toThrow(/CIK 11/);
  });
});

describe("the contact the SEC is given", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("is .env's, else setup's e-mail; a notice stands only while neither was ever answered", () => {
    vi.stubEnv("CFRASER_CSV_DIR", fs.mkdtempSync(path.join(os.tmpdir(), "sec-contact-")));
    // Set and empty: the root .env of the checkout running the test is not read over it.
    vi.stubEnv("SEC_USER_AGENT", "");
    expect(secContact()).toEqual({ userAgent: null, why: "unset" });
    expect(secContactNotices(secContact()).map((n) => n.subject)).toEqual(["email"]);

    saveSetupConfig({ version: 1, sources: {}, sec: { contact_email: null } });
    expect(secContact()).toEqual({ userAgent: null, why: "declined" });
    expect(secContactNotices(secContact())).toEqual([]);

    saveSetupConfig({ version: 1, sources: {}, sec: { contact_email: "me@example.com" } });
    expect(secContact()).toEqual({ userAgent: "nw-tracker me@example.com" });
    expect(secContactNotices(secContact())).toEqual([]);
    vi.stubEnv("SEC_USER_AGENT", "own-name own@example.com");
    expect(secContact()).toEqual({ userAgent: "own-name own@example.com" });
  });
});
