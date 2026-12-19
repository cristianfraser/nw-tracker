/**
 * The card purchases module, read side (docs/untangle-plan.md F10, the views of
 * `docs/untangle-audit-line-readers.md`). A card purchase is one of: a plain one-shot line, a line
 * with a plan overlay (the line the plan was bought with, which the plan supersedes), or a plan
 * with no line (a statement-owned plan, or a plan whose line is gone). The rule «a line that has a
 * plan counts once» lives here only: {@link supersededOneShotLineIds} is what every reader that
 * sums one-shot lines leaves out, and {@link oneShotLinesSupersededByPlans} what the write side
 * removes when it settles a line into its plan.
 *
 * Views (the audit's numbering): 1 debt events ({@link debtEventLines}, {@link planPurchaseEvents}),
 * 2 billed and open-cycle lines ({@link billedOneShotLines},
 * {@link linesOfStatement}, {@link openCycleCuotaPurchaseLines}), 3 expense evidence
 * ({@link expenseEvidenceLines}), 4 plans ({@link planRows}, {@link ledgerPlans},
 * {@link ledgerPlanCuotas}, {@link planPrintedCuotaLines}, {@link lineForPayment} — the plan ↔ line
 * join on `parser_row_id` stays inside), 5 payment evidence ({@link framePaymentLines},
 * {@link otherStreamDebtAbonoLines}, {@link traspasoOtherStreamLegs}), 6 is a filter on 1 and 3 by kind, 7 the
 * search the matchers of other domains run ({@link findLines}). {@link effectivePurchases} returns
 * each purchase once. Readers that own rows (writers, import identity, re-key movers) still read the
 * tables; the guard test (`purchasesRawTableGuard.test.ts`) lists them.
 *
 * Import rule: this module imports only leaf modules (no card ledger, no expense pipeline), so the
 * card domain can depend on it without closing an import cycle.
 */
import { minorAmountSql } from "../moneySql.js";
import type { Database } from "better-sqlite3";
import type { CcCuotaPurchaseKind } from "../ccCuotaPurchaseKinds.js";
import type { CcCuotaSplitRule } from "./cuotaSplit.js";
import { ccCuotaSplitRuleForAccount } from "../ccIssuerForAccount.js";
import { db } from "../db.js";
import { dbStateMemo } from "../dbStateMemo.js";
import { roundToCurrency, wholeMinorIn } from "../displayUnits.js";
import { cardBillingCurrency, cardPlanCurrencies } from "./cardCurrencies.js";
import {
  isInstallmentContractSummaryMerchant,
  merchantStemForInstallmentDedupe,
} from "../ccInstallmentLineDedupe.js";
import { statementLineDateIso } from "../ccInstallmentPayBy.js";
import { installmentAmountMatcher, installmentMerchantStemsMatch } from "../matching/installmentAmount.js";
import { addCalendarMonths, normalizeMerchantText, parseDdMmYyToIso, parseYearMonth, stripBciTerminalSuffix, isCcUsdDebtAbonoMerchant, isWebPasteCutOf } from "nw-tracker-contracts";
import { paymentStatementMonthYm } from "./statementMonth.js";
import { billingMonthContainingPurchase, lastPdfBillingMonthForAccount } from "./facturacion.js";

/** A plan as the line matchers read it (`cc_installment_purchases`). */
export type CardPlanForMatching = {
  id: number;
  purchase_date: string;
  /** The principal, in `currency` (the plan's: its statement's). */
  total_amount: number;
  currency: string;
  cuotas_totales: number;
  merchant: string | null;
  twin_index: number;
  /**
   * `manual` for a plan not from a statement (hand-entered, converted from a line, or written from
   * the card feed): each such row is its own purchase, never merged with another by its facts
   * ({@link dedupeInstallmentPurchaseLedgerRows}).
   */
  source: string;
  /** How the card's issuer splits the plan into cuotas (`CcIssuerDef.cuota_split`, and whether it is evidenced): which amounts are one of its cuotas. */
  cuota_split: CcCuotaSplitRule;
  /**
   * Every distinct cuota the statements printed for the plan (its indexed `cc_installment_payments`,
   * in its currency; {@link printedCuotasByPlanForAccount}): a re-listed cuota equal to one of them is
   * the plan's, whatever the split says (an interest plan's cuotas, a principal a coin off the total).
   */
  printed_cuotas: readonly number[];
  /**
   * The renderings ({@link oneShotLineRendering}) of the one-shot lines the plan already took: their
   * evidence stays on its flow as history (`foldLineFlowOntoPlan`), so a later pass does not hand
   * the plan an identical twin line once its own line is gone ({@link withTakenRenderings}).
   */
  taken_renderings?: readonly string[];
  /**
   * The one-shot lines on the plan's own flow: the line a plan was converted from stays on file on
   * its plan's flow, so the plan covers exactly that line, by id ({@link withOwnLines}).
   */
  own_line_ids?: readonly number[];
};

/** A one-shot statement line (`installment_flag = 0`) with a positive amount. */
export type CardOneShotLine = {
  statement_line_id: number;
  merchant: string | null;
  transaction_date: string | null;
  posting_date: string | null;
  /** The line's amount in its own `currency` (a plan matches it only in that currency). */
  amount: number;
  currency: string;
  purchase_date_iso: string | null;
};

// ---------------------------------------------------------------------------------------------
// Plan identity
// ---------------------------------------------------------------------------------------------

/**
 * A plan's identity fingerprint: purchase date, total, count, merchant stem and twin index. Twin
 * purchases (identical, same day, each in cuotas) differ only in `twin_index` (migration 187).
 */
export function installmentPurchaseLedgerDedupeKey(pr: {
  purchase_date: string;
  total_amount: number;
  /** The plan's currency: two plans in different currencies are two purchases (docs/history/card-statement-streams-plan.md §C). */
  currency: string;
  cuotas_totales: number;
  merchant: string | null;
  twin_index: number;
}): string {
  return [
    pr.purchase_date,
    String(pr.total_amount),
    String(pr.cuotas_totales),
    merchantStemForInstallmentDedupe(pr.merchant),
    String(pr.twin_index),
    pr.currency,
  ].join("\t");
}

/**
 * One statement plan per identity fingerprint: a contract-summary row («03 CUOTAS COMERC») gives way
 * to the plan of the same purchase under its real merchant; between two of the same standing the
 * newer id stays. A plan not from a statement (`source = 'manual'`) is its own purchase, known by its
 * id and flow, and always stays: two identical purchases converted to cuotas are two plans.
 */
export function dedupeInstallmentPurchaseLedgerRows<
  T extends {
    id: number;
    purchase_date: string;
    total_amount: number;
    currency: string;
    cuotas_totales: number;
    merchant: string | null;
    twin_index: number;
    source?: string;
  },
>(purchases: readonly T[]): T[] {
  const byKey = new Map<string, T>();
  const own: T[] = [];
  for (const pr of purchases) {
    if (pr.source === "manual") {
      own.push(pr);
      continue;
    }
    const key = installmentPurchaseLedgerDedupeKey(pr);
    const prev = byKey.get(key);
    if (!prev) {
      byKey.set(key, pr);
      continue;
    }
    const prevSummary = isInstallmentContractSummaryMerchant(prev.merchant);
    const curSummary = isInstallmentContractSummaryMerchant(pr.merchant);
    if (prevSummary && !curSummary) {
      byKey.set(key, pr);
      continue;
    }
    if (!prevSummary && curSummary) continue;
    if (pr.id > prev.id) byKey.set(key, pr);
  }
  return [...byKey.values(), ...own];
}

/**
 * The account's plans as the line matchers read them, before any dedupe: with their source, the
 * renderings they took ({@link withTakenRenderings}) and the lines on their own flow
 * ({@link withOwnLines}).
 */
export function plansForLineMatchingOnFile(accountId: number): CardPlanForMatching[] {
  const rows = db
    .prepare(
      `SELECT id, purchase_date, ${minorAmountSql("total_amount_minor", "currency")} AS total_amount, currency, cuotas_totales, merchant, twin_index, source
       FROM cc_installment_purchases WHERE account_id = ?`
    )
    .all(accountId) as Omit<CardPlanForMatching, "cuota_split" | "printed_cuotas">[];
  if (rows.length === 0) return [];
  // A plan is on a card master, whose issuer splits it.
  const cuota_split = ccCuotaSplitRuleForAccount(accountId);
  const printed = printedCuotasByPlanForAccount(accountId);
  return withOwnLines(
    accountId,
    withTakenRenderings(accountId, rows.map((r) => ({ ...r, cuota_split, printed_cuotas: printed.get(r.id) ?? [] })))
  );
}

/**
 * The distinct cuota amounts the statements printed for each plan of the account (its indexed
 * `cc_installment_payments`: cuota 1..N, never a 00/N preamble or an unindexed summary row), in the
 * plan's currency, ascending.
 */
export function printedCuotasByPlanForAccount(accountId: number): Map<number, number[]> {
  const rows = db
    .prepare(
      `SELECT DISTINCT c.purchase_id, ${minorAmountSql("c.amount_minor", "c.currency")} AS amount FROM cc_installment_payments c
       JOIN cc_installment_purchases p ON p.id = c.purchase_id
       WHERE p.account_id = ? AND c.cuota_current >= 1 ORDER BY c.purchase_id, ${minorAmountSql("c.amount_minor", "c.currency")}`
    )
    .all(accountId) as { purchase_id: number; amount: number }[];
  const out = new Map<number, number[]>();
  for (const r of rows) out.set(r.purchase_id, [...(out.get(r.purchase_id) ?? []), r.amount]);
  return out;
}

/** The account's plans, one per statement identity, as the line matchers read them. */
export function listPlansForLineMatching(accountId: number): CardPlanForMatching[] {
  return dedupeInstallmentPurchaseLedgerRows(plansForLineMatchingOnFile(accountId));
}

/**
 * The lines converted to cuotas on the card: the one-shot lines on the flow of a plan not from a
 * statement (a conversion leaves the line there). Such a line is the movement its plan stands for:
 * the expense lines show it as the plan's «Total» row (`mergeInstallmentPurchaseTotalsIntoLines`).
 */
export function convertedLineIds(accountId: number): Set<number> {
  return new Set(
    (
      db
        .prepare(
          `SELECT l.id FROM cc_installment_purchases p
           JOIN cc_statement_lines l ON l.flow_id = p.flow_id AND l.installment_flag = 0
           WHERE p.account_id = ? AND p.source = 'manual'`
        )
        .all(accountId) as { id: number }[]
    ).map((r) => r.id)
  );
}

/** The plans the card feed created (`cc_feed_installment_plans`): the bank stated the purchase is in cuotas, and its count. */
export function feedCreatedPlanIds(): Set<number> {
  return new Set((db.prepare(`SELECT purchase_id FROM cc_feed_installment_plans`).all() as { purchase_id: number }[]).map((r) => r.purchase_id));
}

/** The plan not from a statement a line was converted into (the plan on the line's flow), or null. */
export function planOfConvertedLine(lineId: number): number | null {
  const row = db
    .prepare(
      `SELECT p.id FROM cc_statement_lines l
       JOIN cc_installment_purchases p ON p.flow_id = l.flow_id AND p.source = 'manual'
       WHERE l.id = ? AND l.installment_flag = 0`
    )
    .get(lineId) as { id: number } | undefined;
  return row?.id ?? null;
}

/**
 * Each plan with the one-shot lines on its own flow. Only a conversion leaves a one-shot line on a
 * plan's flow (every other path deletes the line a plan supersedes once its flow folds in), and that
 * line is the plan's purchase, whatever else on the card prints the same facts.
 */
export function withOwnLines<P extends Omit<CardPlanForMatching, "cuota_split" | "printed_cuotas">>(accountId: number, plans: readonly P[]): P[] {
  const rows = db
    .prepare(
      `SELECT p.id AS plan_id, l.id AS line_id
       FROM cc_installment_purchases p
       JOIN cc_statement_lines l ON l.flow_id = p.flow_id AND l.installment_flag = 0
       WHERE p.account_id = ?
       ORDER BY l.id`
    )
    .all(accountId) as { plan_id: number; line_id: number }[];
  if (rows.length === 0) return [...plans];
  const own = new Map<number, number[]>();
  for (const r of rows) own.set(r.plan_id, [...(own.get(r.plan_id) ?? []), r.line_id]);
  return plans.map((p) => (own.has(p.id) ? { ...p, own_line_ids: own.get(p.id)! } : p));
}

/** What makes two one-shot lines two charges rather than one rendered twice: the exact merchant text and the pesos. */
export function oneShotLineRendering(merchant: string | null, amount: number): string {
  return `${normalizeMerchantText(merchant)}|${Math.abs(Math.trunc(amount))}`;
}

/**
 * Each plan with the renderings of the one-shot lines it already took: the line evidence its flow
 * keeps as history that stands for its purchase. Twin plans on one flow (they share a key) share
 * those rows out in plan id order, one each, so the twin whose line has not come yet still has room.
 */
export function withTakenRenderings<P extends CardPlanForMatching>(accountId: number, plans: readonly P[]): P[] {
  const rows = db
    .prepare(
      `SELECT p.flow_id, e.id AS evidence_id, e.stated_description, ${minorAmountSql("e.stated_amount_minor", "e.stated_currency")} AS stated_amount, e.stated_currency, e.stated_on
       FROM cc_installment_purchases p JOIN flow_evidence e ON e.flow_id = p.flow_id
       WHERE p.account_id = ? AND e.source_table = 'restated:cc_statement_lines' AND ${minorAmountSql("e.stated_amount_minor", "e.stated_currency")} IS NOT NULL
       GROUP BY e.id ORDER BY e.id`
    )
    .all(accountId) as {
    flow_id: number;
    evidence_id: number;
    stated_description: string | null;
    stated_amount: number;
    stated_currency: string;
    stated_on: string | null;
  }[];
  if (rows.length === 0) return [...plans];
  const flowOf = new Map(
    (db.prepare(`SELECT id, flow_id FROM cc_installment_purchases WHERE account_id = ?`).all(accountId) as { id: number; flow_id: number | null }[]).map(
      (r) => [r.id, r.flow_id]
    )
  );
  const taken = new Map<number, string[]>();
  const byId = [...plans].sort((a, b) => a.id - b.id);
  for (const r of rows) {
    const amount = Math.abs(r.stated_amount);
    const holders = byId.filter((p) => flowOf.get(p.id) === r.flow_id && planMatchesOneShotLine(p, r.stated_description, r.stated_on, amount, r.stated_currency));
    if (holders.length === 0) continue;
    const rendering = oneShotLineRendering(r.stated_description, amount);
    const free = holders.find((p) => !(taken.get(p.id) ?? []).includes(rendering)) ?? holders[0]!;
    taken.set(free.id, [...(taken.get(free.id) ?? []), rendering]);
  }
  return plans.map((p) => (taken.has(p.id) ? { ...p, taken_renderings: taken.get(p.id)! } : p));
}

// ---------------------------------------------------------------------------------------------
// Merchant identity across sources
// ---------------------------------------------------------------------------------------------

/**
 * Strip BCI Lider merchant suffixes before cross-source comparison: the statement appends « (T)»
 * («ENTEL HOGAR (T)»), the web table «,CITY» («ENTEL HOGAR,SANTIAGO»). Applied to every card's
 * merchants, as it always was (a Santander paste merchant ends «, SANTIAGO» too).
 */
function normalizeBciMerchantForDedupe(merchant: string | null | undefined): string {
  return stripBciTerminalSuffix(normalizeMerchantText(merchant))
    .replace(/,\s*[A-ZÁÉÍÓÚÑ ]+$/i, "")
    .trim();
}

/** Web-paste «EXPRESS PLAZA L» vs PDF «RECAUDACION EX PLAZA LYON» (same Lyon parking charge). */
export function plazaLyonMerchantsMatch(a: string | null | undefined, b: string | null | undefined): boolean {
  const ua = normalizeMerchantText(a);
  const ub = normalizeMerchantText(b);
  if (!ua || !ub) return false;
  const plazaA = ua.includes("PLAZA") && (ua.includes("LYON") || ua.endsWith("PLAZA L"));
  const plazaB = ub.includes("PLAZA") && (ub.includes("LYON") || ub.endsWith("PLAZA L"));
  if (!plazaA || !plazaB) return false;
  return ua.includes("RECAUDACION") || ub.includes("RECAUDACION") || ua.includes("EXPRESS") || ub.includes("EXPRESS");
}

/** Whether two sources' merchants name the same purchase (exact, the Lyon alias, BCI suffixes, stems). */
export function merchantsMatchForCrossDedupe(a: string | null | undefined, b: string | null | undefined): boolean {
  const na = normalizeMerchantText(a);
  const nb = normalizeMerchantText(b);
  if (na && nb && na === nb) return true;
  if (plazaLyonMerchantsMatch(a, b)) return true;
  const ba = normalizeBciMerchantForDedupe(a);
  const bb = normalizeBciMerchantForDedupe(b);
  if (ba && bb && ba === bb) return true;
  return installmentMerchantStemsMatch(a, b);
}

/**
 * The same shop on a listing line and another listing's or a bucket line: equal, the 15-character
 * cut a manual paste (or a pending row) prints of the full name, or the cross-import rule.
 */
export function merchantsSame(a: string | null | undefined, b: string | null | undefined): boolean {
  const na = normalizeMerchantText(a);
  const nb = normalizeMerchantText(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  if (isWebPasteCutOf(na, nb) || isWebPasteCutOf(nb, na)) return true;
  return merchantsMatchForCrossDedupe(a, b);
}

// ---------------------------------------------------------------------------------------------
// Plan ↔ one-shot line
// ---------------------------------------------------------------------------------------------

/** A line's purchase day: its transaction date, else its posting date (dd/mm/yyyy → ISO). */
export function purchaseDateIsoFromLine(transaction_date: string | null, posting_date: string | null): string | null {
  return parseDdMmYyToIso(transaction_date ?? "") ?? parseDdMmYyToIso(posting_date ?? "");
}

/**
 * A one-shot line represents a plan's purchase when it is in the plan's currency (a plan is a
 * contract in its statement's currency), its amount is the full principal or a single cuota (the bank
 * lists the purchase at its total, then re-lists the cuota that will post), the merchants match and,
 * when the line has a date, it is the plan's purchase date. `amount` is in `currency`.
 */
export function planMatchesOneShotLine(
  plan: CardPlanForMatching,
  merchant: string | null,
  purchaseDateIso: string | null,
  amount: number,
  currency: string
): boolean {
  return planOneShotLineMatcher(plan)(merchant, purchaseDateIso, amount, currency);
}

/**
 * {@link planMatchesOneShotLine} for one plan asked about many lines: the plan's amount matcher
 * (`installmentAmountMatcher`: its cuotas computed once) is built once, the checks run in the same
 * order.
 */
function planOneShotLineMatcher(
  plan: CardPlanForMatching
): (merchant: string | null, purchaseDateIso: string | null, amount: number, currency: string) => boolean {
  const amountFits = installmentAmountMatcher(plan.total_amount, plan.cuotas_totales, plan.currency, plan.cuota_split, plan.printed_cuotas);
  return (merchant, purchaseDateIso, amount, currency) => {
    if (plan.currency !== currency) return false;
    if (!amountFits(amount)) return false;
    if (!merchantsMatchForCrossDedupe(plan.merchant, merchant)) return false;
    if (purchaseDateIso && plan.purchase_date !== purchaseDateIso) return false;
    return true;
  };
}

/** The account's plan a one-shot line of these facts belongs to, if any. */
export function findPlanForOneShotLine(
  accountId: number,
  merchant: string | null,
  purchaseDateIso: string | null,
  amount: number,
  currency: string
): CardPlanForMatching | null {
  return findPlanAmong(listPlansForLineMatching(accountId), merchant, purchaseDateIso, amount, currency);
}

/** {@link findPlanForOneShotLine} over given plans (one per identity, as the matchers read them). */
export function findPlanAmong<P extends CardPlanForMatching>(
  plans: readonly P[],
  merchant: string | null,
  purchaseDateIso: string | null,
  amount: number,
  currency: string
): P | null {
  const abs = Math.abs(roundToCurrency(amount, currency));
  if (abs <= 0) return null;
  for (const p of plans) {
    if (planMatchesOneShotLine(p, merchant, purchaseDateIso, abs, currency)) return p;
  }
  return null;
}

/**
 * The account's plans whose purchase a one-shot line on file stands for ({@link findPlanAmong}'s
 * rule, every match, in the line's currency): the bucket settlement's «covered by a plan» test, read
 * once the plans are on file. A plan is a contract in its statement's currency: only a plan in the
 * line's currency can be its purchase.
 */
export function plansCoveringOneShotLine(accountId: number, lineId: number): CardPlanForMatching[] {
  // A plan is a contract in its statement's currency: only a plan in the line's currency covers it.
  const line = db
    .prepare(
      `SELECT l.merchant, l.transaction_date, l.posting_date, ${minorAmountSql("l.amount_minor", "l.currency")} AS amount, l.currency, l.installment_flag
       FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id WHERE l.id = ? AND s.account_id = ?`
    )
    .get(lineId, accountId) as
    | { merchant: string | null; transaction_date: string | null; posting_date: string | null; amount: number | null; currency: string; installment_flag: number }
    | undefined;
  if (!line) throw new Error(`card line ${lineId} is not on account ${accountId}`);
  if (line.installment_flag !== 0 || line.amount == null) return [];
  const iso = purchaseDateIsoFromLine(line.transaction_date, line.posting_date);
  const abs = Math.abs(line.amount);
  if (abs <= 0) return [];
  return listPlansForLineMatching(accountId).filter((p) => planMatchesOneShotLine(p, line.merchant, iso, abs, line.currency));
}

/**
 * Read-scope memo for the account-level line scan and the superseded set. Only active inside
 * {@link withCcOneShotScanCache} (synchronous read-only builds like detalle por mes, which ask once
 * per billing month). Import and write flows never enter the scope, so their decisions re-read.
 */
let oneShotScanCache: {
  lines: Map<number, CardOneShotLine[]>;
  superseded: Map<number, ReadonlySet<number>>;
} | null = null;

export function withCcOneShotScanCache<T>(fn: () => T): T {
  if (oneShotScanCache) return fn();
  oneShotScanCache = { lines: new Map(), superseded: new Map() };
  try {
    return fn();
  } finally {
    oneShotScanCache = null;
  }
}

/** The account's one-shot lines with a positive peso amount (dollars at the statement day's rate). */
export function listOneShotLinesForAccount(accountId: number): CardOneShotLine[] {
  const cached = oneShotScanCache?.lines.get(accountId);
  if (cached) return cached;
  const out = listOneShotLinesForAccountUncached(accountId);
  oneShotScanCache?.lines.set(accountId, out);
  return out;
}

function listOneShotLinesForAccountUncached(accountId: number): CardOneShotLine[] {
  const rows = db
    .prepare(
      `SELECT l.id AS statement_line_id, l.merchant, l.transaction_date, l.posting_date,
              ${minorAmountSql("l.amount_minor", "l.currency")} AS amount, l.currency, s.statement_date
       FROM cc_statement_lines l
       JOIN cc_statements s ON s.id = l.statement_id
       WHERE s.account_id = ? AND l.installment_flag = 0`
    )
    .all(accountId) as {
    statement_line_id: number;
    merchant: string | null;
    transaction_date: string | null;
    posting_date: string | null;
    amount: number | null;
    currency: string;
    statement_date: string;
  }[];

  // A plan is a contract in its statement's currency: a line is compared in its own.
  const out: CardOneShotLine[] = [];
  for (const r of rows) {
    if (r.amount == null) continue;
    const amount = r.amount;
    if (amount <= 0) continue;
    out.push({
      statement_line_id: r.statement_line_id,
      merchant: r.merchant,
      transaction_date: r.transaction_date,
      posting_date: r.posting_date,
      amount,
      currency: r.currency,
      purchase_date_iso: purchaseDateIsoFromLine(r.transaction_date, r.posting_date),
    });
  }
  return out;
}

/**
 * The one-shot lines of a plan's purchase on its account: the lines the account's plans together
 * supersede that fall to this plan ({@link oneShotLinesSupersededAmong}), so a genuine twin purchase
 * beside the plan's stays.
 */
export function findOneShotLinesOfPlan(accountId: number, plan: { id: number }): number[] {
  const plans = listPlansForLineMatching(accountId);
  if (!plans.some((p) => p.id === plan.id)) throw new Error(`plan ${plan.id} is not on account ${accountId}`);
  const ids: number[] = [];
  for (const [lineId, p] of oneShotLinesSupersededAmong(listOneShotLinesForAccount(accountId), plans)) {
    if (p.id === plan.id) ids.push(lineId);
  }
  return ids;
}

// ---------------------------------------------------------------------------------------------
// «A line that has a plan counts once»
// ---------------------------------------------------------------------------------------------

/** Each one-shot line a plan supersedes, with that plan (the first one that matches). */
export function oneShotLinesSupersededByPlans(accountId: number): Map<number, CardPlanForMatching> {
  const plans = listPlansForLineMatching(accountId);
  if (plans.length === 0) return new Map();
  return oneShotLinesSupersededAmong(listOneShotLinesForAccount(accountId), plans);
}

/**
 * {@link oneShotLinesSupersededByPlans} over given lines and plans (pure). Lines are taken in id
 * order (the earliest written first), each by the first matching plan with room for it.
 *
 * A plan takes one line per rendering of its purchase: per exact merchant text and amount, counting
 * the lines it took before (`taken_renderings`). Two lines
 * that print the same merchant, day and amount are two charges — the import keeps such lines apart
 * only as distinct charges (a statement's `#dupN` twins; a listing's repeat of one row collides on
 * its dedupe key and is skipped) — so a genuine one-shot twin beside the plan's purchase is not the
 * plan's, and a twin plan (`twin_index`) takes the second. A line that renders the purchase
 * differently (the bank listing one charge twice under another city format, a pending row and its
 * settled one, the principal and the re-listed cuota) is the same purchase again, and the plan takes
 * it too.
 */
export function oneShotLinesSupersededAmong<P extends CardPlanForMatching>(
  lines: readonly Pick<CardOneShotLine, "statement_line_id" | "merchant" | "purchase_date_iso" | "amount" | "currency">[],
  plans: readonly P[]
): Map<number, P> {
  const superseded = new Map<number, P>();
  const taken = new Set<string>(plans.flatMap((p) => (p.taken_renderings ?? []).map((r) => `${p.id}|${r}`)));
  // A plan's own line (the one it was converted from, on its flow) is its purchase by id; its
  // rendering is taken, so an identical twin line beside it stays a purchase of its own.
  const byId = new Map(lines.map((l) => [l.statement_line_id, l]));
  for (const p of plans) {
    for (const id of p.own_line_ids ?? []) {
      const line = byId.get(id);
      if (!line) continue;
      superseded.set(id, p);
      taken.add(`${p.id}|${oneShotLineRendering(line.merchant, line.amount)}`);
    }
  }
  const matchers = plans.map((p) => ({ p, matches: planOneShotLineMatcher(p) }));
  for (const line of [...lines].sort((a, b) => a.statement_line_id - b.statement_line_id)) {
    if (superseded.has(line.statement_line_id)) continue;
    const rendering = oneShotLineRendering(line.merchant, line.amount);
    for (const { p, matches } of matchers) {
      if (!matches(line.merchant, line.purchase_date_iso, line.amount, line.currency)) continue;
      const slot = `${p.id}|${rendering}`;
      if (taken.has(slot)) continue;
      taken.add(slot);
      superseded.set(line.statement_line_id, p);
      break;
    }
  }
  return superseded;
}

/**
 * The one-shot lines a reader that sums lines leaves out: their plan counts the purchase. A memo of
 * the card's stored lines and plans (`dbStateMemo`: kept until a write, the transaction's own inside
 * one), since the ledger, the glance, the installments and «Upcoming» each ask for it and a
 * scan matches every line against every plan. Shared: callers never change the set.
 */
export function supersededOneShotLineIds(accountId: number): ReadonlySet<number> {
  const cached = oneShotScanCache?.superseded.get(accountId);
  if (cached) return cached;
  const out = dbStateMemo("cards.superseded_one_shot_line_ids", accountId, () =>
    new Set(oneShotLinesSupersededByPlans(accountId).keys())
  );
  oneShotScanCache?.superseded.set(accountId, out);
  return out;
}

// ---------------------------------------------------------------------------------------------
// Plan schedule anchor
// ---------------------------------------------------------------------------------------------

/** What the first-cuota rule reads of a plan. */
export type PlanFirstDueInput = {
  id: number;
  purchase_date: string;
  merchant: string | null;
  source: string;
  /** Evidence-backed first-cuota month (YYYY-MM); NULL = derive it (migration 163). */
  first_due_month: string | null;
};

/** What the first-cuota rule reads of a plan's payment rows. */
export type PlanPaymentMonthInput = {
  pay_by_date: string;
  statement_date: string | null;
  statement_period_month: string | null;
  period_to_join: string | null;
  /** The cuota, in the plan's currency. */
  amount: number;
  cuota_current: number | null;
};

function ymCompare(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/**
 * A plan's first-cuota month (YYYY-MM), the anchor of its whole schedule: the month of its printed
 * cuota 1 (else the lowest printed cuota), else the statement after its last 00/N preamble, else —
 * for a manual plan — the stored pin or the purchase's own cycle, advanced past every facturación
 * already closed without billing it, else the stored pin, else the purchase month. A plan with
 * none of these (no readable purchase date) throws, naming the plan.
 */
export function purchaseFirstDueYm(
  pr: PlanFirstDueInput,
  payList: readonly PlanPaymentMonthInput[],
  accountId?: number
): string {
  const cuota1 = payList.find((p) => p.cuota_current === 1);
  if (cuota1) {
    const ym = paymentStatementMonthYm(cuota1);
    if (ym) return ym;
  }
  const withCuota = payList
    .filter((p) => p.cuota_current != null && p.cuota_current > 0)
    .sort((a, b) => a.cuota_current! - b.cuota_current!);
  if (withCuota.length > 0) {
    const ym = paymentStatementMonthYm(withCuota[0]!);
    if (ym) return ym;
  }

  const preambleOnly = payList.filter(
    (p) => p.amount > 0 && (p.cuota_current == null || p.cuota_current <= 0)
  );
  if (withCuota.length === 0 && preambleOnly.length > 0) {
    // Cuota 1 bills the statement after the latest 00/N preamble, so the anchor is the
    // preamble's STATEMENT month + 1. Anchoring on the pay-by month (already the next
    // calendar month) pushed these plans one facturación late in every schedule consumer
    // until real cuota-01 evidence arrived and silently shifted them back.
    let lastStmtYm: string | null = null;
    for (const p of preambleOnly) {
      const ym = paymentStatementMonthYm(p);
      if (ym && (lastStmtYm == null || ymCompare(ym, lastStmtYm) > 0)) lastStmtYm = ym;
    }
    if (lastStmtYm) return addCalendarMonths(lastStmtYm, 1);
  }

  // Evidence-backed first-cuota month (set by the web-paste importer when a pasted
  // no-facturado line pins a manual plan's real first cycle). Ranks below any statement
  // cuota evidence above, so a later PDF cuota-01 line always overrides it — but above the
  // manual same-cycle guess below, which is only a heuristic for the yet-unbilled case.
  const storedFirstDue = parseYearMonth(String(pr.first_due_month ?? "").slice(0, 7));

  if (pr.source === "manual" && accountId != null) {
    // Default guess: the first cuota bills at the close of the facturación the purchase
    // falls into (Lider always bills cuota 1 same-cycle; Santander usually does, sometimes
    // deferring it behind a cuota-00 preamble). The next statement's evidence replaces the
    // guess either way: a cuota-01 line pins the real month, a cuota-00 preamble moves the
    // anchor to statement + 1. Date-based (not "the open month at read time") so the guess
    // does not drift forward as cycles roll while the statement is pending. The cycle is the
    // bank's (`billingMonthContainingPurchase`): a ·0901 purchase on the 22nd belongs to the
    // facturación that closes on the 24th, not to the next one as the config's 20th made it.
    const base = storedFirstDue ?? billingMonthContainingPurchase(accountId, pr.purchase_date);
    if (base) {
      // A manual plan with no statement evidence cannot first-bill inside an already
      // fully-imported facturación — that statement exists and did not bill it (reaching
      // this branch means no cuota line matched). Advance to the first month whose
      // statement is still pending. Statement-driven (last closed + 1, never the calendar),
      // so a lagging import queue keeps the date-based guess and nothing drifts; with
      // statements current this is the open month, and each later close without evidence
      // rolls the leftover forward with it.
      const lastClosed = lastPdfBillingMonthForAccount(accountId);
      const firstPending = lastClosed ? addCalendarMonths(lastClosed, 1) : null;
      return firstPending && ymCompare(firstPending, base) > 0 ? firstPending : base;
    }
  }
  if (storedFirstDue) return storedFirstDue;
  const purchaseMonth = parseYearMonth(pr.purchase_date.slice(0, 7));
  if (!purchaseMonth) {
    throw new Error(
      `Plan ${pr.id} (${pr.merchant ?? "?"}): no first cuota month — no printed cuota, no stored first month and an unreadable purchase date ${JSON.stringify(pr.purchase_date)}`
    );
  }
  return purchaseMonth;
}


// =============================================================================================
// The views (docs/untangle-audit-line-readers.md «Views the module must offer»). Each returns
// flow-shaped rows plus the ids a reader links by; the domain math (fx, facturación, pairing)
// stays with the reader. Queries keep the shape and order their readers relied on.
// =============================================================================================

/** A statement line with its statement's context, as the views return it. */
export type CardLine = {
  line_id: number;
  statement_id: number;
  account_id: number;
  /** The statement's close (dd/mm/yyyy) — a statement, an open bucket or an older paste. */
  statement_date: string;
  statement_currency: string;
  source_pdf: string;
  source_kind: string;
  merchant: string | null;
  transaction_date: string | null;
  posting_date: string | null;
  /** The line's amount as stored, in its own `currency` (migration 319). */
  amount: number | null;
  currency: string;
  /** A cuota line's cuota, in `currency`. */
  cuota_amount: number | null;
  amount_orig: number | null;
  orig_currency: string | null;
  installment_flag: number;
  nro_cuota_current: number | null;
  nro_cuota_total: number | null;
  cuota_purchase_kind: string | null;
  /** The stored line kind (`cards/lineKinds.ts`, migration 276). */
  kind: string | null;
  origin_card_last4: string | null;
  dedupe_key: string | null;
  parser_row_id: string | null;
  raw_line: string | null;
  /** The purchase the line is evidence of (`flows`; copies of one purchase share it). */
  flow_id: number | null;
};

const CARD_LINE_COLUMNS = `l.id AS line_id, s.id AS statement_id, s.account_id, s.statement_date,
  s.currency AS statement_currency, s.source_pdf, s.source_kind, l.merchant, l.transaction_date,
  l.posting_date, ${minorAmountSql("l.amount_minor", "l.currency")} AS amount, l.currency, ${minorAmountSql("l.cuota_amount_minor", "l.currency")} AS cuota_amount, l.amount_orig, l.orig_currency, l.installment_flag,
  l.nro_cuota_current, l.nro_cuota_total, l.cuota_purchase_kind, l.kind, l.origin_card_last4, l.dedupe_key, l.parser_row_id, l.raw_line, l.flow_id`;

// ---------------------------------------------------------------------------------------------
// View 7 — the merchant / amount search for the matchers of other domains
// ---------------------------------------------------------------------------------------------

/**
 * An exact amount filter: the stored amount in the line's own currency, which only means something
 * with that currency named, so `amount` requires `currency`.
 */
type FindLinesAmount =
  | {
      /** Lines in this currency only (the line's own `currency`). */
      currency?: string;
      amount?: undefined;
    }
  | {
      currency: string;
      /** Exact stored amount, in `currency`. */
      amount: number;
    };

/** What {@link findLines} filters on; every field narrows, none set means every line. */
export type FindLinesQuery = FindLinesAmount & {
  accountId?: number;
  /** Sign of the line's stored amount in its own currency: `positive` > 0, `negative` < 0. */
  amountSign?: "positive" | "negative";
  /** Lines in their card's billing frame currency only (`cardBillingCurrency`): their amount is a frame amount. */
  frameLines?: true;
  installmentFlag?: 0 | 1;
  /** Lines carrying a feed cuota-purchase tag (`cuota_purchase_kind`). */
  cuotaPurchaseTagged?: true;
  /** `UPPER(merchant) LIKE <prefix>%`, any of them. */
  merchantPrefixes?: readonly string[];
  /** A caller's SQL prefilter over the merchant column (e.g. the lender patterns); a superset. */
  merchantSql?: (column: string) => { sql: string; params: readonly (string | number)[] };
  /** Leave these lines out. */
  excludeLineIds?: ReadonlySet<number>;
  /** The lines that are evidence of this flow. */
  flowId?: number;
  /** Statements in their card's billing frame currency only (`cardBillingCurrency`). */
  frameStatements?: true;
  /**
   * `statement`: by statement, then line (the default with `accountId` — one card's lines as its
   * statements list them); `line`: by line id (the default otherwise); `newest_statement`: newest
   * statement first, then newest line.
   */
  order?: "statement" | "line" | "newest_statement";
  limit?: number;
};

/**
 * Card lines by merchant, amount and card: the search the receipt, mortgage, grocery, App Store and
 * tax matchers run, each pairing the result by its own rule. Read-only; rows come with their
 * statement and account so a match can link back by `line_id`.
 */
export function findLines(q: FindLinesQuery = {}): CardLine[] {
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (q.accountId != null) {
    where.push("s.account_id = ?");
    params.push(q.accountId);
  }
  if (q.currency != null) {
    where.push("l.currency = ?");
    params.push(q.currency);
  }
  if (q.amount != null) {
    // A stored line is a whole coin: an amount between two coins matches none.
    const minor = wholeMinorIn(q.amount, q.currency);
    where.push(minor == null ? "0 = 1" : "l.amount_minor = ?");
    if (minor != null) params.push(minor);
  }
  if (q.amountSign === "positive") where.push("l.amount_minor > 0");
  if (q.amountSign === "negative") where.push("l.amount_minor < 0");
  if (q.installmentFlag != null) {
    where.push("l.installment_flag = ?");
    params.push(q.installmentFlag);
  }
  if (q.cuotaPurchaseTagged) where.push("l.cuota_purchase_kind IS NOT NULL");
  if (q.flowId != null) {
    where.push("l.flow_id = ?");
    params.push(q.flowId);
  }
  if (q.merchantPrefixes && q.merchantPrefixes.length > 0) {
    where.push(`(${q.merchantPrefixes.map(() => "upper(l.merchant) LIKE ?").join(" OR ")})`);
    params.push(...q.merchantPrefixes.map((p) => `${p.toUpperCase()}%`));
  }
  if (q.merchantSql) {
    const pre = q.merchantSql("l.merchant");
    where.push(`l.merchant IS NOT NULL AND ${pre.sql}`);
    params.push(...pre.params);
  }
  const order = { statement: "s.id, l.id", line: "l.id", newest_statement: "s.id DESC, l.id DESC" }[
    q.order ?? (q.accountId != null ? "statement" : "line")
  ];
  const rows = db
    .prepare(
      `SELECT ${CARD_LINE_COLUMNS}
       FROM cc_statement_lines l
       JOIN cc_statements s ON s.id = l.statement_id
       ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
       ORDER BY ${order}`
    )
    .all(...params) as CardLine[];
  const frameOf = cardFrameMemo();
  const kept = rows.filter(
    (r) =>
      !(q.excludeLineIds?.has(r.line_id) ?? false) &&
      (!q.frameStatements || r.statement_currency === frameOf(r.account_id)) &&
      (!q.frameLines || r.currency === frameOf(r.account_id))
  );
  return q.limit != null ? kept.slice(0, q.limit) : kept;
}

/** The card account a statement line sits on; throws for an unknown line. */
export function accountIdForLine(lineId: number): number {
  const row = db
    .prepare(`SELECT s.account_id FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id WHERE l.id = ?`)
    .get(lineId) as { account_id: number } | undefined;
  if (!row) throw new Error(`card line ${lineId} not found`);
  return row.account_id;
}

/**
 * The additional plastics (of `last4s`) the account's latest real statement prints as line origins
 * (bank listings are not statements). Several share the latest close when the statement lists
 * more than one; none when no statement printed one.
 */
export function latestStatementOriginPlastics(
  accountId: number,
  last4s: readonly string[],
  dbHandle: Database = db
): string[] {
  const rows = dbHandle
    .prepare(
      `WITH dated AS (
         SELECT l.origin_card_last4 AS origin,
                substr(s.statement_date, 7, 4) || '-' || substr(s.statement_date, 4, 2) || '-' ||
                  substr(s.statement_date, 1, 2) AS close_iso
         FROM cc_statement_lines l
         JOIN cc_statements s ON s.id = l.statement_id
         WHERE s.account_id = ?
           AND s.source_kind != 'listing_open'
           AND l.origin_card_last4 IN (SELECT value FROM json_each(?))
       )
       SELECT DISTINCT origin FROM dated WHERE close_iso = (SELECT MAX(close_iso) FROM dated)`
    )
    .all(accountId, JSON.stringify(last4s)) as { origin: string }[];
  return rows.map((r) => r.origin);
}

// ---------------------------------------------------------------------------------------------
// View 5 — payment evidence
// ---------------------------------------------------------------------------------------------

/** {@link cardBillingCurrency} per account, read once per account for one scan of many cards' rows. */
function cardFrameMemo(): (accountId: number) => string {
  const byAccount = new Map<number, string>();
  return (accountId) => {
    let frame = byAccount.get(accountId);
    if (frame == null) {
      frame = cardBillingCurrency(accountId);
      byAccount.set(accountId, frame);
    }
    return frame;
  };
}

/** A card line that pays the card, with the statement it sits on (pairing links by `line_id`). */
export type CardPaymentLine = {
  line_id: number;
  statement_id: number;
  source_pdf: string;
  account_id: number;
  account_name: string;
  transaction_date: string | null;
  merchant: string | null;
  /** Signed as stored: negative (a payment lowers what is owed); in the view's currency. */
  amount: number;
};

const stmtSameCurrencyPaymentLines = db.prepare(
  `SELECT l.id AS line_id, s.id AS statement_id, s.source_pdf, s.account_id, a.name AS account_name,
          l.transaction_date, ${minorAmountSql("l.amount_minor", "l.currency")} AS amount, l.merchant, s.currency AS statement_currency
   FROM cc_statement_lines l
   JOIN cc_statements s ON s.id = l.statement_id
   JOIN accounts a ON a.id = s.account_id
   WHERE l.currency = s.currency AND l.installment_flag = 0 AND l.amount_minor < 0
     AND l.kind = 'card_payment'
     AND (@account_id IS NULL OR s.account_id = @account_id)
   ORDER BY l.id`
);

/**
 * The payment lines in the card's billing frame currency (`cardBillingCurrency`), of one card or of
 * all of them: one-shot credits in the frame on the frame's statements (the open bucket included)
 * whose stored kind is a payment (`card_payment`: PAGO, MONTO CANCELADO, ABONO). The cuota
 * retirement and the payment-mirror evidence read the same list.
 */
export function framePaymentLines(accountId?: number): CardPaymentLine[] {
  const frameOf = cardFrameMemo();
  return (stmtSameCurrencyPaymentLines.all({ account_id: accountId ?? null }) as (CardPaymentLine & { statement_currency: string })[])
    .filter((r) => r.statement_currency === frameOf(r.account_id))
    .map(({ statement_currency: _currency, ...r }) => r);
}

/**
 * The payment lines of one stream of a card (`currency`): one-shot credits on its statements (open
 * buckets included) whose stored kind is a payment (`card_payment`). {@link framePaymentLines} is
 * the frame stream's, of every card.
 */
export function paymentLinesInStream(accountId: number, currency: string): CardPaymentLine[] {
  return (stmtSameCurrencyPaymentLines.all({ account_id: accountId }) as (CardPaymentLine & { statement_currency: string })[])
    .filter((r) => r.statement_currency === currency)
    .map(({ statement_currency: _currency, ...r }) => r);
}

// Matched by the LINE's currency (a line is in its statement's currency, migration 319, so its
// statement's too): an ABONO DE DIVISAS in the open bucket of its currency is pairable the day the
// feed delivers it. Traspaso-linked abonos are not payments: they reclassify non-frame debt onto the
// frame side of the same card, no cash moved.
const stmtOtherStreamAbonoLines = db.prepare(
  `SELECT l.id AS line_id, s.id AS statement_id, s.source_pdf, s.account_id, a.name AS account_name,
          l.transaction_date, ${minorAmountSql("l.amount_minor", "l.currency")} AS amount, l.currency, l.merchant
   FROM cc_statement_lines l
   JOIN cc_statements s ON s.id = l.statement_id
   JOIN accounts a ON a.id = s.account_id
   WHERE l.installment_flag = 0 AND l.amount_minor < 0
     AND l.kind = 'card_payment'
     AND l.id NOT IN (SELECT from_line_id FROM cc_traspaso_deuda_links)
     AND (@account_id IS NULL OR s.account_id = @account_id)`
);

/**
 * The ABONO DE DIVISAS lines (non-frame debt paid with bought currency), traspaso legs left out, each
 * in its own currency (`amount` signed as stored). Payment lines by their stored kind; the kind
 * does not say which payment, so the divisas abono among them is still told by its wording (a
 * non-frame PAGO / MONTO CANCELADO is not one).
 */
export function otherStreamDebtAbonoLines(accountId?: number): (CardPaymentLine & { currency: string })[] {
  const frameOf = cardFrameMemo();
  return (stmtOtherStreamAbonoLines.all({ account_id: accountId ?? null }) as (CardPaymentLine & { currency: string })[]).filter(
    (r) => r.currency !== frameOf(r.account_id) && isCcUsdDebtAbonoMerchant(r.merchant)
  );
}

const stmtTraspasoOtherStreamLegs = db.prepare(
  `SELECT t.id AS link_id, l.transaction_date, s.statement_date, ${minorAmountSql("t.to_amount_minor", "t.to_currency")} AS to_amount, t.to_currency, ${minorAmountSql("t.from_amount_minor", "t.from_currency")} AS amount
   FROM cc_traspaso_deuda_links t
   INNER JOIN cc_statement_lines l ON l.id = t.from_line_id
   INNER JOIN cc_statements s ON s.id = l.statement_id
   WHERE t.account_id = ? AND t.from_currency = ?`
);

/** A traspaso de deuda out of a currency: the abono's date and statement, its amount, and what the bank booked it at on the main statement. */
export type TraspasoOtherStreamLeg = {
  link_id: number;
  transaction_date: string | null;
  statement_date: string;
  to_amount: number;
  to_currency: string;
  amount: number;
};

/**
 * Each traspaso de deuda of the card out of `currency` onto its main statement: the abono's date,
 * its amount in `currency` and the amount, in the main statement's currency, the bank moved it at.
 */
export function traspasoOtherStreamLegs(accountId: number, currency: string): TraspasoOtherStreamLeg[] {
  return stmtTraspasoOtherStreamLegs.all(accountId, currency) as TraspasoOtherStreamLeg[];
}

// ---------------------------------------------------------------------------------------------
// View 4 — plan rows (the schedule itself is `ccInstallmentLedgerDb`'s, on the plan ↔ line join)
// ---------------------------------------------------------------------------------------------

/** A plan as stored (`cc_installment_purchases`). */
export type CardPlanRow = {
  id: number;
  account_id: number;
  canonical_row_id: string;
  purchase_date: string;
  /** The plan's total, in `currency` — its statement's (migration 396; docs/history/card-statement-streams-plan.md §C). */
  total_amount: number;
  currency: string;
  cuotas_totales: number;
  merchant: string | null;
  twin_index: number;
  source: string;
  first_due_month: string | null;
  /** The plan's flow: the purchase (a line converted to cuotas stays on file on it). */
  flow_id: number | null;
};

const PLAN_COLUMNS = `id, account_id, canonical_row_id, purchase_date, ${minorAmountSql("total_amount_minor", "currency")} AS total_amount, currency, cuotas_totales,
  merchant, twin_index, source, first_due_month, flow_id`;

/**
 * Plan rows (or their cuotas) of card masters: each row's currency must be one of its card's
 * streams (`cardPlanCurrencies`, docs/history/card-statement-streams-plan.md §C: a plan is a contract in its
 * statement's currency, any currency the card bills in), checked once per card. Readers group the
 * rows by currency; a frame figure converts every other stream into the frame. `what` names the
 * reader.
 *
 * A plan lives on a card master: both writers (the statement ledger merge, a hand-made plan) write
 * it on one, whose config row only the account's own deletion removes (with the plans). A row on an
 * account with no config row is a broken store, refused naming the plan.
 */
export function assertPlanRowsOnCardStreams<T extends { account_id: number; currency: string }>(rows: T[], what: string): T[] {
  const currencies = new Map<number, string[]>();
  for (const r of rows) {
    let ok = currencies.get(r.account_id);
    if (ok == null) {
      if (stmtIsCardMaster.get(r.account_id) == null) {
        throw new Error(`${what}: ${planRowLabel(r)} is on account ${r.account_id}, which is not a card master (no credit_card_account_config row)`);
      }
      ok = cardPlanCurrencies(r.account_id);
      currencies.set(r.account_id, ok);
    }
    if (!ok.includes(r.currency)) {
      throw new Error(`${what}: ${planRowLabel(r)} is in ${r.currency.toUpperCase()}, a currency none of card ${r.account_id}'s streams is in`);
    }
  }
  return rows;
}

const stmtIsCardMaster = db.prepare(`SELECT 1 FROM credit_card_account_config WHERE account_id = ?`);

/** The plan a plan row or a cuota row names, for an error. */
function planRowLabel(r: object): string {
  if ("purchase_id" in r && typeof r.purchase_id === "number") return `plan ${r.purchase_id}`;
  if ("payment_id" in r && typeof r.payment_id === "number") return `the plan of cuota ${r.payment_id}`;
  if ("id" in r && typeof r.id === "number") return `plan ${r.id}`;
  throw new Error("planRowLabel: a plan row names no plan");
}

/** The plans of these cards (by card, then id), or of every card (by id). */
export function planRows(accountIds?: readonly number[]): CardPlanRow[] {
  if (accountIds == null) {
    return assertPlanRowsOnCardStreams(
      db.prepare(`SELECT ${PLAN_COLUMNS} FROM cc_installment_purchases ORDER BY id`).all() as CardPlanRow[],
      "planRows"
    );
  }
  if (accountIds.length === 0) return [];
  return assertPlanRowsOnCardStreams(
    db
      .prepare(
        `SELECT ${PLAN_COLUMNS} FROM cc_installment_purchases
       WHERE account_id IN (${accountIds.map(() => "?").join(",")}) ORDER BY account_id, id`
      )
      .all(...accountIds) as CardPlanRow[],
    "planRows"
  );
}

/** One plan by id; throws when it does not exist. */
export function planRow(planId: number): CardPlanRow {
  const row = db.prepare(`SELECT ${PLAN_COLUMNS} FROM cc_installment_purchases WHERE id = ?`).get(planId) as
    | CardPlanRow
    | undefined;
  if (!row) throw new Error(`cc_installment_purchases ${planId} not found`);
  return assertPlanRowsOnCardStreams([row], "planRow")[0]!;
}

/** A plan's stored cuota (`cc_installment_payments`) with the plan it belongs to. */
export type CardPlanCuota = {
  payment_id: number;
  account_id: number;
  pay_by_date: string;
  statement_date: string | null;
  statement_period_month: string | null;
  /** The cuota, in `currency` (the plan's: its statement's). */
  amount: number;
  currency: string;
  cuota_current: number | null;
  cuota_total: number | null;
  purchase_date: string;
  merchant: string | null;
  total_amount: number;
};

/** The billed cuotas (positive amount) of these cards' plans, by pay-by then id. */
export function planCuotas(accountIds: readonly number[]): CardPlanCuota[] {
  if (accountIds.length === 0) return [];
  const rows = db
    .prepare(
      `SELECT p.id AS payment_id, pr.account_id, p.pay_by_date, p.statement_date, p.statement_period_month,
              ${minorAmountSql("p.amount_minor", "p.currency")} AS amount, p.currency, p.cuota_current, p.cuota_total,
              pr.purchase_date, pr.merchant, ${minorAmountSql("pr.total_amount_minor", "pr.currency")} AS total_amount
       FROM cc_installment_payments p
       JOIN cc_installment_purchases pr ON pr.id = p.purchase_id
       WHERE pr.account_id IN (${accountIds.map(() => "?").join(",")})
         AND p.amount_minor > 0
       ORDER BY p.pay_by_date, p.id`
    )
    .all(...accountIds) as CardPlanCuota[];
  return assertPlanRowsOnCardStreams(rows, "planCuotas");
}

/**
 * The statement line behind a stored cuota: the one the parser read it from (`parser_row_id`).
 * on the plan's card. Copies of one statement share the parser's row id; the lowest line id is returned. Null for a
 * cuota no line carries (a manual plan's synthetic row, a line re-imported under another id).
 */
export function lineForPayment(paymentId: number): CardLine | null {
  return (
    (db
      .prepare(
        `SELECT ${CARD_LINE_COLUMNS}
         FROM cc_installment_payments p
         JOIN cc_installment_purchases pr ON pr.id = p.purchase_id
         JOIN cc_statement_lines l ON l.parser_row_id IS NOT NULL AND l.parser_row_id != ''
           AND l.parser_row_id = p.parser_row_id
         JOIN cc_statements s ON s.id = l.statement_id AND s.account_id = pr.account_id
         WHERE p.id = ?
         ORDER BY l.id
         LIMIT 1`
      )
      .get(paymentId) as CardLine | undefined) ?? null
  );
}

// ---------------------------------------------------------------------------------------------
// View 1 — debt events (the lines and plans the owed walk, the anchors and the financing cost read)
// ---------------------------------------------------------------------------------------------

/** A one-shot line as a debt event: its stored amounts, statement context and the day it counts. */
export type DebtEventLine = {
  id: number;
  statement_id: number;
  /** The stored line kind (`cards/lineKinds.ts`, migration 276). */
  kind: string | null;
  merchant: string | null;
  /** The line's amount in its own currency (migration 319). */
  amount: number | null;
  currency: string;
  statement_currency: string;
  installment_flag: number;
  transaction_date: string | null;
  posting_date: string | null;
  statement_date: string;
  dedupe_key: string | null;
  /** The day the line moves the debt (ISO): its date, or its statement's close when backdated. */
  iso: string;
};

/** Two calendar months before a close: a line dated on or before it, billed at that close, is backdated. */
function backdatedPostingCutoffIso(closeIso: string): string {
  const ym = addCalendarMonths(closeIso.slice(0, 7), -2);
  const lastDay = new Date(Date.UTC(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)), 0)).getUTCDate();
  return `${ym}-${String(Math.min(Number(closeIso.slice(8, 10)), lastDay)).padStart(2, "0")}`;
}

/**
 * The card's one-shot lines as debt events, every source (statements and listings): a line its
 * plan supersedes counts once, through the plan (left out here); a contract-summary row
 * («03 CUOTAS COMERC») is no purchase; an undated line has no day. A line dated two cycles or
 * more before the statement that billed it is a backdated posting (a nota de crédito carries the
 * original purchase's date — ·0161's −4xx.xxx dated 22/02/2018 on the June statement): it entered
 * the debt in that statement's cycle, so it counts on that close; dated at the purchase, the walk
 * had counted it months before any anchor did.
 */
export function debtEventLines(accountId: number): DebtEventLine[] {
  const rows = db
    .prepare(
      `SELECT l.id, l.statement_id, l.kind, l.merchant, ${minorAmountSql("l.amount_minor", "l.currency")} AS amount, l.currency, s.currency AS statement_currency,
              l.installment_flag, l.transaction_date, l.posting_date, s.statement_date, l.dedupe_key
       FROM cc_statement_lines l
       JOIN cc_statements s ON s.id = l.statement_id
       WHERE s.account_id = ? AND l.installment_flag = 0`
    )
    .all(accountId) as Omit<DebtEventLine, "iso">[];
  const superseded = supersededOneShotLineIds(accountId);
  const out: DebtEventLine[] = [];
  for (const r of rows) {
    if (superseded.has(r.id)) continue;
    if (isInstallmentContractSummaryMerchant(r.merchant)) continue;
    // Transaction date, else posting date: a line printing only its posting date still counts.
    let iso = statementLineDateIso(r);
    if (!iso) continue;
    const closeIso = parseDdMmYyToIso(r.statement_date);
    if (closeIso && iso <= backdatedPostingCutoffIso(closeIso)) iso = closeIso;
    out.push({ ...r, iso });
  }
  return out;
}

/** The card's plans as debt events: the whole contract on its purchase day (cupo is consumed then). */
export function planPurchaseEvents(accountId: number): { id: number; purchase_date: string; total_amount: number; currency: string }[] {
  return planRows([accountId])
    .filter((p) => p.purchase_date != null && p.total_amount != null)
    .map((p) => ({ id: p.id, purchase_date: p.purchase_date, total_amount: p.total_amount, currency: p.currency }));
}

// ---------------------------------------------------------------------------------------------
// View 2 — billed and open-cycle lines
// ---------------------------------------------------------------------------------------------

/** A statement line as the facturado sums read it. */
export type BilledLine = {
  id: number;
  /** The stored line kind (`cards/lineKinds.ts`, migration 276). */
  kind: string | null;
  merchant: string | null;
  statement_currency: string;
  installment_flag: number;
  /** What the line stores, in its own currency (`currency`). */
  amount: number | null;
  currency: string;
  cuota_amount: number | null;
};

/**
 * The one-shot lines a statement (or bucket) of this close bills: every line of that date on the
 * card, flag 0, without the ones a plan supersedes (the plan bills them) and without contract
 * summaries.
 */
export function billedOneShotLines(accountId: number, statementDate: string): BilledLine[] {
  const rows = db
    .prepare(
      `SELECT l.id, l.kind, l.merchant, s.currency AS statement_currency,
              l.installment_flag, ${minorAmountSql("l.amount_minor", "l.currency")} AS amount, l.currency, ${minorAmountSql("l.cuota_amount_minor", "l.currency")} AS cuota_amount
       FROM cc_statement_lines l
       JOIN cc_statements s ON s.id = l.statement_id
       WHERE s.account_id = ? AND s.statement_date = ? AND l.installment_flag = 0`
    )
    .all(accountId, statementDate) as BilledLine[];
  const superseded = supersededOneShotLineIds(accountId);
  return rows.filter((r) => !superseded.has(r.id) && !isInstallmentContractSummaryMerchant(r.merchant));
}

/**
 * A statement row's OWN lines (by `statement_id`, never by date: a co-dated twin in another
 * currency, or another bucket of the month, is not this statement's), cuotas included, as the
 * facturado sums read them, with the statement's card, date and currency.
 */
export function billingLinesOfStatement(
  statementId: number
): (BilledLine & { account_id: number; statement_date: string })[] {
  return db
    .prepare(
      `SELECT l.id, l.kind, l.merchant, l.installment_flag, s.currency AS statement_currency,
              ${minorAmountSql("l.amount_minor", "l.currency")} AS amount, l.currency, ${minorAmountSql("l.cuota_amount_minor", "l.currency")} AS cuota_amount, s.account_id, s.statement_date
       FROM cc_statement_lines l
       JOIN cc_statements s ON s.id = l.statement_id
       WHERE l.statement_id = ?`
    )
    .all(statementId) as (BilledLine & { account_id: number; statement_date: string })[];
}

/** A statement row's own lines, with their stored kind. */
export type StatementLineSummary = {
  id: number;
  kind: string | null;
  merchant: string | null;
  /** The line's amount in its own `currency` (migration 319). */
  amount: number | null;
  currency: string;
  transaction_date: string | null;
  posting_date: string | null;
};

export function linesOfStatement(statementId: number): StatementLineSummary[] {
  return db
    .prepare(
      `SELECT id, kind, merchant, ${minorAmountSql("amount_minor", "currency")} AS amount, currency, transaction_date, posting_date FROM cc_statement_lines WHERE statement_id = ?`
    )
    .all(statementId) as StatementLineSummary[];
}

/** A feed-typed cuota purchase in the open bucket, still waiting for its plan (count unknown). */
export type OpenCycleCuotaPurchaseLine = {
  id: number;
  merchant: string | null;
  transaction_date: string | null;
  posting_date: string | null;
  /** The line's amount in its own currency. */
  amount: number | null;
  currency: string;
  cuota_purchase_kind: CcCuotaPurchaseKind;
  source_pdf: string;
  /** The bucket statement's date (its debt frame is read by it). */
  statement_date: string;
};

/**
 * The open bucket's lines the feed typed as cuota purchases (`cuota_purchase_kind`), without the
 * ones a plan already supersedes — the plan carries those.
 */
export function openCycleCuotaPurchaseLines(accountId: number): OpenCycleCuotaPurchaseLine[] {
  const rows = db
    .prepare(
      `SELECT l.id, l.merchant, l.transaction_date, l.posting_date, ${minorAmountSql("l.amount_minor", "l.currency")} AS amount, l.currency, l.cuota_purchase_kind,
              s.source_pdf, s.statement_date
       FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id
       WHERE s.account_id = ? AND s.source_kind = 'listing_open'
         AND l.cuota_purchase_kind IS NOT NULL
       ORDER BY l.id`
    )
    .all(accountId) as OpenCycleCuotaPurchaseLine[];
  if (rows.length === 0) return [];
  const superseded = supersededOneShotLineIds(accountId);
  return rows.filter((r) => !superseded.has(r.id));
}

// ---------------------------------------------------------------------------------------------
// View 3 — expense evidence (the card side of the expense lines)
// ---------------------------------------------------------------------------------------------

/**
 * A card line as the expense-line builder reads it: the evidence of an expense, with the statement
 * it sits on and its stored kind. The builder (`buildCcExpenseLines`) turns these and the plan
 * views into `FlowCcExpenseLineRowDraft`s — the one expense shape the checking builder emits too,
 * with no plan overlay.
 */
export type CardExpenseEvidenceLine = {
  statement_line_id: number;
  statement_id: number;
  account_id: number;
  statement_date: string;
  source_pdf: string;
  source_kind: string;
  statement_currency: string;
  primary_card_last4: string | null;
  origin_card_last4: string | null;
  transaction_date: string | null;
  posting_date: string | null;
  parser_row_id: string | null;
  /** The line's amount as stored, in its own `currency` (migration 319). */
  amount: number | null;
  currency: string;
  /** A cuota line's cuota, in `currency`. */
  cuota_amount: number | null;
  amount_orig: number | null;
  orig_currency: string | null;
  merchant: string | null;
  installment_flag: number;
  nro_cuota_current: number | null;
  nro_cuota_total: number | null;
  cuota_purchase_kind: CcCuotaPurchaseKind | null;
  kind: string | null;
};

/**
 * The card lines of these accounts that carry an amount or a cuota, in any currency, newest
 * statement first. Lines a plan supersedes are included: the builder marks them, the Total view
 * shows the plan's total in their place.
 */
export function expenseEvidenceLines(accountIds: readonly number[]): CardExpenseEvidenceLine[] {
  if (accountIds.length === 0) return [];
  return db
    .prepare(
      `SELECT l.id AS statement_line_id, s.id AS statement_id, s.account_id, s.statement_date, s.source_pdf, s.source_kind,
              s.currency AS statement_currency, s.card_last4 AS primary_card_last4,
              l.transaction_date, l.posting_date, l.origin_card_last4, l.parser_row_id,
              ${minorAmountSql("l.amount_minor", "l.currency")} AS amount, l.currency, ${minorAmountSql("l.cuota_amount_minor", "l.currency")} AS cuota_amount,
              l.amount_orig, l.orig_currency, l.merchant, l.installment_flag,
              l.nro_cuota_current, l.nro_cuota_total,
              l.cuota_purchase_kind, l.kind
       FROM cc_statement_lines l
       JOIN cc_statements s ON s.id = l.statement_id
       WHERE s.account_id IN (${accountIds.map(() => "?").join(",")})
         AND (
           l.amount_minor IS NOT NULL
           OR (l.installment_flag = 1 AND l.cuota_amount_minor IS NOT NULL AND l.cuota_amount_minor != 0)
         )
       ORDER BY s.statement_date DESC, l.id DESC`
    )
    .all(...accountIds) as CardExpenseEvidenceLine[];
}

// ---------------------------------------------------------------------------------------------
// View 4 — the plan ledger: plans, their stored cuotas and the line behind each (private join)
// ---------------------------------------------------------------------------------------------

/** A plan as the schedule reads it. */
export type LedgerPlan = {
  id: number;
  canonical_row_id: string;
  card_group: string;
  purchase_date: string;
  /** The plan's total, in `currency` — its statement's (migration 396; docs/history/card-statement-streams-plan.md §C). */
  total_amount: number;
  currency: string;
  cuotas_totales: number;
  merchant: string | null;
  description_merged: string | null;
  source: string;
  /** Evidence-backed first-cuota month (YYYY-MM); NULL = derive it (migration 163). */
  first_due_month: string | null;
  /** Occurrence among same-identity twin purchases, 0-based (migration 187). */
  twin_index: number;
};

/** A plan's stored cuota with the period of the statement whose line it was read from. */
export type LedgerPlanCuota = {
  id: number;
  purchase_id: number;
  pay_by_date: string;
  statement_date: string | null;
  statement_period_month: string | null;
  /** `period_to` of the statement whose line carries this cuota (joined by `parser_row_id`). */
  period_to_join: string | null;
  source_pdf: string | null;
  /** The cuota, in `currency` (the plan's: its statement's). */
  amount: number;
  currency: string;
  cuota_current: number | null;
  cuota_total: number | null;
};

/** The card's plans in purchase order. */
export function ledgerPlans(accountId: number): LedgerPlan[] {
  const rows = db
    .prepare(
      `SELECT id, account_id, canonical_row_id, card_group, purchase_date, ${minorAmountSql("total_amount_minor", "currency")} AS total_amount, currency, cuotas_totales,
              merchant, description_merged, source, first_due_month,
              twin_index
       FROM cc_installment_purchases
       WHERE account_id = ?
       ORDER BY purchase_date, id`
    )
    .all(accountId) as (LedgerPlan & { account_id: number })[];
  return assertPlanRowsOnCardStreams(rows, "ledgerPlans").map(({ account_id: _a, ...p }) => p);
}

/** How many plans the card has (every source). */
export function planCount(accountId: number): number {
  const r = db.prepare(`SELECT COUNT(*) AS c FROM cc_installment_purchases WHERE account_id = ?`).get(accountId) as {
    c: number;
  };
  return Number(r.c);
}

/**
 * The card plans' stored cuotas by pay-by, each with the period of the statement its line sits on
 * (the line found through `parser_row_id`, on the same card).
 */
export function ledgerPlanCuotas(accountId: number): LedgerPlanCuota[] {
  const rows = db
    .prepare(
      `SELECT p.id, p.purchase_id, p.pay_by_date, p.statement_date, p.statement_period_month,
              p.source_pdf, ${minorAmountSql("p.amount_minor", "p.currency")} AS amount, p.currency, p.cuota_current, p.cuota_total, s.period_to AS period_to_join, pr.account_id
       FROM cc_installment_payments p
       JOIN cc_installment_purchases pr ON pr.id = p.purchase_id
       LEFT JOIN cc_statement_lines l ON l.parser_row_id IS NOT NULL AND l.parser_row_id != ''
         AND l.parser_row_id = p.parser_row_id
       LEFT JOIN cc_statements s ON s.id = l.statement_id AND s.account_id = pr.account_id
       WHERE pr.account_id = ?
       ORDER BY p.pay_by_date, p.id`
    )
    .all(accountId) as (LedgerPlanCuota & { account_id: number })[];
  return assertPlanRowsOnCardStreams(rows, "ledgerPlanCuotas").map(({ account_id: _a, ...p }) => p);
}

/**
 * Each priced plan's printed cuota lines (the lines behind its stored cuotas): the principal the
 * statement prints for the plan — in the plan's currency, read from a line in that currency (a line
 * in another currency states no principal of the plan's) — and its printed rate. The interest of a
 * plan reads them.
 */
export function planPrintedCuotaLines(accountId: number): {
  purchase_id: number;
  purchase_date: string;
  total_amount: number;
  currency: string;
  principal: number | null;
  rate_text: string | null;
}[] {
  return assertPlanRowsOnCardStreams(
    db
      .prepare(
        `SELECT ip.id AS purchase_id, ip.account_id, ip.purchase_date, ${minorAmountSql("ip.total_amount_minor", "ip.currency")} AS total_amount, ip.currency,
              CASE WHEN l.currency = ip.currency THEN ${minorAmountSql("l.amount_minor", "l.currency")} END AS principal, l.interest_rate_text AS rate_text
       FROM cc_installment_purchases ip
       JOIN cc_installment_payments p ON p.purchase_id = ip.id
       JOIN cc_statement_lines l ON l.parser_row_id = p.parser_row_id
       WHERE ip.account_id = ? AND ip.total_amount_minor IS NOT NULL
       ORDER BY ip.id`
      )
      .all(accountId) as {
      purchase_id: number;
      account_id: number;
      purchase_date: string;
      total_amount: number;
      currency: string;
      principal: number | null;
      rate_text: string | null;
    }[],
    "planPrintedCuotaLines"
  ).map(({ account_id: _a, ...r }) => r);
}

/**
 * The card's one-shot credits in its billing frame `frame` (negative amounts, a plan's currency) with
 * their statement's period: nota candidates.
 */
export function oneShotCreditLines(
  accountId: number,
  frame: string
): { merchant: string | null; amount: number; occurred: string | null; stmt_period_to: string | null; stmt_statement_date: string | null }[] {
  return db
    .prepare(
      `SELECT l.merchant, ${minorAmountSql("l.amount_minor", "l.currency")} AS amount, COALESCE(l.transaction_date, l.posting_date) AS occurred,
              s.period_to AS stmt_period_to, s.statement_date AS stmt_statement_date
       FROM cc_statement_lines l
       JOIN cc_statements s ON s.id = l.statement_id
       WHERE s.account_id = ?
         AND l.installment_flag = 0
         AND l.currency = ?
         AND l.amount_minor < 0`
    )
    .all(accountId, frame) as {
    merchant: string | null;
    amount: number;
    occurred: string | null;
    stmt_period_to: string | null;
    stmt_statement_date: string | null;
  }[];
}

// ---------------------------------------------------------------------------------------------
// The purchases themselves
// ---------------------------------------------------------------------------------------------

/**
 * A card purchase: a plain one-shot line, a line with the plan it was bought in (the plan carries
 * the purchase, the line is its evidence), or a plan no line carries (a statement-owned plan, or one
 * whose line was converted away).
 */
export type EffectivePurchase =
  | { shape: "line"; line: CardOneShotLine }
  | { shape: "line_with_plan"; line: CardOneShotLine; plan: CardPlanForMatching }
  | { shape: "plan"; plan: CardPlanForMatching };

/**
 * The card's purchases, each once: every positive one-shot line (with its plan when one supersedes
 * it), then the plans no line carries.
 */
export function effectivePurchases(accountId: number): EffectivePurchase[] {
  const superseded = oneShotLinesSupersededByPlans(accountId);
  const out: EffectivePurchase[] = [];
  const plansWithLine = new Set<number>();
  for (const line of listOneShotLinesForAccount(accountId)) {
    const plan = superseded.get(line.statement_line_id);
    if (plan) {
      plansWithLine.add(plan.id);
      out.push({ shape: "line_with_plan", line, plan });
    } else {
      out.push({ shape: "line", line });
    }
  }
  for (const plan of listPlansForLineMatching(accountId)) {
    if (!plansWithLine.has(plan.id)) out.push({ shape: "plan", plan });
  }
  return out;
}
