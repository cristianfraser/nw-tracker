/**
 * `grocery-receipt:<root>/<dir>` (docs/everything-attention-plan.md §5): a staged grocery receipt
 * stuck in the backlog (`storeReceiptBacklog.ts`). Tier `rules`. The worker has no staged files, so
 * the slice is what the database keeps: the document's findings row (migrations 448, 450, 455) and,
 * for a receipt paid with the chain's card and waiting for its card line, the peso charges of the
 * chain's card(s) from 10 days before to 10 days after the purchase, and each card's newest listing
 * read.
 *
 * - **The chain's card(s)** are where `storeReceiptApply.ts` looks for the line
 *   (`receiptCardScope`): a card rule's master (Lider), or, for a match rule (Jumbo), every card
 *   that billed the chain's merchant name from 90 days before the purchase to the window's end,
 *   retired cards (`nav_retired`) left out.
 * - **A card's newest listing read** is the newest `card.unbilled_movements` document applied for it
 *   (`ingest_documents`, the card in its details' `cards[].account_id`), on the Chile day of its
 *   `applied_at`: the server keeps no per-card read time of its own (a listing's `observed_at` is
 *   not stored; a cupo capture is written by the product summary too, which reads no listing).
 *
 * The rules (§5.2), read off structured columns only — never the error or finding text:
 * - R1 failed, `impossible_date`: a by-hand data fix, «Correct the printed date».
 * - R2 failed, any other code: unknown, what the code says is missing. A null code fires nothing.
 * - Waiting, `pending_branch` (R7): unknown, «Which branch is this?».
 * - Waiting, `awaiting_card_line`, paid with the chain's card (R3–R6); any other waiting receipt
 *   fires nothing. A line on the purchase day with the exact amount fires nothing either (the next
 *   import pairs it).
 *   - R3: a line on another day within ±10 days with exactly the paid pesos → by-hand data fix,
 *     the printed date is likely misread.
 *   - R4: a line on the purchase day with another amount → unknown, «Was part of it paid another way?».
 *   - R5: no line, and a card's newest listing read is before the purchase day + 2 → transient,
 *     `expect_by` = that read's day + 3 (the next listing, a day late at most), never before
 *     tomorrow (a passed `expect_by` is taken up again the next morning).
 *   - R6: no line, and every card's listing was read on or after the purchase day + 2 → unknown,
 *     «Was it paid with this card?».
 * A question is asked once: once answered, the rule decides nothing (the «no coded rule fits»
 * finding follows).
 */
import { cardUnbilledMovementsKind, type GroceryReceiptFailureCode, type GroceryReceiptPaidWith } from "nw-tracker-contracts";
import { HOME_CURRENCY } from "nw-tracker-contracts/dto/apiConstants";
import { addDaysIso } from "nw-tracker-contracts/formats/dates";
import { findLines } from "../../cards/purchases.js";
import { statementLineDateIso } from "../../ccInstallmentPayBy.js";
import { chileWallClockAt } from "../../chileDate.js";
import { db } from "../../db.js";
import { fromMinorIn, toMinorIn } from "../../displayUnits.js";
import { receiptCardScope, type ReceiptCardScope } from "../../storeReceiptApply.js";
import { stagedReceiptDir, type ReceiptMovementStatus } from "../../storeReceiptBacklog.js";
import { sameQuestion, type FindingDraft, type KeyAnswer, type RulesFinding } from "../investigate/explain.js";
import type { RulesContext, TriageFamilyModule } from "./types.js";

const PREFIX = "grocery-receipt:";
/** Card lines are read this many days either side of the printed purchase day. */
const LINE_WINDOW_DAYS = 10;
/** A match-rule chain's cards: those that billed its merchant from this many days before the purchase. */
const CHAIN_CARD_LOOKBACK_DAYS = 90;
/** A listing read this many days after the purchase day would list it (R5 / R6). */
const LISTING_CATCH_UP_DAYS = 2;
/** R5: the next listing is expected by the newest read's day + this. */
const NEXT_LISTING_DAYS = 3;

/** The document's findings row, as `storeReceiptBacklog.ts` writes it. */
type ReceiptRow = {
  document: string;
  state: "failed" | "waiting";
  failure_code: GroceryReceiptFailureCode | null;
  purchased_at: string | null;
  chain: string | null;
  paid_amount_minor: number | null;
  paid_currency: string | null;
  paid_with: GroceryReceiptPaidWith | null;
  last_movement_status: ReceiptMovementStatus | null;
};

/** One card charge in the window, in its currency's coins. */
type SliceLine = { line_id: number; account_id: number; day: string; amount_minor: number; currency: string; merchant: string | null };

/** A card of the chain and its newest listing read (null: none on file). */
type SliceCardRead = { account_id: number; read: { day: string; ref: string } | null };

/** What the card-line rules read, for a waiting receipt paid with the chain's card. */
type CardSide = {
  purchase_day: string;
  paid_minor: number;
  currency: string;
  lines: SliceLine[];
  cards: SliceCardRead[];
};

export type GroceryReceiptSlice = {
  key: string;
  row: ReceiptRow;
  /** Chile today, when the slice was cut. */
  today: string;
  /** Null unless the receipt waits for its card line, paid with the chain's card, with a purchase day on file. */
  card: CardSide | null;
};

function receiptRow(key: string): ReceiptRow {
  if (!key.startsWith(PREFIX)) throw new Error(`grocery-receipt family: ${key} is not a grocery receipt key`);
  const document = key.slice(PREFIX.length);
  const row = db
    .prepare(
      `SELECT document, state, failure_code, purchased_at, chain, paid_amount_minor, paid_currency, paid_with, last_movement_status
       FROM store_receipt_backlog_findings WHERE document = ?`
    )
    .get(document) as ReceiptRow | undefined;
  if (row == null) throw new Error(`grocery-receipt family: store_receipt_backlog_findings has no row for ${document}`);
  return row;
}

/** The newest `card.unbilled_movements` document applied for the card, on its Chile day. */
function newestListingRead(accountId: number): SliceCardRead["read"] {
  const row = db
    .prepare(
      `SELECT d.source_ref, d.applied_at FROM ingest_documents d, json_each(d.details_json, '$.cards') c
       WHERE d.kind = ? AND d.details_json IS NOT NULL AND json_extract(c.value, '$.account_id') = ?
       ORDER BY d.applied_at DESC LIMIT 1`
    )
    .get(cardUnbilledMovementsKind.kind, accountId) as { source_ref: string; applied_at: string } | undefined;
  if (row == null) return null;
  return { day: chileWallClockAt(new Date(row.applied_at)).ymd, ref: `ingest_documents:${cardUnbilledMovementsKind.kind}|${row.source_ref}`.slice(0, 200) };
}

/** The scope's peso charges from `from` to `to`: one per card, day and amount (a purchase on two statement versions is one). */
function scopeCharges(scope: ReceiptCardScope, from: string, to: string): SliceLine[] {
  const seen = new Set<string>();
  const out: SliceLine[] = [];
  const rows = findLines({ currency: HOME_CURRENCY, amountSign: "positive", ...(scope.kind === "card" ? { accountId: scope.account_id } : {}) });
  for (const r of rows) {
    const day = statementLineDateIso(r);
    if (day == null || day < from || day > to) continue;
    if (scope.kind === "merchant" && !scope.merchant.test(r.merchant ?? "")) continue;
    if (r.amount == null) throw new Error(`grocery-receipt family: card line ${r.line_id} has no amount`);
    const amountMinor = toMinorIn(r.amount, r.currency);
    const id = `${r.account_id}|${day}|${amountMinor}`;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ line_id: r.line_id, account_id: r.account_id, day, amount_minor: amountMinor, currency: r.currency, merchant: r.merchant });
  }
  return out;
}

function cardRetired(accountId: number): boolean {
  const row = db.prepare(`SELECT nav_retired FROM credit_card_account_config WHERE account_id = ?`).get(accountId) as { nav_retired: number } | undefined;
  return row?.nav_retired === 1;
}

function cardSide(row: ReceiptRow): CardSide | null {
  if (row.state !== "waiting" || row.last_movement_status !== "awaiting_card_line" || row.paid_with !== "card") return null;
  if (row.purchased_at == null || row.chain == null || row.paid_amount_minor == null || row.paid_currency == null) return null;
  const scope = receiptCardScope(row.chain);
  if (scope == null) return null;
  const purchaseDay = row.purchased_at.slice(0, 10);
  const from = addDaysIso(purchaseDay, -LINE_WINDOW_DAYS);
  const to = addDaysIso(purchaseDay, LINE_WINDOW_DAYS);
  let cards: number[];
  let lines: SliceLine[];
  if (scope.kind === "card") {
    lines = scopeCharges(scope, from, to);
    cards = [scope.account_id];
  } else {
    const billed = scopeCharges(scope, addDaysIso(purchaseDay, -CHAIN_CARD_LOOKBACK_DAYS), to);
    lines = billed.filter((l) => l.day >= from);
    // A retired card (`nav_retired`) lists nothing any more: its old read would hold every receipt transient.
    cards = [...new Set(billed.map((l) => l.account_id))].filter((id) => !cardRetired(id)).sort((a, b) => a - b);
  }
  return {
    purchase_day: purchaseDay,
    paid_minor: row.paid_amount_minor,
    currency: row.paid_currency,
    lines: lines.filter((l) => l.currency === row.paid_currency),
    cards: cards.map((account_id) => ({ account_id, read: newestListingRead(account_id) })),
  };
}

function cutGroceryReceiptSlice(key: string, now: Date): GroceryReceiptSlice {
  const row = receiptRow(key);
  return { key, row, today: chileWallClockAt(now).ymd, card: cardSide(row) };
}

// ── the rules ───────────────────────────────────────────────────────────────────────────────────

/** What each failure code (other than the date) says is missing from the receipt's text. */
const FAILURE_SENTENCE: Readonly<Record<Exclude<GroceryReceiptFailureCode, "impossible_date">, string>> = {
  no_total: "The receipt's total line was not read.",
  no_items: "No item line was read from the receipt.",
  unknown_layout: "The receipt's layout (its issuer, a header or a line) is none the chain's parser knows.",
  text_missing: "No text could be read from the document.",
  other: "The parser refused the receipt for another reason (totals that do not balance, an article count that disagrees).",
};

export const PAID_ANOTHER_WAY_QUESTION = "Was part of it paid another way?";
export const PAID_WITH_THIS_CARD_QUESTION = "Was it paid with this card?";
export const WHICH_BRANCH_QUESTION = "Which branch is this?";

function answered(answers: readonly KeyAnswer[], question: string): boolean {
  return answers.some((a) => a.question != null && sameQuestion(a.question, question));
}

function rowEvidence(row: ReceiptRow, note: string): FindingDraft["evidence"][number] {
  return { kind: "row", ref: `store_receipt_backlog_findings:${row.document}`.slice(0, 200), note: note.slice(0, 300) };
}

function lineEvidence(l: SliceLine, note: string): FindingDraft["evidence"][number] {
  return { kind: "row", ref: `cc_statement_lines:${l.line_id}`, note: note.slice(0, 300) };
}

function readEvidence(c: SliceCardRead): FindingDraft["evidence"] {
  return c.read == null ? [] : [{ kind: "read", ref: c.read.ref, note: `The newest listing of card account ${c.account_id}, applied on ${c.read.day}.` }];
}

const pesos = (minor: number, currency: string): string => `${fromMinorIn(minor, currency)} ${currency}`;

function draft(fields: Pick<FindingDraft, "verdict" | "confidence" | "summary" | "evidence"> & Partial<FindingDraft>): RulesFinding {
  return {
    draft: {
      options: [],
      questions: [],
      missing_evidence: null,
      expect_by: null,
      disclosure: "none",
      reproduced: null,
      reproduction: null,
      model: "rules",
      ...fields,
      summary: fields.summary.slice(0, 800),
      evidence: fields.evidence.slice(0, 20),
    },
    answers_seen: [],
  };
}

function question(id: "q1", text: string, choices: string[]): FindingDraft["questions"][number] {
  return { id, text, choices, blocks: true };
}

function explainFailed(slice: GroceryReceiptSlice): RulesFinding | null {
  const { row } = slice;
  const dir = stagedReceiptDir(row.document);
  if (row.failure_code == null) return null;
  if (row.failure_code === "impossible_date") {
    return draft({
      verdict: "data_fix",
      confidence: "high",
      summary: `The receipt in ${dir} prints a purchase date that names no real day or time: an OCR misread.`,
      evidence: [rowEvidence(row, "failure_code impossible_date")],
      options: [
        {
          id: "a",
          label: "Correct the printed date",
          why: `Write the date as printed on the paper into ocr.corrected.txt in ${dir}; the next import reads the receipt again.`.slice(0, 400),
          actions: [],
          code_pointers: [],
          pattern: null,
          proof: null,
        },
      ],
    });
  }
  return draft({
    verdict: "unknown",
    confidence: "medium",
    summary: `The receipt in ${dir} could not be read (failure code ${row.failure_code}).`,
    evidence: [rowEvidence(row, `failure_code ${row.failure_code}`)],
    missing_evidence: `${FAILURE_SENTENCE[row.failure_code]} Correct its text in ocr.corrected.txt, or remove it from the groceries page if it is no receipt.`.slice(0, 400),
  });
}

function explainCardLine(slice: GroceryReceiptSlice, card: CardSide, answers: readonly KeyAnswer[]): RulesFinding | null {
  const { row } = slice;
  const paid = pesos(card.paid_minor, card.currency);
  const sameDay = card.lines.filter((l) => l.day === card.purchase_day);
  // The line is there: the next import pairs it.
  if (sameDay.some((l) => l.amount_minor === card.paid_minor)) return null;
  const otherDay = card.lines.filter((l) => l.day !== card.purchase_day && l.amount_minor === card.paid_minor);
  const receiptEvidence = rowEvidence(row, `waiting for its card line: purchased ${card.purchase_day}, ${paid} paid with the chain's card`);
  if (otherDay.length > 0) {
    const days = [...new Set(otherDay.map((l) => l.day))].join(", ");
    return draft({
      verdict: "data_fix",
      confidence: otherDay.length === 1 ? "high" : "medium",
      summary: `The printed date is likely misread: the card line of ${days} carries the same amount (${paid}) as the receipt printed for ${card.purchase_day}.`,
      evidence: [receiptEvidence, ...otherDay.map((l) => lineEvidence(l, `${l.day}, ${pesos(l.amount_minor, l.currency)}, ${l.merchant ?? "no merchant"}`))],
      options: [
        {
          id: "a",
          label: "The printed date is likely misread",
          why: `Check the paper's date; if it is the line's day, declare it in ocr.corrected.txt in ${stagedReceiptDir(row.document)} (#! purchase_date: ${otherDay[0]?.day ?? card.purchase_day}).`.slice(0, 400),
          actions: [],
          code_pointers: [],
          pattern: null,
          proof: null,
        },
      ],
    });
  }
  if (sameDay.length > 0) {
    if (answered(answers, PAID_ANOTHER_WAY_QUESTION)) return null;
    return draft({
      verdict: "unknown",
      confidence: "medium",
      summary: `The chain's card has ${sameDay.length === 1 ? "a line" : `${sameDay.length} lines`} on ${card.purchase_day}, but none for the receipt's ${paid}.`,
      evidence: [
        receiptEvidence,
        ...sameDay.map((l) => lineEvidence(l, `${pesos(l.amount_minor, l.currency)}: the receipt's card payment less this line is ${pesos(card.paid_minor - l.amount_minor, card.currency)}`)),
      ],
      questions: [question("q1", PAID_ANOTHER_WAY_QUESTION, ["yes", "no", "the printed total is misread"])],
    });
  }
  const read = card.cards.filter((c) => c.read != null);
  if (read.length === 0) return null;
  const caughtUpDay = addDaysIso(card.purchase_day, LISTING_CATCH_UP_DAYS);
  const lagging = read.filter((c) => (c.read?.day ?? "") < caughtUpDay).sort((a, b) => (a.read?.day ?? "").localeCompare(b.read?.day ?? ""));
  const oldest = lagging[0];
  if (oldest?.read != null) {
    const nextListing = addDaysIso(oldest.read.day, NEXT_LISTING_DAYS);
    const tomorrow = addDaysIso(slice.today, 1);
    return draft({
      verdict: "transient",
      confidence: "medium",
      summary: `The card's newest listing was read on ${oldest.read.day}, before it would list a purchase of ${card.purchase_day}: the line has not been listed yet.`,
      evidence: [receiptEvidence, ...lagging.flatMap(readEvidence)],
      expect_by: nextListing > tomorrow ? nextListing : tomorrow,
    });
  }
  if (answered(answers, PAID_WITH_THIS_CARD_QUESTION)) return null;
  return draft({
    verdict: "unknown",
    confidence: "medium",
    summary: `No card line carries the receipt's ${paid} within ${LINE_WINDOW_DAYS} days of ${card.purchase_day}, though the card's listings were read after the purchase.`,
    evidence: [receiptEvidence, ...read.flatMap(readEvidence)],
    questions: [question("q1", PAID_WITH_THIS_CARD_QUESTION, ["yes", "another card", "cash"])],
  });
}

export function explainGroceryReceipt(slice: GroceryReceiptSlice, ctx: Pick<RulesContext, "answers">): RulesFinding | null {
  const { row } = slice;
  if (row.state === "failed") return explainFailed(slice);
  if (row.last_movement_status === "pending_branch") {
    if (answered(ctx.answers, WHICH_BRANCH_QUESTION)) return null;
    return draft({
      verdict: "unknown",
      confidence: "medium",
      summary: `The receipt in ${stagedReceiptDir(row.document)} names a branch the card's merchant map does not know: its card line waits for the bank's own line to teach it.`,
      evidence: [rowEvidence(row, "last outcome pending_branch")],
      questions: [question("q1", WHICH_BRANCH_QUESTION, [])],
    });
  }
  return slice.card == null ? null : explainCardLine(slice, slice.card, ctx.answers);
}

export const groceryReceiptFamily = {
  cutSlice: (key: string, _windowDays: number, now: Date) => cutGroceryReceiptSlice(key, now),
  explain: (slice: GroceryReceiptSlice, ctx: RulesContext) => explainGroceryReceipt(slice, ctx),
  missingEvidence:
    "A coded rule for this receipt's state: its failure code (none stored for a record from before the codes), or a waiting receipt's purchase day, amount and card-line outcome.",
} satisfies TriageFamilyModule<GroceryReceiptSlice>;
