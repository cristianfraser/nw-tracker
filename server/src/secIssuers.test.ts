import { afterEach, describe, expect, it } from "vitest";
import { db } from "./db.js";
import { receiveIngest } from "./ingestHandlers.js";
import { issuerSitusOfTicker, setIssuerSitusOverride, situsOfIssuerFacts, type SecIssuerFacts } from "./issuerSitus.js";

const READ_AT = "2097-11-19T17:49:08.000Z";
const LATER = "2097-12-19T17:49:08.000Z";
const SOURCE = { channel: "web_session" as const, ref: "vitest-sec" };
const CIK = 9_900_000_000;

const facts = (over: Partial<SecIssuerFacts>): SecIssuerFacts => ({
  name: "Vitest Issuer",
  incorporation_code: null,
  incorporation_description: null,
  business_location: null,
  foreign_forms: false,
  ...over,
});

const issuer = (cik: number, over: Partial<Record<string, unknown>> = {}) => ({
  cik,
  name: `Vitest Registrant ${cik}`,
  entity_type: "operating",
  sic_description: null,
  incorporation_code: "DE",
  incorporation_description: "DE",
  business_location: "NY",
  foreign_forms: false,
  fetched_at: READ_AT,
  ...over,
});

function send(readAt: string, tickers: { symbol: string; cik: number; exchange?: string | null; fund?: boolean }[], issuers: ReturnType<typeof issuer>[]) {
  return receiveIngest(
    "security.issuers",
    { read_at: readAt, tickers: tickers.map((t) => ({ exchange: "NYSE", fund: false, ...t })), issuers },
    { source: SOURCE }
  );
}

describe("issuer situs rules", () => {
  it("reads a State or DC incorporation as US, a territory or another country as foreign", () => {
    expect(situsOfIssuerFacts(facts({ incorporation_code: "DE", incorporation_description: "DE" })).situs).toBe("us");
    expect(situsOfIssuerFacts(facts({ incorporation_code: "DC" })).situs).toBe("us");
    expect(situsOfIssuerFacts(facts({ incorporation_code: "X1", incorporation_description: "United States" })).situs).toBe("us");
    // §7701(a)(9): Puerto Rico is not a State.
    expect(situsOfIssuerFacts(facts({ incorporation_code: "PR", incorporation_description: "PR" }))).toMatchObject({ situs: "foreign", country: "PR" });
    // An Irish plc (LIN's shape) and a Cayman holding company behind a US ADR (BABA's).
    expect(situsOfIssuerFacts(facts({ incorporation_code: "L2", incorporation_description: "Ireland" }))).toMatchObject({
      situs: "foreign",
      basis: "foreign_incorporation",
      country: "Ireland",
    });
  });

  it("reads a registrant with no incorporation on file by its foreign-issuer forms, else as unknown", () => {
    // TSM and ASML's shape: no incorporation code, files 20-F.
    expect(situsOfIssuerFacts(facts({ foreign_forms: true, business_location: "Netherlands" }))).toMatchObject({
      situs: "foreign",
      basis: "foreign_private_issuer",
      country: "Netherlands",
    });
    expect(situsOfIssuerFacts(facts({ foreign_forms: true, business_location: "CA" })).country).toBeNull();
    expect(situsOfIssuerFacts(facts({ business_location: "NY" }))).toMatchObject({ situs: "unknown", basis: "no_incorporation_on_file" });
  });
});

describe("security.issuers", () => {
  afterEach(() => {
    db.prepare(`DELETE FROM sec_tickers WHERE symbol LIKE 'VSEC%'`).run();
    db.prepare(`DELETE FROM sec_issuers WHERE cik >= ?`).run(CIK);
    db.prepare(`DELETE FROM issuer_situs_overrides WHERE ticker LIKE 'VSEC%'`).run();
  });

  it("joins a ticker to its registrant, in any share-class spelling, and reads the fund list first", () => {
    const result = send(
      READ_AT,
      [
        { symbol: "VSECA", cik: CIK + 1 },
        { symbol: "VSEC-B", cik: CIK + 2 },
        { symbol: "VSECF", cik: CIK + 3, exchange: null, fund: true },
      ],
      [issuer(CIK + 1), issuer(CIK + 2, { incorporation_code: "E9", incorporation_description: "Cayman Islands" })]
    );
    expect(result.status).toBe("applied");
    expect(result.details).toMatchObject({ tickers: 3, issuers: 2, situs_changed: 0 });
    expect(issuerSitusOfTicker("vseca")).toMatchObject({ situs: "us", basis: "us_incorporation" });
    expect(issuerSitusOfTicker("VSEC.B")).toMatchObject({ situs: "foreign", country: "Cayman Islands" });
    expect(issuerSitusOfTicker("VSECF")).toMatchObject({ situs: "us", basis: "fund_list" });
    expect(issuerSitusOfTicker("VSECZ")).toBeNull();
  });

  it("has no situs for a ticker whose registrant record was not read yet", () => {
    send(READ_AT, [{ symbol: "VSECN", cik: CIK + 9 }], []);
    expect(issuerSitusOfTicker("VSECN")).toBeNull();
  });

  it("keeps a ticker a later read no longer lists and counts a registrant whose situs moved", () => {
    send(READ_AT, [{ symbol: "VSECK", cik: CIK + 4 }, { symbol: "VSECG", cik: CIK + 5 }], [issuer(CIK + 4), issuer(CIK + 5)]);
    const again = send(LATER, [{ symbol: "VSECK", cik: CIK + 4 }], [issuer(CIK + 4, { incorporation_code: "D0", incorporation_description: "Bermuda" })]);
    expect(again.details).toMatchObject({ situs_changed: 1 });
    expect((again.details as { tickers_not_listed: number }).tickers_not_listed).toBeGreaterThanOrEqual(1);
    expect(issuerSitusOfTicker("VSECG")).toMatchObject({ situs: "us" });
    expect(issuerSitusOfTicker("VSECK")).toMatchObject({ situs: "foreign", country: "Bermuda" });
  });

  it("refuses two spellings of one ticker in a read", () => {
    expect(() => send(READ_AT, [{ symbol: "VSEC.C", cik: CIK + 6 }, { symbol: "VSEC-C", cik: CIK + 6 }], [])).toThrow(/listed twice/);
    expect(issuerSitusOfTicker("VSEC-C")).toBeNull();
  });

  it("lets a correction win over the SEC's registrant, and stands for a ticker the SEC does not list", () => {
    // A funding vehicle that files as its foreign parent's country.
    send(READ_AT, [{ symbol: "VSECV", cik: CIK + 7 }], [issuer(CIK + 7, { incorporation_code: "D0", incorporation_description: "Bermuda" })]);
    setIssuerSitusOverride({ ticker: "vsecv", situs: "us", country: "United States", note: "Delaware LLC; the SEC lists its parent", recordedAt: READ_AT });
    expect(issuerSitusOfTicker("VSECV")).toMatchObject({ situs: "us", basis: "override" });
    setIssuerSitusOverride({ ticker: "VSECO", situs: "foreign", country: "Switzerland", note: "unsponsored OTC ADR", recordedAt: READ_AT });
    expect(issuerSitusOfTicker("VSECO")).toMatchObject({ situs: "foreign", basis: "override", country: "Switzerland" });
    expect(() => setIssuerSitusOverride({ ticker: "VSECX", situs: "us", country: null, note: " ", recordedAt: READ_AT })).toThrow(/note/);
  });
});
