/**
 * Stores what the SEC's EDGAR states (`security.issuers`, migration 467): each US-listed ticker's
 * registrant and fund-list flag (`sec_tickers`) and each registrant's incorporation
 * (`sec_issuers`). A read upserts what it lists and keeps the rest: a ticker since delisted may
 * still be held, and its issuer is still its issuer. The situs is derived when read
 * (`issuerSitus.ts`), never stored.
 */
import { secSymbolKey, type SecurityIssuersApplyDetails, type SecurityIssuersPayload } from "nw-tracker-contracts";
import { db } from "./db.js";
import { issuerFactsOfRow, situsOfIssuerFacts } from "./issuerSitus.js";

type IssuerRow = {
  cik: number;
  name: string;
  incorporation_code: string | null;
  incorporation_description: string | null;
  business_location: string | null;
  foreign_forms: number;
};

function situsKey(r: Omit<IssuerRow, "cik">): string {
  const v = situsOfIssuerFacts(issuerFactsOfRow(r));
  return `${v.situs}|${v.country ?? ""}`;
}

export function applySecurityIssuers(payload: SecurityIssuersPayload): SecurityIssuersApplyDetails {
  const before = new Map(
    (
      db
        .prepare(`SELECT cik, name, incorporation_code, incorporation_description, business_location, foreign_forms FROM sec_issuers`)
        .all() as IssuerRow[]
    ).map((r) => [r.cik, situsKey(r)] as const)
  );
  const upsertIssuer = db.prepare(
    `INSERT INTO sec_issuers (cik, name, entity_type, sic_description, incorporation_code, incorporation_description, business_location, foreign_forms, fetched_at, read_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(cik) DO UPDATE SET name = excluded.name, entity_type = excluded.entity_type, sic_description = excluded.sic_description,
       incorporation_code = excluded.incorporation_code, incorporation_description = excluded.incorporation_description,
       business_location = excluded.business_location, foreign_forms = excluded.foreign_forms, fetched_at = excluded.fetched_at, read_at = excluded.read_at`
  );
  let situsChanged = 0;
  for (const i of payload.issuers) {
    upsertIssuer.run(
      i.cik,
      i.name,
      i.entity_type,
      i.sic_description,
      i.incorporation_code,
      i.incorporation_description,
      i.business_location,
      i.foreign_forms ? 1 : 0,
      i.fetched_at,
      payload.read_at
    );
    const prior = before.get(i.cik);
    if (prior !== undefined && prior !== situsKey({ ...i, foreign_forms: i.foreign_forms ? 1 : 0 })) situsChanged += 1;
  }

  const storedSymbols = new Set((db.prepare(`SELECT symbol FROM sec_tickers`).all() as { symbol: string }[]).map((r) => r.symbol));
  const upsertTicker = db.prepare(
    `INSERT INTO sec_tickers (symbol, cik, exchange, fund, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(symbol) DO UPDATE SET cik = excluded.cik, exchange = excluded.exchange, fund = excluded.fund, last_seen_at = excluded.last_seen_at`
  );
  const listed = new Set<string>();
  for (const t of payload.tickers) {
    const key = secSymbolKey(t.symbol);
    // «BRK.B» and «BRK-B» are one ticker: the contract only refuses exact repeats.
    if (listed.has(key)) throw new Error(`security.issuers: ticker ${t.symbol} is listed twice (as ${key})`);
    listed.add(key);
    upsertTicker.run(key, t.cik, t.exchange, t.fund ? 1 : 0, payload.read_at, payload.read_at);
  }
  const notListed = [...storedSymbols].filter((s) => !listed.has(s)).length;
  return { tickers: payload.tickers.length, issuers: payload.issuers.length, tickers_not_listed: notListed, situs_changed: situsChanged };
}
