import { noteLiveFxRead, noteLiveTickerRead } from "./cacheDependencies.js";
import { db } from "./db.js";
import { pendingInterbankWindows } from "./fxObservadoFrame.js";
import { noteLiveOffHoursRead, type OffHoursSession, type PriceSession } from "./offHoursPrices.js";
import {
  LIVE_FX_SYMBOL,
  liveQuotesMaxAgeMs,
  liveQuotesRetentionHours,
  type LiveMarketQuoteKind,
} from "./liveMarketQuotesConfig.js";

export type LiveMarketQuoteRow = {
  symbol: string;
  kind: LiveMarketQuoteKind;
  value: number;
  /**
   * Equity rows: the quote currency (a `currencies` code), or NULL for an index level. Fx-rate
   * rows: always NULL (table CHECK, migration 315).
   */
  currency: string | null;
  session_ymd: string;
  previous_value: number | null;
  fetched_at: string;
  /** The session the price traded in (migration 421); fx rows are always `regular`. */
  price_session: PriceSession;
  /** Trade time (ISO UTC) from the tick or the chart; null on fx rows and on older rows. */
  traded_at: string | null;
};

/** An off-hours trade (`price_session` pre / post / overnight), always with its trade time. */
export type LiveOffHoursQuoteRow = LiveMarketQuoteRow & { price_session: OffHoursSession; traded_at: string };

/** A row to write: the session is `regular` (the column default) unless stated. */
export type LiveMarketQuoteInsert = Omit<LiveMarketQuoteRow, "price_session" | "traded_at"> &
  Partial<Pick<LiveMarketQuoteRow, "price_session" | "traded_at">>;

const ROW_COLUMNS = `symbol, kind, value, currency, session_ymd, previous_value, fetched_at, price_session, traded_at`;

const insQuote = db.prepare(
  `INSERT INTO live_market_quotes (${ROW_COLUMNS})
   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
);

/** Regular-session rows only: off-hours trades never reach a regular reader. */
const stmtLatestEquity = db.prepare(
  `SELECT ${ROW_COLUMNS}
   FROM live_market_quotes
   WHERE symbol = ? AND kind = 'equity' AND price_session = 'regular'
   ORDER BY fetched_at DESC LIMIT 1`
);

/** The latest off-hours trade by trade time: a replayed older print never wins. */
const stmtLatestOffHoursEquity = db.prepare(
  `SELECT ${ROW_COLUMNS}
   FROM live_market_quotes
   WHERE symbol = ? AND kind = 'equity' AND price_session <> 'regular'
   ORDER BY traded_at DESC, id DESC LIMIT 1`
);

const stmtLatestFx = db.prepare(
  `SELECT ${ROW_COLUMNS}
   FROM live_market_quotes
   WHERE symbol = ? AND kind = 'fx'
   ORDER BY fetched_at DESC LIMIT 1`
);

export function insertLiveMarketQuote(insert: LiveMarketQuoteInsert): void {
  const row: LiveMarketQuoteRow = { ...insert, price_session: insert.price_session ?? "regular", traded_at: insert.traded_at ?? null };
  if (!Number.isFinite(row.value) || row.value <= 0) {
    throw new Error(`live_market_quotes: invalid value for ${row.symbol}`);
  }
  if (row.price_session !== "regular" && (row.kind !== "equity" || row.traded_at == null)) {
    throw new Error(`live_market_quotes: an off-hours row of ${row.symbol} must be an equity with its trade time`);
  }
  insQuote.run(
    row.symbol,
    row.kind,
    row.value,
    row.currency,
    row.session_ymd,
    row.previous_value,
    row.fetched_at,
    row.price_session,
    row.traded_at
  );
}

/**
 * Drops rows older than the retention, except each symbol's latest off-hours trade: the weekend
 * (Friday 20:00 → Sunday 20:00, 48 h, longer around a holiday) is longer than the retention, and
 * the reader holds the last off-hours trade through it (its trade time decides, not its age).
 * The USD/CLP prints inside the interbank window of a day whose observado is still pending stay
 * too (`pendingInterbankWindows`): the Risky Norris frame averages them until it is published.
 */
export function pruneLiveMarketQuotes(retentionHours = liveQuotesRetentionHours(), now: Date = new Date()): number {
  const cutoff = new Date(now.getTime() - retentionHours * 60 * 60 * 1000).toISOString();
  const windows = pendingInterbankWindows(now);
  const windowClause =
    windows.length === 0
      ? ""
      : `AND NOT (symbol = ? AND kind = 'fx' AND (${windows.map(() => "(fetched_at >= ? AND fetched_at <= ?)").join(" OR ")}))`;
  const windowParams = windows.length === 0 ? [] : [LIVE_FX_SYMBOL, ...windows.flatMap((w) => [w.start.toISOString(), w.end.toISOString()])];
  const r = db
    .prepare(
      `DELETE FROM live_market_quotes
       WHERE fetched_at < ?
         ${windowClause}
         AND id NOT IN (
           SELECT id FROM (
             SELECT id, ROW_NUMBER() OVER (PARTITION BY symbol ORDER BY traded_at DESC, id DESC) AS rn
             FROM live_market_quotes
             WHERE kind = 'equity' AND price_session <> 'regular'
           ) WHERE rn = 1
         )`
    )
    .run(cutoff, ...windowParams);
  return r.changes;
}

function isFresh(fetchedAt: string, maxAgeMs: number): boolean {
  const t = Date.parse(fetchedAt);
  if (!Number.isFinite(t)) return false;
  return Date.now() - t <= maxAgeMs;
}

/**
 * Each symbol's newest regular row, one index seek per symbol: a `GROUP BY` walks every retained
 * row (tens of ms over two days of stream writes), and a request can run this (`clockMoves.ts`).
 */
const stmtNewestPerSymbol = db.prepare(
  `WITH RECURSIVE symbols(symbol) AS (
     SELECT MIN(symbol) FROM live_market_quotes
     UNION ALL
     SELECT (SELECT MIN(symbol) FROM live_market_quotes WHERE symbol > symbols.symbol)
     FROM symbols WHERE symbols.symbol IS NOT NULL
   ),
   kinds(kind) AS (VALUES ('equity'), ('fx'))
   SELECT s.symbol, k.kind,
     (SELECT fetched_at FROM live_market_quotes q
      WHERE q.symbol = s.symbol AND q.kind = k.kind AND q.price_session = 'regular'
      ORDER BY q.fetched_at DESC LIMIT 1) AS fetched_at
   FROM symbols s CROSS JOIN kinds k
   WHERE s.symbol IS NOT NULL`
);

/** When each symbol's newest regular row stops being live: the first instant {@link isFresh} refuses it. */
export function liveQuoteExpiries(): { symbol: string; kind: LiveMarketQuoteKind; atMs: number }[] {
  const rows = stmtNewestPerSymbol.all() as { symbol: string; kind: LiveMarketQuoteKind; fetched_at: string | null }[];
  const maxAgeMs = liveQuotesMaxAgeMs();
  // Null: the symbol has no regular row of that kind.
  return rows.flatMap((r) =>
    r.fetched_at == null ? [] : [{ symbol: r.symbol, kind: r.kind, atMs: Date.parse(r.fetched_at) + maxAgeMs + 1 }]
  );
}

export function getLatestLiveEquityQuoteRow(
  ticker: string,
  maxAgeMs = liveQuotesMaxAgeMs()
): LiveMarketQuoteRow | null {
  noteLiveTickerRead(ticker);
  const row = stmtLatestEquity.get(ticker.toUpperCase()) as LiveMarketQuoteRow | undefined;
  if (!row || !isFresh(row.fetched_at, maxAgeMs)) return null;
  return row;
}

/**
 * The latest off-hours trade of `ticker`, whatever its age (its `traded_at` is what readers
 * compare with the last official close). Reports the ticker's off-hours input (`SPY@OH`), never
 * the ticker: only the setting-on price rule reads it.
 */
export function getLatestOffHoursEquityQuoteRow(ticker: string): LiveOffHoursQuoteRow | null {
  noteLiveOffHoursRead(ticker);
  return (stmtLatestOffHoursEquity.get(ticker.toUpperCase()) as LiveOffHoursQuoteRow | undefined) ?? null;
}

/** The latest fresh live rate of a pair (`USD_CLP`, `EUR_USD`): quote units per base unit. */
export function getLatestLivePairQuoteRow(
  pairKey: string,
  maxAgeMs = liveQuotesMaxAgeMs()
): LiveMarketQuoteRow | null {
  noteLiveFxRead(pairKey);
  const row = stmtLatestFx.get(pairKey) as LiveMarketQuoteRow | undefined;
  if (!row || !isFresh(row.fetched_at, maxAgeMs)) return null;
  return row;
}

/** The live dollar (USD/CLP). */
export function getLatestLiveFxQuoteRow(maxAgeMs = liveQuotesMaxAgeMs()): LiveMarketQuoteRow | null {
  return getLatestLivePairQuoteRow(LIVE_FX_SYMBOL, maxAgeMs);
}

/** For tests: clear all live quotes. */
export function clearLiveMarketQuotesForTest(): void {
  db.prepare(`DELETE FROM live_market_quotes`).run();
}
