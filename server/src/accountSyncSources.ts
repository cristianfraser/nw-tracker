import { db } from "./db.js";
import { equityMarketKind } from "./equityQuote.js";
import { isFintualCertV2AccountNotes } from "./fintualCertV2.js";
import type { GlobalSyncSource } from "./globalSyncStale.js";
import { AFC_CIC_SERIES_KEY } from "./afcCicSeries.js";
import { listFollowedAfpFundAccounts } from "./afpAccounts.js";
import { parseAfpDisplaySeriesKey } from "./afpUnoSeries.js";
import { isAroundTheClockMarket, NYSE } from "./marketSession.js";
import { marketEodSourceOf } from "./syncSourceIds.js";

export type AccountSyncSourceRow = {
  id: number;
  import_key: string | null;
  equity_ticker: string | null;
  fund_series_key: string | null;
};

/** A Fintual fund account: a certificado account, or any account declared on a Fintual series. */
function isFintualFundAccount(importKey: string | null, fundSeriesKey: string | null): boolean {
  if (isFintualCertV2AccountNotes(importKey)) return true;
  return fundSeriesKey?.trim().startsWith("fintual") ?? false;
}

/** The market sync sources that keep an account's price current, from its own columns. */
export function inferSyncSourcesForAccount(row: AccountSyncSourceRow): GlobalSyncSource[] {
  const out: GlobalSyncSource[] = [];
  if (isFintualFundAccount(row.import_key, row.fund_series_key)) out.push("fintual");
  const seriesKey = row.fund_series_key?.trim();
  if (seriesKey && parseAfpDisplaySeriesKey(seriesKey) !== null && listFollowedAfpFundAccounts().some((a) => a.accountId === row.id)) out.push("afp_uno");
  if (seriesKey === AFC_CIC_SERIES_KEY) out.push("afc_cic");
  const ticker = row.equity_ticker?.trim();
  if (ticker) {
    const kind = equityMarketKind(ticker);
    const perMarket = marketEodSourceOf(kind);
    if (kind === NYSE) out.push("stocks_nyse");
    else if (perMarket != null) out.push(perMarket);
    else if (isAroundTheClockMarket(kind)) out.push("crypto_eod");
    else throw new Error(`no sync source for the market ${kind}`);
  }
  return out;
}

/**
 * The accounts any of `staleSources` keeps current, inferred from each account's own columns
 * (import key, ticker, fund series) when read: an account created or re-declared later needs
 * nothing seeded.
 */
export function accountIdsWithAnyStaleSyncSource(
  staleSources: readonly GlobalSyncSource[]
): Set<number> {
  if (staleSources.length === 0) return new Set();
  const stale = new Set(staleSources);
  const rows = db
    .prepare(`SELECT id, import_key, equity_ticker, fund_series_key FROM accounts ORDER BY id`)
    .all() as AccountSyncSourceRow[];
  const out = new Set<number>();
  for (const row of rows) {
    if (inferSyncSourcesForAccount(row).some((s) => stale.has(s))) out.add(row.id);
  }
  return out;
}
