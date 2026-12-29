/**
 * The routes of the refund links (`cardRefundLinks.ts`): the purchases a refund may pay back, and naming
 * (or un-naming) them. Reads the cached expense lines, so it stays out of the pipeline's import graph.
 */
import type { RefundCandidate, RefundCandidatesResponse } from "nw-tracker-contracts/dto/flows";
import { foldAccents } from "nw-tracker-contracts/formats/text";
import {
  askedRefunds,
  isLinkableRefund,
  linkablePurchases,
  loadRefundLinks,
  REFUND_CANDIDATE_WINDOW_DAYS,
  sameMerchant,
  supersedingPlanFromDb,
} from "./cardRefundLinks.js";
import { chileCalendarAddDays } from "./chileDate.js";
import { db } from "./db.js";
import { fromMinorIn, roundToMinorIn, wholeMinorIn } from "./displayUnits.js";
import { shownNameFields, shownNameSearchText } from "./expenseShownName.js";
import type { FlowCcExpenseLineRow } from "./expenseLineTypes.js";
import { cachedFlowsExpenseLines } from "./flowsMortgageCarrying.js";
import { countsAsSpending } from "./gastosMesCounting.js";
import { InputError } from "./inputError.js";
import { lineAmount, lineConvertedForWire } from "./lineMoney.js";
import { allocateRefunds, refundableCoins, type AskedPart } from "./refundPlacement.js";
import { lineDay, refundPurchaseIndex, type RefundPurchase } from "./refundPurchaseIndex.js";

/** How far before a deposit its purchases are listed without a search: money comes back months later. */
const DEPOSIT_CANDIDATE_WINDOW_DAYS = 365;

/** At most this many purchases are listed. */
const MAX_CANDIDATES = 30;

export type RefundLineRef = { source: "cc" | "checking"; accountId: number; lineId: number };

/** The refund a request names. */
function refundLineOf(lines: readonly FlowCcExpenseLineRow[], ref: RefundLineRef): FlowCcExpenseLineRow {
  const refund = lines.find((l) => l.source === ref.source && l.account_id === ref.accountId && l.statement_line_id === ref.lineId);
  if (!refund) throw new InputError(`account ${ref.accountId} has no ${ref.source} expense line ${ref.lineId}`, 404);
  if (!isLinkableRefund(refund)) throw new InputError(`line ${ref.lineId} is not a refund a purchase can be named for`);
  return refund;
}

/** The refund a request names, with what the other refunds left of every purchase. Refused for one filed outside spending. */
function refundContext(ref: RefundLineRef) {
  const lines = cachedFlowsExpenseLines();
  const refund = refundLineOf(lines, ref);
  if (!countsAsSpending(refund)) {
    throw new InputError(`refund ${ref.lineId} is filed outside spending: it can pay back no purchase`, 409, { code: "refund_not_spending" });
  }
  const index = refundPurchaseIndex(lines);
  const links = loadRefundLinks();
  const own = links.get(refund.flow_id!) ?? [];
  links.delete(refund.flow_id!);
  const supersedingPlan = supersedingPlanFromDb();
  const others = askedRefunds(lines, index, links, supersedingPlan);
  const asked = askedRefunds(lines, index, new Map([[refund.flow_id!, own]]), supersedingPlan)[0]!;
  return { refund, currency: lineAmount(refund).currency, others, asked, linkable: linkablePurchases(index, refund) };
}

/** A purchase's whole value in the unit, or null when a line of it has none or they were converted differently. */
function wholeConverted(p: RefundPurchase, unit: string): RefundCandidate["converted"] {
  const costed = p.places.total.length > 0 ? p.places.total : p.places.split;
  const parts = costed.map((l) => lineConvertedForWire(l, unit));
  const first = parts[0];
  if (first == null || parts.some((v) => v?.rate_source !== first.rate_source)) return null;
  return { ...first, value: parts.reduce((sum, v) => sum + v!.value, 0) };
}

function purchaseName(line: FlowCcExpenseLineRow) {
  return shownNameFields(line, `expense line ${line.purchase_key}`, line.refund_of).name;
}

/** Whether every word typed is in the purchase's name, its bank text or its day, or is digits of its amount, cents included as printed. */
function matchesSearch(p: RefundPurchase, words: readonly string[]): boolean {
  const text = foldAccents(`${shownNameSearchText(purchaseName(p.line))} ${p.line.merchant ?? ""} ${p.day}`).toLowerCase();
  const amount = String(roundToMinorIn(p.amount.value, p.amount.currency));
  return words.every((w) => text.includes(w) || (/^[\d.,]+$/.test(w) && amount.includes(w.replace(/\D/g, ""))));
}

/** `GET /api/flows/expenses/refund-candidates`. */
export function refundCandidatesResponse(ref: RefundLineRef, unit: string, search: string): RefundCandidatesResponse {
  const { refund, currency, others, asked, linkable } = refundContext(ref);
  const { allocations, outstanding } = allocateRefunds(others);
  const roomOf = (p: RefundPurchase) => refundableCoins(p, currency, outstanding(p));
  const candidate = (p: RefundPurchase): RefundCandidate => ({
    flow_id: p.flow_id,
    purchase_date: p.day,
    name: purchaseName(p.line),
    amount: p.amount,
    converted: wholeConverted(p, unit),
    refundable: { value: fromMinorIn(roomOf(p), currency), currency },
    origin_label: p.line.origin_label,
    merchant_match: sameMerchant(p.line, refund),
  });
  // Dealt last, as the write checks it: what the others took is out of reach.
  const ownParts = allocateRefunds([...others, asked]).allocations[allocations.length]!.parts;
  const linkedFlows = new Set(ownParts.map((p) => p.purchase.flow_id));

  const words = foldAccents(search).toLowerCase().split(/\s+/).filter(Boolean);
  const windowDays = refund.source === "cc" ? REFUND_CANDIDATE_WINDOW_DAYS : DEPOSIT_CANDIDATE_WINDOW_DAYS;
  const from = chileCalendarAddDays(lineDay(refund), -windowDays);
  const fits = linkable.filter(
    (p) => !linkedFlows.has(p.flow_id) && roomOf(p) > 0 && (words.length > 0 ? matchesSearch(p, words) : p.day >= from)
  );
  // The likeliest first: a card credit's own merchant, a purchase of the deposit's exact amount. Then the newest.
  const worth = -lineAmount(refund).value;
  const likely = (p: RefundPurchase) =>
    refund.source === "cc" ? sameMerchant(p.line, refund) : p.amount.currency === currency && p.amount.value === worth;
  fits.sort((a, b) => Number(likely(b)) - Number(likely(a)) || b.day.localeCompare(a.day) || a.flow_id - b.flow_id);
  return {
    unit,
    linked: ownParts.map((p) => ({
      ...candidate(p.purchase),
      part: { value: fromMinorIn(p.coins, currency), currency },
      ...(p.stated ? { stated: true as const } : {}),
    })),
    candidates: fits.slice(0, MAX_CANDIDATES).map(candidate),
    more: fits.length > MAX_CANDIDATES,
  };
}

/**
 * `PUT /api/flows/expenses/refund-links`: the refund pays back these purchases, in place of any it named. Refused
 * when a part said does not fit in the refund or in what other refunds left of the purchase, or when nothing is
 * left for one. Nothing is written on the refund itself: its parts read their purchase's category.
 */
export function linkRefund(ref: RefundLineRef, purchases: readonly { flow_id: number; amount: number | null }[]): { ok: true } {
  const { refund, currency, others, linkable } = refundContext(ref);
  if (new Set(purchases.map((p) => p.flow_id)).size !== purchases.length) throw new InputError("a purchase is named twice");
  const byFlow = new Map(linkable.map((p) => [p.flow_id, p]));
  const links = purchases.map(({ flow_id, amount }): AskedPart & { purchase: RefundPurchase } => {
    const purchase = byFlow.get(flow_id);
    if (!purchase) throw new InputError(`flow ${flow_id} is not a purchase refund ${ref.lineId} can pay back`);
    const statedCoins = amount == null ? null : wholeMinorIn(amount, currency);
    if (amount != null && statedCoins == null) throw new InputError(`${amount} is not a whole amount of ${currency}`);
    return { purchase, statedCoins };
  });
  const said = links.reduce((sum, l) => sum + (l.statedCoins ?? 0), 0);
  if (said > wholeMinorIn(-lineAmount(refund).value, currency)!) throw new InputError("the parts add up to more than the refund");
  const mine = allocateRefunds([...others, { refund, links }]).allocations.at(-1)!;
  for (const l of links) {
    const got = mine.parts.find((p) => p.purchase === l.purchase)?.coins ?? 0;
    if (got === 0 || (l.statedCoins != null && got < l.statedCoins)) {
      throw new InputError(`the part of purchase flow ${l.purchase.flow_id} does not fit in what is left of the purchase or of the refund`);
    }
  }
  db.transaction(() => {
    db.prepare(`DELETE FROM card_refund_links WHERE flow_id = ?`).run(refund.flow_id!);
    // To the millisecond: the refunds are dealt in the order they were linked, this one last as checked.
    const insert = db.prepare(
      `INSERT INTO card_refund_links (flow_id, purchase_flow_id, amount_minor, currency, created_at) VALUES (?, ?, ?, ?, strftime('%Y-%m-%d %H:%M:%f', 'now'))`
    );
    for (const l of links) insert.run(refund.flow_id!, l.purchase.flow_id, l.statedCoins, l.statedCoins == null ? null : currency);
  })();
  return { ok: true };
}

/** `DELETE /api/flows/expenses/refund-links`: the refund names no purchase again. */
export function unlinkRefund(ref: RefundLineRef): void {
  const refund = refundLineOf(cachedFlowsExpenseLines(), ref);
  const deleted = db.prepare(`DELETE FROM card_refund_links WHERE flow_id = ?`).run(refund.flow_id!).changes;
  if (deleted === 0) throw new InputError(`line ${ref.lineId} names no purchase`, 404);
}
