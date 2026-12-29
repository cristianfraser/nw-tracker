/**
 * The loan page's «how the cuota shows at the bank» section and its writes: the declared matchers,
 * the bank lines tied to the loan, the lines a matcher can be taken from, and what declaring one
 * ties. Lines are the Expenses page's (`cachedFlowsExpenseLines`), named by their expense key; the
 * rules are in `loanCuotaLinks.ts`.
 */
import type {
  LoanCuotaCandidateLine,
  LoanCuotaLinkedLine,
  LoanCuotaLinksResponse,
  LoanCuotaMatcherResult,
} from "nw-tracker-contracts/dto";
import { accountProfile } from "./accountProfile.js";
import { db } from "./db.js";
import { deptoPropertyIdOfAccount } from "./accountRoles.js";
import { normalizeCcExpenseMerchantKey } from "./ccExpenseCategories.js";
import { isFinancingProjectionKey } from "./ccFacturadoFinancingProjectionLines.js";
import { DEPTO_PAYMENT_CURRENCY } from "./deptoDividendosLedger.js";
import { isHomeCurrency } from "./displayUnits.js";
import type { FlowCcExpenseLineRow } from "./expenseLineTypes.js";
import { requestExpenseLinkSync } from "./expenseLinkSync.js";
import { flowIdForKey } from "./flows/flowIdentity.js";
import { cachedFlowsExpenseLines } from "./flowsMortgageCarrying.js";
import { InputError } from "./inputError.js";
import {
  bankTextHasWords,
  cuotaMatcherPatternFromBankText,
  declareLoanCuotaMatcher,
  firstCuotaDay,
  isRefusedCuotaLine,
  linkedFlowsOfLoan,
  linkedLoanOfPurchaseKey,
  loanCuotaMatchers,
  removeLoanCuotaMatcher,
  setLoanCuotaLink,
} from "./loanCuotaLinks.js";
import { loadMortgageCuotaLinkedFlows } from "./mortgagePaymentCardMatch.js";
import { ambiguousMortgageCuotasOfLoan } from "./expenseDepositLinks.js";
import { deptoLedgerForLoan } from "./deptoLedgerFromMovements.js";
import { loanCapitalPayments } from "./loanCapitalPaymentsPayload.js";

/** How many lines a candidate search returns. */
const CANDIDATE_LIMIT = 50;

/**
 * A bank line a cuota can be: a card charge or an account debit in pesos. A debit the expense lines
 * carry in two portions (spending and its deposit-paired part) is listed once, by its first.
 */
export function bankLines(): FlowCcExpenseLineRow[] {
  const seen = new Set<string>();
  return cachedFlowsExpenseLines().filter((l) => {
    if ((l.source !== "cc" && l.source !== "checking") || !(l.amount_clp > 0)) return false;
    if (isFinancingProjectionKey(l.purchase_key)) return false;
    // A line in another currency carries converted pesos, which no cuota's bank movement equals.
    if (l.amount != null && !isHomeCurrency(l.amount.currency)) return false;
    const id = `${l.source}:${l.statement_line_id}`;
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

const dayOf = (l: FlowCcExpenseLineRow): string => l.purchase_on ?? l.occurred_on;

function candidateDto(l: FlowCcExpenseLineRow): LoanCuotaCandidateLine {
  return {
    purchase_key: l.purchase_key,
    source: l.source === "cc" ? "card" : "account",
    account_id: l.account_id,
    account_name: accountProfile(l.account_id).name,
    date: dayOf(l),
    merchant: l.merchant ?? "",
    amount: { value: Math.round(l.amount_clp), currency: DEPTO_PAYMENT_CURRENCY },
    suggested_pattern: cuotaMatcherPatternFromBankText(l.merchant ?? ""),
  };
}

const newestFirst = (a: FlowCcExpenseLineRow, b: FlowCcExpenseLineRow): number =>
  dayOf(b).localeCompare(dayOf(a)) || a.purchase_key.localeCompare(b.purchase_key);

function requireLoanProperty(loanAccountId: number): number {
  const propertyId = deptoPropertyIdOfAccount(loanAccountId);
  if (propertyId == null || propertyId === loanAccountId) throw new InputError(`account ${loanAccountId} is not the loan of a property`);
  return propertyId;
}

export function loanCuotaLinksResponse(loanAccountId: number): LoanCuotaLinksResponse {
  const propertyId = requireLoanProperty(loanAccountId);
  const lines = bankLines();
  const linkedFlows = linkedFlowsOfLoan(loanAccountId);
  const cuotaOfFlow = new Map([...loadMortgageCuotaLinkedFlows(propertyId)].map(([cuota, flowId]) => [flowId, cuota]));
  const linked: LoanCuotaLinkedLine[] = [];
  const seen = new Set<number>();
  for (const l of [...lines].sort(newestFirst)) {
    const flowId = l.flow_id ?? flowIdForKey(l.purchase_key);
    if (flowId == null || seen.has(flowId)) continue;
    const source = linkedFlows.get(flowId);
    if (source == null) continue;
    seen.add(flowId);
    linked.push({ ...candidateDto(l), cuota: cuotaOfFlow.get(flowId) ?? null, link_source: source });
  }
  return {
    loan_account_id: loanAccountId,
    matchers: loanCuotaMatchers(loanAccountId).map((m) => ({
      id: m.id,
      paying_account_id: m.paying_account_id,
      paying_account_name: accountProfile(m.paying_account_id).name,
      pattern: m.pattern,
    })),
    linked,
    to_pick: ambiguousMortgageCuotasOfLoan(loanAccountId, lines).map((a) => {
      const sheet = deptoLedgerForLoan(loanAccountId).find((r) => r.cuota === a.cuota);
      if (!sheet) throw new Error(`loan ${loanAccountId}: cuota ${a.cuota} waits for a pick and is not in the ledger`);
      const keys = new Set(a.lines.map((l) => l.purchase_key));
      return {
        cuota: a.cuota,
        paid_on: a.occurred_on,
        amount: { value: sheet.pago_clp, currency: sheet.payment_currency },
        lines: lines.filter((l) => keys.has(l.purchase_key)).sort(newestFirst).map(candidateDto),
      };
    }),
    capital: loanCapitalPayments(loanAccountId, lines),
  };
}

/**
 * The bank lines a matcher can be taken from: tied to no loan, newest first, their text holding
 * every word of `query` (no query: every line).
 */
export function loanCuotaCandidates(loanAccountId: number, query: string): LoanCuotaCandidateLine[] {
  requireLoanProperty(loanAccountId);
  const words = normalizeCcExpenseMerchantKey(query).split(/\s+/).filter(Boolean);
  const out: LoanCuotaCandidateLine[] = [];
  for (const l of bankLines().sort(newestFirst)) {
    const key = normalizeCcExpenseMerchantKey(l.merchant ?? "");
    if (!key || !words.every((w) => key.includes(w))) continue;
    if (linkedLoanOfPurchaseKey(l.purchase_key) != null) continue;
    out.push(candidateDto(l));
    if (out.length >= CANDIDATE_LIMIT) break;
  }
  return out;
}

function lineOfKey(purchaseKey: string): FlowCcExpenseLineRow {
  const line = bankLines().find((l) => l.purchase_key === purchaseKey);
  if (!line) throw new InputError(`no bank movement on file carries «${purchaseKey}»`);
  return line;
}

/** The pattern a matcher from `line` would hold, checked as `declareLoanCuotaMatcher` checks it. */
function matcherPattern(line: FlowCcExpenseLineRow, pattern: string | null | undefined): string {
  const words = (pattern != null ? normalizeCcExpenseMerchantKey(pattern) : cuotaMatcherPatternFromBankText(line.merchant ?? ""))
    .split(/\s+/)
    .filter(Boolean);
  const key = normalizeCcExpenseMerchantKey(line.merchant ?? "");
  if (words.length === 0) throw new InputError("the movement's text leaves no word to recognise the cuota by");
  const have = new Set(key.split(/\s+/));
  const missing = words.filter((w) => !have.has(w));
  if (missing.length > 0) throw new InputError(`the movement's text does not contain: ${missing.join(" ")}`);
  return words.join(" ");
}

/** What a matcher taken from the line `purchaseKey` would tie: the account's lines that fit and are tied to no loan. */
export function previewLoanCuotaMatcher(loanAccountId: number, purchaseKey: string, pattern?: string | null): LoanCuotaMatcherResult {
  requireLoanProperty(loanAccountId);
  const from = lineOfKey(purchaseKey);
  const text = matcherPattern(from, pattern);
  const words = text.split(" ");
  const firstDay = firstCuotaDay(loanAccountId) ?? "";
  const lines = bankLines()
    .filter((l) => l.account_id === from.account_id && dayOf(l) >= firstDay)
    .filter((l) => bankTextHasWords(normalizeCcExpenseMerchantKey(l.merchant ?? ""), words))
    // Tied to no loan, and not one a person marked «not a payment»: the sync never ties those.
    .filter((l) => linkedLoanOfPurchaseKey(l.purchase_key) == null && !isRefusedCuotaLine(l.purchase_key))
    .sort(newestFirst)
    .map(candidateDto);
  return { pattern: text, paying_account_id: from.account_id, lines };
}

/**
 * Runs a write to the matchers or links with the pairing sync that reads them, as one: a sync that
 * throws takes the write back, so the two never disagree on file.
 */
function withPairingSync(write: () => void): void {
  db.transaction(() => {
    write();
    requestExpenseLinkSync();
  })();
}

/** Declares the matcher and ties what it fits now; movements imported later are tied as they arrive. */
export function declareLoanCuotaMatcherFromLine(loanAccountId: number, purchaseKey: string, pattern?: string | null): LoanCuotaMatcherResult {
  const preview = previewLoanCuotaMatcher(loanAccountId, purchaseKey, pattern);
  const from = lineOfKey(purchaseKey);
  withPairingSync(() => declareLoanCuotaMatcher(loanAccountId, from.account_id, preview.pattern));
  return preview;
}

/** Removes a declared matcher; what the others still fit is tied again. */
export function removeLoanCuotaMatcherOfLoan(loanAccountId: number, matcherId: number): void {
  withPairingSync(() => removeLoanCuotaMatcher(loanAccountId, matcherId));
}

/**
 * The person's pick for a cuota several bank lines fit: `purchaseKey` is tied to the loan and the
 * other candidates are marked «not a payment», so the sync finds one line and pairs it. A line
 * refused here that paid another cuota can be tied again from the search: the pair made now stays.
 */
export function pickLoanCuotaLine(loanAccountId: number, cuota: string, purchaseKey: string): void {
  requireLoanProperty(loanAccountId);
  const waiting = ambiguousMortgageCuotasOfLoan(loanAccountId, bankLines()).find((a) => a.cuota === cuota);
  if (!waiting) throw new InputError(`cuota ${cuota} of loan ${loanAccountId} waits for no pick`);
  if (!waiting.lines.some((l) => l.purchase_key === purchaseKey)) throw new InputError(`«${purchaseKey}» is not one of the bank movements that fit cuota ${cuota}`);
  withPairingSync(() => {
    for (const l of waiting.lines) setLoanCuotaLink(loanAccountId, l.purchase_key, l.purchase_key === purchaseKey ? "linked" : "refused");
  });
}

/** Ties or unties one bank line by hand, then re-derives the cuota pairings that read the tie. */
export function setLoanCuotaLinkOfLine(loanAccountId: number, purchaseKey: string, status: "linked" | "refused"): void {
  withPairingSync(() => setLoanCuotaLink(loanAccountId, purchaseKey, status));
}
