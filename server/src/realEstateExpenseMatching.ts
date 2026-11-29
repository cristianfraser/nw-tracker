import { monthKeyFromYmd } from "./calendarMonth.js";
import { MATCH_WINDOWS } from "./matching/windows.js";
import { countsTowardGastosMes } from "./flowsExpensesGastos.js";
import { db } from "./db.js";
import { placeBillPesosSql, requirePlaceBillPesos } from "./placeBillAmount.js";
import type { FlowCcExpenseLineRow } from "./flowsExpenses.js";
import { buildFlowsExpenseLines } from "./flowsExpenses.js";
import { lineValueIn } from "./lineMoney.js";
import {
  merchantMatchesExpectation,
  REAL_ESTATE_LINKABLE_KINDS,
} from "./realEstateExpenseMerchants.js";
import { monthEndUtcYmd } from "./calendarMonth.js";
import { addCalendarMonths } from "nw-tracker-contracts";
import {
  BILL_LINK_REJECTIONS_SQL,
  BILL_LINKS_SQL,
  billLinkPurchaseKey,
  deleteAutoBillLinks,
  deleteBillLinkOfEntry,
  insertBillLink,
  insertBillRejection,
} from "./flows/flowLinks.js";

/**
 * Bills pair with FULL payments: an installment-paid bill (TGR contribuciones in 3/6
 * cuotas) links to the plan's purchase-total line — one candidate per plan at the plan
 * amount — never to individual cuota lines (which share one purchase_key and would
 * create a one-cuota-sized bill).
 */
const GASTOS_INSTALLMENT_MODE = "total" as const;

/**
 * A line's value in pesos — what a place's bill row records. Bills are stated in pesos, and a
 * bill created from a dollar charge (assigned by hand) holds that charge's pesos, so every
 * comparison here is in pesos, never in the line's own currency.
 */
export function linePesos(line: Pick<FlowCcExpenseLineRow, "values">): number {
  const v = lineValueIn(line, "clp");
  if (v == null) throw new Error("expense line without a value in pesos");
  return v;
}

/** Bill month X may be paid same month (X+0) or on the card in X+1 / X+2. */
export const REAL_ESTATE_LINK_PURCHASE_MONTH_OFFSET_MIN = -MATCH_WINDOWS.real_estate_bill_purchase.daysBefore;
export const REAL_ESTATE_LINK_PURCHASE_MONTH_OFFSET_MAX = MATCH_WINDOWS.real_estate_bill_purchase.daysAfter;

export type ExpenseExpectationRow = {
  id: number;
  amount_clp: number;
  spent_on: string;
  category: string | null;
  note: string | null;
  kwh: number | null;
  m3: number | null;
  /** Months the payment covers, ending at the bill month (1 = that month alone). */
  months_covered: number;
  expense_account_id: number;
  account_slug: string;
  comunidad_patterns: string | null;
};

export type RealEstateLinkRow = {
  expense_entry_id: number;
  purchase_key: string;
  link_source: "auto" | "manual";
};

/**
 * A gastos line that may be a place's bill: what counts toward gasto del mes in «Total» mode
 * (`countsTowardGastosMes`: no nota-annulled purchase or its nota, an expense category, the whole
 * purchase), positive — an unmatched nota de crédito or a payroll deduction never paid a bill.
 */
export function isGastosLineEligibleForRealEstateLink(line: FlowCcExpenseLineRow): boolean {
  // A payroll deduction is never what paid a place's bill.
  if (line.source === "payslip") return false;
  if (line.nota_credito_role === "unmatched_nota") return false;
  if (linePesos(line) <= 0) return false;
  return countsTowardGastosMes(line, GASTOS_INSTALLMENT_MODE);
}

/** The expense lines a bill can be linked to: the lines alone, never the whole Expenses payload. */
export function loadGastosLinesForRealEstateMatching(): FlowCcExpenseLineRow[] {
  return buildFlowsExpenseLines().filter(isGastosLineEligibleForRealEstateLink);
}

export function loadExistingLinks(): Map<number, RealEstateLinkRow> {
  const rows = db
    .prepare(
      `SELECT expense_entry_id, purchase_key, link_source FROM ${BILL_LINKS_SQL} ORDER BY expense_entry_id`
    )
    .all() as RealEstateLinkRow[];
  return new Map(rows.map((r) => [r.expense_entry_id, r]));
}

export function loadLinkedPurchaseKeys(): Set<string> {
  const rows = db
    .prepare(`SELECT purchase_key FROM ${BILL_LINKS_SQL}`)
    .all() as { purchase_key: string }[];
  return new Set(rows.map((r) => r.purchase_key));
}

export function loadAllRejections(): Map<number, Set<string>> {
  const rows = db
    .prepare(
      `SELECT expense_entry_id, purchase_key FROM ${BILL_LINK_REJECTIONS_SQL} ORDER BY expense_entry_id, purchase_key`
    )
    .all() as { expense_entry_id: number; purchase_key: string }[];
  const out = new Map<number, Set<string>>();
  for (const r of rows) {
    let set = out.get(r.expense_entry_id);
    if (!set) {
      set = new Set();
      out.set(r.expense_entry_id, set);
    }
    set.add(r.purchase_key);
  }
  return out;
}

export function billMonthFromSpentOn(spentOn: string): string {
  return monthKeyFromYmd(spentOn);
}

export function purchaseMonthForLine(line: FlowCcExpenseLineRow): string {
  if (line.purchase_on) return monthKeyFromYmd(line.purchase_on);
  return line.purchase_month || line.expense_month;
}

/** Calendar months from bill month through +2 where the card charge may appear. */
export function allowedPurchaseMonthsForBill(billMonth: string): string[] {
  const months: string[] = [];
  for (
    let delta = REAL_ESTATE_LINK_PURCHASE_MONTH_OFFSET_MIN;
    delta <= REAL_ESTATE_LINK_PURCHASE_MONTH_OFFSET_MAX;
    delta++
  ) {
    months.push(addCalendarMonths(billMonth, delta));
  }
  return months;
}

/** Months between bill month and purchase month; null if outside the allowed forward window. */
export function purchaseMonthOffsetFromBill(
  billMonth: string,
  purchaseMonth: string
): number | null {
  const [by, bm] = billMonth.split("-").map(Number);
  const [py, pm] = purchaseMonth.split("-").map(Number);
  if (!Number.isFinite(by) || !Number.isFinite(bm) || !Number.isFinite(py) || !Number.isFinite(pm)) {
    return null;
  }
  const offset = (py - by) * 12 + (pm - bm);
  if (
    offset < REAL_ESTATE_LINK_PURCHASE_MONTH_OFFSET_MIN ||
    offset > REAL_ESTATE_LINK_PURCHASE_MONTH_OFFSET_MAX
  ) {
    return null;
  }
  return offset;
}

export function purchaseMonthMatchesBillSlot(billMonth: string, purchaseMonth: string): boolean {
  return purchaseMonthOffsetFromBill(billMonth, purchaseMonth) != null;
}

function rankAutoLinkCandidates(
  expectation: ExpenseExpectationRow,
  candidates: readonly FlowCcExpenseLineRow[],
  billMonth: string
): FlowCcExpenseLineRow[] {
  return [...candidates].sort((a, b) => {
    const aMerchant = merchantMatchesExpectation(
      expectation.comunidad_patterns,
      expectation.category ?? "",
      a.merchant_key
    );
    const bMerchant = merchantMatchesExpectation(
      expectation.comunidad_patterns,
      expectation.category ?? "",
      b.merchant_key
    );
    if (aMerchant !== bMerchant) return aMerchant ? -1 : 1;
    const aOff =
      purchaseMonthOffsetFromBill(billMonth, purchaseMonthForLine(a)) ??
      REAL_ESTATE_LINK_PURCHASE_MONTH_OFFSET_MAX + 1;
    const bOff =
      purchaseMonthOffsetFromBill(billMonth, purchaseMonthForLine(b)) ??
      REAL_ESTATE_LINK_PURCHASE_MONTH_OFFSET_MAX + 1;
    return aOff - bOff;
  });
}

export function pickAutoLinkCandidate(
  expectation: ExpenseExpectationRow,
  candidates: readonly FlowCcExpenseLineRow[],
  billMonth: string
): FlowCcExpenseLineRow | null {
  if (expectation.amount_clp <= 0 || candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0]!;

  const merchantMatches = candidates.filter((ln) =>
    merchantMatchesExpectation(
      expectation.comunidad_patterns,
      expectation.category ?? "",
      ln.merchant_key
    )
  );
  if (merchantMatches.length === 0) return null;
  if (merchantMatches.length === 1) return merchantMatches[0]!;

  const ranked = rankAutoLinkCandidates(expectation, merchantMatches, billMonth);
  const best = ranked[0]!;
  const bestOffset = purchaseMonthOffsetFromBill(billMonth, purchaseMonthForLine(best));
  const atBestOffset = ranked.filter(
    (ln) => purchaseMonthOffsetFromBill(billMonth, purchaseMonthForLine(ln)) === bestOffset
  );
  if (atBestOffset.length === 1) return best;
  return null;
}

export function findAmountMatchCandidates(
  expectation: ExpenseExpectationRow,
  gastosLines: readonly FlowCcExpenseLineRow[],
  linkedPurchaseKeys: ReadonlySet<string>,
  rejections: ReadonlySet<string>
): FlowCcExpenseLineRow[] {
  if (expectation.amount_clp <= 0) return [];
  const billMonth = billMonthFromSpentOn(expectation.spent_on);
  return gastosLines.filter(
    (ln) =>
      linePesos(ln) === expectation.amount_clp &&
      !linkedPurchaseKeys.has(ln.purchase_key) &&
      !rejections.has(ln.purchase_key) &&
      purchaseMonthMatchesBillSlot(billMonth, purchaseMonthForLine(ln))
  );
}

export type DropInvalidRealEstateLinksResult = {
  removedOutsideWindow: number;
  removedOrphan: number;
};

export type InvalidRealEstateLink = {
  expense_entry_id: number;
  purchase_key: string;
  problem: "missing_purchase" | "outside_window";
};

/**
 * Links that no longer hold: the purchase is not an eligible gastos line any more, or its month
 * left the bill's +0..+2 window. Read-only — the page shows them; only an explicit run of
 * `dropInvalidRealEstateExpenseLinks` (the reconcile script) deletes.
 */
export function findInvalidRealEstateExpenseLinks(
  expectations: readonly ExpenseExpectationRow[],
  gastosLines: readonly FlowCcExpenseLineRow[],
  existingLinks: ReadonlyMap<number, RealEstateLinkRow>
): InvalidRealEstateLink[] {
  const expById = new Map(expectations.map((e) => [e.id, e]));
  const out: InvalidRealEstateLink[] = [];
  for (const [entryId, link] of existingLinks) {
    const exp = expById.get(entryId);
    if (!exp) throw new Error(`bill links: entry ${entryId} is not a place bill`);
    const line = gastosLineByPurchaseKey(link.purchase_key, gastosLines);
    if (!line) {
      out.push({ expense_entry_id: entryId, purchase_key: link.purchase_key, problem: "missing_purchase" });
      continue;
    }
    if (!purchaseMonthMatchesBillSlot(billMonthFromSpentOn(exp.spent_on), purchaseMonthForLine(line))) {
      out.push({ expense_entry_id: entryId, purchase_key: link.purchase_key, problem: "outside_window" });
    }
  }
  return out;
}

/** Remove the links `findInvalidRealEstateExpenseLinks` reports (no rejection row). Explicit runs only. */
export function dropInvalidRealEstateExpenseLinks(
  expectations: readonly ExpenseExpectationRow[],
  gastosLines: readonly FlowCcExpenseLineRow[],
  existingLinks: ReadonlyMap<number, RealEstateLinkRow>
): DropInvalidRealEstateLinksResult {
  const invalid = findInvalidRealEstateExpenseLinks(expectations, gastosLines, existingLinks);
  db.transaction(() => {
    for (const l of invalid) deleteBillLinkOfEntry(l.expense_entry_id);
  })();
  return {
    removedOutsideWindow: invalid.filter((l) => l.problem === "outside_window").length,
    removedOrphan: invalid.filter((l) => l.problem === "missing_purchase").length,
  };
}

export type ReconcileRealEstateLinksResult = DropInvalidRealEstateLinksResult & {
  clearedAutoLinks: number;
  autoLinked: number;
};

/** Drop stale links, optionally clear auto links, then auto-link unlinked slots. */
export function reconcileRealEstateExpenseLinks(opts?: {
  resetAutoLinks?: boolean;
}): ReconcileRealEstateLinksResult {
  let clearedAutoLinks = 0;
  if (opts?.resetAutoLinks) {
    clearedAutoLinks = deleteAutoBillLinks();
  }

  const expectations = listRealEstateExpectations();
  const gastosLines = loadGastosLinesForRealEstateMatching();
  const dropped = dropInvalidRealEstateExpenseLinks(
    expectations,
    gastosLines,
    loadExistingLinks()
  );
  const newLinks = runAutoLinkPass(expectations, gastosLines, loadExistingLinks());
  persistAutoLinks(newLinks);
  return { ...dropped, clearedAutoLinks, autoLinked: newLinks.length };
}

export function runAutoLinkPass(
  expectations: readonly ExpenseExpectationRow[],
  gastosLines: readonly FlowCcExpenseLineRow[],
  existingLinks: ReadonlyMap<number, RealEstateLinkRow>
): RealEstateLinkRow[] {
  const linkedKeys = new Set([...existingLinks.values()].map((l) => l.purchase_key));
  const allRejections = loadAllRejections();
  const newLinks: RealEstateLinkRow[] = [];

  for (const exp of expectations) {
    if (exp.amount_clp <= 0) continue;
    if (existingLinks.has(exp.id)) continue;

    const billMonth = billMonthFromSpentOn(exp.spent_on);
    const rejections = allRejections.get(exp.id) ?? new Set<string>();
    const candidates = findAmountMatchCandidates(exp, gastosLines, linkedKeys, rejections);
    const picked = pickAutoLinkCandidate(exp, candidates, billMonth);
    if (!picked) continue;

    const link: RealEstateLinkRow = {
      expense_entry_id: exp.id,
      purchase_key: picked.purchase_key,
      link_source: "auto",
    };
    newLinks.push(link);
    linkedKeys.add(picked.purchase_key);
  }

  return newLinks;
}

export function persistAutoLinks(links: readonly RealEstateLinkRow[]): void {
  if (links.length === 0) return;
  const tx = db.transaction(() => {
    for (const l of links) {
      insertBillLink(l.expense_entry_id, l.purchase_key, l.link_source);
    }
  });
  tx();
}

export function manualLinkRealEstateExpense(
  expenseEntryId: number,
  purchaseKey: string
): RealEstateLinkRow {
  const exp = loadExpectationById(expenseEntryId);
  if (!exp) throw new Error("expense entry not found");
  if (exp.amount_clp <= 0) throw new Error("kwh readings cannot be linked by amount");

  const gastosLines = loadGastosLinesForRealEstateMatching();
  const line = gastosLines.find((ln) => ln.purchase_key === purchaseKey);
  if (!line) throw new Error("purchase not found or not eligible");
  if (linePesos(line) !== exp.amount_clp) throw new Error("amount does not match expectation");

  const billMonth = billMonthFromSpentOn(exp.spent_on);
  const purchaseMonth = purchaseMonthForLine(line);
  if (!purchaseMonthMatchesBillSlot(billMonth, purchaseMonth)) {
    throw new Error("purchase month does not match bill slot window");
  }

  const linkedKeys = loadLinkedPurchaseKeys();
  if (linkedKeys.has(purchaseKey)) throw new Error("purchase already linked");

  if (billLinkPurchaseKey(expenseEntryId) != null) throw new Error("expectation already linked");

  insertBillLink(expenseEntryId, purchaseKey, "manual");

  return { expense_entry_id: expenseEntryId, purchase_key: purchaseKey, link_source: "manual" };
}

/** kWh is an electricity metric, m³ a gas metric — a bill only carries its own kind's reading. */
export function assertConsumptionMatchesKind(
  kind: string | null,
  values: { kwh: number | null | undefined; m3: number | null | undefined }
): void {
  if (kind === "gas" && values.kwh != null) {
    throw new Error("kwh belongs to electricidad bills, not gas");
  }
  if ((kind === "electricidad" || kind === "kwh") && values.m3 != null) {
    throw new Error("m3 belongs to gas bills, not electricidad");
  }
}

/** Longest stretch one payment may cover (a year's worth of a monthly bill). */
export const REAL_ESTATE_MAX_MONTHS_COVERED = 12;

/** Set how many months a bill's payment covers, ending at its bill month. */
export function updateRealEstateExpenseMonthsCovered(expenseEntryId: number, monthsCovered: number): void {
  const exp = loadExpectationById(expenseEntryId);
  if (!exp) throw new Error("expense entry not found");
  if (!Number.isInteger(monthsCovered) || monthsCovered < 1 || monthsCovered > REAL_ESTATE_MAX_MONTHS_COVERED) {
    throw new Error(`months_covered must be an integer from 1 to ${REAL_ESTATE_MAX_MONTHS_COVERED}`);
  }
  db.prepare(`UPDATE expense_entries SET months_covered = ? WHERE id = ?`).run(monthsCovered, expenseEntryId);
}

/** Set the consumption metadata (kWh / m³) on a real-estate bill entry. */
export function updateRealEstateExpenseConsumption(
  expenseEntryId: number,
  values: { kwh: number | null; m3: number | null }
): void {
  const exp = loadExpectationById(expenseEntryId);
  if (!exp) throw new Error("expense entry not found");
  for (const v of [values.kwh, values.m3]) {
    if (v != null && (!Number.isFinite(v) || v < 0)) {
      throw new Error("kwh/m3 must be non-negative numbers");
    }
  }
  assertConsumptionMatchesKind(exp.category, values);
  db.prepare(`UPDATE expense_entries SET kwh = ?, m3 = ? WHERE id = ?`).run(
    values.kwh,
    values.m3,
    expenseEntryId
  );
}

/**
 * Re-month a bill: set the billed-period month (stored as month-end `spent_on`).
 * When the entry has a linked purchase, the new month must keep the purchase
 * inside the bill+0..+2 window — otherwise the next auto-link pass would drop
 * the link, so reject instead.
 */
export function updateRealEstateExpenseBillMonth(
  expenseEntryId: number,
  billMonth: string
): void {
  const exp = loadExpectationById(expenseEntryId);
  if (!exp) throw new Error("expense entry not found");
  if (!/^\d{4}-\d{2}$/.test(billMonth)) throw new Error("bill_month must be YYYY-MM");

  const linkedKey = billLinkPurchaseKey(expenseEntryId);
  if (linkedKey != null) {
    const line = gastosLineByPurchaseKey(linkedKey, loadGastosLinesForRealEstateMatching());
    if (line && !purchaseMonthMatchesBillSlot(billMonth, purchaseMonthForLine(line))) {
      throw new Error(
        `bill_month ${billMonth} puts the linked purchase (${purchaseMonthForLine(line)}) outside the +0..+2 window`
      );
    }
  }

  db.prepare(`UPDATE expense_entries SET spent_on = ? WHERE id = ?`).run(
    monthEndUtcYmd(billMonth),
    expenseEntryId
  );
}

export type AssignPurchaseToRealEstateOpts = {
  purchaseKey: string;
  accountSlug: string;
  kind: string;
  /** Bill month YYYY-MM; defaults to the purchase month (offset 0). */
  billMonth?: string;
  kwh?: number | null;
  m3?: number | null;
  /** Written by a pass, not a person: the link is `auto` and the note says so. */
  automatic?: boolean;
};

/**
 * Purchase-first linking: create the bill expectation FROM an unlinked purchase (amount
 * and default month taken from the purchase) plus the manual link, in one transaction.
 * This is how history with no imported bills (arriendo a, rents) gets covered — no
 * amounts are invented, the purchase itself is the record.
 */
export function assignPurchaseToRealEstateExpense(
  opts: AssignPurchaseToRealEstateOpts
): { expense_entry_id: number; link: RealEstateLinkRow } {
  return assignPurchasesToRealEstateExpenses([opts])[0]!;
}

/**
 * {@link assignPurchaseToRealEstateExpense} for several purchases at once: the expense lines are
 * read once and every bill is written in one transaction (all or none). A purchase named twice is
 * refused like an already-linked one.
 */
export function assignPurchasesToRealEstateExpenses(
  items: readonly AssignPurchaseToRealEstateOpts[]
): { expense_entry_id: number; link: RealEstateLinkRow }[] {
  if (items.length === 0) return [];
  const accountStmt = db.prepare(
    `SELECT a.id FROM expense_accounts a JOIN expense_groups g ON g.id = a.group_id
     WHERE g.slug = 'real_estate' AND a.slug = ?`
  );
  for (const opts of items) {
    if (!REAL_ESTATE_LINKABLE_KINDS.includes(opts.kind as (typeof REAL_ESTATE_LINKABLE_KINDS)[number])) {
      throw new Error(`kind must be one of: ${REAL_ESTATE_LINKABLE_KINDS.join(", ")}`);
    }
    if (!accountStmt.get(opts.accountSlug)) throw new Error(`unknown real-estate expense account: ${opts.accountSlug}`);
  }

  const lineByKey = new Map(loadGastosLinesForRealEstateMatching().map((ln) => [ln.purchase_key, ln]));
  const linked = loadLinkedPurchaseKeys();
  const planned = items.map((opts) => {
    const account = accountStmt.get(opts.accountSlug) as { id: number };
    const line = lineByKey.get(opts.purchaseKey);
    if (!line) throw new Error("purchase not found or not eligible");
    if (linked.has(opts.purchaseKey)) throw new Error("purchase already linked");
    linked.add(opts.purchaseKey);

    const purchaseMonth = purchaseMonthForLine(line);
    const billMonth = opts.billMonth ?? purchaseMonth;
    if (!/^\d{4}-\d{2}$/.test(billMonth)) throw new Error("bill_month must be YYYY-MM");
    if (!purchaseMonthMatchesBillSlot(billMonth, purchaseMonth)) {
      throw new Error("purchase month does not match bill slot window");
    }
    for (const v of [opts.kwh, opts.m3]) {
      if (v != null && (!Number.isFinite(v) || v < 0)) {
        throw new Error("kwh/m3 must be non-negative numbers");
      }
    }
    assertConsumptionMatchesKind(opts.kind, { kwh: opts.kwh, m3: opts.m3 });
    const noteParts = [line.merchant ?? opts.purchaseKey, line.purchase_on ?? purchaseMonth];
    const notePrefix = opts.automatic ? "Asignado automáticamente desde compra" : "Asignado desde compra";
    return { opts, accountId: account.id, line, billMonth, note: `${notePrefix} — ${noteParts.join(" · ")}` };
  });

  const insert = db.prepare(
    `INSERT INTO expense_entries (amount, currency, spent_on, category, note, expense_account_id, kwh, m3)
     VALUES (?, 'clp', ?, ?, ?, ?, ?, ?)`
  );
  const out: { expense_entry_id: number; link: RealEstateLinkRow }[] = [];
  db.transaction(() => {
    for (const p of planned) {
      const entryId = Number(
        insert.run(linePesos(p.line), monthEndUtcYmd(p.billMonth), p.opts.kind, p.note, p.accountId, p.opts.kwh ?? null, p.opts.m3 ?? null)
          .lastInsertRowid
      );
      const linkSource = p.opts.automatic ? "auto" : "manual";
      insertBillLink(entryId, p.opts.purchaseKey, linkSource);
      out.push({
        expense_entry_id: entryId,
        link: { expense_entry_id: entryId, purchase_key: p.opts.purchaseKey, link_source: linkSource },
      });
    }
  })();
  return out;
}

/** Delete a bill entry outright (link + rejections cascade). For rows created by assign. */
export function deleteRealEstateExpenseEntry(expenseEntryId: number): void {
  const exp = loadExpectationById(expenseEntryId);
  if (!exp) throw new Error("expense entry not found");
  db.prepare(`DELETE FROM expense_entries WHERE id = ?`).run(expenseEntryId);
}

export function unmatchRealEstateExpense(expenseEntryId: number): void {
  const purchaseKey = billLinkPurchaseKey(expenseEntryId);
  if (purchaseKey == null) throw new Error("link not found");

  const tx = db.transaction(() => {
    deleteBillLinkOfEntry(expenseEntryId);
    insertBillRejection(expenseEntryId, purchaseKey);
  });
  tx();
}

export function loadExpectationById(expenseEntryId: number): ExpenseExpectationRow | null {
  const row = db
    .prepare(
      `SELECT e.id, ${placeBillPesosSql("e")} AS amount_clp, e.spent_on, e.category, e.note, e.kwh, e.m3, e.months_covered, e.expense_account_id, a.slug AS account_slug, a.comunidad_merchant_patterns AS comunidad_patterns
       FROM expense_entries e
       JOIN expense_accounts a ON a.id = e.expense_account_id
       JOIN expense_groups g ON g.id = a.group_id
       WHERE e.id = ? AND g.slug = 'real_estate'`
    )
    .get(expenseEntryId) as ExpenseExpectationRow | undefined;
  if (!row) return null;
  return { ...row, amount_clp: Math.round(requirePlaceBillPesos(row.id, row.amount_clp)) };
}

export function listRealEstateExpectations(): ExpenseExpectationRow[] {
  const rows = db
    .prepare(
      `SELECT e.id, ${placeBillPesosSql("e")} AS amount_clp, e.spent_on, e.category, e.note, e.kwh, e.m3, e.months_covered, e.expense_account_id, a.slug AS account_slug, a.comunidad_merchant_patterns AS comunidad_patterns
       FROM expense_entries e
       JOIN expense_accounts a ON a.id = e.expense_account_id
       JOIN expense_groups g ON g.id = a.group_id
       WHERE g.slug = 'real_estate' AND e.expense_account_id IS NOT NULL
       ORDER BY e.spent_on DESC, e.id DESC`
    )
    .all() as ExpenseExpectationRow[];

  return rows.map((r) => ({ ...r, amount_clp: Math.round(requirePlaceBillPesos(r.id, r.amount_clp)) }));
}

export function gastosLineByPurchaseKey(
  purchaseKey: string,
  gastosLines: readonly FlowCcExpenseLineRow[]
): FlowCcExpenseLineRow | undefined {
  return gastosLines.find((ln) => ln.purchase_key === purchaseKey);
}

export function displayAmountClp(
  expectedAmount: number,
  linkedLine: FlowCcExpenseLineRow | undefined
): number {
  if (linkedLine && linePesos(linkedLine) > 0) return linePesos(linkedLine);
  if (expectedAmount > 0) return expectedAmount;
  return 0;
}
