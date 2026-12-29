/**
 * Card events the demo person's statements and listings carry beyond plain spending, written
 * through the app's own user-side writers once the documents are on file:
 *
 * - **A partial refund linked to its purchase** (`UsLife.usCardReturns`): the store's credit prints
 *   no reference to the purchase, so the user names it (`linkRefund`, `card_refund_links`);
 *   the expense row then reads «Reembolso · <purchase>».
 * - **A purchase the bank voided before billing it** (`UsLife.usCardAnnulment`): listed in the US
 *   card's open cycle a few days before `today` and marked «Anulada por el banco» today
 *   (`markAnnulledPurchaseManually`, basis `manual`). It is not in the story's money: the owed walk
 *   counts it only from its purchase day to its annulment, as the app reads a real one.
 */
import { addDaysIso } from "nw-tracker-contracts/formats/dates";
import type { CcListingParseResult } from "../ccWebPasteParse.js";
import { markAnnulledPurchaseManually } from "../ccAnnulledPurchaseManual.js";
import { linkRefund } from "../cardRefundLinkWrites.js";
import { findLines } from "../cards/purchases.js";
import { rowFlowId } from "../flows/flowAdoption.js";
import { type CardDef, type Ymd } from "./person.js";
import type { Acct, Ledger } from "./simulate.js";

type ListingLine = CcListingParseResult["lines"][number];

/** The one line on `accountId` with this merchant, currency and amount (debt-positive); throws otherwise. */
function cardLineId(accountId: number, merchant: string, currency: string, amount: number, what: string): number {
  const rows = findLines({ accountId, currency, amount }).filter((l) => l.merchant === merchant);
  if (rows.length !== 1) throw new Error(`demo: ${what}: ${rows.length} lines of ${merchant} ${currency} ${amount} on account ${accountId}`);
  return rows[0]!.line_id;
}

function usCard(ledger: Ledger): CardDef | null {
  return ledger.person.cards.find((c) => c.issuer === "lonestar") ?? null;
}

/**
 * The annulled purchase's listing line and the day it is annulled (today), or null when the person
 * has none or the US card's open cycle has no day before today (the build runs on its close day).
 * Dated three days back, kept inside the open cycle.
 */
export function demoAnnulmentLine(ledger: Ledger, today: Ymd): { card: CardDef; line: ListingLine } | null {
  const spec = ledger.person.us?.usCardAnnulment ?? null;
  const card = usCard(ledger);
  if (!spec) return null;
  if (!card) throw new Error("demo: an annulled US-card purchase without a US card");
  const lastClose = ledger.statements.filter((s) => s.card === card.key).reduce<Ymd | null>((a, s) => (a == null || s.close > a ? s.close : a), null);
  const opens = lastClose ? addDaysIso(lastClose, 1) : `${card.from}-01`;
  let day = addDaysIso(today, -3);
  if (day < opens) day = opens;
  if (day >= today) {
    console.log(`demo: no annulled purchase today: the ${card.displayName} cycle opened ${opens}`);
    return null;
  }
  return {
    card,
    line: { transaction_date: day, merchant: spec.merchant, currency: "usd", amount: spec.usd, raw_line: `${day} ${spec.merchant}` },
  };
}

/** Marks the listed annulment line «Anulada por el banco» on `today`. */
export function markDemoAnnulment(ids: Map<Acct, number>, annul: { card: CardDef; line: ListingLine }, today: Ymd): void {
  const accountId = ids.get(`card:${annul.card.key}` as Acct)!;
  const lineId = cardLineId(accountId, annul.line.merchant, annul.line.currency, annul.line.amount, "annulled purchase");
  markAnnulledPurchaseManually(accountId, lineId, today);
}

/** Links each returned purchase's credit to its purchase, as the user does from the credit's ⋯. */
export function linkDemoCardRefunds(ledger: Ledger, ids: Map<Acct, number>): number {
  const returns = ledger.person.us?.usCardReturns ?? [];
  const card = usCard(ledger);
  let linked = 0;
  for (const r of returns) {
    if (r.refund.date > ledger.today) continue;
    if (!card) throw new Error("demo: a US-card return without a US card");
    const accountId = ids.get(`card:${card.key}` as Acct)!;
    const purchaseLineId = cardLineId(accountId, r.merchant, "usd", r.usd, "returned purchase");
    const lineId = cardLineId(accountId, r.merchant, "usd", -r.refund.usd, "its refund");
    linkRefund({ source: "cc", accountId, lineId }, [{ flow_id: rowFlowId("cc_statement_lines", purchaseLineId)!, amount: null }]);
    linked++;
  }
  return linked;
}
