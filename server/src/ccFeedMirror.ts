/**
 * Mirror a card listing onto the open buckets (2026-09-26; every card feed since
 * docs/history/listing-restate-plan.md wave 2).
 *
 * A feed returns the card's whole unbilled list on every fetch, so a bucket line of the current
 * cycle that the feed no longer lists is something the bank dropped: a pending authorization it
 * voided, or restated under another name and date. Such lines stayed until the statement's
 * reconcile deleted them — «CONVENIO P.A.T.» 2x.xxx on 03/09/2026, the bank's pending listing of
 * the car insurance it then posted as «SEG AUTO SANTANDER» on 07/09, counted twice in the owed
 * walk for three weeks.
 *
 * Guards, because deleting is the one thing an import must never do by accident:
 *  - only a currency the listing proves complete ({@link feedMirrorCurrencies}): its slide carried
 *    the SALDO INICIAL row, or the bank's own cupo utilizado for it equals the close on record plus
 *    the listed rows to the cent — the bank's identity the cupo check judges by (a failed Dólares
 *    tab must not read as «every USD purchase vanished»; 2026-10-19 the dollar slide listed all 20
 *    rows but no SALDO INICIAL, and the row-only rule left a restated pending authorization
 *    counted twice, which the cupo check then flagged),
 *  - only lines dated on/after the latest close (the current cycle; the closed cycle's lines are
 *    its evidence until the statement arrives),
 *  - never payments / divisas abonos (a payment planted from a bank receipt precedes the feed),
 *  - a receipt's planted charge the bank may still list (`MATCH_WINDOWS.planted_charge` after its
 *    day: a Saturday boleta listed on Monday) is never annulled as dropped ({@link plantedChargeMayStillBeListed}),
 *  - «listed» is the listing line planner's pairing (`cards/listingLinePlan.ts`): the lines no row
 *    stands for are exactly the ones it left unpaired,
 *  - more than {@link MIRROR_MAX_DELETIONS} lines on one card throws with the list instead of
 *    deleting — a feed that lost half its rows is a scraper failure, not a day of voids.
 */
import type { CardLinePlan } from "./cards/lineWriteSession.js";
import { merchantsSame } from "./cards/purchases.js";
import {
  bucketLinePurchaseIso,
  listingLineAmount,
  listingLineCurrency,
  listOpenBucketLines,
  type CcOpenBucketLine,
} from "./ccFeedCuotaPurchases.js";
import { dayWithinWindow, daysBetweenIso } from "nw-tracker-contracts";
import { compareArrival, flowArrival, type FlowArrival } from "./flows/flowFirstSeen.js";
import { isCardPaymentLine } from "./ccPaymentLines.js";
import type { CcListingLine } from "./ccWebPasteParse.js";
import { isHomeCurrency, roundToCurrency } from "./displayUnits.js";
import { legacyAmountSlots } from "./cards/statementStorage.js";
import { sameCoin } from "./matching/money.js";
import { MATCH_WINDOWS } from "./matching/windows.js";

export const MIRROR_MAX_DELETIONS = 12;

export type CcFeedMirrorRemoved = {
  id: number;
  date: string;
  merchant: string | null;
  /** The line's amount in its own currency. */
  amount: number | null;
  currency: string;
  /**
   * The same amount in the report's peso / dollar keys (null for a line in any other currency).
   * Kept by name: the ingest contract's `removed_by_mirror` fields (`cardUnbilledMovements.ts`),
   * a wire format the feeder prints.
   */
  amount_clp: number | null;
  amount_usd: number | null;
};

/** How a currency's listing was proved complete, so its missing lines may be removed. */
export type FeedMirrorCurrencyProof = "saldo_inicial" | "cupo_identity";

/** What proved each mirrored currency's listing complete, by currency code. */
export type FeedMirrorProof = Readonly<Record<string, FeedMirrorCurrencyProof>>;

/** An unlisted line kept as an annulled purchase (`ccAnnulledPurchases.ts`) instead of deleted. */
export type CcFeedMirrorAnnulled = CcFeedMirrorRemoved & {
  /** The `cc_annulled_purchases` row written for it. */
  annulled_purchase_id: number;
  basis: "feed_drop" | "cupo_gap";
};

export type CcFeedMirrorResult = {
  window_start: string;
  currencies: string[];
  /** Per mirrored currency, what proved its listing complete. */
  proof: FeedMirrorProof;
  /** Restatements deleted: the bank re-listed the purchase under another amount, name or date. */
  removed: CcFeedMirrorRemoved[];
  /** Lines the bank dropped without restating them: kept as purchase + annulment. */
  annulled: CcFeedMirrorAnnulled[];
};

/**
 * The currencies whose listing is complete, and why (pure). A currency is complete when its slide
 * stated the close's SALDO INICIAL, or when the bank's own cupo utilizado for it, read in the same
 * session, equals the close on record plus every listed row (debt-positive) to the cent: that is
 * the bank's identity for a card's utilizado, so a listing that reproduces it lists everything the
 * bank counts. Neither holds for a tab that failed to render, and the CLP identity rarely holds
 * while cuota plans are outstanding (utilizado carries their remainder), so pesos usually keep the
 * SALDO INICIAL rule.
 */
export function feedMirrorCurrencies(opts: {
  /** Currencies whose slide carried the SALDO INICIAL row. */
  stated: ReadonlySet<string>;
  /** The close on record for the card (the listing's, or the latest recorded), with its billed total per currency. */
  closeOnRecord: { saldo_inicial: Readonly<Record<string, number | null>> } | null;
  /** Every listed row, debt-positive, as the feeder sent it. */
  lines: readonly { currency: string; amount: number }[];
  /** The bank's cupo utilizado per currency, from the same session's product summary. */
  bankUsed: Readonly<Record<string, number>>;
}): FeedMirrorProof {
  const proof: Record<string, FeedMirrorCurrencyProof> = {};
  // Every currency either side names: a slide that stated its close, or a cupo the bank reported.
  for (const currency of [...new Set([...opts.stated, ...Object.keys(opts.bankUsed)])].sort()) {
    if (opts.stated.has(currency)) {
      proof[currency] = "saldo_inicial";
      continue;
    }
    const saldoInicial = opts.closeOnRecord?.saldo_inicial[currency];
    const used = opts.bankUsed[currency];
    if (saldoInicial == null || used == null) continue;
    // Each figure to the currency's coin, then their sum against the bank's, to the coin.
    const listed = opts.lines
      .filter((l) => l.currency === currency)
      .reduce((sum, l) => sum + roundToCurrency(l.amount, currency), 0);
    if (sameCoin(roundToCurrency(saldoInicial, currency) + listed, used, currency)) {
      proof[currency] = "cupo_identity";
    }
  }
  return proof;
}

/**
 * The mirrored window's bucket lines against the listing (read-only): the lines no row accounts
 * for, and for each row that accounts for one, that line (`listedAs`: the row's own line on file).
 */
export function pairBucketWithFeed(
  accountId: number,
  opts: {
    windowStartIso: string;
    currencies: ReadonlySet<string>;
    feedLines: readonly CcListingLine[];
    /**
     * The listing's row → the line it stands on (`cards/listingLinePlan.ts`: restated, inserted, a
     * planted charge it was skipped for): the pairing is the planner's, never re-matched, so the
     * lines no row took are exactly the ones the planner left unpaired.
     */
    rowLines: ReadonlyMap<CcListingLine, number>;
  }
): { unlisted: CcOpenBucketLine[]; listedAs: Map<CcListingLine, CcOpenBucketLine> } {
  const bucket = listOpenBucketLines(accountId);
  const candidates = bucket.filter((line) => {
    if (line.installment_flag) return false;
    // The lines of the proven currencies' buckets.
    if (!opts.currencies.has(line.bucket_currency)) return false;
    if (isCardPaymentLine(line)) return false;
    const iso = bucketLinePurchaseIso(line);
    return iso != null && iso >= opts.windowStartIso;
  });
  const feed = opts.feedLines.filter((f) => opts.currencies.has(f.currency));
  const byId = new Map(bucket.map((l) => [l.id, l]));
  const listedAs = new Map<CcListingLine, CcOpenBucketLine>();
  for (const f of feed) {
    const id = opts.rowLines.get(f);
    const line = id == null ? undefined : byId.get(id);
    if (line) listedAs.set(f, line);
  }
  const listedIds = new Set([...listedAs.values()].map((l) => l.id));
  // A line under a cuota plan (converted to cuotas, on the plan's flow) is the plan's purchase: the
  // listing dropping it annuls or restates nothing, the plan bills it.
  return { unlisted: candidates.filter((line) => !listedIds.has(line.id) && !line.under_plan), listedAs };
}

/**
 * What an unlisted line became (pure), tested in this order:
 *  - `restatement`: the listing has a row of the same currency and amount within the window that
 *    is not the line's own same-day, same-merchant duplicate — the bank restated the purchase under
 *    another name («CONVENIO P.A.T.» → «SEG AUTO SANTANDER») or a day later (pending → posted).
 *    Every such row is also paired to a bucket line of its own (the import inserted it), so «no
 *    other line accounts for it» cannot be asked literally; the same-day same-merchant row is the
 *    one that does NOT count, because it is a genuine twin purchase (one of two identical
 *    purchases voided). Each row restates at most one line;
 *  - `re_settlement`: no row restates it, but a row whose paired line ARRIVED AFTER the unlisted line
 *    has the same currency, a matching merchant and ANOTHER amount within
 *    `MATCH_WINDOWS.feed_mirror` days — a pre-authorization that settled. A row whose line arrived
 *    before the unlisted one is another purchase the app already accounted for (an earlier buy at
 *    the same shop), so it never makes a line a re-settlement; and the order matters: a receipt's
 *    line the bank listed under its acquirer's name stays a restatement (and carries its flow) even
 *    when the shop has another row at another amount in the window;
 *  - `credit`: not a charge (a pasted credit or payment) — there is no purchase to keep, deleted;
 *  - `dropped`: none of those — the bank voided the purchase.
 * A restatement one row stands for folds into that row's line, other restatements are deleted;
 * dropped lines are annulled.
 *
 * **Arrival order, not «this import»** (`lineArrivedAfter`): a row can restate or re-settle an
 * unlisted line only when its paired line arrived after that line, so the verdict is the same
 * whichever import writes the settled row (a pre-authorization dropped an hour after its
 * settlement row was written is still a re-settlement), and a voided line never carries its flow
 * onto an unrelated purchase that was on file long before. A row with no paired line is no
 * candidate.
 *
 * `listedAs` names the listed row a restated line became, when the listing leaves no doubt: the
 * one free row of its amount in the window. The line then folds into that row's own line on file
 * (`planOpenBucketMirror`: the earlier arrival's assignments win), so what the app knew of the
 * purchase — when it first arrived, its category, note, big group — stays with it. Two candidate
 * rows name none (the line is deleted as before), and a re-settlement never folds: the other amount
 * may be another purchase at the same shop, and pieces filed on the old amount would not fit the new one.
 */
export type UnlistedLineKind = "re_settlement" | "restatement" | "credit" | "dropped";

export function classifyUnlistedLines(
  unlisted: readonly CcOpenBucketLine[],
  feedLines: readonly CcListingLine[],
  order: {
    /** The bucket line each listing row is paired with (`pairBucketWithFeed`). */
    listedAs: ReadonlyMap<CcListingLine, CcOpenBucketLine>;
    /** Whether the first line arrived after the second ({@link lineArrivedAfter}). */
    arrivedAfter: (line: CcOpenBucketLine, other: CcOpenBucketLine) => boolean;
  }
): { line: CcOpenBucketLine; kind: UnlistedLineKind; listedAs?: CcListingLine }[] {
  const window = MATCH_WINDOWS.feed_mirror.daysAfter;
  const taken = new Set<number>();
  return unlisted.map((line) => {
    const iso = bucketLinePurchaseIso(line);
    const currency = listingLineCurrency(line);
    const own = listingLineAmount(line) ?? 0;
    if (!own || own < 0) {
      return { line, kind: "credit" as const };
    }
    const amount = Math.abs(own);
    const sameAmount = (f: CcListingLine): boolean => sameCoin(Math.abs(f.amount), amount, currency);
    const nearIdx: number[] = [];
    feedLines.forEach((f, i) => {
      if (f.currency === currency && iso != null && Math.abs(daysBetweenIso(iso, f.transaction_date)) <= window) nearIdx.push(i);
    });
    const newer = (f: CcListingLine): boolean => {
      const paired = order.listedAs.get(f);
      return paired != null && paired.id !== line.id && order.arrivedAfter(paired, line);
    };
    const restating = nearIdx.filter((i) => {
      const f = feedLines[i]!;
      return !taken.has(i) && newer(f) && sameAmount(f) && !(f.transaction_date === iso && merchantsSame(line.merchant, f.merchant));
    });
    const hit = restating[0];
    if (hit != null) {
      taken.add(hit);
      return restating.length === 1
        ? { line, kind: "restatement" as const, listedAs: feedLines[hit]! }
        : { line, kind: "restatement" as const };
    }
    if (nearIdx.some((i) => newer(feedLines[i]!) && !sameAmount(feedLines[i]!) && merchantsSame(line.merchant, feedLines[i]!.merchant))) {
      return { line, kind: "re_settlement" as const };
    }
    return { line, kind: "dropped" as const };
  });
}

export function mirrorRemovedRow(l: CcOpenBucketLine): CcFeedMirrorRemoved {
  // The report's two slots are an ingest contract field: a third currency reads NULL in both.
  const report = legacyAmountSlots({ amount: l.amount, currency: l.currency }, null);
  return {
    id: l.id,
    date: bucketLinePurchaseIso(l) ?? String(l.transaction_date ?? ""),
    merchant: l.merchant,
    amount: listingLineAmount(l),
    currency: listingLineCurrency(l),
    amount_clp: report.amount_clp,
    amount_usd: report.amount_usd,
  };
}

/**
 * A receipt's planted charge (a grocery boleta, a lender receipt) the listing does not show, still
 * inside the days the bank may list it after its day (`MATCH_WINDOWS.planted_charge`: a Saturday
 * boleta listed on Monday): not dropped, the bank has not listed it yet. The receipt arrives before
 * the bank counts the charge, so its absence proves nothing until the window passes.
 */
export function plantedChargeMayStillBeListed(line: CcOpenBucketLine, listedOnIso: string): boolean {
  const iso = bucketLinePurchaseIso(line);
  return line.planted_charge === 1 && iso != null && dayWithinWindow(iso, listedOnIso, MATCH_WINDOWS.planted_charge);
}

/** More lines than {@link MIRROR_MAX_DELETIONS} throws with the list: a lost feed is no day of voids. */
export function assertMirrorWithinLimit(accountId: number, windowStartIso: string, lines: readonly CcOpenBucketLine[]): void {
  if (lines.length <= MIRROR_MAX_DELETIONS) return;
  throw new Error(
    `Account ${accountId}: the card feed no longer lists ${lines.length} open-bucket lines dated from ` +
      `${windowStartIso} — more than ${MIRROR_MAX_DELETIONS}, so nothing was removed. A feed that ` +
      `lost this many rows is more likely a fetch failure than voided authorizations: ` +
      lines
        .map((l) => {
          const r = mirrorRemovedRow(l);
          return `${r.date} ${r.merchant} ${isHomeCurrency(r.currency) ? r.amount : `${r.currency.toUpperCase()} ${r.amount}`}`;
        })
        .join("; ")
  );
}

/**
 * Whether one bucket line arrived after another (the order the app first saw them, which a restate
 * keeps): the arrival stamps of their flows (`flow_first_seen`: day, time, write order; a flow on
 * file before the stamps counts as older than any stamp), and when the stamps cannot tell them
 * apart (both unstamped, or the same stamp) the line id (a restate keeps its id, so a higher id is the
 * later insert; ids are not AUTOINCREMENT, so this is only the last resort). Reads each line's flow once.
 */
export function lineArrivedAfter(lines: readonly CcOpenBucketLine[]): (line: CcOpenBucketLine, other: CcOpenBucketLine) => boolean {
  const arrivals = new Map<number, FlowArrival>();
  const arrivalOf = (l: CcOpenBucketLine): FlowArrival => {
    let a = arrivals.get(l.id);
    if (!a) {
      a = l.flow_id == null ? { kind: "before_stamps" } : flowArrival(l.flow_id);
      arrivals.set(l.id, a);
    }
    return a;
  };
  for (const l of lines) arrivalOf(l);
  return (line, other) => {
    const byStamp = compareArrival(arrivalOf(line), arrivalOf(other));
    return byStamp !== 0 ? byStamp > 0 : line.id > other.id;
  };
}

/**
 * The lines the bank dropped from its listing (read-only planner): the lines to annul (`toAnnul`;
 * the caller writes the annulments and applies the plan in one card-line write) and the plan for the
 * rest. More than {@link MIRROR_MAX_DELETIONS} lines in all throws.
 *
 * A line the listing restates under exactly one other row — a second copy of the purchase that row's
 * line already stands for — folds into that row's line (`plan.fold` → `foldCardLineFlowInto`: the
 * earlier arrival's assignments win, its arrival stays), each row's line taking one folded line at
 * most: a boleta's line («EXPRESS ALERCE») the bank listed under its acquirer's name («SUPERMERCADO
 * PLAZA ALERCE LTDA.») keeps the arrival the app first saw. The planner pairs such a row with the line
 * itself in a proved currency (pass 5), so a fold here is what it could not pair one to one. A
 * re-settled line (the same shop at another amount), a credit, or a restatement two rows could stand
 * for is deleted with nothing carried (`plan.deleteLineIds`).
 */
export function planOpenBucketMirror(
  accountId: number,
  opts: {
    windowStartIso: string;
    proof: FeedMirrorProof;
    feedLines: readonly CcListingLine[];
    /** The listing's Chile day: a receipt's line it does not list yet may still be listed ({@link plantedChargeMayStillBeListed}). */
    listedOnIso: string;
    /** The listing's row → its line (`pairBucketWithFeed`). */
    rowLines: ReadonlyMap<CcListingLine, number>;
  }
): { result: CcFeedMirrorResult; plan: CardLinePlan; toAnnul: CcOpenBucketLine[] } {
  const currencies = new Set(Object.keys(opts.proof));
  const { unlisted, listedAs } = pairBucketWithFeed(accountId, {
    windowStartIso: opts.windowStartIso,
    currencies,
    feedLines: opts.feedLines,
    rowLines: opts.rowLines,
  });
  assertMirrorWithinLimit(accountId, opts.windowStartIso, unlisted);
  const classified = classifyUnlistedLines(unlisted, opts.feedLines, {
    listedAs,
    arrivedAfter: lineArrivedAfter([...unlisted, ...listedAs.values()]),
  });
  const restated = classified.filter((c) => c.kind !== "dropped").map((c) => c.line);
  const fold: { fromLineId: number; intoLineId: number }[] = [];
  const foldedInto = new Set<number>();
  for (const c of classified) {
    const onto = c.listedAs ? listedAs.get(c.listedAs) : undefined;
    if (!onto || foldedInto.has(onto.id)) continue;
    foldedInto.add(onto.id);
    fold.push({ fromLineId: c.line.id, intoLineId: onto.id });
  }
  const folding = new Set(fold.map((f) => f.fromLineId));
  // A receipt's line the bank has not listed yet, inside the days it may still list it, is kept as it is.
  const waiting = classified.filter((c) => c.kind === "dropped" && plantedChargeMayStillBeListed(c.line, opts.listedOnIso)).map((c) => c.line);
  const toAnnul = classified.filter((c) => c.kind === "dropped" && !waiting.includes(c.line)).map((c) => c.line);
  const result: CcFeedMirrorResult = {
    window_start: opts.windowStartIso,
    currencies: [...currencies].sort(),
    proof: opts.proof,
    removed: restated.map(mirrorRemovedRow),
    annulled: [],
  };
  return { result, plan: { deleteLineIds: restated.filter((l) => !folding.has(l.id)).map((l) => l.id), fold }, toAnnul };
}
