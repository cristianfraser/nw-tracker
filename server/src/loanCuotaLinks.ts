/**
 * Which bank movements paid a loan's cuota, for any lender and any paying account.
 *
 * Two stored things, and nothing read from a note or decided again at read time:
 * - a **matcher** (`loan_cuota_matchers`): how the loan's cuota shows up at the bank, declared by
 *   the person on the loan — the account that pays (a checking account, a cuenta vista, a card) and
 *   the words the bank prints, taken from a movement on file. Every word must be in the movement's
 *   text. A loan's `lender_pattern` roles (`accountRoles.ts`) are matchers of the same shape that
 *   name no paying account; they read card lines only, as they always did.
 * - a **link** (`loan_cuota_links`): one bank movement (its flow) paid one loan. Written when a
 *   movement first fits a matcher (`syncLoanCuotaLinks`, run with the expense links after every
 *   import and write) or when the person ties one by hand, and never rewritten by the sync: a
 *   movement the person untied stays `refused`, so running it again changes nothing.
 *
 * A link says who was paid, not how the payment splits: principal, interest and insurance are what
 * the lender states (`loan_payments`). A linked movement and the ledger cuota of exactly its pesos
 * are then tied by the `funded_deposit` link (`expenseDepositLinks.ts`), which is what splits the
 * expense; a linked movement with no cuota in the ledger yet is listed on the loan as waiting for
 * its detail.
 */
import { lenderMerchantPatternsOfLoan, propertyLoanPairsWithLoan } from "./accountRoles.js";
import { normalizeCcExpenseMerchantKey } from "./ccExpenseCategories.js";
import { db } from "./db.js";
import { dbStateMemo } from "./dbStateMemo.js";
import { flowIdForKey } from "./flows/flowIdentity.js";
import { keyTarget } from "./flows/flowKeyedAssignments.js";
import { InputError } from "./inputError.js";

export type LoanCuotaMatcher = { id: number; loan_account_id: number; paying_account_id: number; pattern: string };

type MatcherRow = { id: number; loan_account_id: number; paying_account_id: number; pattern: string };

function allMatchers(): MatcherRow[] {
  return dbStateMemo("loan_cuota_matchers", 0, () =>
    db
      .prepare(`SELECT id, loan_account_id, paying_account_id, pattern FROM loan_cuota_matchers ORDER BY id`)
      .all() as MatcherRow[]
  );
}

/** The matchers the person declared on loan `loanAccountId`, oldest first. */
export function loanCuotaMatchers(loanAccountId: number): LoanCuotaMatcher[] {
  return allMatchers().filter((m) => m.loan_account_id === loanAccountId);
}

const wordsOf = (pattern: string): string[] => pattern.split(/\s+/).filter(Boolean);

/**
 * The words a matcher made from the bank's text `merchant` holds: the text as every matcher reads
 * it (`normalizeCcExpenseMerchantKey`), without the tokens that carry a digit — a document number,
 * a date or an amount the bank prints into the description changes with every payment.
 */
export function cuotaMatcherPatternFromBankText(merchant: string): string {
  return wordsOf(normalizeCcExpenseMerchantKey(merchant))
    .filter((w) => !/\d/.test(w))
    .join(" ");
}

/**
 * Whether a bank text (in the matchers' reading) holds every word of a declared matcher, each as a
 * whole word: «CREDITO» must not fit «MICROCREDITO», nor «101» a longer operation number.
 */
export function bankTextHasWords(key: string, words: readonly string[]): boolean {
  if (words.length === 0) return false;
  const have = new Set(wordsOf(key));
  return words.every((w) => have.has(w));
}

type LinkableLine = { source: string; account_id: number; purchase_key: string; merchant: string | null; amount_clp: number };

/** The loans whose matchers fit a bank line: declared ones on its account, lender patterns on a card line. */
function loansMatchingLine(line: LinkableLine, loans: readonly number[]): number[] {
  const key = normalizeCcExpenseMerchantKey(line.merchant ?? "");
  if (!key) return [];
  // A lender pattern is a fragment of the merchant as card statements cut it, so it is searched as text.
  const fits = (words: readonly string[]) => words.length > 0 && words.every((w) => key.includes(w));
  const declared = allMatchers();
  return loans.filter(
    (loan) =>
      declared.some((m) => m.loan_account_id === loan && m.paying_account_id === line.account_id && bankTextHasWords(key, wordsOf(m.pattern))) ||
      (line.source === "cc" && lenderMerchantPatternsOfLoan(loan).some(fits))
  );
}

/** Every loan a matcher or a lender pattern is declared on. */
function loansWithMatchers(): number[] {
  const loans = new Set(allMatchers().map((m) => m.loan_account_id));
  for (const { loanAccountId } of propertyLoanPairsWithLoan()) {
    if (lenderMerchantPatternsOfLoan(loanAccountId).length > 0) loans.add(loanAccountId);
  }
  return [...loans].sort((a, b) => a - b);
}

const BANK_LINE_SOURCES: ReadonlySet<string> = new Set(["cc", "checking"]);

/**
 * Links each bank line that fits exactly one loan's matchers and carries no link yet. A line that
 * fits two loans is left for the person. Insert-only: a link on file, `refused` included, is never
 * touched, so a second run writes nothing.
 */
export function syncLoanCuotaLinks(lines: readonly LinkableLine[]): void {
  const loans = loansWithMatchers();
  if (loans.length === 0) return;
  const has = db.prepare(`SELECT 1 FROM loan_cuota_links WHERE flow_id = ?`);
  const insert = db.prepare(
    `INSERT INTO loan_cuota_links (flow_id, loan_account_id, status, link_source) VALUES (?, ?, 'linked', 'auto')`
  );
  for (const line of lines) {
    if (!BANK_LINE_SOURCES.has(line.source) || !(line.amount_clp > 0)) continue;
    const fit = loansMatchingLine(line, loans);
    if (fit.length !== 1) continue;
    const flowId = keyTarget(line.purchase_key, true).flowId;
    if (has.get(flowId) == null) insert.run(flowId, fit[0]);
  }
}

/** The loan a bank line's flow is linked to (`linked` rows only), or null. */
export function linkedLoanOfPurchaseKey(purchaseKey: string): number | null {
  const flowId = flowIdForKey(purchaseKey);
  if (flowId == null) return null;
  return linkedLoanOfFlow(flowId);
}

/** A person said this bank line is no cuota (`refused`): no pairing may take it, the card fallback included. */
export function isRefusedCuotaLine(purchaseKey: string): boolean {
  const flowId = flowIdForKey(purchaseKey);
  if (flowId == null) return false;
  return db.prepare(`SELECT 1 FROM loan_cuota_links WHERE flow_id = ? AND status = 'refused'`).get(flowId) != null;
}

function linkedLoanOfFlow(flowId: number): number | null {
  const row = db
    .prepare(`SELECT loan_account_id FROM loan_cuota_links WHERE flow_id = ? AND status = 'linked'`)
    .get(flowId) as { loan_account_id: number } | undefined;
  return row?.loan_account_id ?? null;
}

/** The flows linked to loan `loanAccountId`, with who linked each. */
export function linkedFlowsOfLoan(loanAccountId: number): Map<number, "auto" | "manual"> {
  const rows = db
    .prepare(`SELECT flow_id, link_source FROM loan_cuota_links WHERE loan_account_id = ? AND status = 'linked'`)
    .all(loanAccountId) as { flow_id: number; link_source: "auto" | "manual" }[];
  return new Map(rows.map((r) => [r.flow_id, r.link_source]));
}

function requireLoan(loanAccountId: number): void {
  if (!propertyLoanPairsWithLoan().some((p) => p.loanAccountId === loanAccountId)) {
    throw new InputError(`account ${loanAccountId} is not the loan of a property`);
  }
}

/**
 * Declares a matcher on a loan: `payingAccountId` pays, and every word of `pattern` (already in the
 * matchers' reading of a bank text) must be in a movement's text for it to fit.
 */
export function declareLoanCuotaMatcher(loanAccountId: number, payingAccountId: number, pattern: string): void {
  requireLoan(loanAccountId);
  const text = wordsOf(pattern).join(" ");
  if (!text) throw new InputError("a cuota matcher needs at least one word");
  db.prepare(`INSERT OR IGNORE INTO loan_cuota_matchers (loan_account_id, paying_account_id, pattern) VALUES (?, ?, ?)`).run(
    loanAccountId,
    payingAccountId,
    text
  );
}

/**
 * Removes a matcher, and with it the loan's links no person made: the next sync ties again what
 * the matchers left still fit. A link made or refused by hand stays.
 */
export function removeLoanCuotaMatcher(loanAccountId: number, matcherId: number): void {
  db.transaction(() => {
    const done = db.prepare(`DELETE FROM loan_cuota_matchers WHERE id = ? AND loan_account_id = ?`).run(matcherId, loanAccountId);
    if (done.changes === 0) throw new InputError(`loan ${loanAccountId} has no matcher ${matcherId}`);
    db.prepare(`DELETE FROM loan_cuota_links WHERE loan_account_id = ? AND link_source = 'auto'`).run(loanAccountId);
  })();
}

/**
 * Ties (`linked`) or unties (`refused`) one bank line and a loan by hand. A line linked to another
 * loan must be untied there first.
 */
export function setLoanCuotaLink(loanAccountId: number, purchaseKey: string, status: "linked" | "refused"): void {
  requireLoan(loanAccountId);
  const flowId = keyTarget(purchaseKey, true).flowId;
  const other = linkedLoanOfFlow(flowId);
  if (other != null && other !== loanAccountId) {
    throw new InputError(`that movement is tied to loan ${other}; untie it there first`);
  }
  db.prepare(
    `INSERT INTO loan_cuota_links (flow_id, loan_account_id, status, link_source) VALUES (?, ?, ?, 'manual')
     ON CONFLICT(flow_id) DO UPDATE SET loan_account_id = excluded.loan_account_id, status = excluded.status, link_source = 'manual'`
  ).run(flowId, loanAccountId, status);
}
