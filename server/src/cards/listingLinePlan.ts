/**
 * The card listing-line planner (pure; the rule: `docs/history/listing-restate-plan.md` «Design»).
 *
 * A listing (the card feed today; every `insertLines` writer from wave 2) is the bank's whole
 * unbilled list. Before anything is written, the planner says which line each listing row ends on:
 *
 *  - `restate`: a line on file is that row's purchase — it keeps its id, flow and arrival stamp and
 *    takes the row's wording, day, amount, type and key (`restateCardLineRow`);
 *  - `insert`: no purchase on file is that row — a new line, stamped as an arrival (and, when the row
 *    is the re-listing of a standing annulment, the annulment's flow is handed to it afterwards);
 *  - `skip`: the row writes nothing, for a named reason (a repeat inside the listing, a statement line
 *    already holds it, a cuota plan on file is its purchase, a planted charge is its purchase, a hand
 *    paste's cut row over a line holding the full name).
 *
 * **Pairing passes**, in this order; each claims on both sides (a row ends on one line, a line takes
 * one row):
 *
 *  0. a repeat inside the listing, and a row the listing shows twice (`listed_twice` on the input: a
 *     second row of one purchase under another name, which the bank's cupo counts once;
 *     `listedTwiceCandidates`), write nothing;
 *  1. exact key (the row's one-shot key, `#dupN` by occurrence) over every line of the card — a
 *     statement line holding it makes the row a `statement_line` skip; every exact-key holder is
 *     claimed before any fuzzy pass runs; 1b. an annulment undone by hand: its own row is the
 *     annulment's purchase before any fuzzy pass (a twin's line never holds it);
 *  2. lines under a cuota plan ↔ rows typed as cuota purchases (same currency and amount, matching
 *     merchant, nearest day first within the restate window);
 *  3. the same purchase reworded: same currency and amount, matching merchant (equal, the 15-character
 *     cut, a pending authorization's short name on its day), the same listing type first, then any
 *     type; nearest day first; then a peso row a statement line already holds (same day, amount and
 *     merchant: the old fuzzy duplicate) is a `statement_line` skip, and so is a planted payment whose
 *     payment line a statement on file already holds, under any wording (one line, one payment: the
 *     card's other payments of that money take their lines first), or whose payment it states only in
 *     its header (`statement_header`);
 *  4. a planted charge's later listing (`planted_charge` skip; the planted line stays as planted), a
 *     standing annulment the row re-lists (the row is inserted and settles it), a cuota plan on
 *     file whose facts the row repeats (`plan_on_file` skip; only a plan whose own line no row of this
 *     listing took), a planted payment the bank lists in its own wording (the planted line restated;
 *     the bank's row already on its own payment line: the planted line folded into it),
 *     and an automatic charge's pending listing whose posted row the listing shows (the pending line
 *     restated as the posted row, or folded into the posted row's line when both are on file; a
 *     pending row beside its posted row is a `recurring_pending` skip);
 *  5. only in a currency the listing proves complete: the same amount under another name
 *     (`restatement`).
 *
 * **The same shop at another amount is never restated.** A row at another amount than the shop's
 * line may be a pre-authorization that settled, or the line voided beside a new purchase at the same
 * shop; the listing cannot tell them apart, and restating a voided purchase onto a new one would keep
 * the new purchase from ever arriving. Such a line is left unpaired and the row inserted (an
 * arrival): in a proved currency the mirror's `re_settlement` verdict removes the line (its flow
 * retired), as before the planner.
 *
 * Identical rows and identical lines form equivalence classes (same currency, amount, merchant text,
 * day, type and role; a line also by whether it is a plan's line) that pair in order within a class —
 * interchangeable, not ambiguous. Between classes a pass pairs only when the choice is mutual and
 * unique (`mutual_unique`), with one widening: identical rows that fit several line classes no other
 * row class wants, no more lines than rows, take them all (rows in print order, lines in id order —
 * the rows being identical, which row takes which line does not matter; a plan's line, a tagged or a
 * split one included). Anything else is real ambiguity, which pairs nothing — the rows are inserted,
 * the lines stay for the mirror — and is reported. Never a guess, never a failure of the import.
 *
 * A writer that never restates (`restates: false`: a planted charge or payment, an annulment undone
 * by hand) turns every pairing with a line on file into a `held_by_line` skip: the line on file
 * keeps the bank's wording. Its reworded pass reaches only lines of the row's own day (a receipt for
 * a second purchase of the shop's money days later is another purchase), and it takes no planted
 * charge (pass 4a is the bank's later listing of one).
 *
 * Then {@link assertListingLinePlanInvariant} holds the plan to the rule (row side, line side,
 * nothing claimed twice); a violation throws, writing nothing: it can only be a planner bug.
 */
import { daysBetweenIso, dayWithinWindow, isWebPasteCutOf, normalizeMerchantText } from "nw-tracker-contracts";
import { findPlanAmong, merchantsMatchForCrossDedupe, merchantsSame, type CardPlanForMatching } from "./purchases.js";
import { isPendingAuthorizationOf } from "../ccTruncatedMerchantDedupe.js";
import { sameCoin } from "../matching/money.js";
import { pairOneToOne } from "../matching/pairing.js";
import { isPaymentLikeCreditMerchant, plantedPaymentFits } from "../ccPlantedPayments.js";
import { fuzzyDuplicateScanCovers } from "./fuzzyDuplicateScan.js";

// ── input ────────────────────────────────────────────────────────────────────────────────────────

/** What a listing row is: a charge (a purchase), a credit or payment, a plan's prepayment. */
export type ListingRowRole = "charge" | "credit" | "prepayment";

/** One listing row, as the import would write it (stored amount, debt-positive). */
export type ListingPlanRow = {
  /** The row's one-shot key (`webPasteListingDedupeKeys`, `#dupN` by occurrence): its identity. */
  key: string;
  /** Every key a line on file may hold it by (the batch keys the import computes). */
  keys: readonly string[];
  /** Its bucket's statement key (`cardStatementKey`). */
  statement_key: string;
  /** Its bucket's billing month. */
  bucket_month: string;
  currency: string;
  amount: number;
  merchant: string;
  /** Its ISO day. */
  date: string;
  /** The listing type: `cuota_comercio` / `precio_contado` for a cuota-typed row, else null (a plain row). */
  type: string | null;
  role: ListingRowRole;
  /** Every key already taken by an earlier row of its bucket: the import drops it as a repeat. */
  repeat: boolean;
  /** A credit whose wording pays the card (`isPaymentLikeCreditMerchant`): it may be a planted payment's bank listing. */
  payment_like: boolean;
};

/** What a line on file is to the planner. */
export type ListingLineRole = "charge" | "credit" | "prepayment" | "planted_charge" | "planted_payment";

/** A card line on file the listing can relate to. */
export type ListingPlanFileLine = {
  id: number;
  statement_id: number;
  /** An open listing bucket's line, or a closed document's (a statement — PDF, JSON — or an older paste): only an open bucket's line is restated. */
  source: "listing" | "statement";
  /** Its bucket's billing month (listing lines), else null. */
  bucket_month: string | null;
  /** An open bucket line of the listing's window (not stale, on/after the window start): fuzzy passes read only these. */
  in_window: boolean;
  dedupe_key: string | null;
  currency: string;
  amount: number;
  merchant: string | null;
  /** Its ISO purchase day, null when unreadable. */
  date: string | null;
  /** Its listing type (the stored cuota tag, else the type its raw text names), else null. */
  type: string | null;
  role: ListingLineRole;
  /** On a cuota plan's flow: the plan's line. */
  under_plan: boolean;
  installment: boolean;
  /** A planted payment's registration (`cc_planted_payment_lines`: what was paid, and when), else null. */
  planted_payment: { currency: string; amount: number; paid_on: string } | null;
};

/** What the recurring-pending rule reads of a row or a line: a peso charge with its day. */
export type ListingRecurringFacts = { merchant: string | null; currency: string; amount: number; date: string };

/** A standing annulment (`cc_annulled_purchases`) a row may re-list. */
export type ListingPlanAnnulment = { id: number; currency: string; amount: number; merchant: string; purchase_date: string };

/** A payment of the card the app knows: what was paid (positive, in the debt's currency) and when. */
export type ListingPlanPayment = { currency: string; amount: number; paid_on: string };

export type ListingLinePlanInput = {
  account_id: number;
  /** The listing's rows, in print order. */
  rows: readonly ListingPlanRow[];
  lines: readonly ListingPlanFileLine[];
  /** The card's plans as the line matchers read them (`listPlansForLineMatching`: with `own_line_ids`). */
  plans: readonly CardPlanForMatching[];
  annulments: readonly ListingPlanAnnulment[];
  /** The currencies the listing proves complete (pass 5 runs only in these). */
  proved_currencies: ReadonlySet<string>;
  /** Days a restated row may be from its line (the feed mirror's window). */
  window_days: number;
  /** A planted charge's later listing: days after the planted day. */
  planted_window: { daysBefore: number; daysAfter: number };
  /**
   * The card's other payments on file of the money a row being planted pays (pass 3c): each already
   * has, or will have, a payment line of its own, so a statement line it fits is not the row's.
   */
  other_payments: readonly ListingPlanPayment[];
  /**
   * The payments the card's statements print only in their header, with no line of their own (pass
   * 3c): a planted payment one of them states is on file, though no line holds it.
   */
  header_payments: readonly ListingPlanPayment[];
  /** A hand paste: a row cut at 15 characters never restates a line holding the full name. */
  paste: boolean;
  /**
   * False for a writer that never restates a line on file (a planted charge or payment, an
   * annulment undone by hand): a row a line on file already stands for is a named skip
   * (`held_by_line`), the bank's line keeping its wording. Such a writer pairs no planted payment
   * and no recurring pending listing either (those are the bank's listing's to settle).
   */
  restates: boolean;
  /**
   * An annulment undone by hand: the row it re-lists (its key) and the annulment. That row is the
   * annulment's purchase before any fuzzy pass runs (pass 1b), so a twin's line on file never holds
   * it; null for every other writer.
   */
  relist: { row_key: string; annulment_id: number } | null;
  /**
   * An automatic declared payment listed first under one of its names and posted under another
   * (`ccRecurringPendingLines.ts`): the entry's name when `pending` is the pending listing of
   * `posted`, else null. Null: no entry can say so.
   */
  recurring_pending: ((pending: ListingRecurringFacts, posted: ListingRecurringFacts) => string | null) | null;
  /**
   * Rows the listing shows twice: a second row of one purchase under another name, which the bank's
   * own cupo counts once (`listedTwiceCandidates`, decided by `insertLines` against the listing's cupo
   * identity). Each is a `listed_twice` skip before any pass runs. Unset: none.
   */
  listed_twice?: ReadonlySet<string>;
};

// ── output ───────────────────────────────────────────────────────────────────────────────────────

export type ListingRestateRule = "exact_key" | "plan_line" | "reworded" | "planted_payment" | "recurring_pending" | "restatement";
export type ListingSkipReason =
  | "repeat"
  | "statement_line"
  /** A payment being planted that a statement on file states in its header, on no line. */
  | "statement_header"
  | "plan_on_file"
  | "planted_charge"
  | "paste_cut_of_fuller"
  /** A writer that never restates: a line on file already stands for the row. */
  | "held_by_line"
  /** The pending listing of an automatic charge whose posted row this listing also shows: one line stands for both. */
  | "recurring_pending"
  /** A second row of one purchase under another name, which the bank's cupo counts once (`listed_twice` on the input). */
  | "listed_twice";

export type ListingRowOutcome =
  | {
      kind: "restate";
      row_key: string;
      line_id: number;
      rule: ListingRestateRule;
      /** The line stays on its own statement (a later bucket than the row's): null moves it to the row's bucket. */
      keep_statement_id: number | null;
    }
  | { kind: "insert"; row_key: string; annulment_id: number | null }
  | {
      kind: "skip";
      row_key: string;
      reason: ListingSkipReason;
      /** The line that holds the row (statement line, planted charge, the fuller line). */
      line_id: number | null;
      /** The plan the row is the purchase of (`plan_on_file`). */
      plan_id: number | null;
      /** A standing annulment the row re-lists, settled onto the plan (`plan_on_file`). */
      annulment_id: number | null;
    };

export type ListingPlanAmbiguity = {
  pass: "plan_line" | "reworded" | "planted_charge" | "annulment" | "planted_payment" | "recurring_pending" | "restatement";
  row_keys: string[];
  line_ids: number[];
};

export type ListingLinePlan = {
  /** One outcome per input row, in the input's order. */
  rows: ListingRowOutcome[];
  ambiguous: ListingPlanAmbiguity[];
  /** In-window lines no row took (the mirror's to judge in a proved currency, kept otherwise). */
  unpaired_line_ids: number[];
  /**
   * Stored lines that are a second copy of a row's line, folded into it after the rows are written
   * (`foldCardLineFlowInto`: the earlier arrival's assignments win): an automatic charge's pending
   * listing whose posted row stands on a line of its own.
   */
  folds: {
    from_line_id: number;
    into_line_id: number;
    /** An automatic charge's pending listing (`entry`: the declared entry's name), or a planted payment the bank listed before it was planted (`entry` null). */
    reason: "recurring_pending" | "planted_payment";
    entry: string | null;
  }[];
  /**
   * Every pending listing the recurring rule settled: restated as the posted row, folded into its
   * line, or its row skipped; `left_plan_line` when the posted row's line is a cuota plan's (nothing
   * folds into a plan's line, both lines stay, reported).
   */
  recurring: {
    entry: string;
    pending_line_id: number | null;
    pending_row_key: string | null;
    posted_row_key: string;
    outcome: "restated" | "folded" | "row_skipped" | "left_plan_line";
  }[];
  /**
   * In a currency the listing does not prove complete: an inserted row beside unpaired in-window
   * lines of its amount under another name — what the cross-name pass would have weighed. Reported
   * only: without a merchant link and without proof, nothing pairs.
   */
  unproved_same_amount: { row_key: string; line_ids: number[] }[];
};

// ── pairing helpers ──────────────────────────────────────────────────────────────────────────────

const norm = (m: string | null | undefined): string => normalizeMerchantText(m);

function rowClass(r: ListingPlanRow): string {
  return [r.currency, r.amount, norm(r.merchant), r.date, r.type ?? "", r.role].join("\t");
}

function lineClass(l: ListingPlanFileLine): string {
  return [l.currency, l.amount, norm(l.merchant), l.date ?? "", l.type ?? "", l.role, l.under_plan ? 1 : 0].join("\t");
}

function groupBy<T>(items: readonly T[], key: (t: T) => string): T[][] {
  const out = new Map<string, T[]>();
  for (const t of items) {
    const k = key(t);
    const g = out.get(k);
    if (g) g.push(t);
    else out.set(k, [t]);
  }
  return [...out.values()];
}

/**
 * One tier of a pass: rows and lines collapsed into classes of interchangeable members; a row class
 * pairs with its line class when each is the other's only acceptable class (`mutual_unique`), its
 * members zipped in order (rows in print order, lines in the given order — id order). A row class
 * that fits several line classes, each wanted by it alone, with no more lines in all than rows,
 * takes every one of those lines the same way: its rows are identical, so which row takes which line
 * does not matter. Anything else that fits is ambiguous.
 */
export function pairInterchangeable<R, L>(
  rows: readonly R[],
  lines: readonly L[],
  accepts: (r: R, l: L) => boolean,
  classOf: { row: (r: R) => string; line: (l: L) => string }
): { pairs: [R, L][]; ambiguous: { rows: R[]; lines: L[] }[] } {
  const rowClasses = groupBy(rows, classOf.row);
  const lineClasses = groupBy(lines, classOf.line);
  const fits = rowClasses.map((rc) => lineClasses.filter((lc) => accepts(rc[0]!, lc[0]!)));
  const wanted = new Map<L[], number>();
  for (const f of fits) for (const lc of f) wanted.set(lc, (wanted.get(lc) ?? 0) + 1);
  const lineOrder = new Map(lines.map((l, i) => [l, i]));
  const pairs: [R, L][] = [];
  const ambiguous: { rows: R[]; lines: L[] }[] = [];
  rowClasses.forEach((rc, i) => {
    const f = fits[i]!;
    if (f.length === 0) return;
    const fitting = f.flat().sort((a, b) => lineOrder.get(a)! - lineOrder.get(b)!);
    const own = f.every((lc) => wanted.get(lc) === 1);
    if (!own || (f.length > 1 && fitting.length > rc.length)) {
      ambiguous.push({ rows: rc, lines: fitting });
      return;
    }
    for (let k = 0; k < Math.min(rc.length, fitting.length); k++) pairs.push([rc[k]!, fitting[k]!]);
  });
  return { pairs, ambiguous };
}

/** Whether two merchant texts name one shop as listings render it: equal, the 15-character cut, the stem rule; a pending authorization's short name on its own day. */
export function listingMerchantsMatch(a: string | null, b: string | null, sameDay: boolean): boolean {
  if (merchantsSame(a, b)) return true;
  return sameDay && (isPendingAuthorizationOf(a ?? "", b ?? "") || isPendingAuthorizationOf(b ?? "", a ?? ""));
}

const gapDays = (r: ListingPlanRow, l: { date: string | null }): number | null =>
  l.date == null ? null : Math.abs(daysBetweenIso(l.date, r.date));

// ── the planner ──────────────────────────────────────────────────────────────────────────────────

export function planListingLines(input: ListingLinePlanInput): ListingLinePlan {
  const W = input.window_days;
  const outcome = new Map<ListingPlanRow, ListingRowOutcome>();
  const claimed = new Set<number>();
  const blockedRows = new Set<ListingPlanRow>();
  const blockedLines = new Set<number>();
  const ambiguous: ListingPlanAmbiguity[] = [];
  const annulmentOf = new Map<ListingPlanRow, number>();

  const free = (r: ListingPlanRow) => !outcome.has(r) && !blockedRows.has(r);
  const freeLine = (l: ListingPlanFileLine) => !claimed.has(l.id) && !blockedLines.has(l.id);
  const keepStatement = (r: ListingPlanRow, l: ListingPlanFileLine): number | null =>
    l.bucket_month != null && l.bucket_month > r.bucket_month ? l.statement_id : null;

  const restate = (r: ListingPlanRow, l: ListingPlanFileLine, rule: ListingRestateRule): void => {
    claimed.add(l.id);
    if (!input.restates) {
      outcome.set(r, { kind: "skip", row_key: r.key, reason: "held_by_line", line_id: l.id, plan_id: null, annulment_id: null });
      return;
    }
    if (input.paste && rule !== "exact_key" && isWebPasteCutOf(norm(r.merchant), norm(l.merchant))) {
      outcome.set(r, { kind: "skip", row_key: r.key, reason: "paste_cut_of_fuller", line_id: l.id, plan_id: null, annulment_id: null });
      return;
    }
    outcome.set(r, { kind: "restate", row_key: r.key, line_id: l.id, rule, keep_statement_id: keepStatement(r, l) });
  };
  const skip = (r: ListingPlanRow, reason: ListingSkipReason, lineId: number | null, planId: number | null = null): void => {
    if (lineId != null) claimed.add(lineId);
    outcome.set(r, { kind: "skip", row_key: r.key, reason, line_id: lineId, plan_id: planId, annulment_id: annulmentOf.get(r) ?? null });
  };
  const block = (pass: ListingPlanAmbiguity["pass"], a: { rows: ListingPlanRow[]; lines: { id: number }[] }): void => {
    for (const r of a.rows) blockedRows.add(r);
    for (const l of a.lines) blockedLines.add(l.id);
    ambiguous.push({ pass, row_keys: a.rows.map((r) => r.key), line_ids: a.lines.map((l) => l.id) });
  };
  /** One pass over day tiers 0..maxGap: nearest first, interchangeable classes, mutual and unique. */
  const tiered = (
    pass: ListingPlanAmbiguity["pass"],
    rows: () => ListingPlanRow[],
    lines: () => ListingPlanFileLine[],
    accepts: (r: ListingPlanRow, l: ListingPlanFileLine) => boolean,
    maxGap: number,
    onPair: (r: ListingPlanRow, l: ListingPlanFileLine) => void
  ): void => {
    for (let d = 0; d <= maxGap; d++) {
      const res = pairInterchangeable(rows(), lines(), (r, l) => gapDays(r, l) === d && accepts(r, l), { row: rowClass, line: lineClass });
      for (const [r, l] of res.pairs) onPair(r, l);
      for (const a of res.ambiguous) block(pass, a);
    }
  };
  const charge = (r: ListingPlanRow) => r.role === "charge" && r.amount > 0;
  const windowCharge = (l: ListingPlanFileLine) => l.source === "listing" && l.in_window && !l.installment && l.amount > 0;
  const sameMoney = (r: ListingPlanRow, l: { currency: string; amount: number }) =>
    r.currency === l.currency && sameCoin(r.amount, l.amount, r.currency);

  // 0. A repeat inside the listing writes nothing; nor does a row the listing shows twice.
  for (const r of input.rows) if (r.repeat) skip(r, "repeat", null);
  for (const r of input.rows) if (free(r) && input.listed_twice?.has(r.key)) skip(r, "listed_twice", null);

  // 1. Exact key, over the whole listing first: every holder is spoken for before a fuzzy pass.
  const holderOf = new Map<string, ListingPlanFileLine>();
  for (const l of [...input.lines].sort((a, b) => a.id - b.id)) {
    if (l.dedupe_key && !holderOf.has(l.dedupe_key)) holderOf.set(l.dedupe_key, l);
  }
  for (const r of input.rows) {
    if (!free(r)) continue;
    const holder = r.keys.map((k) => holderOf.get(k)).find((l) => l != null && !claimed.has(l.id));
    if (!holder) continue;
    if (holder.source === "statement") skip(r, "statement_line", holder.id);
    else restate(r, holder, "exact_key");
  }

  // 1b. An annulment undone by hand: its row is the annulment's purchase before any fuzzy pass, so
  // a twin's line on file (pass 3) never holds it. Rows paired with an annulment take no fuzzy pass.
  const takenAnnulments = new Set<number>();
  if (input.relist) {
    const { row_key, annulment_id } = input.relist;
    const r = input.rows.find((x) => x.key === row_key);
    const a = input.annulments.find((x) => x.id === annulment_id);
    if (r && a && free(r) && charge(r) && sameMoney(r, a) && merchantsSame(a.merchant, r.merchant) && Math.abs(daysBetweenIso(a.purchase_date, r.date)) <= W) {
      annulmentOf.set(r, a.id);
      takenAnnulments.add(a.id);
    }
  }
  const fuzzyFree = (r: ListingPlanRow) => free(r) && !annulmentOf.has(r);
  /** A planting source (a receipt, a payment) reaches a line on file reworded only on its own day: a same-amount purchase at the shop days apart is another purchase. */
  const rewordGap = input.restates ? W : 0;

  // 2. A plan's line takes a row typed as a cuota purchase.
  tiered(
    "plan_line",
    () => input.rows.filter((r) => fuzzyFree(r) && charge(r) && r.type != null),
    () => input.lines.filter((l) => freeLine(l) && windowCharge(l) && l.under_plan && l.role === "charge"),
    (r, l) => sameMoney(r, l) && listingMerchantsMatch(r.merchant, l.merchant, r.date === l.date),
    W,
    (r, l) => restate(r, l, "plan_line")
  );

  // 3. The same purchase reworded: the same listing type first, then any type.
  for (const sameType of [true, false]) {
    tiered(
      "reworded",
      () => input.rows.filter((r) => fuzzyFree(r) && charge(r)),
      () => input.lines.filter((l) => freeLine(l) && windowCharge(l) && l.role === "charge"),
      (r, l) => (!sameType || r.type === l.type) && sameMoney(r, l) && listingMerchantsMatch(r.merchant, l.merchant, r.date === l.date),
      rewordGap,
      (r, l) => restate(r, l, "reworded")
    );
  }
  // 3b. A row a statement line already holds (in a currency the fuzzy duplicate scan reads): same
  // day, amount and merchant.
  for (const r of input.rows) {
    if (!fuzzyFree(r) || !charge(r) || !fuzzyDuplicateScanCovers(r.currency)) continue;
    const hit = input.lines.find(
      (l) =>
        l.source === "statement" && !l.installment && !claimed.has(l.id) && l.date === r.date && sameMoney(r, l) &&
        merchantsMatchForCrossDedupe(l.merchant, r.merchant)
    );
    if (hit) skip(r, "statement_line", hit.id);
  }

  // 3c. A payment being planted that a statement on file already bills (it arrived before the receipt
  // or the hand entry): the same rule that settles a planted line when the statement comes after.
  // A payment line is one payment: the card's other payments of that money take theirs first, in
  // payment order (a line still in a listing bucket before a statement's, then a header that
  // prints its payment on no line), and a row takes a statement's line or header only among those left.
  const paymentLineFits = (l: ListingPlanFileLine, p: ListingPlanPayment): boolean =>
    !claimed.has(l.id) && l.date != null && (l.role === "planted_payment" || (l.role === "credit" && isPaymentLikeCreditMerchant(l.merchant))) &&
    plantedPaymentFits(p, { currency: l.currency, amount: -l.amount, date: l.date });
  type PaymentHolder = ListingPlanFileLine | ListingPlanPayment;
  const isLine = (h: PaymentHolder): h is ListingPlanFileLine => "id" in h;
  const paymentHolder = (p: ListingPlanPayment, taken: ReadonlySet<PaymentHolder>, sources: readonly ListingPlanFileLine["source"][]): PaymentHolder | undefined =>
    input.lines
      .filter((l) => !taken.has(l) && sources.includes(l.source) && paymentLineFits(l, p))
      .sort((a, b) => sources.indexOf(a.source) - sources.indexOf(b.source) || a.date!.localeCompare(b.date!) || a.id - b.id)[0] ??
    input.header_payments
      .filter((h) => !taken.has(h) && plantedPaymentFits(p, { currency: h.currency, amount: h.amount, date: h.paid_on }))
      .sort((a, b) => a.paid_on.localeCompare(b.paid_on))[0];
  const plantedRows = input.rows.filter((r) => !input.restates && fuzzyFree(r) && r.role === "credit" && r.payment_like);
  if (plantedRows.length > 0) {
    const taken = new Set<PaymentHolder>();
    for (const p of [...input.other_payments].sort((a, b) => a.paid_on.localeCompare(b.paid_on))) {
      const holder = paymentHolder(p, taken, ["listing", "statement"]);
      if (holder) taken.add(holder);
    }
    for (const r of plantedRows) {
      const holder = paymentHolder({ currency: r.currency, amount: -r.amount, paid_on: r.date }, taken, ["statement"]);
      if (!holder) continue;
      taken.add(holder);
      if (isLine(holder)) skip(r, "statement_line", holder.id);
      else skip(r, "statement_header", null);
    }
  }

  // 4a. A planted charge's later listing: the planted line is the purchase (it stays as planted).
  // Only a bank listing: another receipt of the shop's money is another purchase.
  for (let d = 0; input.restates && d <= input.planted_window.daysAfter; d++) {
    const res = pairInterchangeable(
      input.rows.filter((r) => fuzzyFree(r) && charge(r)),
      input.lines.filter((l) => freeLine(l) && l.role === "planted_charge" && l.date != null),
      (r, l) =>
        daysBetweenIso(l.date!, r.date) === d && dayWithinWindow(l.date!, r.date, input.planted_window) && sameMoney(r, l) &&
        merchantsMatchForCrossDedupe(l.merchant, r.merchant),
      { row: rowClass, line: lineClass }
    );
    for (const [r, l] of res.pairs) skip(r, "planted_charge", l.id);
    for (const a of res.ambiguous) block("planted_charge", a);
  }

  // 4b. A standing annulment the row re-lists: the row is written, then takes the annulment's flow.
  for (let d = 0; d <= W; d++) {
    const res = pairInterchangeable(
      input.rows.filter((r) => free(r) && charge(r) && !annulmentOf.has(r)),
      input.annulments.filter((a) => !takenAnnulments.has(a.id)),
      (r, a) =>
        Math.abs(daysBetweenIso(a.purchase_date, r.date)) === d && sameMoney(r, a) && merchantsSame(a.merchant, r.merchant),
      { row: rowClass, line: (a) => [a.currency, a.amount, norm(a.merchant), a.purchase_date].join("\t") }
    );
    for (const [r, a] of res.pairs) {
      annulmentOf.set(r, a.id);
      takenAnnulments.add(a.id);
    }
    for (const a of res.ambiguous) {
      for (const r of a.rows) blockedRows.add(r);
      for (const x of a.lines) takenAnnulments.add(x.id);
      ambiguous.push({ pass: "annulment", row_keys: a.rows.map((r) => r.key), line_ids: [] });
    }
  }

  // 4c. A cuota plan on file is the row's purchase: only a plan whose own line no row took, each once.
  const takenPlans = new Set<number>();
  const plansFree = () =>
    input.plans.filter((p) => !takenPlans.has(p.id) && !(p.own_line_ids ?? []).some((id) => claimed.has(id)));
  for (const r of input.rows) {
    if (outcome.has(r) || !charge(r)) continue;
    const plan = findPlanAmong(plansFree(), r.merchant, r.date, r.amount, r.currency);
    if (!plan) continue;
    takenPlans.add(plan.id);
    blockedRows.delete(r);
    skip(r, "plan_on_file", null, plan.id);
  }

  // 4d. A planted payment the bank now lists (any wording that pays the card, the same money, from
  // the planted day on): the planted line is restated with the bank's row. Only a bank listing. A
  // payment planted after the bank already listed it: the bank's row stands on its own payment line
  // (pass 1), so the planted line folds into that line (a second copy of one payment).
  const folds: ListingLinePlan["folds"] = [];
  const lineById = new Map(input.lines.map((l) => [l.id, l]));
  /** The bank payment line a row stands on by its exact key (not a planted one), else null. */
  const bankPaymentLineOf = (r: ListingPlanRow): number | null => {
    const o = outcome.get(r);
    if (o?.kind !== "restate" || o.rule !== "exact_key") return null;
    const l = lineById.get(o.line_id);
    return l && l.source === "listing" && l.role === "credit" ? l.id : null;
  };
  if (input.restates) {
    const res = pairInterchangeable(
      input.rows.filter((r) => (free(r) || bankPaymentLineOf(r) != null) && r.role === "credit" && r.amount < 0 && r.payment_like),
      input.lines.filter((l) => freeLine(l) && l.source === "listing" && l.role === "planted_payment" && l.planted_payment != null),
      (r, l) => plantedPaymentFits(l.planted_payment!, { currency: r.currency, amount: -r.amount, date: r.date }),
      { row: rowClass, line: lineClass }
    );
    for (const [r, l] of res.pairs) {
      const bankLine = bankPaymentLineOf(r);
      if (bankLine == null) {
        restate(r, l, "planted_payment");
        continue;
      }
      claimed.add(l.id);
      folds.push({ from_line_id: l.id, into_line_id: bankLine, reason: "planted_payment", entry: null });
    }
    for (const a of res.ambiguous) {
      // A row already on its own payment line stays there; the planted lines and the free rows wait.
      for (const r of a.rows) if (free(r)) blockedRows.add(r);
      for (const l of a.lines) blockedLines.add(l.id);
      ambiguous.push({ pass: "planted_payment", row_keys: a.rows.map((r) => r.key), line_ids: a.lines.map((l) => l.id) });
    }
  }

  // 4e. An automatic charge listed first under a pending name, then posted under another (both
  // names of one declared entry, the same pesos, days apart): one purchase. The pending side is a
  // line of the window (free, or held by its own row's exact key) or a new row; the posted side a
  // row (free, or on its own line by exact key). One to one, mutual and unique.
  const recurring: ListingLinePlan["recurring"] = [];
  const folded = new Set<number>();
  if (input.restates && input.recurring_pending) {
    const fits = input.recurring_pending;
    const exactHolder = new Map<number, ListingPlanRow>();
    const exactLine = new Map<ListingPlanRow, number>();
    for (const r of input.rows) {
      const o = outcome.get(r);
      if (o?.kind === "restate" && o.rule === "exact_key") {
        exactHolder.set(o.line_id, r);
        exactLine.set(r, o.line_id);
      }
    }
    type Pending = { line: ListingPlanFileLine | null; row: ListingPlanRow | null; facts: ListingRecurringFacts };
    const pendings: Pending[] = [
      ...input.lines
        .filter((l) => windowCharge(l) && l.role === "charge" && !l.under_plan && !blockedLines.has(l.id) && l.date != null && (!claimed.has(l.id) || exactHolder.has(l.id)))
        .map((l) => ({ line: l, row: exactHolder.get(l.id) ?? null, facts: { merchant: l.merchant, currency: l.currency, amount: l.amount, date: l.date! } })),
      ...input.rows
        .filter((r) => free(r) && charge(r))
        .map((r) => ({ line: null, row: r, facts: { merchant: r.merchant, currency: r.currency, amount: r.amount, date: r.date } })),
    ];
    const posteds = input.rows.filter((r) => charge(r) && (free(r) || exactLine.has(r)));
    const entryOf = new Map<string, string>();
    const res = pairOneToOne(pendings, posteds, {
      strategy: "mutual_unique",
      accepts: (p, s) => {
        if (p.row === s) return false;
        const entry = fits(p.facts, { merchant: s.merchant, currency: s.currency, amount: s.amount, date: s.date });
        if (entry != null) entryOf.set(`${p.line?.id ?? p.row!.key}\t${s.key}`, entry);
        return entry != null;
      },
    });
    for (const a of res.ambiguous) {
      const rows = [...(a.left.row ? [a.left.row] : []), ...a.rights];
      for (const r of rows) if (free(r)) blockedRows.add(r);
      if (a.left.line) blockedLines.add(a.left.line.id);
      ambiguous.push({ pass: "recurring_pending", row_keys: rows.map((r) => r.key), line_ids: a.left.line ? [a.left.line.id] : [] });
    }
    for (const { left: p, right: s } of res.pairs) {
      const entry = entryOf.get(`${p.line?.id ?? p.row!.key}\t${s.key}`)!;
      const pendingRowSkipped = (): void => {
        if (p.row) outcome.set(p.row, { kind: "skip", row_key: p.row.key, reason: "recurring_pending", line_id: null, plan_id: null, annulment_id: null });
      };
      if (!p.line) {
        pendingRowSkipped();
        recurring.push({ entry, pending_line_id: null, pending_row_key: p.row!.key, posted_row_key: s.key, outcome: "row_skipped" });
        continue;
      }
      const postedLine = exactLine.get(s);
      if (postedLine != null && lineById.get(postedLine)?.under_plan) {
        // Nothing folds into a cuota plan's line: both lines stay, reported.
        recurring.push({ entry, pending_line_id: p.line.id, pending_row_key: p.row?.key ?? null, posted_row_key: s.key, outcome: "left_plan_line" });
        continue;
      }
      if (postedLine == null) {
        // The posted row restates the pending line: one line, under the posted wording.
        pendingRowSkipped();
        restate(s, p.line, "recurring_pending");
        recurring.push({ entry, pending_line_id: p.line.id, pending_row_key: p.row?.key ?? null, posted_row_key: s.key, outcome: "restated" });
      } else {
        // Both on file: the pending line folds into the posted row's.
        pendingRowSkipped();
        claimed.add(p.line.id);
        folded.add(p.line.id);
        folds.push({ from_line_id: p.line.id, into_line_id: postedLine, reason: "recurring_pending", entry });
        recurring.push({ entry, pending_line_id: p.line.id, pending_row_key: p.row?.key ?? null, posted_row_key: s.key, outcome: "folded" });
      }
    }
  }

  // 5. Only in a currency the listing proves complete: another name. Never another amount (the same
  // shop at another amount): see the header.
  const proved = (r: ListingPlanRow) => input.proved_currencies.has(r.currency);
  // Only a bank listing (a planting source states no proof).
  const crossRows = () => input.rows.filter((r) => input.restates && free(r) && charge(r) && proved(r) && !annulmentOf.has(r));
  const crossLines = () =>
    input.lines.filter((l) => freeLine(l) && windowCharge(l) && !l.under_plan && (l.role === "charge" || l.role === "planted_charge"));
  const near = (r: ListingPlanRow, l: ListingPlanFileLine) => {
    const g = gapDays(r, l);
    return g != null && g <= W;
  };
  {
    const res = pairInterchangeable(crossRows(), crossLines(), (r, l) => near(r, l) && sameMoney(r, l), { row: rowClass, line: lineClass });
    for (const [r, l] of res.pairs) restate(r, l, "restatement");
    for (const a of res.ambiguous) block("restatement", a);
  }

  // Every other row is a new purchase.
  for (const r of input.rows) {
    if (!outcome.has(r)) outcome.set(r, { kind: "insert", row_key: r.key, annulment_id: annulmentOf.get(r) ?? null });
  }
  // In an unproved currency a row beside unpaired lines of its amount under another name: reported.
  const unprovedSameAmount: ListingLinePlan["unproved_same_amount"] = [];
  for (const r of input.rows) {
    if (outcome.get(r)?.kind !== "insert" || !charge(r) || proved(r)) continue;
    const ids = crossLines().filter((l) => near(r, l) && sameMoney(r, l)).map((l) => l.id);
    if (ids.length > 0) unprovedSameAmount.push({ row_key: r.key, line_ids: ids });
  }
  const plan: ListingLinePlan = {
    rows: input.rows.map((r) => outcome.get(r)!),
    ambiguous,
    unpaired_line_ids: input.lines.filter((l) => windowCharge(l) && !claimed.has(l.id)).map((l) => l.id),
    folds,
    recurring,
    unproved_same_amount: unprovedSameAmount,
  };
  assertListingLinePlanInvariant(input, plan);
  return plan;
}

// ── a purchase the listing shows twice ─────────────────────────────────────────────────────────────

/** A row that may be a second listing of a purchase another row of the listing already stands on. */
export type ListedTwiceCandidate = { row_key: string; currency: string; twin_row_key: string; twin_line_id: number };

/**
 * The rows the plan inserts that may be the bank listing one purchase twice (the Lider site, mid
 * settlement, shows the acquirer's name and the store's side by side; its cupo counts the purchase
 * once): a charge the plan inserts, in no ambiguity, beside exactly one other charge row of the
 * listing of the same day, currency and amount under a name that does not match it, which stands on
 * a line on file (restated, or held as a planted charge) that is no plan's — that twin standing beside
 * no other candidate. Pure. Only candidates: `insertLines` skips one only when the bank's cupo counts
 * the purchase once (the identity holds without the row, and not with it).
 */
export function listedTwiceCandidates(input: ListingLinePlanInput, plan: ListingLinePlan): ListedTwiceCandidate[] {
  const outcomeOf = new Map(plan.rows.map((o) => [o.row_key, o]));
  const lineById = new Map(input.lines.map((l) => [l.id, l]));
  const ambiguousRows = new Set(plan.ambiguous.flatMap((a) => a.row_keys));
  const lineOfRow = (key: string): ListingPlanFileLine | null => {
    const o = outcomeOf.get(key);
    const id =
      o?.kind === "restate" ? o.line_id : o?.kind === "skip" && (o.reason === "planted_charge" || o.reason === "held_by_line") ? o.line_id : null;
    const l = id == null ? undefined : lineById.get(id);
    return l != null && l.source === "listing" && !l.under_plan && !l.installment ? l : null;
  };
  const isCharge = (r: ListingPlanRow) => r.role === "charge" && r.amount > 0 && !r.repeat;
  const found: ListedTwiceCandidate[] = [];
  for (const r of input.rows) {
    const o = outcomeOf.get(r.key);
    if (o?.kind !== "insert" || o.annulment_id != null || ambiguousRows.has(r.key) || !isCharge(r)) continue;
    const twins = input.rows.flatMap((t) => {
      if (t === r || !isCharge(t) || t.date !== r.date || t.currency !== r.currency || !sameCoin(t.amount, r.amount, r.currency)) return [];
      if (listingMerchantsMatch(t.merchant, r.merchant, true)) return [];
      const l = lineOfRow(t.key);
      return l ? [{ t, l }] : [];
    });
    if (twins.length !== 1) continue;
    found.push({ row_key: r.key, currency: r.currency, twin_row_key: twins[0]!.t.key, twin_line_id: twins[0]!.l.id });
  }
  // A twin beside two candidates stands for neither.
  const perTwin = new Map<string, number>();
  for (const c of found) perTwin.set(c.twin_row_key, (perTwin.get(c.twin_row_key) ?? 0) + 1);
  return found.filter((c) => perTwin.get(c.twin_row_key) === 1);
}

// ── what the app counts ─────────────────────────────────────────────────────────────────────────

/** A row the app counts once the plan is written: its amount on the line it stands on, in that line's bucket month. */
export type ListingCountedRow = { row_key: string; currency: string; amount: number; bucket_month: string };

/**
 * The rows whose money the app's owed counts once this plan is written, on a line of the open
 * cycle (`ccOwedByCurrency`: the open cycle's lines, never an installment line nor a cuota plan's
 * own line — the plan's remainder carries it): an inserted row; a row restated onto, or held by, a
 * line that is no plan's and no installment line; a row skipped for a planted charge or a fuller
 * pasted line (that line is on file, of the row's money). Not counted: a repeat, a statement line's
 * row, a plan's purchase (`plan_on_file`: the Lider site re-lists each billed cuota of a plan at its
 * purchase day), a pending listing beside its posted row (`recurring_pending`). A line folded away
 * stands for nothing. Each in the bucket month the row is filed under (the caller leaves out a
 * closed month's). Pure; the same set with or without proved currencies (pass 5 only restates rows
 * that are inserted otherwise, onto lines no plan holds).
 */
export function listingRowsCountedOnOpenCycle(input: ListingLinePlanInput, plan: ListingLinePlan): ListingCountedRow[] {
  const rowByKey = new Map(input.rows.map((r) => [r.key, r]));
  const lineById = new Map(input.lines.map((l) => [l.id, l]));
  const onCountedLine = (lineId: number | null): boolean => {
    const l = lineId == null ? undefined : lineById.get(lineId);
    return l != null && !l.under_plan && !l.installment;
  };
  return plan.rows.flatMap((o) => {
    const counted =
      o.kind === "insert" ||
      (o.kind === "restate" && onCountedLine(o.line_id)) ||
      (o.kind === "skip" && (o.reason === "planted_charge" || o.reason === "paste_cut_of_fuller" || o.reason === "held_by_line") && onCountedLine(o.line_id));
    if (!counted) return [];
    const r = rowByKey.get(o.row_key)!;
    return [{ row_key: r.key, currency: r.currency, amount: r.amount, bucket_month: r.bucket_month }];
  });
}

// ── the invariant ────────────────────────────────────────────────────────────────────────────────

/** The lines a plan's rows stand on (restated, or a named skip's holder). */
export function claimedLineIds(plan: ListingLinePlan): number[] {
  return plan.rows.flatMap((o) => (o.kind === "restate" ? [o.line_id] : o.kind === "skip" && o.line_id != null ? [o.line_id] : []));
}

/**
 * The rule, held before anything is written (pure). Throws on a planner bug:
 *  - row side: one outcome per row, in order; a skip names its reason and what holds the row;
 *  - nothing claimed twice: a line stands for one row, an annulment and a plan for one row each;
 *  - every claimed line is on file (a restated line in a listing bucket, a planted skip's line a
 *    planted charge, a statement skip's line a statement's);
 *  - line side: in a proved currency every in-window charge line is a row's line, under a plan,
 *    or named unpaired (the mirror's to judge) — and an unpaired line is no row's.
 */
export function assertListingLinePlanInvariant(input: ListingLinePlanInput, plan: ListingLinePlan): void {
  const fail = (why: string): never => {
    throw new Error(`listing line plan (account ${input.account_id}): ${why} — a planner bug, nothing written`);
  };
  if (plan.rows.length !== input.rows.length) fail(`${plan.rows.length} outcomes for ${input.rows.length} rows`);
  const keys = new Set<string>();
  plan.rows.forEach((o, i) => {
    const r = input.rows[i]!;
    if (o.row_key !== r.key) fail(`outcome ${i} is for row «${o.row_key}», not «${r.key}»`);
    if (keys.has(r.key)) fail(`row «${r.key}» listed twice`);
    keys.add(r.key);
    if (o.kind === "skip") {
      if (o.reason === "plan_on_file" && o.plan_id == null) fail(`row «${r.key}» skipped for a plan it does not name`);
      if ((o.reason === "statement_line" || o.reason === "planted_charge" || o.reason === "paste_cut_of_fuller" || o.reason === "held_by_line") && o.line_id == null) {
        fail(`row «${r.key}» skipped (${o.reason}) without the line that holds it`);
      }
    }
  });
  const lineById = new Map(input.lines.map((l) => [l.id, l]));
  const seen = new Set<number>();
  for (const o of plan.rows) {
    const id = o.kind === "restate" ? o.line_id : o.kind === "skip" ? o.line_id : null;
    if (id == null) continue;
    if (seen.has(id)) fail(`line ${id} claimed by two rows`);
    seen.add(id);
    const l = lineById.get(id) ?? fail(`row «${o.row_key}» names line ${id}, which is not on file`);
    if (o.kind === "restate" && l.source !== "listing") fail(`row «${o.row_key}» restates statement line ${id}`);
    if (o.kind === "skip" && o.reason === "planted_charge" && l.role !== "planted_charge") fail(`row «${o.row_key}»: line ${id} is no planted charge`);
    if (o.kind === "skip" && o.reason === "statement_line" && l.source !== "statement") fail(`row «${o.row_key}»: line ${id} is no statement line`);
    if (o.kind === "restate" && o.rule === "planted_payment" && l.role !== "planted_payment") fail(`row «${o.row_key}»: line ${id} is no planted payment`);
  }
  // A folded line is a second copy of a row's line: on file in a listing bucket, no row's, folded once.
  const foldedFrom = new Set<number>();
  for (const f of plan.folds) {
    const from = lineById.get(f.from_line_id) ?? fail(`fold of line ${f.from_line_id}, which is not on file`);
    if (from.source !== "listing") fail(`fold of line ${f.from_line_id}, a closed document's`);
    if (seen.has(f.from_line_id)) fail(`line ${f.from_line_id} is both a row's and folded`);
    if (foldedFrom.has(f.from_line_id)) fail(`line ${f.from_line_id} folded twice`);
    if (!seen.has(f.into_line_id)) fail(`line ${f.from_line_id} folds into line ${f.into_line_id}, which is no row's`);
    if (lineById.get(f.into_line_id)?.under_plan) fail(`line ${f.from_line_id} folds into line ${f.into_line_id}, a cuota plan's line`);
    foldedFrom.add(f.from_line_id);
  }
  const annulments = plan.rows.flatMap((o) => (o.kind === "insert" || o.kind === "skip") && o.annulment_id != null ? [o.annulment_id] : []);
  if (new Set(annulments).size !== annulments.length) fail("an annulment settled onto two rows");
  const plans = plan.rows.flatMap((o) => (o.kind === "skip" && o.plan_id != null ? [o.plan_id] : []));
  if (new Set(plans).size !== plans.length) fail("a plan stands for two rows");
  const unpaired = new Set(plan.unpaired_line_ids);
  for (const id of unpaired) if (seen.has(id) || foldedFrom.has(id)) fail(`line ${id} is both a row's (or folded) and unpaired`);
  for (const l of input.lines) {
    if (!input.proved_currencies.has(l.currency) || l.source !== "listing" || !l.in_window || l.installment || !(l.amount > 0)) continue;
    if (!seen.has(l.id) && !unpaired.has(l.id) && !foldedFrom.has(l.id) && !l.under_plan) {
      fail(`in-window line ${l.id} is neither a row's, under a plan, folded, nor named unpaired`);
    }
  }
}
