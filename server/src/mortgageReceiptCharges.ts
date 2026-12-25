/**
 * Which bank movement paid the cuota a lender's receipt states (`mortgage_payment_receipts`).
 *
 * A receipt never writes a charge: it says what was paid and when, not with what. Its charge is
 * looked for among the lines on file, any card's and any account's, and the receipt keeps the flow of
 * the one that is it. The whole pairing is planned again at every link sync from what is on file, so
 * whether the receipt or the bank's line came first makes no difference, and a line restated by a
 * statement keeps its receipt.
 *
 * A line can be the charge when it is of exactly the receipt's pesos, within
 * `MATCH_WINDOWS.lender_receipt_charge` of its day, and it is known to be the lender's: the bank's
 * text names it, or the line is tied to the receipt's loan (`loan_cuota_links`: a matcher, a lender
 * pattern, a person). One a person tied goes before the others, one a person refused is never it.
 * More lines than receipts for the same payment is a question for a person, and so is a line of those
 * pesos that names no lender, or one that receipts of two credits share. With no line at all the receipt waits.
 *
 * An attached line is a cuota of the receipt's loan, so it is tied to it: a loan created by hand
 * needs no matcher for what a receipt proves.
 */
import { addBusinessDaysIso, daysBetweenIso } from "nw-tracker-contracts/formats/dates";
import { openAppMessageKeys, raiseConditionOnce, resolveAppMessages } from "./appMessages.js";
import { normalizeCcExpenseMerchantKey } from "./ccExpenseCategories.js";
import { chileCalendarAddDays, chileCalendarTodayYmd } from "./chileDate.js";
import { db } from "./db.js";
import type { FlowCcExpenseLineRow } from "./expenseLineTypes.js";
import { ensureFlowForKey } from "./flows/flowIdentity.js";
import { isRefusedCredit, loanOfLenderCredit } from "./loanLenderCredits.js";
import { isChileBusinessDay } from "./marketHolidays.js";
import { MATCH_WINDOWS } from "./matching/windows.js";

export type ReceiptBankLine = Pick<
  FlowCcExpenseLineRow,
  "source" | "purchase_key" | "amount_clp" | "amount_usd" | "merchant" | "purchase_on" | "occurred_on"
>;

type Receipt = {
  id: number;
  lender: string;
  credit_number: string;
  dividend_number: string;
  paid_on: string;
  amount_clp: number;
  flow_id: number | null;
};

type Candidate = { flowId: number; day: string; tiedByHand: boolean };

export type ReceiptChargePlan = {
  /** Receipt → the flow that paid it, for every receipt whose charge is known. */
  attached: ReadonlyMap<number, number>;
  /** Receipts whose charge only a person can tell, with how many lines it may be. */
  toConfirm: readonly { receipt: Receipt; lines: number; named: boolean }[];
  waiting: readonly Receipt[];
};

const WAITING_PREFIX = "mortgage-receipt-waiting:";
const CONFIRM_PREFIX = "mortgage-receipt-to-confirm:";

export function mortgageReceiptWaitingConditionKey(receiptId: number): string {
  return `${WAITING_PREFIX}${receiptId}`;
}
export function mortgageReceiptToConfirmConditionKey(receiptId: number): string {
  return `${CONFIRM_PREFIX}${receiptId}`;
}

function storedReceipts(): Receipt[] {
  return db
    .prepare(
      `SELECT id, lender, credit_number, dividend_number, paid_on, amount_clp, flow_id FROM mortgage_payment_receipts ORDER BY paid_on, id`
    )
    .all() as Receipt[];
}

type CuotaLink = { loan_account_id: number; status: "linked" | "refused"; link_source: "auto" | "manual" };

const daysOff = (receipt: Receipt, line: Candidate): number => daysBetweenIso(receipt.paid_on, line.day);

function inWindow(receipt: Receipt, day: string): boolean {
  const off = daysBetweenIso(receipt.paid_on, day);
  const w = MATCH_WINDOWS.lender_receipt_charge;
  return off >= -w.daysBefore && off <= w.daysAfter;
}

/** Receipts and lines that can only be told apart together: joined by any candidate they share. */
function connectedGroups(candidates: ReadonlyMap<Receipt, readonly Candidate[]>): { receipts: Receipt[]; lines: Candidate[] }[] {
  const groups: { receipts: Receipt[]; lines: Map<number, Candidate> }[] = [];
  for (const [receipt, lines] of candidates) {
    const touching = groups.filter((g) => lines.some((l) => g.lines.has(l.flowId)));
    const merged = { receipts: [receipt], lines: new Map(lines.map((l) => [l.flowId, l])) };
    for (const g of touching) {
      merged.receipts.push(...g.receipts);
      for (const [flow, line] of g.lines) merged.lines.set(flow, line);
      groups.splice(groups.indexOf(g), 1);
    }
    groups.push(merged);
  }
  return groups.map((g) => ({
    receipts: g.receipts.sort((a, b) => a.paid_on.localeCompare(b.paid_on) || a.id - b.id),
    lines: [...g.lines.values()].sort((a, b) => a.day.localeCompare(b.day) || a.flowId - b.flowId),
  }));
}

/** The pairs of a group with no more lines than receipts: in order when as many, else the nearest first. */
function pairsOfGroup(receipts: readonly Receipt[], lines: readonly Candidate[], fits: (r: Receipt, l: Candidate) => boolean): [Receipt, Candidate][] {
  const inOrder = receipts.flatMap((r, i): [Receipt, Candidate][] => {
    const line = lines[i];
    return line && fits(r, line) ? [[r, line]] : [];
  });
  if (receipts.length === lines.length && inOrder.length === receipts.length) return inOrder;
  const all = receipts
    .flatMap((r) => lines.filter((l) => fits(r, l)).map((l): [Receipt, Candidate] => [r, l]))
    .sort(([r1, l1], [r2, l2]) => Math.abs(daysOff(r1, l1)) - Math.abs(daysOff(r2, l2)) || r1.id - r2.id || l1.flowId - l2.flowId);
  const out: [Receipt, Candidate][] = [];
  for (const [r, l] of all) if (!out.some(([r2, l2]) => r2 === r || l2 === l)) out.push([r, l]);
  return out;
}

/** What paid each stored receipt, from the expense lines and the loans' ties on file. */
export function planMortgageReceiptCharges(lines: readonly ReceiptBankLine[]): ReceiptChargePlan {
  const receipts = storedReceipts();
  const attached = new Map<number, number>();
  const toConfirm: { receipt: Receipt; lines: number; named: boolean }[] = [];
  if (receipts.length === 0) return { attached, toConfirm, waiting: [] };

  const amounts = new Set(receipts.map((r) => r.amount_clp));
  const linkOf = db.prepare(`SELECT loan_account_id, status, link_source FROM loan_cuota_links WHERE flow_id = ?`);
  const bankLines = lines
    .filter((l) => (l.source === "cc" || l.source === "checking") && l.amount_usd == null && amounts.has(l.amount_clp))
    .map((l) => {
      const flowId = ensureFlowForKey(l.purchase_key);
      return {
        flowId,
        day: l.purchase_on ?? l.occurred_on,
        amount: l.amount_clp,
        text: normalizeCcExpenseMerchantKey(l.merchant ?? ""),
        link: linkOf.get(flowId) as CuotaLink | undefined,
      };
    })
    .filter((l) => l.link?.status !== "refused");

  const named = new Map<Receipt, Candidate[]>();
  const unnamed = new Map<Receipt, Candidate[]>();
  for (const receipt of receipts) {
    const loan = loanOfLenderCredit(receipt.lender, receipt.credit_number);
    const fitting = bankLines.filter(
      (l) => l.amount === receipt.amount_clp && inWindow(receipt, l.day) && (l.link == null || (loan == null ? !isRefusedCredit(l.link.loan_account_id, receipt.lender, receipt.credit_number) : l.link.loan_account_id === loan))
    );
    const candidate = (l: (typeof bankLines)[number]): Candidate => ({ flowId: l.flowId, day: l.day, tiedByHand: l.link?.link_source === "manual" });
    const lenders = fitting.filter((l) => l.link != null || namesLender(l.text, receipt.lender)).map(candidate);
    const byHand = lenders.filter((l) => l.tiedByHand);
    if (lenders.length > 0) named.set(receipt, byHand.length > 0 ? byHand : lenders);
    else unnamed.set(receipt, fitting.map(candidate));
  }

  const waiting: Receipt[] = [];
  for (const group of connectedGroups(named)) {
    // Two credits of equal pesos and days: a line tied to neither loan says nothing of which it paid.
    const severalCredits = new Set(group.receipts.map((r) => `${r.lender}|${r.credit_number}`)).size > 1;
    if (group.lines.length > group.receipts.length || severalCredits) {
      for (const receipt of group.receipts) toConfirm.push({ receipt, lines: named.get(receipt)?.length ?? 0, named: true });
      continue;
    }
    const fits = (r: Receipt, l: Candidate) => named.get(r)?.some((c) => c.flowId === l.flowId) ?? false;
    const pairs = pairsOfGroup(group.receipts, group.lines, fits);
    for (const [r, l] of pairs) attached.set(r.id, l.flowId);
    waiting.push(...group.receipts.filter((r) => !attached.has(r.id)));
  }
  const taken = new Set(attached.values());
  for (const [receipt, found] of unnamed) {
    const free = found.filter((l) => !taken.has(l.flowId));
    if (free.length > 0) toConfirm.push({ receipt, lines: free.length, named: false });
    else waiting.push(receipt);
  }
  return { attached, toConfirm, waiting };
}

/**
 * Stores the plan on the receipts and ties each attached line to its receipt's loan. Writes only what
 * changed; a tie on file, `refused` included, is never touched.
 */
export function storeMortgageReceiptCharges(plan: ReceiptChargePlan): void {
  const receipts = storedReceipts();
  const changed = receipts.filter((r) => r.flow_id !== (plan.attached.get(r.id) ?? null));
  const put = db.prepare(`UPDATE mortgage_payment_receipts SET flow_id = ? WHERE id = ?`);
  // Freed first: two receipts can trade lines, and a line is one receipt's.
  for (const r of changed) if (r.flow_id != null) put.run(null, r.id);
  const tie = db.prepare(
    `INSERT INTO loan_cuota_links (flow_id, loan_account_id, status, link_source) VALUES (?, ?, 'linked', 'auto') ON CONFLICT(flow_id) DO NOTHING`
  );
  for (const r of receipts) {
    const flowId = plan.attached.get(r.id);
    if (flowId == null) continue;
    if (changed.includes(r)) put.run(flowId, r.id);
    const loan = loanOfLenderCredit(r.lender, r.credit_number);
    if (loan != null) tie.run(flowId, loan);
  }
}

/** Whether the bank's text names the lender: its slug as a whole word («TOKU *METLIFE HIPOTE»). */
const namesLender = (text: string, lender: string): boolean => text.split(/[^\p{L}\p{N}]+/u).includes(lender.toUpperCase());

const receiptName = (r: Receipt): string => `${r.lender}, payment ${r.dividend_number} of ${r.paid_on} (${r.amount_clp} CLP)`;

/**
 * The conditions of the receipts with no charge. One is asked about while a person is needed; one that
 * waits is reported once the bank has had its days, and only if it was recent then: an older one is
 * from before the documents on file.
 */
export function settleMortgageReceiptConditions(plan: ReceiptChargePlan, todayYmd: string = chileCalendarTodayYmd()): void {
  const standing = new Set<string>();
  for (const { receipt, lines, named } of plan.toConfirm) {
    const key = mortgageReceiptToConfirmConditionKey(receipt.id);
    standing.add(key);
    raiseConditionOnce(
      key,
      `Mortgage receipt to match: ${receiptName(receipt)}`,
      (named
        ? `${lines === 1 ? "The bank line that fits this receipt fits another one too" : `${lines} bank lines fit this receipt equally`}, so it is matched to none. `
        : `${lines === 1 ? "A bank line" : `${lines} bank lines`} of exactly this receipt's pesos may be its payment, but the bank's text does not name the lender. `) +
        `On the loan's page, under its bank payments, tie the line that paid it, or mark the ones that did not as «not a payment». ` +
        `If the property and its loan are not in the app yet, create them first.`
    );
  }
  const open = new Set(openAppMessageKeys(WAITING_PREFIX));
  const since = chileCalendarAddDays(todayYmd, -MATCH_WINDOWS.mortgage_cuota_check_window.daysBefore);
  for (const receipt of plan.waiting) {
    const key = mortgageReceiptWaitingConditionKey(receipt.id);
    const overdue = todayYmd >= addBusinessDaysIso(receipt.paid_on, MATCH_WINDOWS.mortgage_cuota_overdue.daysAfter, isChileBusinessDay);
    if (!open.has(key) && !(overdue && receipt.paid_on >= since)) continue;
    standing.add(key);
    raiseConditionOnce(
      key,
      `Mortgage receipt without its charge: ${receiptName(receipt)}`,
      `The lender's receipt says this was paid, and no card or account on file shows a charge of those pesos on those days. ` +
        `Nothing was added for it. It ends by itself when the statement or the bank's listing that has the charge is imported.`
    );
  }
  for (const key of [...open, ...openAppMessageKeys(CONFIRM_PREFIX)]) if (!standing.has(key)) resolveAppMessages(key);
}

/** Whether a lender's receipt of a payment of `amountClp` on `paidOn` is on file and still without its bank line. */
export function receiptWaitsForLine(paidOn: string, amountClp: number): boolean {
  return db.prepare(`SELECT 1 FROM mortgage_payment_receipts WHERE paid_on = ? AND amount_clp = ? AND flow_id IS NULL`).get(paidOn, amountClp) !== undefined;
}
