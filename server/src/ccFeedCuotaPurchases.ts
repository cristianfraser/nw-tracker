/**
 * What the Santander card feed says about purchases in cuotas, applied to the ledger
 * (2026-09-26; rules in `ccCuotaPurchaseKinds.ts`, migration 186).
 *
 * The feed lists a cuota purchase at its full principal, typed «CUOTA COMERCIO» or «N/CUOTAS
 * PRECIO CONTADO». Imported as a one-shot line it counted the whole principal as billed in its
 * cycle, while the bank bills one cuota (precio contado) or nothing (cuota comercio) there.
 *
 *  - Count known (stamp tax, or printed in the type) → an ordinary installment plan
 *    (`source = 'manual'`, provenance in `cc_feed_installment_plans`) with its first cuota in the
 *    right facturación. The feed row then imports as an installment overlap, and creating the
 *    plan removes a one-shot line already on file for it. The statement's twin reconcile replaces
 *    the plan exactly as it replaces a hand-entered one.
 *  - Count unknown → the line stays (what is owed is the full principal from the purchase date
 *    either way) but is tagged `cuota_purchase_kind`, which keeps it out of the facturación's
 *    billed estimate and counts it as installment debt until the statement's plan supersedes it.
 *
 * The cuota kinds, their stamp tax («IMPTO. DECRETO LEY 3475», `cuotaCountFromStampTax`) and the
 * rows they apply to are native to the Santander feed: Chilean cuota products, billed in pesos. The
 * plan itself is written in its card's plan currency (`createManualCcInstallmentPurchase`), which
 * the peso-only rows here meet on a peso card.
 */
import { ccIssuerSlugForMasterAccount } from "./ccIssuerForAccount.js";
import { db } from "./db.js";
import { createManualCcInstallmentPurchase } from "./ccInstallmentManual.js";
import type { CardLinePiecesDropped } from "./ccCrossImportDedupe.js";
import { findPlanForOneShotLine, merchantsSame } from "./cards/purchases.js";
import { billingMonthContainingPurchase } from "./cards/facturacion.js";
import { firstCuotaBillingMonth, type CcCuotaPurchaseKind } from "./ccCuotaPurchaseKinds.js";
import { creditCardMasterMetaForAccount, type CcListingLine } from "./ccWebPasteParse.js";
import { noteCardLineWritten, withCardLineSession } from "./cards/lineWriteSession.js";
import { parseDdMmYyToIso, daysBetweenIso } from "nw-tracker-contracts";
import { sameCoin } from "./matching/money.js";

/** An open web-paste bucket line, as the feed matchers see it. */
export type CcOpenBucketLine = {
  id: number;
  /** The stored line kind (`cards/lineKinds.ts`). */
  kind: string | null;
  transaction_date: string | null;
  posting_date: string | null;
  merchant: string | null;
  /** The currency the line stores (`cc_statement_lines.currency`). */
  currency: string;
  /** The line's amount in its own currency. */
  amount: number | null;
  installment_flag: number;
  cuota_purchase_kind: CcCuotaPurchaseKind | null;
  source_pdf: string;
  /** The currency of its bucket (one bucket per card currency: the line's own). */
  bucket_currency: string;
  /** 1 when the line is on a cuota plan's flow (a line converted to cuotas stays there): the plan's purchase. */
  under_plan: 0 | 1;
  /** The line's flow (its arrival stamp: `flow_first_seen`). */
  flow_id: number | null;
};

/** A currency a card listing (a feed slide, a web paste) carries: any the card's issuer bills in (`requireCardCurrency` at import). */
export type ListingCurrency = string;

/** A listing-bucket line's currency: the one it stores, never guessed from which amount is set. */
export function listingLineCurrency(line: { currency: string }): ListingCurrency {
  return line.currency;
}

/** A listing-bucket line's amount in its own currency, as stored. */
export function listingLineAmount(line: { amount: number | null }): number | null {
  return line.amount;
}

const selOpenBucketLines = db.prepare<[number]>(
  `SELECT l.id, l.kind, l.flow_id, l.transaction_date, l.posting_date, l.merchant, l.currency, l.amount,
          l.installment_flag, l.cuota_purchase_kind, s.source_pdf, s.currency AS bucket_currency,
          EXISTS (SELECT 1 FROM cc_installment_purchases p WHERE p.flow_id = l.flow_id) AS under_plan
   FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id
   WHERE s.account_id = ? AND s.source_kind = 'listing_open'
   ORDER BY l.id`
);

export function listOpenBucketLines(accountId: number): CcOpenBucketLine[] {
  return selOpenBucketLines.all(accountId) as CcOpenBucketLine[];
}

export function bucketLinePurchaseIso(line: Pick<CcOpenBucketLine, "transaction_date" | "posting_date">): string | null {
  return parseDdMmYyToIso(String(line.transaction_date ?? "")) ?? parseDdMmYyToIso(String(line.posting_date ?? ""));
}


/**
 * The same purchase on a bucket line and a feed row: same currency, same amount (peso / cent),
 * a matching merchant (exact, the paste's 15-character cut, or the cross-import stem rule) and
 * dates at most `maxDayGap` apart (a pending authorization is restated up to a few days later).
 */
export function bucketLineMatchesFeedLine(
  line: Pick<CcOpenBucketLine, "currency" | "amount" | "transaction_date" | "posting_date" | "merchant">,
  feed: CcListingLine,
  maxDayGap: number
): boolean {
  const currency = listingLineCurrency(line);
  if (currency !== feed.currency) return false;
  if (!sameCoin(Math.abs(listingLineAmount(line) ?? 0), Math.abs(feed.amount), currency)) return false;
  const lineIso = bucketLinePurchaseIso(line);
  if (!lineIso || Math.abs(daysBetweenIso(lineIso, feed.transaction_date)) > maxDayGap) return false;
  return merchantsSame(line.merchant, feed.merchant);
}

export type CcFeedPlanCreated = {
  purchase_id: number;
  merchant: string;
  purchase_date: string;
  principal_clp: number;
  cuotas: number;
  kind: CcCuotaPurchaseKind;
  first_due_month: string;
  /** Pieces of the listed line this plan replaced, dropped (a plan takes none). */
  pieces_dropped: CardLinePiecesDropped[];
};

const insProvenance = db.prepare(
  `INSERT INTO cc_feed_installment_plans
     (purchase_id, account_id, kind, cuotas_source, stamp_tax, stamp_tax_currency, feed_file)
   VALUES (?, ?, ?, ?, ?, ?, ?)`
);
// convention-ok: the Santander feed's stamp tax (decree-law 3475) is pesos by source
const FEED_STAMP_TAX_CURRENCY = "clp";
const updFirstDue = db.prepare(`UPDATE cc_installment_purchases SET first_due_month = ? WHERE id = ?`);

/**
 * Create the plan for every feed cuota purchase whose count is known and that no plan covers yet
 * (a hand-entered plan for it is left to the type-aware first-due nudge). Called once the listing's
 * lines are on file: the plan is made over the purchase's own bucket line, which stays on the plan's
 * flow as a conversion leaves it (the line is the movement, the plan the data behind it); a row with
 * no line on file (its line was never written) gets a plan with no line.
 */
export function createPlansForFeedCuotaPurchases(
  accountId: number,
  lines: readonly CcListingLine[],
  feedFile: string | null,
  /**
   * A planned listing's row → the line it was written on (`cards/listingLinePlan.ts`), else null:
   * the row's line is that one (never re-matched), and a plan is looked for by the row's facts only
   * when the row has no line.
   */
  lineOfRow?: (line: CcListingLine) => number | null
): CcFeedPlanCreated[] {
  return withCardLineSession(accountId, "feed cuota plans", () => createPlansInSession(accountId, lines, feedFile, lineOfRow));
}

/**
 * The row's own bucket line: the line the planner wrote it on, or (an unplanned listing) the
 * listing's notion of the same purchase (same day; identical rows are identical purchases, each
 * with its line). `covered`: its line is already under a plan.
 */
function rowBucketLine(
  accountId: number,
  line: CcListingLine,
  used: Set<number>,
  lineOfRow: ((line: CcListingLine) => number | null) | undefined
): { line: CcOpenBucketLine | null; covered: boolean } {
  if (lineOfRow) {
    const id = lineOfRow(line);
    const own = id == null ? undefined : listOpenBucketLines(accountId).find((b) => b.id === id && !b.installment_flag);
    if (!own) return { line: null, covered: false };
    return own.under_plan ? { line: null, covered: true } : { line: own, covered: false };
  }
  const rowLines = listOpenBucketLines(accountId).filter(
    (b) => !used.has(b.id) && !b.installment_flag && bucketLineMatchesFeedLine(b, line, 0)
  );
  const ownLine = rowLines.find((b) => !b.under_plan) ?? null;
  if (rowLines.length > 0 && ownLine == null) {
    used.add(rowLines[0]!.id);
    return { line: null, covered: true };
  }
  return { line: ownLine, covered: false };
}

function createPlansInSession(
  accountId: number,
  lines: readonly CcListingLine[],
  feedFile: string | null,
  lineOfRow: ((line: CcListingLine) => number | null) | undefined
): CcFeedPlanCreated[] {
  const created: CcFeedPlanCreated[] = [];
  const meta = creditCardMasterMetaForAccount(accountId);
  const used = new Set<number>();
  for (const line of lines) {
    const cp = line.cuota_purchase;
    if (!cp || cp.cuota_count == null || line.currency !== "clp") continue; // convention-ok: Chilean cuota products bill in pesos only
    const principal = Math.abs(Math.round(line.amount));
    if (principal <= 0) continue;
    // A line already under a plan is covered.
    const own = rowBucketLine(accountId, line, used, lineOfRow);
    if (own.covered) continue;
    const ownLine = own.line;
    if (ownLine == null && findPlanForOneShotLine(accountId, line.merchant, line.transaction_date, principal, line.currency)) continue;
    if (ownLine != null) used.add(ownLine.id);
    const firstDue = firstCuotaBillingMonth(
      ccIssuerSlugForMasterAccount(accountId),
      cp.kind,
      billingMonthContainingPurchase(accountId, line.transaction_date)
    );
    const plan = db.transaction(() => {
      const p = createManualCcInstallmentPurchase(accountId, {
        purchase_date: line.transaction_date,
        total_amount: principal,
        // The Santander feed's cuota products bill in pesos (a fact of that source).
        currency: line.currency,
        cuotas_totales: cp.cuota_count!,
        merchant: line.merchant,
        card_group: meta.cardGroup,
      }, ownLine != null ? { sourceLineId: ownLine.id } : { piecesOnSupersededLines: "drop" });
      updFirstDue.run(firstDue, p.id);
      insProvenance.run(
        p.id,
        accountId,
        cp.kind,
        cp.count_source === "stamp_tax" ? "stamp_tax" : "feed_type",
        cp.stamp_tax_clp,
        FEED_STAMP_TAX_CURRENCY,
        feedFile
      );
      return p;
    })();
    created.push({
      purchase_id: plan.id,
      merchant: line.merchant,
      purchase_date: line.transaction_date,
      principal_clp: principal,
      cuotas: cp.cuota_count,
      kind: cp.kind,
      first_due_month: firstDue,
      pieces_dropped: plan.pieces_dropped,
    });
  }
  return created;
}

const updKind = db.prepare(`UPDATE cc_statement_lines SET cuota_purchase_kind = ? WHERE id = ?`);

/**
 * Tag the bucket line of each feed cuota purchase no plan covers (count unknown). Same day only —
 * the purchase row keeps its date — and the first untagged match per row. A line under a plan (a
 * converted line stays on its plan's flow) is the plan's line and never tagged. Returns the tagged ids.
 */
export function tagFeedCuotaPurchaseLines(
  accountId: number,
  lines: readonly CcListingLine[],
  /** A planned listing's row → its line (`createPlansForFeedCuotaPurchases`): the tag lands on exactly that line. */
  lineOfRow?: (line: CcListingLine) => number | null
): number[] {
  return withCardLineSession(accountId, "feed cuota tags", () => tagInSession(accountId, lines, lineOfRow));
}

function tagInSession(
  accountId: number,
  lines: readonly CcListingLine[],
  lineOfRow: ((line: CcListingLine) => number | null) | undefined
): number[] {
  const typed = lines.filter((l) => l.cuota_purchase && l.currency === "clp"); // convention-ok: Chilean cuota products bill in pesos only
  if (typed.length === 0) return [];
  const bucket = listOpenBucketLines(accountId);
  const used = new Set<number>();
  const tagged: number[] = [];
  for (const feed of typed) {
    let hit: CcOpenBucketLine | undefined;
    if (lineOfRow) {
      // The row's own line, through the pairing: a plan is its line's (its flow), never its facts.
      const id = lineOfRow(feed);
      hit = id == null ? undefined : bucket.find((b) => b.id === id && !used.has(b.id) && !b.installment_flag && !b.under_plan);
    } else {
      const principal = Math.abs(Math.round(feed.amount));
      if (findPlanForOneShotLine(accountId, feed.merchant, feed.transaction_date, principal, feed.currency)) continue;
      hit = bucket.find((b) => !used.has(b.id) && !b.installment_flag && !b.under_plan && bucketLineMatchesFeedLine(b, feed, 0));
    }
    if (!hit) continue;
    used.add(hit.id);
    if (hit.cuota_purchase_kind === feed.cuota_purchase!.kind) continue;
    updKind.run(feed.cuota_purchase!.kind, hit.id);
    tagged.push(hit.id);
  }
  // A tagged line counts as installment debt: the card-line write it runs in re-syncs.
  if (tagged.length > 0) noteCardLineWritten(accountId);
  return tagged;
}
