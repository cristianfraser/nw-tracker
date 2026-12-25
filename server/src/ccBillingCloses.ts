/**
 * The feed-observed close's writer and the statement ↔ feed cross-check. Reading closes is the
 * facturación module's (`cards/facturacion.ts`).
 */
import { db } from "./db.js";
import { currencySmallestCoin, toMinorIn } from "./displayUnits.js";
import { listCcStatementsForAccount, type CcStatementRow } from "./ccStatementsDb.js";
import { statementLinesBilled } from "./ccStreamStatementBilled.js";
import { cardBillingCurrency } from "./cards/cardCurrencies.js";
import { isStatementSourceKind } from "./ccStatementSourceKind.js";
import { FEED_CLOSE_COLUMNS_SQL, feedBillingCloseForMonth, feedCloseFromDbRow, type CcFeedBillingClose } from "./cards/facturacion.js";
import { parseDdMmYyToIso } from "nw-tracker-contracts";

function isoFromField(raw: string | null | undefined): string | null {
  const t = String(raw ?? "").trim();
  if (!t) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(t)) return t;
  return parseDdMmYyToIso(t);
}

export type CcFeedCloseObservation = {
  close_iso: string;
  /** Debt-positive «Monto total facturado» by currency code; null (or absent) when the feed had no row for it. */
  saldo_inicial: Readonly<Record<string, number | null>>;
  source_file: string | null;
};

export type CcFeedCloseRecordResult = {
  status: "new" | "seen";
  close: CcFeedBillingClose;
};

const insertCloseAmount = db.prepare(
  `INSERT INTO cc_feed_billing_close_amounts (close_id, currency, amount_minor) VALUES (?, ?, ?)
   ON CONFLICT(close_id, currency) DO NOTHING`
);

/** The observation's SALDO INICIAL per currency, on the close; a currency already on file keeps its figure. */
function insertMissingCloseAmounts(
  closeId: number,
  obs: CcFeedCloseObservation,
  onFile: Readonly<Record<string, number>> = {}
): void {
  for (const [currency, amount] of Object.entries(obs.saldo_inicial)) {
    if (amount != null && onFile[currency] == null) insertCloseAmount.run(closeId, currency, toMinorIn(amount, currency));
  }
}

/** A currency one fetch did not show is not evidence: only two observed figures can disagree. */
function amountsAgree(a: number | null | undefined, b: number | null | undefined, currency: string): boolean {
  if (a == null || b == null) return true;
  return Math.abs(a - b) <= billedTolerance(currency);
}

/** Two billed totals in `currency` are the same within half its smallest coin (half a peso, half a cent). */
function billedTolerance(currency: string): number {
  return currencySmallestCoin(currency) / 2;
}

/**
 * Store one SALDO INICIAL observation. The feed repeats the same row every day of the cycle, so
 * a repeat writes nothing (`last_seen_at` stays the first sighting's). A repeat that disagrees — the same facturación with a
 * different close date or a different billed total — is a contradiction in the bank's own data
 * (or a parse bug) and throws: a provisional close must never silently change under the ledger.
 */
export function recordFeedBillingClose(
  accountId: number,
  obs: CcFeedCloseObservation
): CcFeedCloseRecordResult {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(obs.close_iso)) {
    throw new Error(`recordFeedBillingClose: bad close date "${obs.close_iso}"`);
  }
  const billingMonth = obs.close_iso.slice(0, 7);
  const existing = feedBillingCloseForMonth(accountId, billingMonth);
  if (existing) {
    if (existing.close_date !== obs.close_iso) {
      throw new Error(
        `Account ${accountId}: the card feed now dates the ${billingMonth} close ${obs.close_iso}, ` +
          `but it was observed as ${existing.close_date} (first seen ${existing.first_seen_at}). ` +
          `The bank moved a close it had already published — check the feed before importing.`
      );
    }
    const changed = Object.entries(obs.saldo_inicial).filter(
      ([currency, amount]) => !amountsAgree(existing.saldo_inicial[currency], amount, currency)
    );
    if (changed.length > 0) {
      throw new Error(
        `Account ${accountId}: SALDO INICIAL for the ${obs.close_iso} close changed — ` +
          changed.map(([currency, amount]) => `${currency.toUpperCase()} ${existing.saldo_inicial[currency]} → ${amount}`).join(", ") +
          `. A billed total does not change after the close — check the feed before importing.`
      );
    }
    // A repeat does not touch the close row: `last_seen_at` / `source_file` are read by nothing, and
    // the table is write-logged (a changed column drops every valuation cache). Only a currency a
    // previous fetch missed is filled in; one this fetch missed keeps its figure.
    insertMissingCloseAmounts(existing.id, obs, existing.saldo_inicial);
    return { status: "seen", close: feedBillingCloseForMonth(accountId, billingMonth)! };
  }
  const closeId = Number(
    db
      .prepare(
        `INSERT INTO cc_feed_billing_closes (account_id, billing_month, close_date, source_file)
         VALUES (?, ?, ?, ?)`
      )
      .run(accountId, billingMonth, obs.close_iso, obs.source_file).lastInsertRowid
  );
  insertMissingCloseAmounts(closeId, obs);
  return { status: "new", close: feedBillingCloseForMonth(accountId, billingMonth)! };
}

// ---------------------------------------------------------------------------------------------
// Cross-check: feed SALDO INICIAL ↔ imported statement
// ---------------------------------------------------------------------------------------------

/**
 * The figure the feed cross-check ({@link feedCloseStatementMismatches}) compares with the SALDO
 * INICIAL for a statement: its printed «Monto total facturado» when it prints one; else, for a
 * statement whose lines alone are what it billed, those lines (`statementLinesBilled`);
 * else none — the statement is not compared. A statement in the card's billing frame bills more than
 * its lines: with no printed total it falls back to the plan ledger's month (`streamStatementFacturado`),
 * so its lines are no reading of its billed total. (The frame stream's plans; until plans exist in
 * other streams, docs/history/card-statement-streams-plan.md S3b, this is the one place the cross-check tells
 * the frame stream from the others.)
 */
export function feedCrossCheckBilledReading(
  accountId: number,
  statement: { currency: string; monto_facturado: number | null }
): "printed_total" | "lines" | null {
  if (statement.monto_facturado != null) return "printed_total";
  return statement.currency === cardBillingCurrency(accountId) ? null : "lines";
}

/**
 * Whether the feed cross-check compares this statement: the card feed observed its close (same
 * day), showed its currency, and {@link feedCrossCheckBilledReading} has a figure for it. Asked
 * before the statement is stored (the import reconcile), with the figures it will be stored with.
 */
export function feedCrossCheckComparesStatement(
  accountId: number,
  statement: { billing_month: string; close_iso: string | null; currency: string; monto_facturado: number | null }
): boolean {
  const close = feedBillingCloseForMonth(accountId, statement.billing_month);
  if (close == null || statement.close_iso == null || close.close_date !== statement.close_iso) return false;
  if (close.saldo_inicial[statement.currency] == null) return false;
  return feedCrossCheckBilledReading(accountId, statement) != null;
}

/**
 * Where a feed-observed close disagrees with the imported statement of the same facturación.
 *
 * The SALDO INICIAL row is the statement's «Monto total facturado» by definition — verified on the
 * July 2026 ·3333 close in both currencies (9xx.xxx CLP, US$xxx,xx on the feed and on the PDFs) —
 * and it is dated at the statement's close. A disagreement means one of the two parses is wrong.
 * A non-frame-side statement with no printed total (the JSON USD side's all-null header) is compared by
 * what its lines bill (`statementLinesBilled`, the figure its facturación row shows): a line
 * read in the wrong direction (the 09/10/2026 MONTO CANCELADO came in as a positive charge)
 * fails here. Which statements it compares, and through which figure, is
 * {@link feedCrossCheckBilledReading}.
 */
export function feedCloseStatementMismatches(
  accountId: number,
  statements: readonly CcStatementRow[] = listCcStatementsForAccount(accountId)
): string[] {
  const closes = (
    db
      .prepare(`SELECT ${FEED_CLOSE_COLUMNS_SQL} FROM cc_feed_billing_closes c WHERE c.account_id = ?`)
      .all(accountId) as Parameters<typeof feedCloseFromDbRow>[0][]
  ).map(feedCloseFromDbRow);
  const problems: string[] = [];
  for (const close of closes) {
    for (const st of statements) {
      if (!isStatementSourceKind(st.source_kind) || st.billing_month !== close.billing_month) continue;
      const stClose = isoFromField(st.period_to) ?? isoFromField(st.statement_date);
      const label = `${st.currency.toUpperCase()} statement ${st.statement_date} (${st.source_pdf})`;
      if (stClose !== close.close_date) {
        problems.push(`${label} closes ${stClose}, the feed's SALDO INICIAL is dated ${close.close_date}`);
        continue;
      }
      const reading = feedCrossCheckBilledReading(accountId, st);
      const printed =
        reading === "printed_total" ? st.monto_facturado : reading === "lines" ? statementLinesBilled(st.id, st.currency) : null;
      const observed = close.saldo_inicial[st.currency];
      // Nothing to compare: a statement the cross-check has no billed figure for, or a currency the
      // feed did not show (its tab failed, or the card never billed in it).
      if (printed == null || observed == null) continue;
      if (Math.abs(printed - observed) > billedTolerance(st.currency)) {
        problems.push(`${label} bills ${printed}, the feed's SALDO INICIAL for that close is ${observed}`);
      }
    }
  }
  return problems;
}

/** Throws when {@link feedCloseStatementMismatches} finds anything (fail fast on either import). */
export function assertFeedClosesMatchStatements(accountId: number): void {
  const problems = feedCloseStatementMismatches(accountId);
  if (problems.length === 0) return;
  throw new Error(
    `Account ${accountId}: the card feed's SALDO INICIAL disagrees with the imported statement — ` +
      `${problems.join("; ")}. One of the two parses is wrong; fix it before importing.`
  );
}
