import { minorAmountSql } from "./moneySql.js";
import { deleteFlowCategory, getFlowCategory, putFlowCategory } from "./flows/flowCategories.js";
import { db } from "./db.js";
import { adoptFlow } from "./flows/flowAdoption.js";
import { ensureFlowForKey } from "./flows/flowIdentity.js";
import { ccStatementSourceKindOf, isListingSourceKind } from "./ccStatementSourceKind.js";
import {
  assertPlanKeysOneCurrency,
  installmentPurchaseSiblingStatementLines,
  loadCcStatementLineExpenseCtx,
  normalizeCcExpenseMerchantKey,
  planPurchaseKey,
  stableCcExpensePurchaseKeyFromCtx,
} from "./ccExpenseCategories.js";
import { purchaseAmountsMatch } from "./ccCrossImportDedupe.js";
import { merchantsMatchForCrossDedupe } from "./cards/purchases.js";
import { isInstallmentContractSummaryMerchant } from "./ccInstallmentLineDedupe.js";
import { creditCardMasterMetaForAccount } from "./ccWebPasteParse.js";
import { ccCardGroupsCompatible } from "./ccIssuers.js";
import { noteCardLineEvidence, withCardLineSession } from "./cards/lineWriteSession.js";
import { cardStatementKey, type CardCanonicalStatement } from "nw-tracker-contracts";
import { dayWithinWindow, parseDdMmYyToIso } from "nw-tracker-contracts";
import { MATCH_WINDOWS } from "./matching/windows.js";
import { debtFrameAmount } from "./ccLineFrameAmount.js";

const findStmtId = db.prepare(
  `SELECT id FROM cc_statements
   WHERE account_id = ? AND card_group = ? AND source_pdf = ? AND statement_date = ?`
);

const listManualPurchases = db.prepare(
  `SELECT id, card_group, purchase_date, ${minorAmountSql("total_amount_minor", "currency")} AS total_amount, currency, cuotas_totales, merchant
   FROM cc_installment_purchases
   WHERE account_id = ? AND source = 'manual'`
);

const listInstallmentLinesForStatement = db.prepare(
  `SELECT l.id, l.installment_flag, l.merchant, l.transaction_date, l.posting_date,
          l.nro_cuota_total, l.nro_cuota_current, ${minorAmountSql("l.amount_minor", "l.currency")} AS amount, l.currency, ${minorAmountSql("l.cuota_amount_minor", "l.currency")} AS cuota_amount, l.parser_row_id
   FROM cc_statement_lines l
   WHERE l.statement_id = ? AND l.installment_flag = 1`
);

/** A plan as the reconcile keys it. */
type ReconcilePlan = {
  id: number;
  source: string;
  twin_index: number;
  purchase_date: string;
  total_amount: number;
  currency: string;
  cuotas_totales: number;
  merchant: string | null;
};

const selPlansPaidByLine = db.prepare(
  `SELECT DISTINCT p.id, p.source, p.twin_index, p.purchase_date, ${minorAmountSql("p.total_amount_minor", "p.currency")} AS total_amount, p.currency, p.cuotas_totales, p.merchant
   FROM cc_installment_payments pay
   JOIN cc_installment_purchases p ON p.id = pay.purchase_id
   WHERE pay.parser_row_id = ?`
);

/**
 * The plan the ledger merge paid a statement cuota line against (`cc_installment_payments`): the id
 * link the import itself wrote between the line and its plan. Null when the line has no payment row.
 */
function planPaidByLine(line: { id: number; parser_row_id: string | null }): ReconcilePlan | null {
  const prid = String(line.parser_row_id ?? "").trim();
  if (!prid) return null;
  const plans = selPlansPaidByLine.all(prid) as ReconcilePlan[];
  if (plans.length > 1) throw new Error(`card line ${line.id}: paid against ${plans.length} plans (${plans.map((p) => p.id).join(", ")})`);
  return plans[0] ?? null;
}

type InstallmentLine = {
  id: number;
  parser_row_id: string | null;
  installment_flag: number;
  merchant: string | null;
  transaction_date: string | null;
  posting_date: string | null;
  nro_cuota_total: number | null;
  nro_cuota_current: number | null;
  frame_amount: number | null;
  frame_cuota_amount: number | null;
};

/**
 * The statement's cuota lines with their contract figures in the card's billing frame, the currency
 * a plan states (`cc_installment_purchases.total_amount` + `currency`): a frame line's own amount
 * and cuota, a line in any other currency at the stored close of the statement's date
 * (`debtFrameAmount` — amounts are only compared here), which throws when no rate is on file.
 */
function installmentLinesForStatement(statementId: number, statementDate: string, frame: string): InstallmentLine[] {
  const rows = listInstallmentLinesForStatement.all(statementId) as (Omit<InstallmentLine, "frame_amount" | "frame_cuota_amount"> & {
    amount: number | null;
    currency: string;
    cuota_amount: number | null;
  })[];
  return rows.map(({ amount, currency, cuota_amount, ...line }) => {
    const inFrame = (v: number | null): number | null =>
      v == null || currency === frame
        ? v
        : debtFrameAmount(v, currency, frame, parseDdMmYyToIso(statementDate), `card line ${line.id} (statement ${statementDate})`);
    return { ...line, frame_amount: inFrame(amount), frame_cuota_amount: inFrame(cuota_amount) };
  });
}

const loadStatementMeta = db.prepare(
  `SELECT id, account_id, card_group, source_pdf, source_kind, statement_date, period_from, period_to
   FROM cc_statements WHERE id = ?`
);

const delManualPurchase = db.prepare(
  `DELETE FROM cc_installment_purchases WHERE id = ? AND account_id = ? AND source = 'manual'`
);

const delUniqueByKey = { run: (account: number, key: string) => deleteFlowCategory(account, key) };



const findPdfPlansForLineIdentity = db.prepare(
  `SELECT id, source, twin_index, purchase_date, ${minorAmountSql("total_amount_minor", "currency")} AS total_amount, currency, cuotas_totales, merchant
   FROM cc_installment_purchases
   WHERE account_id = ? AND source <> 'manual'
     AND date(purchase_date) = date(?) AND cuotas_totales = ? AND ${minorAmountSql("total_amount_minor", "currency")} = ?`
);

/** Statement plans with a manual plan's identity (same total and count, date ±2 days). */
const findPdfPlansForManualIdentity = db.prepare(
  `SELECT id, purchase_date, merchant
   FROM cc_installment_purchases
   WHERE account_id = ? AND source = 'pdf' AND cuotas_totales = ? AND ${minorAmountSql("total_amount_minor", "currency")} = ?
     AND abs(julianday(purchase_date) - julianday(?)) <= 2`
);

const convertManualPurchaseToPdf = db.prepare(
  `UPDATE cc_installment_purchases
   SET source = 'pdf', source_pdf_sample = COALESCE(source_pdf_sample, ?)
   WHERE id = ? AND account_id = ? AND source = 'manual'`
);

/**
 * True when a DISTINCT pdf-source plan matches the statement line's contract identity —
 * i.e. deleting the matched manual row leaves the contract represented in the ledger.
 * When the ledger merge fingerprint-matched the incoming PDF contract INTO the manual row
 * (identical merchant/date/amount, e.g. a nudged web-paste plan), no separate pdf plan
 * exists and the manual row IS the contract — it must be converted, never deleted.
 */
function separatePdfPlanExistsForLine(
  accountId: number,
  manualId: number,
  line: {
    merchant: string | null;
    transaction_date: string | null;
    posting_date: string | null;
    nro_cuota_total: number | null;
    frame_amount: number | null;
    frame_cuota_amount: number | null;
  }
): boolean {
  const lineIso = purchaseIsoFromLineFields(line.transaction_date, line.posting_date);
  const contractAmt = contractFrameAmountFromLine(line);
  if (!lineIso || line.nro_cuota_total == null || line.nro_cuota_total <= 0 || contractAmt <= 0) {
    return false;
  }
  const merchantKey = normalizeCcExpenseMerchantKey(line.merchant);
  return (
    findPdfPlansForLineIdentity.all(accountId, lineIso, line.nro_cuota_total, contractAmt) as {
      id: number;
      source: string;
      merchant: string | null;
    }[]
  ).some(
    (p) =>
      p.id !== manualId &&
      p.source === "pdf" &&
      normalizeCcExpenseMerchantKey(p.merchant) === merchantKey
  );
}

/**
 * Purchase key the surviving PDF side's gastos lines will carry. Prefer the ledger plan row
 * matched by the line's full identity + contract amount — plan-projected cuota lines build
 * their key from plan fields WITH the total, while a statement line's ctx key drops the total
 * on same-identity collisions (e.g. two same-day same-merchant contracts differing only in
 * amount), and the facturado-financing projection matches key strings exactly. Fall back to
 * the ctx key when no unique plan exists (statement lines with no ledger row).
 */
function pdfPurchaseKeyForMatchedLine(
  accountId: number,
  line: {
    id: number;
    merchant: string | null;
    transaction_date: string | null;
    posting_date: string | null;
    nro_cuota_total: number | null;
    frame_amount: number | null;
    frame_cuota_amount: number | null;
  }
): string | null {
  const lineIso = purchaseIsoFromLineFields(line.transaction_date, line.posting_date);
  const contractAmt = contractFrameAmountFromLine(line);
  if (lineIso && line.nro_cuota_total != null && line.nro_cuota_total > 0 && contractAmt > 0) {
    const merchantKey = normalizeCcExpenseMerchantKey(line.merchant);
    const plans = (
      findPdfPlansForLineIdentity.all(accountId, lineIso, line.nro_cuota_total, contractAmt) as {
        id: number;
        source: string;
        twin_index: number;
        purchase_date: string;
        total_amount: number;
        currency: string;
        cuotas_totales: number;
        merchant: string | null;
      }[]
    ).filter((p) => normalizeCcExpenseMerchantKey(p.merchant) === merchantKey);
    if (plans.length === 1) {
      const key = planPurchaseKey(accountId, plans[0]!);
      if (key) return key;
    }
  }
  // Identical purchases (several statement plans of the identity): the line's own plan (its payment
  // row) names which, in the line's key.
  const ctx = loadCcStatementLineExpenseCtx(line.id);
  if (!ctx || ctx.account_id !== accountId) return null;
  return stableCcExpensePurchaseKeyFromCtx(ctx);
}

/** The manual plan's flow (null when the row has none). */
function manualPlanFlowId(manualId: number): number | null {
  return (db.prepare(`SELECT flow_id FROM cc_installment_purchases WHERE id = ?`).get(manualId) as { flow_id: number | null } | undefined)
    ?.flow_id ?? null;
}

/**
 * The statement plan (the flow its lines' key names) folds into the manual plan's flow, which then
 * answers to the statement's key. Returns how many flows folded in (0 or 1).
 */
function adoptStatementPlanFlow(manualFlow: number, manualKey: string | null, pdfKey: string): number {
  const statementFlow = ensureFlowForKey(pdfKey);
  adoptFlow({ survivor: manualFlow, arriving: statementFlow }, { prefer: "arriving", key: pdfKey, previousKey: manualKey });
  return statementFlow !== manualFlow ? 1 : 0;
}

const selUniqueCat = { get: (account: number, key: string) => getFlowCategory(account, key) };

const insLineCat = db.prepare(
  `INSERT INTO cc_expense_line_categories (statement_line_id, category_id)
   VALUES (?, ?)
   ON CONFLICT(statement_line_id) DO UPDATE SET category_id = excluded.category_id`
);

const upsertUniqueCat = {
  /** The category goes from the plan a person entered. */
  run: (account: number, key: string, category: number | null) => putFlowCategory(account, key, category, "replace", "person"),
};

function purchaseIsoFromLineFields(transaction_date: string | null, posting_date: string | null): string | null {
  return (
    parseDdMmYyToIso(String(transaction_date ?? "").trim()) ??
    parseDdMmYyToIso(String(posting_date ?? "").trim()) ??
    null
  );
}

function isIsoInInclusivePeriod(iso: string, periodFrom: string | null, periodTo: string | null): boolean {
  const fromIso =
    parseDdMmYyToIso(String(periodFrom ?? "").trim()) ??
    (/^\d{4}-\d{2}-\d{2}$/.test(String(periodFrom ?? "").trim())
      ? String(periodFrom).trim()
      : null);
  const toIso =
    parseDdMmYyToIso(String(periodTo ?? "").trim()) ??
    (/^\d{4}-\d{2}-\d{2}$/.test(String(periodTo ?? "").trim())
      ? String(periodTo).trim()
      : null);
  if (!fromIso || !toIso) return false;
  return iso >= fromIso && iso <= toIso;
}

function contractFrameAmountFromLine(line: {
  frame_amount: number | null;
  frame_cuota_amount: number | null;
}): number {
  const a = Math.abs(line.frame_amount ?? 0);
  const v = Math.abs(line.frame_cuota_amount ?? 0);
  return Math.max(a, v);
}

function manualMatchesInstallmentLine(
  manual: {
    purchase_date: string;
    total_amount: number;
    cuotas_totales: number;
    merchant: string | null;
  },
  line: {
    merchant: string | null;
    transaction_date: string | null;
    posting_date: string | null;
    nro_cuota_total: number | null;
    nro_cuota_current: number | null;
    frame_amount: number | null;
    frame_cuota_amount: number | null;
  },
  /** The card's frame, the currency of the plan and of the line's contract figures. */
  frame: string
): boolean {
  if (!merchantsMatchForCrossDedupe(manual.merchant, line.merchant)) return false;
  const lineNt = line.nro_cuota_total;
  if (lineNt != null && lineNt > 0 && manual.cuotas_totales !== lineNt) return false;
  const contractAmt = contractFrameAmountFromLine(line);
  if (!purchaseAmountsMatch(manual.total_amount, contractAmt, frame)) return false;

  // Manual entry vs statement posting skews by a day or two (weekend/posting lag), so with
  // merchant, contract amount and cuota count already matched above, tolerate ±2 days.
  const lineIso = purchaseIsoFromLineFields(line.transaction_date, line.posting_date);
  if (lineIso && dayWithinWindow(manual.purchase_date, lineIso, MATCH_WINDOWS.manual_statement_plan)) return true;

  const cur = line.nro_cuota_current;
  const isContractResumen = cur == null || cur === 0;
  return isContractResumen && purchaseAmountsMatch(manual.total_amount, contractAmt, frame);
}

function resolveCategoryIdForManualPurchase(accountId: number, manualKey: string | null): number | null {
  if (!manualKey) return null;
  const r = selUniqueCat.get(accountId, manualKey) as { category_id: number } | undefined;
  return r?.category_id ?? null;
}

/**
 * Files the manual plan's category on the matched statement line and its purchase's other lines.
 * Returns the plans the line's look-alikes span when that is ambiguous (only the line is filed).
 */
function applyCategoryToMatchedLines(accountId: number, matchedLineId: number, categoryId: number): number[] | null {
  const { line_ids: siblingIds, ambiguous_plan_ids } = installmentPurchaseSiblingStatementLines(matchedLineId);
  const seen = new Set<number>();
  for (const lineId of siblingIds) {
    if (seen.has(lineId)) continue;
    seen.add(lineId);
    insLineCat.run(lineId, categoryId);
    const ctx = loadCcStatementLineExpenseCtx(lineId);
    if (!ctx || ctx.account_id !== accountId) continue;
    const stable = stableCcExpensePurchaseKeyFromCtx(ctx);
    upsertUniqueCat.run(accountId, stable, categoryId);
  }
  return ambiguous_plan_ids;
}

function deleteManualPurchaseExpenseKeys(accountId: number, manualKey: string | null): void {
  if (manualKey) delUniqueByKey.run(accountId, manualKey);
}

export type CcManualInstallmentReconcileMatch = {
  manual_id: number;
  manual_merchant: string | null;
  manual_purchase_date: string;
  total_amount: number;
  cuotas_totales: number;
  statement_id: number;
  statement_source_pdf: string;
  line_id: number;
  line_merchant: string | null;
  /** `deleted` = a separate pdf plan represents the contract; `converted` = this row became it. */
  action: "deleted" | "converted";
};

export type CcManualInstallmentReconcileResult = {
  statements_considered: number;
  matched: number;
  deleted: number;
  /** Manual rows flipped to source='pdf' because no separate pdf plan existed for the contract. */
  converted: number;
  categories_transferred: number;
  /** Flows folded into a manual plan's flow when its statement twin took it over (F9 step 4). */
  flows_adopted: number;
  matches: CcManualInstallmentReconcileMatch[];
  /**
   * Matched lines whose category stayed on the line alone: it has no ledger link and the lines that
   * look like its purchase belong to plans of different totals (`installmentPurchaseSiblingStatementLines`).
   */
  category_spread_ambiguous: { manual_id: number; line_id: number; plan_ids: number[] }[];
};

/**
 * Resolves statement DB ids touched by this import batch (PDF sources only).
 */
export function collectStatementIdsFromImport(
  accountId: number,
  statements: readonly CardCanonicalStatement[]
): number[] {
  const keys = new Set<string>();
  for (const st of statements) {
    if (st.lines.length === 0) continue;
    if (!st.document.trim() || isListingSourceKind(ccStatementSourceKindOf(st.document))) continue;
    keys.add(cardStatementKey(st));
  }
  const ids: number[] = [];
  for (const k of keys) {
    const parts = k.split("\t");
    const card_group = parts[0] ?? "A";
    const source_pdf = parts[1] ?? "";
    const statement_date = parts[2] ?? "";
    const row = findStmtId.get(accountId, card_group, source_pdf, statement_date) as
      | { id: number }
      | undefined;
    if (row) ids.push(row.id);
  }
  return ids;
}

/**
 * After PDF statements and installment ledger are merged: delete manual purchases that
 * duplicate a statement installment line (date + amount + merchant, purchase date inside
 * statement facturación period), and carry category assignments to the PDF-backed lines.
 * Throws when a covered manual plan stays unmatched while a statement plan has its identity.
 */
export function reconcileManualInstallmentPurchasesForStatements(
  accountId: number,
  statementIds: readonly number[],
  opts?: { dryRun?: boolean }
): CcManualInstallmentReconcileResult {
  const dryRun = opts?.dryRun === true;
  if (statementIds.length === 0) {
    return {
      statements_considered: 0,
      matched: 0,
      deleted: 0,
      converted: 0,
      categories_transferred: 0,
      flows_adopted: 0,
      matches: [],
      category_spread_ambiguous: [],
    };
  }

  let matched = 0;
  let deleted = 0;
  let converted = 0;
  let categoriesTransferred = 0;
  let flowsAdopted = 0;
  const matches: CcManualInstallmentReconcileMatch[] = [];
  const categorySpreadAmbiguous: CcManualInstallmentReconcileResult["category_spread_ambiguous"] = [];
  // Plans converted from web-pasted lines inherit the web-paste statement's issuer-derived
  // card_group (e.g. 'santander'), while PDF statements keep the legacy parser groups
  // ('A'/'B'/'INTL') — those rows must still reconcile against any of the account's PDF
  // statements, or every web-paste-converted plan survives its PDF close as a duplicate.
  const webPasteGroup = creditCardMasterMetaForAccount(accountId).cardGroup;

  const run = db.transaction(() => {
    const manuals = listManualPurchases.all(accountId) as {
      id: number;
      card_group: string;
      purchase_date: string;
      total_amount: number;
      currency: string;
      cuotas_totales: number;
      merchant: string | null;
    }[];

    const consumedLineIds = new Set<number>();
    const consumedManualIds = new Set<number>();
    // Manual plans some statement of this batch covers (group + facturación period).
    const coveredManualIds = new Set<number>();

    for (const stmtId of statementIds) {
      const st = loadStatementMeta.get(stmtId) as
        | {
            id: number;
            account_id: number;
            card_group: string;
            source_pdf: string;
            source_kind: string;
            statement_date: string;
            period_from: string | null;
            period_to: string | null;
          }
        | undefined;
      if (!st || st.account_id !== accountId) continue;
      if (isListingSourceKind(st.source_kind)) continue;

      // A hand-made plan is compared with the statement's cuota lines in its own currency (a plan is
      // a contract in its statement's currency; a peso plan reads a peso statement's lines as printed).
      const linesIn = new Map<string, InstallmentLine[]>();
      const linesOf = (currency: string): InstallmentLine[] => {
        let l = linesIn.get(currency);
        if (!l) linesIn.set(currency, (l = installmentLinesForStatement(stmtId, st.statement_date, currency)));
        return l;
      };

      for (const manual of manuals) {
        if (consumedManualIds.has(manual.id)) continue;
        if (!ccCardGroupsCompatible(manual.card_group, st.card_group, webPasteGroup)) continue;
        if (!isIsoInInclusivePeriod(manual.purchase_date, st.period_from, st.period_to)) continue;
        coveredManualIds.add(manual.id);

        // The hand-entered plan's own key (`installment:<id>`): its flow answers to it until the
        // statement's plan takes it over below.
        const manualKey = planPurchaseKey(accountId, { ...manual, source: "manual" });

        // The lines this plan's facts fit, then by the id link the ledger merge wrote (each line's
        // payment row): a line paid against this plan is its own; a line paid against another
        // hand-made plan is that plan's, never this one's (identical purchases fit each other's
        // lines); a line paid against a statement plan is that plan's purchase, which takes this
        // plan over.
        const fitting = linesOf(manual.currency).filter(
          (line) =>
            !consumedLineIds.has(line.id) &&
            !isInstallmentContractSummaryMerchant(String(line.merchant ?? "")) &&
            manualMatchesInstallmentLine(manual, line, manual.currency)
        );
        const paidPlan = new Map(fitting.map((line) => [line.id, planPaidByLine(line)]));
        const hitLine =
          fitting.find((line) => paidPlan.get(line.id)?.id === manual.id) ??
          fitting.find((line) => paidPlan.get(line.id)?.source !== "manual") ??
          null;
        if (hitLine == null) continue;

        consumedLineIds.add(hitLine.id);
        consumedManualIds.add(manual.id);
        matched += 1;
        const linePlan = paidPlan.get(hitLine.id) ?? null;
        const hasSeparatePdfPlan =
          linePlan == null ? separatePdfPlanExistsForLine(accountId, manual.id, hitLine) : linePlan.id !== manual.id;
        matches.push({
          manual_id: manual.id,
          manual_merchant: manual.merchant,
          manual_purchase_date: manual.purchase_date,
          total_amount: manual.total_amount,
          cuotas_totales: manual.cuotas_totales,
          statement_id: st.id,
          statement_source_pdf: st.source_pdf,
          line_id: hitLine.id,
          line_merchant: hitLine.merchant,
          action: hasSeparatePdfPlan ? "deleted" : "converted",
        });
        if (dryRun) continue;

        if (!hasSeparatePdfPlan) {
          // The ledger merge fingerprint-matched the statement contract into this manual row
          // (identical merchant/date/amount), so it is the contract's only ledger row — its
          // payments, categories, notes and financing-link keys are live. Adopt it as the
          // statement-backed plan instead of deleting real data.
          convertManualPurchaseToPdf.run(st.source_pdf, manual.id, accountId);
          // Now keyed by its identity: never one key with a plan in another currency.
          assertPlanKeysOneCurrency(accountId);
          // Now a statement plan, it answers to the key its statement cuota lines carry: its flow
          // takes that key (and any flow already answering to it folds in).
          const statementKey = planPurchaseKey(accountId, { ...manual, source: "pdf" });
          const manualFlow = manualPlanFlowId(manual.id);
          if (statementKey && manualFlow != null) adoptStatementPlanFlow(manualFlow, manualKey, statementKey);
          converted += 1;
          continue;
        }

        const categoryId = resolveCategoryIdForManualPurchase(accountId, manualKey);
        if (categoryId != null) {
          const ambiguous = applyCategoryToMatchedLines(accountId, hitLine.id, categoryId);
          if (ambiguous) categorySpreadAmbiguous.push({ manual_id: manual.id, line_id: hitLine.id, plan_ids: ambiguous });
          categoriesTransferred += 1;
        }

        // Adoption on arrival (F9 step 4): the statement's plan is the same purchase, so it takes
        // over the hand-entered plan's flow — notes, big group, financing links and every other
        // assignment stay where the user put them (the statement side's own row wins a conflict, as
        // before), and the flow answers to the key the statement's lines carry.
        const pdfKey = linePlan != null ? planPurchaseKey(accountId, linePlan) : pdfPurchaseKeyForMatchedLine(accountId, hitLine);
        const manualFlow = manualPlanFlowId(manual.id);
        if (pdfKey && manualFlow != null) {
          flowsAdopted += adoptStatementPlanFlow(manualFlow, manualKey, pdfKey);
          delManualPurchase.run(manual.id, accountId);
        } else {
          deleteManualPurchaseExpenseKeys(accountId, manualKey);
          delManualPurchase.run(manual.id, accountId);
        }
        deleted += 1;
      }
    }

    // A covered manual plan left unmatched while a statement plan carries its identity is the
    // same purchase counted twice — in the cuota debt, the cupo and every owed-on-date surface.
    // A 2026-09 statement printed a purchase of its cycle under the bank's merchant name with
    // its cuota as the line amount, and the hand-entered plan stayed beside the statement's.
    // Fail the import (this runs inside the merge transaction) instead of committing both.
    const duplicates: string[] = [];
    for (const manual of manuals) {
      if (!coveredManualIds.has(manual.id) || consumedManualIds.has(manual.id)) continue;
      const pdfPlans = findPdfPlansForManualIdentity.all(
        accountId,
        manual.cuotas_totales,
        manual.total_amount,
        manual.purchase_date
      ) as { id: number; purchase_date: string; merchant: string | null }[];
      for (const p of pdfPlans) {
        duplicates.push(
          `manual #${manual.id} «${manual.merchant ?? ""}» ${manual.purchase_date} ↔ statement #${p.id} ` +
            `«${p.merchant ?? ""}» ${p.purchase_date} (${manual.total_amount} in ${manual.cuotas_totales})`
        );
      }
    }
    if (duplicates.length > 0) {
      throw new Error(
        `Account ${accountId}: statement installment plans duplicate manual plans the reconcile ` +
          `could not match — ${duplicates.join("; ")}. Fix the match (or delete the manual plan) ` +
          `before importing.`
      );
    }
  });

  // A card-line write (joined to the statement import's when it runs inside one): deleting a twin
  // removes dated evidence (its purchase-date ramp in the daily owed walk), so the stamps written
  // while it existed are purged from its purchase date — same contract as a manual plan's delete.
  // Conversions keep the row (no evidence removed), so they don't widen the purge window.
  const write = () => {
    run();
    if (deleted === 0 && converted === 0) return;
    noteCardLineEvidence(
      accountId,
      matches.reduce<string | null>(
        (min, m) => (m.action === "deleted" && (min == null || m.manual_purchase_date < min) ? m.manual_purchase_date : min),
        null
      )
    );
  };
  if (dryRun) run();
  else withCardLineSession(accountId, "manual plan reconcile", write);

  return {
    statements_considered: statementIds.length,
    matched,
    deleted,
    converted,
    categories_transferred: categoriesTransferred,
    flows_adopted: flowsAdopted,
    matches,
    category_spread_ambiguous: categorySpreadAmbiguous,
  };
}

export function reconcileManualInstallmentPurchasesAfterStatementImport(
  accountId: number,
  statements: readonly CardCanonicalStatement[]
): CcManualInstallmentReconcileResult {
  const ids = collectStatementIdsFromImport(accountId, statements);
  return reconcileManualInstallmentPurchasesForStatements(accountId, ids);
}
