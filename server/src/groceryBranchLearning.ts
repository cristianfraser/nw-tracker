/**
 * Boleta branch → bank merchant string, learned from the card's own lines.
 *
 * A receipt paid with a chain's co-branded card gets an open-month card line of its own only
 * when the printed branch («SUC:» header) maps to the bank's exact merchant string for that
 * store — the dedupe key the feed/statement will print. The map has two sources: the registry
 * (`cc-cards.json` `boleta_sucursal_merchants`, hand-declared) and `grocery_branch_merchants`
 * (migration 184), which this module LEARNS.
 *
 * **What is learned is a function of the receipts and lines on file, never of which came first**
 * ({@link relearnGroceryBranches}, run whenever either changed, `groceryReceiptCardLines.ts`). A receipt says what
 * the bank calls its store when the only purchase of its pesos on its card, from its day to
 * `MATCH_WINDOWS.planted_charge` days later, is one of its own day, and no other receipt of the chain is of that day
 * and those pesos. A statement's wording goes before a listing's, which can print the acquirer's legal name. A branch
 * whose receipts say two names, or none clearly any more, has none: its receipts wait
 * (`card_line_status = 'pending_branch'`), nothing guessed and no write refused.
 *
 * Lines the receipt importer wrote itself (`<chain>-boleta|…` raw lines) are never evidence.
 *
 * Leaf module by design: the funnel imports it, so it must import nothing that leads back to the funnel.
 */
import { HOME_CURRENCY } from "nw-tracker-contracts/dto/apiConstants";
import { db } from "./db.js";
import { findLines } from "./cards/purchases.js";
import { dayWithinWindow, parseDdMmYyToIso, stripBciTerminalSuffix } from "nw-tracker-contracts";
import { isStatementSourceKind } from "./ccStatementSourceKind.js";
import { MATCH_WINDOWS } from "./matching/windows.js";

export type GroceryCardLineStatus = "created" | "covered" | "pending_branch" | "matched";

/** raw_line prefix of a line the receipt importer wrote itself (`lider-boleta|<nº>|<date>|<clp>`). */
export function receiptCardLineRawLinePrefix(chain: string): string {
  return `${chain}-boleta`;
}

/** The bank's merchant string as the map stores it: the statement's « (T)» suffix stripped. */
export function bankMerchantForBranchMap(merchant: string): string {
  return stripBciTerminalSuffix(merchant).trim();
}

const selectLearned = db.prepare(
  `SELECT merchant, source FROM grocery_branch_merchants WHERE store_chain = ? AND branch = ?`
);
const upsertLearned = db.prepare(
  `INSERT INTO grocery_branch_merchants
     (store_chain, branch, merchant, source, learned_receipt_id, learned_statement_line_id)
   VALUES (?, ?, ?, 'learned', ?, ?)
   ON CONFLICT (store_chain, branch) DO UPDATE SET
     merchant = excluded.merchant, learned_receipt_id = excluded.learned_receipt_id, learned_statement_line_id = excluded.learned_statement_line_id`
);
const selectLearnedBranches = db.prepare(`SELECT branch FROM grocery_branch_merchants WHERE store_chain = ? AND source = 'learned'`);
const deleteLearned = db.prepare(`DELETE FROM grocery_branch_merchants WHERE store_chain = ? AND branch = ? AND source = 'learned'`);
const updateStatus = db.prepare(
  `UPDATE grocery_receipts SET card_line_status = ?, card_line_account_id = ? WHERE id = ?`
);
const selectPaidByCard = db.prepare(
  `SELECT id AS receipt_id, branch, card_line_account_id, substr(purchased_at, 1, 10) AS purchase_ymd, card_paid_clp
   FROM grocery_receipts
   WHERE store_chain = ? AND card_paid_clp > 0 AND card_line_account_id IS NOT NULL
   ORDER BY purchased_at, receipt_key`
);

/**
 * Registry entry first, learned row second. Both present and different is a data error, not a
 * preference: one of them is wrong about what the bank prints, and importing on either would
 * silently split the store's lines across two merchants.
 */
export function resolveBranchMerchant(
  chain: string,
  branch: string,
  registryMap: Readonly<Record<string, string>>
): string | null {
  const declared = registryMap[branch] ?? null;
  const learned = (selectLearned.get(chain, branch) as { merchant: string } | undefined)?.merchant ?? null;
  if (declared && learned && declared !== learned) {
    throw new Error(
      `Branch «${branch}» (${chain}) maps to «${declared}» in cc-cards.json boleta_sucursal_merchants ` +
        `but to «${learned}» in grocery_branch_merchants — fix one before importing`
    );
  }
  return declared ?? learned;
}

export function learnedBranchMerchant(chain: string, branch: string): { merchant: string; source: string } | null {
  return (selectLearned.get(chain, branch) as { merchant: string; source: string } | undefined) ?? null;
}

export function markReceiptCardLine(receiptId: number, status: GroceryCardLineStatus, accountId: number): void {
  updateStatus.run(status, accountId, receiptId);
}

type PaidReceipt = {
  receipt_id: number;
  branch: string;
  card_line_account_id: number;
  /** YYYY-MM-DD of the printed local purchase datetime. */
  purchase_ymd: string;
  card_paid_clp: number;
};

/** A line of a card as receipts are held against it. */
export type ReceiptCandidateLine = {
  line_id: number;
  merchant: string;
  day: string;
  amount: number;
  installment: boolean;
  on_statement: boolean;
  /** Written from a receipt of the chain and still in its words: no document of the bank's. */
  own: boolean;
  raw_line: string | null;
};

/** The dated peso charges of a card by amount, cuota purchases included. */
export function receiptCandidateLines(chain: string, accountId: number): Map<number, ReceiptCandidateLine[]> {
  const ownPrefix = `${receiptCardLineRawLinePrefix(chain)}|`;
  const out = new Map<number, ReceiptCandidateLine[]>();
  // A grocery receipt's card payment is pesos by source.
  for (const l of findLines({ accountId, currency: HOME_CURRENCY, amountSign: "positive", order: "line" })) {
    const day = parseDdMmYyToIso(String(l.transaction_date ?? "")) ?? parseDdMmYyToIso(String(l.posting_date ?? ""));
    if (day == null || l.amount == null) continue;
    const line = {
      line_id: l.line_id,
      merchant: bankMerchantForBranchMap(String(l.merchant ?? "")),
      day,
      amount: l.amount,
      installment: l.installment_flag !== 0,
      on_statement: isStatementSourceKind(l.source_kind),
      own: String(l.raw_line ?? "").startsWith(ownPrefix),
      raw_line: l.raw_line,
    };
    out.set(l.amount, [...(out.get(l.amount) ?? []), line]);
  }
  return out;
}

/** What a receipt's day and pesos say its store is called; null when nothing on file speaks of it, `ambiguous` when it cannot say which. */
function namedBy(r: PaidReceipt, twin: boolean, lines: readonly ReceiptCandidateLine[]): ReceiptCandidateLine | "ambiguous" | null {
  const near = lines.filter((l) => !l.own && !l.installment && l.merchant !== "" && dayWithinWindow(r.purchase_ymd, l.day, MATCH_WINDOWS.planted_charge));
  const sameDay = near.filter((l) => l.day === r.purchase_ymd);
  if (sameDay.length === 0) return null;
  return twin || new Set(near.map((l) => l.merchant)).size > 1 ? "ambiguous" : sameDay[0]!;
}

/**
 * Brings the learned names of the chain's branches to what the receipts and lines on file say now (the module's header).
 * `declared` branches are the registry's: nothing is learned of them.
 */
export function relearnGroceryBranches(chain: string, declared: Readonly<Record<string, string>>): void {
  const receipts = selectPaidByCard.all(chain) as PaidReceipt[];
  const linesOf = new Map<number, Map<number, ReceiptCandidateLine[]>>();
  const twinKey = (r: PaidReceipt) => `${r.purchase_ymd}|${r.card_paid_clp}`;
  const alike = new Map<string, number>();
  for (const r of receipts) alike.set(twinKey(r), (alike.get(twinKey(r)) ?? 0) + 1);

  const said = new Map<string, { receipt_id: number; line: ReceiptCandidateLine | "ambiguous" }[]>();
  for (const r of receipts) {
    if (declared[r.branch] != null) continue;
    let lines = linesOf.get(r.card_line_account_id);
    if (!lines) linesOf.set(r.card_line_account_id, (lines = receiptCandidateLines(chain, r.card_line_account_id)));
    const line = namedBy(r, alike.get(twinKey(r))! > 1, lines.get(r.card_paid_clp) ?? []);
    if (line != null) said.set(r.branch, [...(said.get(r.branch) ?? []), { receipt_id: r.receipt_id, line }]);
  }
  const branches = new Set([...said.keys(), ...(selectLearnedBranches.all(chain) as { branch: string }[]).map((b) => b.branch)]);
  for (const branch of branches) {
    if (declared[branch] != null) continue;
    const evidence = said.get(branch) ?? [];
    const existing = learnedBranchMerchant(chain, branch);
    if (existing && existing.source !== "learned") continue;
    const clear = evidence.flatMap((e) => (e.line === "ambiguous" ? [] : [{ receipt_id: e.receipt_id, line: e.line }]));
    const billed = clear.filter((e) => e.line.on_statement);
    const votes = billed.length > 0 ? billed : clear;
    if (new Set(votes.map((v) => v.line.merchant)).size !== 1) {
      if (existing) deleteLearned.run(chain, branch);
      continue;
    }
    const first = votes[0]!;
    if (existing?.merchant !== first.line.merchant) upsertLearned.run(chain, branch, first.line.merchant, first.receipt_id, first.line.line_id);
  }
}
