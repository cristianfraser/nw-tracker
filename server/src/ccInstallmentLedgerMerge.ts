import { minorAmountSql } from "./moneySql.js";
import type { ListingOrder } from "nw-tracker-contracts";
import { toMinorIn } from "./displayUnits.js";
import { requireCardCurrency } from "./cards/cardCurrencies.js";
import { ccCardGroupOrDefault } from "./ccIssuers.js";
import { recordPlanFlowFirstSeen } from "./flows/flowFirstSeen.js";
import { rowFlowId } from "./flows/flowAdoption.js";
import { joinLateRowsToKeyedFlow } from "./flows/flowIdentity.js";
import { db } from "./db.js";
import { ccStatementSourceKindOf } from "./ccStatementSourceKind.js";
import {
  applyCardLinePlanDetailed,
  carryMerchantRule,
  planOneShotLinesSupersededByInstallmentPurchases,
  type CardLinePiecesDropped,
  type RefusedPlanMerge,
} from "./ccCrossImportDedupe.js";
import {
  isInstallmentContractSummaryMerchant,
  merchantStemForInstallmentDedupe,
} from "./ccInstallmentLineDedupe.js";
import { dedupeKeyOccurrence } from "./ccDedupeKey.js";
import { backfillMissingInstallmentPaymentsForPlans } from "./ccInstallmentPaymentBackfill.js";
import { resolveInstallmentPayByIso } from "./ccInstallmentPayBy.js";
import { ccDerivedPayByRuleForAccount } from "./ccIssuerForAccount.js";
import { importCcStatementsMerge } from "./ccStatementsImport.js";
import { reconcileManualInstallmentPurchasesAfterStatementImport } from "./ccManualInstallmentStatementReconcile.js";
import { assertFeedClosesMatchStatements } from "./ccBillingCloses.js";
import { assertOneStatementPerFacturacion } from "./cards/facturacion.js";
import { listCcStatementsForAccount } from "./ccStatementsDb.js";
import { repairMisplacedOpenWebPasteBuckets } from "./ccOpenWebPasteRepair.js";
import {
  jsonOwnedClosesForAccount,
  listJsonOwnedStatementsForAccount,
  statementReplaceKey,
  padCcStatementDate,
} from "./ccStatementJsonSource.js";
import { relinkCcTraspasoDeudaLinksForAccount } from "./ccTraspasoDeudaLinks.js";
import { installmentPurchaseLedgerDedupeKey } from "./cards/purchases.js";
import { assertPlanKeysOneCurrency, planPurchaseKey } from "./ccExpenseCategories.js";
import { billingMonthForCcStatement } from "./cards/statementMonth.js";
import {
  cardStatementKey,
  parseDdMmYyToIso,
  storedCardLineDate,
  type CardCanonicalLine,
  type CardCanonicalStatement,
} from "nw-tracker-contracts";
import { noteCardLineEvidence, noteCardLineFinancingLinks, withCardLineSession } from "./cards/lineWriteSession.js";
import { redateListedAnnulments } from "./cards/listingReads.js";
import { settleBucketsOfStatementsNotComing, type CcBucketsNotComingResult } from "./cards/bucketsNotComing.js";
import type { RecurringPendingResult } from "./ccRecurringPendingLines.js";
import {
  settlePlantedPaymentsOfListing,
  type PlantedPaymentAmbiguity,
  type PlantedPaymentMatchResult,
  type PlantedPaymentPaired,
} from "./ccPlantedPayments.js";
import type { ListingLinePlan, ListingLinePlanInput } from "./cards/listingLinePlan.js";
import { assertListingLinePlanApplied } from "./cards/listingLinePlanApply.js";

/** One line of an import with the statement it sits on. */
export type CardStatementLineRef = { statement: CardCanonicalStatement; line: CardCanonicalLine };

/** Every line of the given statements, each with its statement, in import order. */
export function statementLineRefs(statements: readonly CardCanonicalStatement[]): CardStatementLineRef[] {
  return statements.flatMap((statement) => statement.lines.map((line) => ({ statement, line })));
}

/** The plan's principal a cuota line states, in the line's own currency (the plan's). */
export function installmentContractAmount({ line }: CardStatementLineRef): number {
  return Math.max(line.amount, line.installment?.total_amount ?? 0);
}

/** The statement rows of one installment plan: cuota N on one statement, N+1 on the next. */
export type CcInstallmentLoanChain = {
  /** The loan identity its twins share ({@link makeLoanKey}); the statement JSON's plan ids hash it. */
  loan_key: string;
  card_group: string;
  canonical_row_id: string;
  /** Occurrence among same-identity twin purchases, 0-based ({@link groupInstallmentLoanChains}). */
  twin_index: number;
  rows: CardStatementLineRef[];
};

function makeLoanKey(ref: CardStatementLineRef): string | null {
  const { statement, line } = ref;
  const cg = ccCardGroupOrDefault(statement.card_group);
  const iso = line.transaction_date;
  const amt = installmentContractAmount(ref);
  const nt = line.installment?.count ?? null;
  if (!iso || amt <= 0 || nt == null || nt <= 0) return null;
  const merch =
    merchantStemForInstallmentDedupe(line.merchant) ||
    merchantStemForInstallmentDedupe(line.description);
  if (!merch) return null;
  return `${cg}\t${iso}\t${amt}\t${nt}\t${merch.toUpperCase()}`;
}

function pickCanonicalForLoan(rows: readonly CardStatementLineRef[]): string {
  const ids = [...new Set(rows.map((r) => r.line.installment?.plan_id ?? "").filter(Boolean))].sort();
  return ids[0] ?? "unknown";
}

/**
 * Installment rows grouped into one chain per plan. A plan is its loan identity (card group,
 * purchase date, principal, cuota count, merchant stem) plus a twin index: identical purchases
 * made the same day each print one identical cuota line on every statement, so a row's twin
 * index is its occurrence among the same loan's same-cuota rows on its statement, ordered by
 * the `#dupN` suffix. The twins are indistinguishable, so pairing the Nth line of one statement
 * with the Nth line of the next is exact.
 */
export function groupInstallmentLoanChains(
  statements: readonly CardCanonicalStatement[]
): Map<string, CcInstallmentLoanChain> {
  const byStatementCuota = new Map<string, { loanKey: string; rows: CardStatementLineRef[] }>();
  for (const ref of statementLineRefs(statements)) {
    const { statement, line } = ref;
    if (!line.installment) continue;
    if (isInstallmentContractSummaryMerchant(line.merchant)) continue;
    if (installmentContractAmount(ref) <= 0) continue;
    const loanKey = makeLoanKey(ref);
    if (!loanKey) continue;
    const bucketKey = [loanKey, statement.document, statement.close, String(line.installment.number ?? "")].join("\t");
    const bucket = byStatementCuota.get(bucketKey) ?? { loanKey, rows: [] };
    bucket.rows.push(ref);
    byStatementCuota.set(bucketKey, bucket);
  }

  const chains = new Map<string, CcInstallmentLoanChain>();
  for (const { loanKey, rows } of byStatementCuota.values()) {
    const ordered = [...rows].sort(
      (a, b) =>
        dedupeKeyOccurrence(a.line.document.dedupe_key) - dedupeKeyOccurrence(b.line.document.dedupe_key) ||
        String(a.line.document.line_id ?? "").localeCompare(String(b.line.document.line_id ?? ""))
    );
    ordered.forEach((ref, twinIndex) => {
      const chainKey = `${loanKey}\t${twinIndex}`;
      const chain = chains.get(chainKey) ?? {
        loan_key: loanKey,
        card_group: ccCardGroupOrDefault(ref.statement.card_group),
        canonical_row_id: "",
        twin_index: twinIndex,
        rows: [],
      };
      chain.rows.push(ref);
      chains.set(chainKey, chain);
    });
  }
  for (const chain of chains.values()) chain.canonical_row_id = pickCanonicalForLoan(chain.rows);
  return chains;
}

/**
 * The plan a loan chain is (pure): its rows oldest statement first, the earliest purchase day on
 * them (else the first statement's close), the largest principal and cuota count (contract-summary
 * rows aside), the first row's merchant. Null when no row states a cuota count.
 */
export function loanChainPlanFacts(chain: CcInstallmentLoanChain): {
  sorted: CardStatementLineRef[];
  first: CardStatementLineRef;
  purchase_date: string;
  /** In `currency`, the currency the chain's lines are in (one currency per chain, else it throws). */
  total_amount: number;
  currency: string;
  cuotas_totales: number;
  merchant: string | null;
  twin_index: number;
} | null {
  const sorted = [...chain.rows].sort((a, b) => stmtSortKey(a.statement.close) - stmtSortKey(b.statement.close));
  const first = sorted[0]!;
  let purchaseDate: string | null = null;
  for (const r of sorted) {
    const iso = r.line.transaction_date;
    if (iso && (!purchaseDate || iso < purchaseDate)) purchaseDate = iso;
  }
  if (!purchaseDate) purchaseDate = parseDdMmYyToIso(first.statement.close) ?? "2000-01-01";
  let maxTotal = 0;
  let maxCuotas = 0;
  for (const r of sorted) {
    if (isInstallmentContractSummaryMerchant(r.line.merchant)) continue;
    maxTotal = Math.max(maxTotal, installmentContractAmount(r));
    const nt = r.line.installment?.count ?? null;
    if (nt != null && nt > 0) maxCuotas = Math.max(maxCuotas, nt);
  }
  if (maxCuotas <= 0) return null;
  const currencies = new Set(sorted.map((r) => r.line.currency));
  if (currencies.size !== 1) {
    throw new Error(
      `installment plan ${chain.canonical_row_id}: its cuota lines are in ${[...currencies].join(", ")} — one plan is one currency`
    );
  }
  return {
    sorted,
    first,
    purchase_date: purchaseDate,
    total_amount: maxTotal,
    currency: first.line.currency,
    cuotas_totales: maxCuotas,
    merchant: first.line.merchant || null,
    twin_index: chain.twin_index,
  };
}

function stmtSortKey(statementDate: string): number {
  const iso = parseDdMmYyToIso(statementDate);
  if (!iso) return 0;
  return Number(iso.replace(/-/g, ""));
}

/** The close of the oldest statement whose cuota the plan has on file, as {@link stmtSortKey}; null when none is printed. */
function earliestPrintedClose(planId: number): number | null {
  const closes = db
    .prepare(`SELECT DISTINCT statement_date FROM cc_installment_payments WHERE purchase_id = ? AND statement_date IS NOT NULL`)
    .all(planId) as { statement_date: string }[];
  return closes.length === 0 ? null : Math.min(...closes.map((c) => stmtSortKey(c.statement_date)));
}

type PlanNaming = Parameters<typeof planPurchaseKey>[1] & { flow_id: number | null; dedupe_key: string | null };

function planNaming(planId: number): PlanNaming {
  return db
    .prepare(
      `SELECT id, source, purchase_date, cuotas_totales, ${minorAmountSql("total_amount_minor", "currency")} AS total_amount, currency, merchant, twin_index, flow_id, dedupe_key
       FROM cc_installment_purchases WHERE id = ?`
    )
    .get(planId) as PlanNaming;
}

/** A statement's plan now named by an older statement: its flow, that flow's key and evidence, and the shop's rule take the name. */
function carryPlanName(accountId: number, before: PlanNaming, after: PlanNaming): void {
  if (after.source !== "pdf" || after.flow_id == null) return;
  db.prepare(`UPDATE flow_evidence SET document_key = ?, stated_description = ? WHERE source_table = 'cc_installment_purchases' AND source_row_id = ?`).run(
    after.dedupe_key,
    after.merchant,
    after.id
  );
  if (after.merchant === before.merchant) return;
  db.prepare(`UPDATE flows SET description = ? WHERE id = ?`).run(after.merchant, after.flow_id);
  const [from, to] = [planPurchaseKey(accountId, before), planPurchaseKey(accountId, after)];
  if (from !== to) db.prepare(`UPDATE flows SET legacy_key = ? WHERE id = ? AND legacy_key = ?`).run(to, after.flow_id, from);
  carryMerchantRule(accountId, before.merchant, after.merchant);
}

/**
 * Twin plans of one purchase identity start billing on the same statement: identical purchases
 * made the same day print their first cuota together. A twin whose first statement payment
 * differs from its twin 0's is a misread duplicate line, or a twin set whose earlier statements
 * were imported before twin plans existed — never a purchase of its own.
 */
function assertTwinPlansStartTogether(
  accountId: number,
  planIdsByLoan: ReadonlyMap<string, ReadonlyMap<number, number>>
): void {
  const firstStatementPayBy = db.prepare(
    `SELECT MIN(pay_by_date) AS first_pay_by FROM cc_installment_payments
     WHERE purchase_id = ? AND (parser_row_id IS NULL OR parser_row_id NOT LIKE 'synthetic:%')`
  );
  const firstPayBy = (purchaseId: number): string | null =>
    (firstStatementPayBy.get(purchaseId) as { first_pay_by: string | null }).first_pay_by;
  for (const [loanKey, planIdByTwin] of planIdsByLoan) {
    if (planIdByTwin.size <= 1) continue;
    if (new Set(planIdByTwin.values()).size !== planIdByTwin.size) {
      throw new Error(
        `installment twin plans on account ${accountId} share one plan row ` +
          `(${[...planIdByTwin].map(([twin, id]) => `twin ${twin} → plan ${id}`).join(", ")}): loan=${JSON.stringify(loanKey)}. ` +
          `Their document gives identical purchases one plan id.`
      );
    }
    const twin0 = planIdByTwin.get(0);
    if (twin0 == null) {
      throw new Error(
        `installment twin plans without a twin 0 on account ${accountId}: loan=${JSON.stringify(loanKey)}`
      );
    }
    const start = firstPayBy(twin0);
    for (const [twinIndex, purchaseId] of planIdByTwin) {
      const twinStart = firstPayBy(purchaseId);
      if (twinStart === start) continue;
      throw new Error(
        `installment twin plan ${purchaseId} (twin ${twinIndex}) on account ${accountId} first bills ` +
          `${twinStart}, its twin 0 plan ${twin0} first bills ${start}: loan=${JSON.stringify(loanKey)}. ` +
          `Twin plans start on the same statement — a misread duplicate line.`
      );
    }
  }
}

export type CcInstallmentLedgerMergeResult = {
  purchaseUpserts: number;
  /** Earliest `purchase_date` among contracts this run INSERTED (null when all deduped). */
  earliestNewPurchaseDate: string | null;
  paymentUpserts: number;
  gapFilled: number;
  /** Pieces of one-shot lines this merge's plans replaced, dropped (a plan takes none). */
  pieces_dropped: CardLinePiecesDropped[];
  /**
   * The plan each loan chain ended on, by the chain's own fingerprint (`loanChainPlanFacts` →
   * `installmentPurchaseLedgerDedupeKey`): the row an upsert kept may fingerprint differently (a
   * row on file under the chain's canonical row keeps its merchant, a manual one its total).
   */
  chain_plans: { fingerprint: string; plan_id: number }[];
};

export function mergeInstallmentLedgerFromStatements(
  accountId: number,
  statements: readonly CardCanonicalStatement[],
  /** A listing write keeps a hand-made or feed plan's listed line as its line (`planOneShotLinesSupersededByInstallmentPurchases`). */
  opts: { keepManualPlanLines: boolean }
): CcInstallmentLedgerMergeResult {
  return withCardLineSession(accountId, "installment ledger merge", () =>
    mergeInstallmentLedgerInSession(accountId, statements, opts)
  );
}

function mergeInstallmentLedgerInSession(
  accountId: number,
  statements: readonly CardCanonicalStatement[],
  opts: { keepManualPlanLines: boolean }
): CcInstallmentLedgerMergeResult {
  const byLoan = groupInstallmentLoanChains(statements);

  const insP = db.prepare(
    `INSERT INTO cc_installment_purchases (
       account_id, card_group, canonical_row_id, dedupe_key, parser_row_id_sample, source_pdf_sample,
       purchase_date, total_amount_minor, currency, cuotas_totales, merchant, description_merged, source,
       twin_index
     ) VALUES (
       @account_id, @card_group, @canonical_row_id, @dedupe_key, @parser_row_id_sample, @source_pdf_sample,
       @purchase_date, @total_amount, @currency, @cuotas_totales, @merchant, @description_merged, 'pdf',
       @twin_index
     )
     ON CONFLICT(account_id, card_group, canonical_row_id) DO UPDATE SET
       twin_index = excluded.twin_index,
       dedupe_key = COALESCE(excluded.dedupe_key, dedupe_key),
       parser_row_id_sample = COALESCE(excluded.parser_row_id_sample, parser_row_id_sample),
       source_pdf_sample = COALESCE(excluded.source_pdf_sample, source_pdf_sample),
       purchase_date = excluded.purchase_date,
       total_amount_minor = CASE WHEN cc_installment_purchases.source = 'manual'
         THEN COALESCE(NULLIF(cc_installment_purchases.total_amount_minor, 0), excluded.total_amount_minor)
         ELSE excluded.total_amount_minor END,
       cuotas_totales = CASE WHEN cc_installment_purchases.source = 'manual'
         THEN COALESCE(NULLIF(cc_installment_purchases.cuotas_totales, 0), excluded.cuotas_totales)
         ELSE excluded.cuotas_totales END,
       merchant = COALESCE(NULLIF(cc_installment_purchases.merchant, ''), excluded.merchant),
       description_merged = COALESCE(NULLIF(cc_installment_purchases.description_merged, ''), excluded.description_merged)`
  );

  const insPay = db.prepare(
    `INSERT INTO cc_installment_payments (
       purchase_id, pay_by_date, statement_date, statement_period_month, source_pdf, amount_minor, currency, cuota_current, cuota_total, parser_row_id
     ) VALUES (
       @purchase_id, @pay_by_date, @statement_date, @statement_period_month, @source_pdf, @amount, @currency, @cuota_current, @cuota_total, @parser_row_id
     )
     ON CONFLICT(purchase_id, pay_by_date) DO UPDATE SET
       statement_date = excluded.statement_date,
       statement_period_month = excluded.statement_period_month,
       source_pdf = excluded.source_pdf,
       amount_minor = excluded.amount_minor,
       currency = excluded.currency,
       cuota_current = excluded.cuota_current,
       cuota_total = excluded.cuota_total,
       parser_row_id = excluded.parser_row_id`
  );

  const selId = db.prepare(
    `SELECT id FROM cc_installment_purchases WHERE account_id = ? AND card_group = ? AND canonical_row_id = ?`
  );

  let purchaseUpserts = 0;
  const chainPlans: { fingerprint: string; plan_id: number }[] = [];
  let earliestNewPurchaseDate: string | null = null;
  let paymentUpserts = 0;
  const touchedPlanIds = new Set<number>();
  const selPlanOnFile = db.prepare(
    `SELECT id, purchase_date, ${minorAmountSql("total_amount_minor", "currency")} AS total_amount, currency, cuotas_totales, merchant, twin_index
     FROM cc_installment_purchases WHERE account_id = ? AND card_group = ? AND canonical_row_id = ?`
  );
  type PlanOnFile = Parameters<typeof installmentPurchaseLedgerDedupeKey>[0] & { id: number };
  const run = db.transaction(() => {
    const purchaseIdByFingerprint = new Map<string, number>();
    for (const row of db
      .prepare(
        `SELECT id, purchase_date, ${minorAmountSql("total_amount_minor", "currency")} AS total_amount, currency, cuotas_totales, merchant, twin_index
         FROM cc_installment_purchases WHERE account_id = ?`
      )
      .all(accountId) as PlanOnFile[]) {
      const fp = installmentPurchaseLedgerDedupeKey(row);
      const prev = purchaseIdByFingerprint.get(fp);
      if (prev == null || row.id < prev) purchaseIdByFingerprint.set(fp, row.id);
    }

    const planIdsByLoan = new Map<string, Map<number, number>>();
    for (const agg of byLoan.values()) {
      const loanKey = agg.loan_key;
      const facts = loanChainPlanFacts(agg);
      if (!facts) continue;
      const { sorted, first, purchase_date: purchaseDate, total_amount: maxTotal, cuotas_totales: maxCuotas } = facts;
      // A plan is a contract in its statement's currency (its cuota lines'; one currency per chain,
      // `loanChainPlanFacts`), one the card's issuer bills in (docs/history/card-statement-streams-plan.md §C).
      const currency = requireCardCurrency(facts.currency, accountId, `installment ledger merge (plan ${agg.canonical_row_id})`);

      const merchant = first.line.merchant || null;
      const fingerprint = installmentPurchaseLedgerDedupeKey({
        purchase_date: purchaseDate,
        total_amount: maxTotal,
        currency,
        cuotas_totales: maxCuotas,
        merchant,
        twin_index: agg.twin_index,
      });
      let pid = purchaseIdByFingerprint.get(fingerprint);
      if (pid == null) {
        const onFileRow = selPlanOnFile.get(accountId, agg.card_group, agg.canonical_row_id) as PlanOnFile | undefined;
        if (onFileRow) {
          // The row on file under the chain's canonical row is one plan in one currency: a chain in
          // another currency is not its purchase (an upsert would restate a peso plan's cuotas in dollars).
          if (onFileRow.currency !== currency) {
            throw new Error(
              `installment ledger merge: plan ${onFileRow.id} (${agg.canonical_row_id}) is in ${onFileRow.currency.toUpperCase()}, ` +
                `its statement chain in ${currency.toUpperCase()} — one plan is one currency`
            );
          }
          // The upsert renumbers the row to this chain's twin: it no longer answers for the twin it
          // was stored as, whose chain gets a plan of its own (a row two twins were collapsed into).
          if (onFileRow.twin_index !== agg.twin_index) {
            const storedAs = installmentPurchaseLedgerDedupeKey(onFileRow);
            if (purchaseIdByFingerprint.get(storedAs) === onFileRow.id) purchaseIdByFingerprint.delete(storedAs);
          }
        }
        insP.run({
          account_id: accountId,
          card_group: agg.card_group,
          canonical_row_id: agg.canonical_row_id,
          dedupe_key: first.line.document.dedupe_key || loanKey,
          parser_row_id_sample: first.line.document.line_id,
          source_pdf_sample: first.statement.document.trim() || null,
          purchase_date: purchaseDate,
          total_amount: toMinorIn(maxTotal, currency),
          currency,
          cuotas_totales: maxCuotas,
          merchant,
          description_merged: first.line.description,
          twin_index: agg.twin_index,
        });
        purchaseUpserts++;
        // A contract added now consumes cupo on its OWN purchase date (see the daily walk),
        // so it invalidates any frozen stamp written after that date.
        if (
          purchaseDate &&
          (earliestNewPurchaseDate == null || purchaseDate < earliestNewPurchaseDate)
        ) {
          earliestNewPurchaseDate = purchaseDate;
        }
        pid = (selId.get(accountId, agg.card_group, agg.canonical_row_id) as { id: number }).id;
        purchaseIdByFingerprint.set(fingerprint, pid);
        // A plan written new is the purchase's arrival (its cuota lines are not: `FlowArrival`).
        if (!onFileRow) recordPlanFlowFirstSeen(pid);
      } else {
        // The oldest statement that prints a statement's plan names it and is its sample, whatever
        // order they arrive in: one older than every cuota on file takes both over.
        const onFile = earliestPrintedClose(pid);
        const close = stmtSortKey(first.statement.close);
        const older = onFile != null && close < onFile;
        const samples = onFile == null || close <= onFile;
        const before = older ? planNaming(pid) : null;
        db.prepare(
          `UPDATE cc_installment_purchases SET
             purchase_date = @purchase_date,
             total_amount_minor = @total_amount,
             cuotas_totales = @cuotas_totales,
             canonical_row_id = CASE WHEN source = 'pdf' AND @canonical_row_id < canonical_row_id AND NOT EXISTS (
                 SELECT 1 FROM cc_installment_purchases o WHERE o.account_id = cc_installment_purchases.account_id
                   AND o.card_group = cc_installment_purchases.card_group AND o.canonical_row_id = @canonical_row_id)
               THEN @canonical_row_id ELSE canonical_row_id END,
             merchant = CASE WHEN @older AND source = 'pdf' THEN COALESCE(@merchant, merchant) ELSE COALESCE(NULLIF(merchant, ''), @merchant) END,
             description_merged = CASE WHEN @older AND source = 'pdf' THEN COALESCE(@description_merged, description_merged)
               ELSE COALESCE(NULLIF(description_merged, ''), @description_merged) END,
             dedupe_key = CASE WHEN @samples THEN COALESCE(@dedupe_key, dedupe_key) ELSE dedupe_key END,
             parser_row_id_sample = CASE WHEN @samples THEN COALESCE(@parser_row_id_sample, parser_row_id_sample) ELSE parser_row_id_sample END,
             source_pdf_sample = CASE WHEN @samples THEN COALESCE(@source_pdf_sample, source_pdf_sample) ELSE source_pdf_sample END
           WHERE id = @id`
        ).run({
          id: pid,
          older: older ? 1 : 0,
          samples: samples ? 1 : 0,
          canonical_row_id: agg.canonical_row_id,
          purchase_date: purchaseDate,
          total_amount: toMinorIn(maxTotal, currency),
          cuotas_totales: maxCuotas,
          merchant,
          description_merged: first.line.description,
          dedupe_key: first.line.document.dedupe_key || loanKey,
          parser_row_id_sample: first.line.document.line_id,
          source_pdf_sample: first.statement.document.trim() || null,
        });
        if (before != null) carryPlanName(accountId, before, planNaming(pid));
        purchaseUpserts++;
      }
      touchedPlanIds.add(pid);
      chainPlans.push({ fingerprint, plan_id: pid });
      const planIdByTwin = planIdsByLoan.get(loanKey) ?? new Map<number, number>();
      planIdByTwin.set(agg.twin_index, pid);
      planIdsByLoan.set(loanKey, planIdByTwin);

      const payGroups = new Map<string, CardStatementLineRef[]>();
      for (const r of sorted) {
        const pk = `${r.statement.document}\t${r.statement.close}`;
        const list = payGroups.get(pk) ?? [];
        list.push(r);
        payGroups.set(pk, list);
      }

      const payByRule = () => ccDerivedPayByRuleForAccount(accountId);
      for (const list of payGroups.values()) {
        const chosen = [...list].sort((a, b) => {
          const da = a.line.document.duplicate_across_statements;
          const dbi = b.line.document.duplicate_across_statements;
          if (da !== dbi) return da ? 1 : -1;
          return String(a.line.document.line_id ?? "").localeCompare(String(b.line.document.line_id ?? ""));
        })[0]!;
        const { statement, line } = chosen;
        const inst = line.installment!;

        const payBy = resolveInstallmentPayByIso(
          {
            pay_by: statement.pay_by ?? undefined,
            statement_date: statement.close,
            period_to: statement.period_to ?? undefined,
            transaction_date: storedCardLineDate(line.printed_transaction_date, line.transaction_date) ?? undefined,
          },
          payByRule
        );
        if (!payBy) continue;
        const cuotaAmt = inst.cuota_amount;
        if (cuotaAmt == null || cuotaAmt <= 0) continue;
        // A «00/N» row (bought this cycle, nothing billed yet) is stored with no cuota number: the
        // PDF parse leaves the cell empty, the statement JSON writes 0. Stored as 0 it read as
        // cuota 1 billed (`ledgerInstallmentsPaid` matched it by amount; 2026-10-28, plan 173).
        const cuota_current = inst.number === 0 ? null : inst.number;
        const ct = inst.count;
        const cuota_total = ct != null && ct > 0 ? ct : maxCuotas;

        insPay.run({
          purchase_id: pid,
          pay_by_date: payBy,
          statement_date: statement.close.trim() || null,
          statement_period_month: billingMonthForCcStatement({ statement_date: statement.close, period_to: statement.period_to }),
          source_pdf: statement.document.trim() || null,
          amount: toMinorIn(cuotaAmt, currency),
          currency,
          cuota_current,
          cuota_total,
          parser_row_id: line.document.line_id,
        });
        paymentUpserts++;
      }
    }
    assertTwinPlansStartTogether(accountId, planIdsByLoan);
    // Plans of the card in two currencies must never share an expense key (the key states the total
    // in minor units without the currency): refused inside the transaction, nothing written.
    assertPlanKeysOneCurrency(accountId);
  });

  run();

  // The gap fill is the plans this merge wrote (created, or their cuotas re-read): a plan no
  // statement of this import touched keeps the payments it has.
  const gapFilled = backfillMissingInstallmentPaymentsForPlans([...touchedPlanIds]).inserted;
  const { pieces_dropped } = applyCardLinePlanDetailed(accountId, planOneShotLinesSupersededByInstallmentPurchases(accountId, opts));
  for (const planId of touchedPlanIds) {
    const flowId = rowFlowId("cc_installment_purchases", planId);
    if (flowId == null) throw new Error(`installment plan ${planId}: has no flow`);
    joinLateRowsToKeyedFlow(flowId);
  }
  // The contract consumes cupo on its purchase date: the stamps written after it are stale.
  noteCardLineEvidence(accountId, earliestNewPurchaseDate);

  return {
    purchaseUpserts,
    paymentUpserts,
    earliestNewPurchaseDate,
    gapFilled,
    pieces_dropped,
    chain_plans: chainPlans,
  };
};

export type CcAccountImportMergeResult = {
  statements: ReturnType<typeof importCcStatementsMerge>;
  ledger: CcInstallmentLedgerMergeResult;
  overlap_removed: number;
  /** Pieces of one-shot lines a plan replaced, dropped (the ledger's own pass and the overlap pass). */
  pieces_dropped: CardLinePiecesDropped[];
  manual_installment_reconcile: ReturnType<typeof reconcileManualInstallmentPurchasesAfterStatementImport>;
  web_paste_repair: ReturnType<typeof repairMisplacedOpenWebPasteBuckets>;
  /** Grocery receipts flagged `pending_branch` on this card that the lines just written paired with. */
  /** The bucket passes every import runs once its lines are on file. */
  bucket: CcBucketPassesResult;
};

export type CcBucketPassesResult = {
  /** Buckets of a currency whose statement is not coming, settled by the bucket rule (`cards/bucketsNotComing.ts`). */
  statements_not_coming: CcBucketsNotComingResult;
  /** Merges the overlap pass refused because they would have put two cuota plans on one flow (also a notification). */
  refused_plan_merges: RefusedPlanMerge[];
};

/**
 * The bucket pass, after every import's lines are on file (a statement's too): a bucket of a
 * currency whose statement is not coming, settled as its statement would (`cards/bucketsNotComing.ts`).
 * The cut-name, planted-payment and recurring-pending passes are the listing line planner's now
 * (`cards/listingLinePlan.ts`): a listing restates the line its row stands for before anything is
 * written, and a statement settles its bucket by matching (`cards/statementLinePlan.ts`).
 */
export function runBucketPasses(accountId: number): CcBucketPassesResult {
  const statements_not_coming = settleBucketsOfStatementsNotComing(accountId);
  // A close this import brought may be the day an annulled purchase was dropped.
  redateListedAnnulments(accountId);
  return { statements_not_coming, refused_plan_merges: [] };
}

/** Merge statements + installment ledger + billing (HTTP imports). */
/** Earliest of the given ISO dates (nulls ignored); null when none is set. */
function earliestIso(...dates: (string | null | undefined)[]): string | null {
  let out: string | null = null;
  for (const d of dates) {
    if (!d) continue;
    if (out == null || d < out) out = d;
  }
  return out;
}

/**
 * The JSON-written statements an incoming PDF takes over (same close and currency): their ids, the
 * replace keys that keep the reconcile from counting their lines, and the closes, for the report.
 */
export function jsonStatementsSupersededByPdf(
  accountId: number,
  statements: readonly CardCanonicalStatement[]
): { json_closes_superseded_by_pdf: string[]; supersededJsonStatementIds: number[]; supersededReplaceKeys: Set<string> } {
  const jsonOwned = jsonOwnedClosesForAccount(accountId);
  const json_closes_superseded_by_pdf: string[] = [];
  const supersededJsonStatementIds: number[] = [];
  const supersededReplaceKeys = new Set<string>();
  if (jsonOwned.size > 0) {
    const incomingPdfCloses = new Set<string>();
    for (const statement of statements) {
      const kind = ccStatementSourceKindOf(statement.document);
      const isRealPdf = kind === "statement_pdf" || kind === "statement_other";
      if (!isRealPdf) continue;
      const closeKey = `${padCcStatementDate(statement.close)}\t${statement.currency}`;
      if (jsonOwned.has(closeKey)) incomingPdfCloses.add(closeKey);
    }
    if (incomingPdfCloses.size > 0) {
      for (const st of listJsonOwnedStatementsForAccount(accountId)) {
        const closeKey = `${padCcStatementDate(st.statement_date)}\t${st.currency}`;
        if (!incomingPdfCloses.has(closeKey)) continue;
        supersededJsonStatementIds.push(st.id);
        supersededReplaceKeys.add(statementReplaceKey(st));
        json_closes_superseded_by_pdf.push(closeKey.replace("\t", " "));
      }
      json_closes_superseded_by_pdf.sort();
    }
  }
  return { json_closes_superseded_by_pdf, supersededJsonStatementIds, supersededReplaceKeys };
}

/** What the listing write settled after its rows: planted payments and automatic charges' pending listings. */
export type CcListingSettledResult = {
  planted_payments: PlantedPaymentMatchResult;
  recurring_pending: RecurringPendingResult;
};

/**
 * A listing's lines (paste, feed, planted line, a receipt's line) into the card's open buckets, as
 * the listing line plan says (`cards/listingLinePlan.ts`: each row restated onto the line on file it
 * stands for, inserted, or skipped by name), then the plan's folds, the planted payments it settled,
 * the plan ledger, the bucket repair and the bucket pass, as one card-line write. Statements import
 * as a plan applied (`importStatementDocuments`).
 */
export function mergeListingStatements(
  accountId: number,
  statements: readonly CardCanonicalStatement[],
  opts: {
    /** The listing's batch kind (the planted charges and payments). */
    listingBatchKind: string;
    /** The order it prints its lines in (`listingOrder.ts`). */
    listingOrder?: ListingOrder;
    /** The listing line plan with its input: the rows are written as planned and the plan is held to what was written. */
    listingPlan: { input: ListingLinePlanInput; plan: ListingLinePlan };
  }
): CcAccountImportMergeResult & { settled: CcListingSettledResult } {
  return withCardLineSession(accountId, "this listing import", () => mergeInSession(accountId, statements, opts));
}

function mergeInSession(
  accountId: number,
  statements: readonly CardCanonicalStatement[],
  opts: { listingBatchKind: string; listingOrder?: ListingOrder; listingPlan: { input: ListingLinePlanInput; plan: ListingLinePlan } }
): CcAccountImportMergeResult & { settled: CcListingSettledResult } {
  // All writes in the card-line write's one transaction, so a mid-merge error leaves no partial
  // state and a retry is a true no-op.
  const { input, plan } = opts.listingPlan;
  const statementsResult = importCcStatementsMerge(accountId, statements, {
    listingBatchKind: opts.listingBatchKind,
    ...(opts.listingOrder ? { listingOrder: opts.listingOrder } : {}),
    listingPlan: new Map(plan.rows.map((o) => [o.row_key, o])),
  });
  // The plan again, against what the apply wrote (row side, line side): a violation throws inside
  // the card-line write, so nothing is written.
  assertListingLinePlanApplied(accountId, input, plan, statementsResult.row_line_ids);
  // The planted payments the listing settled (their registrations read before a fold removes a
  // planted line the bank had already listed), then the second copies of a row's line folded into
  // it (an automatic charge's pending listing, such a planted payment), the earlier arrival's
  // assignments winning.
  const plantedPayments = settlePlantedPaymentsOfListing(accountId, plantedPaymentsPairedByPlan(input, plan), plantedPaymentAmbiguities(input, plan));
  const foldApplied = applyCardLinePlanDetailed(accountId, {
    deleteLineIds: [],
    fold: plan.folds.map((f) => ({ fromLineId: f.from_line_id, intoLineId: f.into_line_id })),
  });
  const settled: CcListingSettledResult = {
    planted_payments: plantedPayments,
    recurring_pending: {
      replaced: plan.recurring.map((r) => ({
        entry: r.entry,
        pending_line_id: r.pending_line_id,
        posted_line_id:
          r.outcome === "restated"
            ? r.pending_line_id
            : r.outcome === "folded"
              ? plan.folds.find((f) => f.from_line_id === r.pending_line_id)!.into_line_id
              : statementsResult.row_line_ids.get(r.posted_row_key) ?? null,
        outcome: r.outcome,
      })),
      ambiguous: plan.ambiguous
        .filter((a) => a.pass === "recurring_pending")
        .map((a) => `rows ${a.row_keys.join(", ")} / lines ${a.line_ids.join(", ") || "none"}: more than one pending/posted pairing`),
    },
  };
  // A statement for a close the card feed already observed must bill exactly the feed's
  // SALDO INICIAL on the same date. Throws inside the transaction, so a disagreeing import writes nothing.
  assertFeedClosesMatchStatements(accountId);
  // Two different statements of one currency closing in one billing month would merge into one
  // facturación (one close dropped). Throws inside the transaction, so nothing is written.
  assertOneStatementPerFacturacion(listCcStatementsForAccount(accountId), `Account ${accountId}`);
  const ledger = mergeInstallmentLedgerFromStatements(accountId, statements, { keepManualPlanLines: true });
  const manual_installment_reconcile = reconcileManualInstallmentPurchasesAfterStatementImport(accountId, statements);
  const overlap = planOneShotLinesSupersededByInstallmentPurchases(accountId, { keepManualPlanLines: true });
  const overlapApplied = applyCardLinePlanDetailed(accountId, overlap);
  const web_paste_repair = repairMisplacedOpenWebPasteBuckets(accountId);
  relinkCcTraspasoDeudaLinksForAccount(accountId);
  const bucketPasses = runBucketPasses(accountId);
  const bucket = {
    ...bucketPasses,
    refused_plan_merges: [...foldApplied.refused_plan_merges, ...overlapApplied.refused_plan_merges, ...bucketPasses.refused_plan_merges],
  };
  // Whatever this import added for past days invalidates the frozen daily stamps written after
  // it — a paste of last week's purchases must show up on those days, not as today's move.
  noteCardLineEvidence(accountId, earliestIso(statementsResult.earliestInsertedTxDate, ledger.earliestNewPurchaseDate));
  // This write may have landed the cuota purchase that paid another card's facturado.
  noteCardLineFinancingLinks(accountId);
  return {
    statements: statementsResult,
    ledger,
    overlap_removed: overlap.removed_line_ids.length,
    pieces_dropped: [...ledger.pieces_dropped, ...overlapApplied.pieces_dropped],
    manual_installment_reconcile,
    web_paste_repair,
    bucket,
    settled,
  };
}

/**
 * The planted payment lines a bank listing settled: restated with a row (pass 1 by key, or 4d by its
 * wording), or folded into the bank's own payment line a row stands on (4d: planted after the bank
 * listed it).
 */
function plantedPaymentsPairedByPlan(input: ListingLinePlanInput, plan: ListingLinePlan): PlantedPaymentPaired[] {
  if (!input.restates) return [];
  const lineById = new Map(input.lines.map((l) => [l.id, l]));
  const rowByKey = new Map(input.rows.map((r) => [r.key, r]));
  const restated = plan.rows.flatMap((o) => {
    if (o.kind !== "restate" || lineById.get(o.line_id)?.role !== "planted_payment") return [];
    const r = rowByKey.get(o.row_key)!;
    return [{ line_id: o.line_id, bank_line_id: o.line_id, same_key: o.rule === "exact_key", merchant: r.merchant, date: r.date }];
  });
  const rowOfLine = new Map(plan.rows.flatMap((o) => (o.kind === "restate" ? [[o.line_id, rowByKey.get(o.row_key)!] as const] : [])));
  const folded = plan.folds
    .filter((f) => f.reason === "planted_payment")
    .map((f) => {
      const r = rowOfLine.get(f.into_line_id);
      if (!r) throw new Error(`listing plan: planted payment line ${f.from_line_id} folds into line ${f.into_line_id}, which no row stands on`);
      return { line_id: f.from_line_id, bank_line_id: f.into_line_id, same_key: false, merchant: r.merchant, date: r.date };
    });
  return [...restated, ...folded];
}

/** Bank payment rows that fit several planted payments (or one fitting several rows): nothing paired, reported. */
function plantedPaymentAmbiguities(input: ListingLinePlanInput, plan: ListingLinePlan): PlantedPaymentAmbiguity[] {
  const rowByKey = new Map(input.rows.map((r) => [r.key, r]));
  return plan.ambiguous
    .filter((a) => a.pass === "planted_payment")
    .flatMap((a) =>
      a.row_keys.map((k) => {
        const r = rowByKey.get(k)!;
        return { bank_line_merchant: r.merchant, bank_line_date: r.date, amount: -r.amount, currency: r.currency, planted_line_ids: a.line_ids };
      })
    );
}

/** The ledger statement keys a set of statements names (`card_group\tsource_pdf\tstatement_date`). */
export function statementKeysOf(statements: readonly CardCanonicalStatement[]): Set<string> {
  return new Set(statements.map(cardStatementKey));
}
