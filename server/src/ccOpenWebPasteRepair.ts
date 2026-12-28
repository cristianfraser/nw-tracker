import {
  billingMonthContainingPurchase,
  billingMonthForPlantedPurchase,
  billingMonthForPurchaseFromOpen,
  lastPdfBillingMonthForAccount,
  statementCloseDdMmYyyyForBillingMonth,
  targetBillingMonthForManualImports,
} from "./cards/facturacion.js";
import { nextPeriodStartIsoForBillingMonth } from "./cards/facturacion.js";
import { db } from "./db.js";
import { listCcStatementLinesForStatement, listCcStatementsForAccount, type CcStatementRow } from "./ccStatementsDb.js";
import { cardPrimaryStatementCurrency } from "./cards/cardCurrencies.js";
import { creditCardMasterMetaForAccount } from "./ccWebPasteParse.js";
import { parseDdMmYyToIso } from "nw-tracker-contracts";
import {
  openWebPasteSourcePdf,
  parseOpenWebPasteBillingMonth,
  parseOpenWebPasteBucket,
} from "./cards/openWebPasteSource.js";

export { openWebPasteSourcePdf, parseOpenWebPasteBillingMonth, parseOpenWebPasteBucket };

function linePurchaseIso(transaction_date: string | null, posting_date: string | null): string | null {
  return (
    parseDdMmYyToIso(String(transaction_date ?? "").trim()) ??
    parseDdMmYyToIso(String(posting_date ?? "").trim()) ??
    null
  );
}

const findOpenStmt = db.prepare(
  `SELECT id FROM cc_statements
   WHERE account_id = ? AND card_group = ? AND source_pdf = ? AND statement_date = ?`
);

const insOpenStmt = db.prepare(`
  INSERT INTO cc_statements (
    account_id, card_group, source_pdf, statement_date, period_from, period_to, pay_by,
    card_last4, card_product, layout, currency
  ) VALUES (
    ?, ?, ?, ?, NULL, NULL, NULL,
    ?, NULL, 'compact', ?
  )
`);

const moveLine = db.prepare(`UPDATE cc_statement_lines SET statement_id = ? WHERE id = ?`);
const lineCurrency = db.prepare(`SELECT currency FROM cc_statement_lines WHERE id = ?`);

/** Moves a bucket line into the bucket `toId`, which must be in the line's own currency. */
function moveBucketLine(toId: number, toCurrency: string, line: { id: number; currency: string }): void {
  if (line.currency !== toCurrency) {
    throw new Error(`open bucket move: line ${line.id} is in ${line.currency}, the target bucket ${toId} in ${toCurrency}`);
  }
  moveLine.run(toId, line.id);
}

function existingOpenWebPasteStatementId(
  accountId: number,
  billingMonth: string,
  cardGroup: string,
  currency: string
): number | null {
  const sourcePdf = openWebPasteSourcePdf(billingMonth, currency);
  const statementDate = statementCloseDdMmYyyyForBillingMonth(accountId, billingMonth);
  const existing = findOpenStmt.get(accountId, cardGroup, sourcePdf, statementDate) as
    | { id: number }
    | undefined;
  return existing?.id ?? null;
}

/**
 * The open bucket of `billingMonth` in `currency`, created when missing (on the month's config
 * close, like every bucket of the month). A bucket in another currency than the card's primary
 * statement currency brings the month's primary bucket along (empty when no primary line is filed):
 * the facturación row is dated and keyed by the primary currency's statement of its slot
 * (`primaryStatementOfSlot`).
 */
export function ensureOpenWebPasteStatementId(
  accountId: number,
  billingMonth: string,
  cardGroup: string,
  cardLast4: string,
  currency: string
): number {
  const primary = cardPrimaryStatementCurrency(accountId);
  if (currency !== primary) ensureOpenWebPasteStatementId(accountId, billingMonth, cardGroup, cardLast4, primary);
  const existing = existingOpenWebPasteStatementId(accountId, billingMonth, cardGroup, currency);
  if (existing != null) return existing;
  const sourcePdf = openWebPasteSourcePdf(billingMonth, currency);
  const statementDate = statementCloseDdMmYyyyForBillingMonth(accountId, billingMonth);
  const r = insOpenStmt.run(accountId, cardGroup, sourcePdf, statementDate, cardLast4, currency);
  return Number(r.lastInsertRowid);
}

/**
 * After a listing wrote its buckets: each bucket in another currency than the card's primary has
 * the primary bucket of its month beside it ({@link ensureOpenWebPasteStatementId}).
 */
export function ensurePrimaryOpenBucketsBeside(accountId: number, documents: readonly string[]): void {
  const primary = cardPrimaryStatementCurrency(accountId);
  const meta = creditCardMasterMetaForAccount(accountId);
  for (const document of documents) {
    const bucket = parseOpenWebPasteBucket(document);
    if (bucket && bucket.currency !== primary) {
      ensureOpenWebPasteStatementId(accountId, bucket.month, meta.cardGroup, meta.cardLast4, primary);
    }
  }
}

/** The card's open buckets with no line; `beside`: another currency's of the same month has one. */
const selEmptyOpenBuckets = db.prepare(
  `SELECT s.id, s.currency, EXISTS (
     SELECT 1 FROM cc_statements b JOIN cc_statement_lines l ON l.statement_id = b.id
     WHERE b.account_id = s.account_id AND b.source_kind = 'listing_open' AND b.statement_date = s.statement_date) AS beside
   FROM cc_statements s WHERE s.account_id = ? AND s.source_kind = 'listing_open'
     AND NOT EXISTS (SELECT 1 FROM cc_statement_lines l WHERE l.statement_id = s.id)`
);
const delStatement = db.prepare(`DELETE FROM cc_statements WHERE id = ?`);

/**
 * Deletes the card's open buckets left with no line, whichever step of a write emptied them: a bucket is dated
 * on its month's config close, so an empty one is a facturación of nothing, up to a month ahead. The primary
 * currency's stays beside a month's line in another one. Returns how many went.
 */
export function deleteEmptyOpenBuckets(accountId: number): number {
  const empty = selEmptyOpenBuckets.all(accountId) as { id: number; currency: string; beside: 0 | 1 }[];
  const gone = empty.filter((b) => !(b.beside === 1 && b.currency === cardPrimaryStatementCurrency(accountId)));
  for (const b of gone) delStatement.run(b.id);
  return gone.length;
}

/**
 * The bucket a line of bucket `bucketBm` belongs in when it is dated on/after the next cycle's first
 * day (`nextStart`): its own cycle, never before the open month (a stale bucket's line goes to the
 * open month, the open bucket's close-day line — Santander bills it next — to the month after).
 * Null when it stays.
 */
export function misplacedBucketLineTarget(
  accountId: number,
  line: { transaction_date: string | null; posting_date: string | null },
  bucketBm: string,
  nextStart: string,
  openBm: string,
  statements: readonly CcStatementRow[]
): string | null {
  const purchaseIso = linePurchaseIso(line.transaction_date, line.posting_date);
  if (!purchaseIso || purchaseIso < nextStart) return null;
  const target = billingMonthForPurchaseFromOpen(accountId, purchaseIso, openBm, statements);
  return target === bucketBm ? null : target;
}

export type CcOpenWebPasteRepairResult = {
  lines_moved: number;
  target_billing_month: string;
};

/**
 * Move open-bucket web-paste lines dated on/after the first day of the cycle that follows their
 * bucket's facturación into the bucket of their own cycle, never before the open facturación
 * (`billingMonthForPurchaseFromOpen`; post-close purchases belong on the next statement). The boundary is `nextPeriodStartIsoForBillingMonth`: the close day itself
 * on Santander (a close-day purchase bills next month), the day after on BCI, from the statement,
 * the feed-observed close or the announced one — so a provisionally closed month hands its
 * post-close lines forward before its statement exists. Unmatched survivors on stale `open|{M}`
 * after a PDF close stay put; read paths attribute them to the current open month (see
 * {@link listStaleOpenWebPasteStatementDates}). The open bucket is created only when a line
 * moves into it: this runs on every card merge, and an eager create left a retired card an empty
 * «open» facturación each month (·2222, 2026-05 → 09). A step of the card merge: the card-line write
 * it runs in recomputes the balances once.
 */
export function repairMisplacedOpenWebPasteBuckets(accountId: number): CcOpenWebPasteRepairResult {
  const meta = creditCardMasterMetaForAccount(accountId);
  const openBm = targetBillingMonthForManualImports(accountId);

  let linesMoved = 0;
  /** Target bucket per month and currency, created only when a line moves into it. */
  const targetStmtIds = new Map<string, number>();
  const targetStmtId = (bm: string, currency: string): number => {
    const k = `${bm}|${currency}`;
    let id = targetStmtIds.get(k) ?? existingOpenWebPasteStatementId(accountId, bm, meta.cardGroup, currency);
    id ??= ensureOpenWebPasteStatementId(accountId, bm, meta.cardGroup, meta.cardLast4, currency);
    targetStmtIds.set(k, id);
    return id;
  };

  const statements = listCcStatementsForAccount(accountId);
  for (const st of statements) {
    const bucketBm = parseOpenWebPasteBillingMonth(st.source_pdf);
    if (!bucketBm) continue;

    const nextStart = nextPeriodStartIsoForBillingMonth(accountId, bucketBm, statements).iso;

    for (const line of listCcStatementLinesForStatement(st.id)) {
      const target = misplacedBucketLineTarget(accountId, line, bucketBm, nextStart, openBm, statements);
      if (target == null) continue;
      const toId = targetStmtId(target, line.currency);
      if (st.id === toId) continue;
      moveBucketLine(toId, line.currency, line);
      linesMoved += 1;
    }
  }

  return { lines_moved: linesMoved, target_billing_month: openBm };
}

/** Move the given open-bucket lines into `targetBillingMonth`'s bucket of each line's currency (created on demand). */
export function moveOpenBucketLinesToBillingMonth(
  accountId: number,
  lineIds: readonly number[],
  targetBillingMonth: string
): number {
  if (lineIds.length === 0) return 0;
  const meta = creditCardMasterMetaForAccount(accountId);
  for (const id of lineIds) {
    const row = lineCurrency.get(id) as { currency: string } | undefined;
    if (!row) throw new Error(`open bucket move: line ${id} is not on file`);
    const to = ensureOpenWebPasteStatementId(accountId, targetBillingMonth, meta.cardGroup, meta.cardLast4, row.currency);
    moveBucketLine(to, row.currency, { id, currency: row.currency });
  }
  return lineIds.length;
}

const selPlantedOpenLines = db.prepare(
  `SELECT l.id, l.transaction_date, l.posting_date, s.source_pdf FROM cc_planted_charge_lines p
   JOIN cc_statement_lines l ON l.id = p.line_id JOIN cc_statements s ON s.id = l.statement_id
   WHERE s.account_id = ? AND s.source_kind = 'listing_open' ORDER BY l.id`
);

/**
 * The planted purchases (`ccPlantedCharges.ts`) whose bucket is not their facturación's, by the closes on file now,
 * each with the month it belongs in (`billingMonthForPlantedPurchase`). One whose own cycle a statement has closed is
 * none of them: that statement did not bill it, and its settlement chose the bucket.
 */
export function misfiledPlantedCharges(accountId: number): { line_id: number; billing_month: string }[] {
  const planted = selPlantedOpenLines.all(accountId) as { id: number; transaction_date: string | null; posting_date: string | null; source_pdf: string }[];
  if (planted.length === 0) return [];
  const statements = listCcStatementsForAccount(accountId);
  const lastBilled = lastPdfBillingMonthForAccount(accountId);
  return planted.flatMap((l) => {
    const day = linePurchaseIso(l.transaction_date, l.posting_date);
    if (!day) throw new Error(`planted card line ${l.id} has no purchase day`);
    if (lastBilled != null && billingMonthContainingPurchase(accountId, day, statements) <= lastBilled) return [];
    const month = billingMonthForPlantedPurchase(accountId, day, statements);
    return month === parseOpenWebPasteBillingMonth(l.source_pdf) ? [] : [{ line_id: l.id, billing_month: month }];
  });
}
