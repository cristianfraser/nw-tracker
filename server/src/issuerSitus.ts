/**
 * An issuer's situs for the US estate tax, from what the SEC states about it (`sec_issuers`,
 * `sec_tickers`, read by `security.issuers`; docs/broker-catalogs-plan.md) and a person's
 * corrections (`issuer_situs_overrides`). Stock of a domestic corporation is US-situs (IRC
 * §2104(a)); a domestic corporation is one created under the law of a State or the District of
 * Columbia (§7701(a)(4), (a)(9) and (a)(10)), so a Puerto Rico or other territory corporation is
 * foreign here. Shares of a fund on the SEC's mutual fund / ETF list are shares of a US-registered
 * investment company: US.
 *
 * The rules, first match wins (never a name or a ticker shape):
 * 1. a correction on file;
 * 2. the ticker is on the SEC's fund list → US (`fund_list`);
 * 3. the registrant's incorporation is a State or DC (code, or a description saying so) → US;
 * 4. another incorporation code → foreign, in the country EDGAR describes;
 * 5. no incorporation on file, and the registrant files 20-F, 40-F or 6-K → foreign (a foreign
 *    private issuer);
 * 6. otherwise unknown (some trusts, registrants whose record states no incorporation).
 *
 * The SEC's registrant is not always the security's issuer (a funding vehicle whose notes a
 * foreign parent guarantees files as the parent's country): the correction table is the fix.
 */
import { secSymbolKey } from "nw-tracker-contracts";
import { db } from "./db.js";

/** The 50 States and the District of Columbia, as EDGAR's `stateOfIncorporation` prints them. */
const US_INCORPORATION_CODES: ReadonlySet<string> = new Set(
  (
    "AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM " +
    "NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY"
  ).split(" ")
);

export type IssuerSitusBasis =
  | "override"
  | "fund_list"
  | "us_incorporation"
  | "foreign_incorporation"
  | "foreign_private_issuer"
  | "no_incorporation_on_file";

export type IssuerSitus = "us" | "foreign" | "unknown";

export type IssuerSitusVerdict = {
  situs: IssuerSitus;
  basis: IssuerSitusBasis;
  /** The country of incorporation as EDGAR (or the correction) names it; null when none is stated. */
  country: string | null;
  /** The registrant's name on file, or the correction's note. */
  source_name: string | null;
};

/** The facts of one registrant the rules read. */
export type SecIssuerFacts = {
  name: string;
  incorporation_code: string | null;
  incorporation_description: string | null;
  business_location: string | null;
  foreign_forms: boolean;
};

function isUsIncorporation(code: string | null, description: string | null): boolean {
  if (code != null && US_INCORPORATION_CODES.has(code.toUpperCase())) return true;
  if (description == null) return false;
  const d = description.trim();
  return d === "United States" || US_INCORPORATION_CODES.has(d.toUpperCase());
}

/** Rules 3–6 for a registrant (no fund-list ticker, no correction). */
export function situsOfIssuerFacts(f: SecIssuerFacts): IssuerSitusVerdict {
  if (isUsIncorporation(f.incorporation_code, f.incorporation_description)) {
    return { situs: "us", basis: "us_incorporation", country: "United States", source_name: f.name };
  }
  if (f.incorporation_code != null) {
    return { situs: "foreign", basis: "foreign_incorporation", country: f.incorporation_description ?? f.incorporation_code, source_name: f.name };
  }
  if (f.foreign_forms) {
    // The business address names the country only when it is not a State code.
    const loc = f.business_location;
    const country = loc != null && !US_INCORPORATION_CODES.has(loc.toUpperCase()) ? loc : null;
    return { situs: "foreign", basis: "foreign_private_issuer", country, source_name: f.name };
  }
  return { situs: "unknown", basis: "no_incorporation_on_file", country: null, source_name: f.name };
}

type OverrideRow = { situs: "us" | "foreign"; country: string | null; note: string };
type TickerRow = { cik: number; fund: number };
type IssuerRow = {
  name: string;
  incorporation_code: string | null;
  incorporation_description: string | null;
  business_location: string | null;
  foreign_forms: number;
};

const stmtOverride = db.prepare(`SELECT situs, country, note FROM issuer_situs_overrides WHERE ticker = ?`);
const stmtTicker = db.prepare(`SELECT cik, fund FROM sec_tickers WHERE symbol = ?`);
const stmtIssuer = db.prepare(
  `SELECT name, incorporation_code, incorporation_description, business_location, foreign_forms FROM sec_issuers WHERE cik = ?`
);

export function issuerFactsOfRow(r: IssuerRow): SecIssuerFacts {
  return { ...r, foreign_forms: r.foreign_forms === 1 };
}

/**
 * The situs of the issuer behind `ticker`, or null when neither a correction nor an SEC ticker row
 * is on file. A ticker whose registrant's record has not been read yet is also null: the facts are
 * missing, not unknown.
 */
export function issuerSitusOfTicker(ticker: string): IssuerSitusVerdict | null {
  const key = secSymbolKey(ticker);
  const override = stmtOverride.get(key) as OverrideRow | undefined;
  if (override) return { situs: override.situs, basis: "override", country: override.country, source_name: override.note };
  const t = stmtTicker.get(key) as TickerRow | undefined;
  if (!t) return null;
  if (t.fund === 1) return { situs: "us", basis: "fund_list", country: "United States", source_name: null };
  const issuer = stmtIssuer.get(t.cik) as IssuerRow | undefined;
  if (!issuer) return null;
  return situsOfIssuerFacts(issuerFactsOfRow(issuer));
}

/** Correct the situs of `ticker` by hand (`npm run instrument:set-situs`). */
export function setIssuerSitusOverride(input: { ticker: string; situs: "us" | "foreign"; country: string | null; note: string; recordedAt: string }): void {
  const note = input.note.trim();
  if (note === "") throw new Error("setIssuerSitusOverride: a note saying why is required");
  db.prepare(
    `INSERT INTO issuer_situs_overrides (ticker, situs, country, note, recorded_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(ticker) DO UPDATE SET situs = excluded.situs, country = excluded.country, note = excluded.note, recorded_at = excluded.recorded_at`
  ).run(secSymbolKey(input.ticker), input.situs, input.country?.trim() || null, note, input.recordedAt);
}
