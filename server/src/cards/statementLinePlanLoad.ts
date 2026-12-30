/**
 * Reads what the statement-line planner (`statementLinePlan.ts`) needs for one statement import,
 * from the ledger as it stands. Writes nothing: the facts that depend on the incoming headers (the
 * facturaciones they close, the next cycle's first day, the open month, where the bucket repair
 * moves a line) are read with the headers written inside a savepoint that is rolled back — or, when
 * every header is on file exactly as the import would write it and no JSON close is taken over
 * ({@link cardStatementHeadersOnFile}), straight from the ledger, touching nothing at all.
 */
import { minorAmountSql } from "../moneySql.js";
import type { CardCanonicalStatement } from "nw-tracker-contracts";
import { db } from "../db.js";
import { ccStatementSourceKindOf, isListingSourceKind } from "../ccStatementSourceKind.js";
import { listCcStatementLinesForStatement, listCcStatementsForAccount, type CcStatementRow } from "../ccStatementsDb.js";
import { resolveCcStatementHeader, statementsByLedgerKey, upsertCcStatementHeader } from "../ccStatementsImport.js";
import { deleteJsonStatementsByIds } from "../ccStatementJsonSource.js";
import {
  groupInstallmentLoanChains,
  jsonStatementsSupersededByPdf,
  loanChainPlanFacts,
} from "../ccInstallmentLedgerMerge.js";
import { canonicalLineDedupeKeys, storedLineColumns } from "./statementStorage.js";
import { roundToCurrency } from "../displayUnits.js";
import { ccCardGroupOrDefault } from "../ccIssuers.js";
import { ccCuotaSplitRuleForAccount } from "../ccIssuerForAccount.js";
import {
  dedupeInstallmentPurchaseLedgerRows,
  installmentPurchaseLedgerDedupeKey,
  listOneShotLinesForAccount,
  listPlansForLineMatching,
  plansForLineMatchingOnFile,
  type CardPlanForMatching,
} from "./purchases.js";
import { sourceLinesOfPlans } from "../ccCrossImportDedupe.js";
import { listAnnulledPurchases } from "../ccAnnulledPurchases.js";
import { listPlantedPaymentLines } from "../ccPlantedPayments.js";
import { cardHeaderPayments, cardPaymentsOnFile, type CardHeaderPayment } from "./cardPaymentsOnFile.js";
import { planPrepaymentRows } from "../ccPlanPrepaymentsRead.js";
import { flowArrival, type FlowArrival } from "../flows/flowFirstSeen.js";
import { requireStoredCardLineKind } from "./lineKinds.js";
import { cardLineAssignmentSignature, cardLineFiledSignature, ccLineRefFromRow, CC_LINE_REF_SELECT } from "../flows/cardLineAdoption.js";
import {
  closedPeriodIsoRange,
  pdfClosedBillingMonthsFromImport,
  type PlanPrepaymentLineRole,
} from "../ccOpenWebPastePdfReconcile.js";
import {
  billingMonthForManualLedgerPurchase,
  nextPeriodStartIsoForBillingMonth,
  latestFeedBillingClose,
  targetBillingMonthForManualImports,
  pdfClosedBillingMonthsForAccount,
} from "./facturacion.js";
import { misplacedBucketLineTarget, openWebPasteSourcePdf, parseOpenWebPasteBillingMonth } from "../ccOpenWebPasteRepair.js";
import { creditCardMasterMetaForAccount } from "../ccWebPasteParse.js";
import { isStatementSourceKind } from "../ccStatementSourceKind.js";
import { parseDdMmYyToIso } from "nw-tracker-contracts";
import type {
  CardStatementLinePlanInput,
  PlanClosedMonth,
  PlanDocStatement,
  PlanFileLine,
  PlanStatement,
} from "./statementLinePlan.js";

type FileLineRow = {
  id: number;
  statement_id: number;
  transaction_date: string | null;
  posting_date: string | null;
  merchant: string | null;
  amount: number | null;
  currency: string;
  installment_flag: number;
  nro_cuota_current: number | null;
  nro_cuota_total: number | null;
  parser_row_id: string | null;
  dedupe_key: string | null;
  cuota_purchase_kind: string | null;
  origin_card_last4: string | null;
  source_pdf: string;
  flow_id: number | null;
  kind: string | null;
  statement_date: string;
  statement_currency: string;
};

class RollBack extends Error {}

function arrivalOf(flowId: number | null): FlowArrival {
  return flowId == null ? { kind: "not_an_arrival" } : flowArrival(flowId);
}

function planStatementOf(st: CcStatementRow): PlanStatement {
  return {
    id: st.id,
    key: `${st.card_group}\t${st.source_pdf}\t${st.statement_date}`,
    source_kind: st.source_kind,
    currency: st.currency,
    bucket_billing_month: parseOpenWebPasteBillingMonth(st.source_pdf),
  };
}

/**
 * The planner's input for importing `statements` into the card `accountId` (the merge's options:
 * `replaceStatementKeys` replaces those statements' lines). A listing import is refused by the
 * planner, not here.
 */
export function loadCardStatementLinePlanInput(
  accountId: number,
  statements: readonly CardCanonicalStatement[],
  opts?: { replaceStatementKeys?: ReadonlySet<string> }
): CardStatementLinePlanInput {
  const byStmt = statementsByLedgerKey(statements);
  const json = jsonStatementsSupersededByPdf(accountId, statements);
  const replaceKeys = new Set<string>([...(opts?.replaceStatementKeys ?? []), ...json.supersededReplaceKeys]);
  const headersOnFile = json.supersededJsonStatementIds.length === 0 && cardStatementHeadersOnFile(accountId, statements);

  const rows = db
    .prepare(
      `SELECT l.id, l.statement_id, l.transaction_date, l.posting_date, l.merchant, ${minorAmountSql("l.amount_minor", "l.currency")} AS amount, l.currency, l.installment_flag,
              l.nro_cuota_current, l.nro_cuota_total, l.parser_row_id, l.dedupe_key, l.cuota_purchase_kind, l.origin_card_last4, l.flow_id, l.kind,
              s.source_pdf, s.statement_date, s.currency AS statement_currency
       FROM cc_statement_lines l JOIN cc_statements s ON s.id = l.statement_id
       WHERE s.account_id = ? ORDER BY l.id`
    )
    .all(accountId) as FileLineRow[];
  const planAmount = new Map(listOneShotLinesForAccount(accountId).map((l) => [l.statement_line_id, l.amount]));
  const monthsClosedBefore = [...pdfClosedBillingMonthsForAccount(accountId)];
  const afterHeaders = readFactsAfterHeaders(accountId, statements, byStmt, json.supersededJsonStatementIds, replaceKeys, headersOnFile);
  const replacedStatementIds = afterHeaders.replacedStatementIds;
  const refRows = new Map(
    (db.prepare(`${CC_LINE_REF_SELECT} WHERE s.account_id = ?`).all(accountId) as Parameters<typeof ccLineRefFromRow>[0][]).map((r) => [
      r.id,
      r,
    ])
  );
  // Only listing lines of one day and amount can be twins a statement has to tell apart.
  const twinKey = (r: FileLineRow): string | null =>
    isListingSourceKind(ccStatementSourceKindOf(r.source_pdf)) && r.installment_flag === 0
      ? `${r.currency}|${r.amount}|${r.transaction_date ?? r.posting_date}`
      : null;
  const twinCount = new Map<string | null, number>();
  for (const r of rows) twinCount.set(twinKey(r), (twinCount.get(twinKey(r)) ?? 0) + 1);
  const hasTwin = (r: FileLineRow): boolean => twinKey(r) != null && twinCount.get(twinKey(r))! > 1;
  const file_lines: PlanFileLine[] = rows.map((r) => ({
    id: r.id,
    statement_id: r.statement_id,
    transaction_date: r.transaction_date,
    posting_date: r.posting_date,
    merchant: r.merchant,
    amount: r.amount,
    currency: r.currency,
    installment_flag: r.installment_flag === 1,
    nro_cuota_current: r.nro_cuota_current,
    nro_cuota_total: r.nro_cuota_total,
    parser_row_id: r.parser_row_id,
    dedupe_key: r.dedupe_key,
    cuota_purchase_kind: r.cuota_purchase_kind,
    origin_card_last4: r.origin_card_last4,
    filed_signature: hasTwin(r) ? cardLineFiledSignature(ccLineRefFromRow(refRows.get(r.id)!)) : null,
    kind: requireStoredCardLineKind(r.kind, r.id),
    statement_close: closeKey(r.statement_date, r.statement_currency),
    plan_match_amount: planAmount.get(r.id) ?? null,
    arrival: arrivalOf(r.flow_id),
    // Only a replaced line can fan out (its signature decides it).
    assignment_signature: replacedStatementIds.has(r.statement_id)
      ? cardLineAssignmentSignature(ccLineRefFromRow(refRows.get(r.id)!))
      : null,
  }));

  const rawPlans = plansForLineMatchingOnFile(accountId);
  const fingerprints = new Set(rawPlans.map(installmentPurchaseLedgerDedupeKey));
  let nextPlanId = Math.max(0, ...rawPlans.map((p) => p.id)) + 1;
  const documentPlans: CardPlanForMatching[] = [];
  for (const chain of groupInstallmentLoanChains(statements).values()) {
    const facts = loanChainPlanFacts(chain);
    if (!facts) continue;
    const plan = {
      id: 0,
      purchase_date: facts.purchase_date,
      total_amount: facts.total_amount,
      currency: facts.currency,
      cuotas_totales: facts.cuotas_totales,
      merchant: facts.merchant,
      twin_index: facts.twin_index,
    };
    const fp = installmentPurchaseLedgerDedupeKey(plan);
    if (fingerprints.has(fp)) continue;
    fingerprints.add(fp);
    // A plan a statement brings is a statement plan.
    // Its printed cuotas are the chain's indexed cuota lines (what the ledger merge will store as its payments).
    const printed_cuotas = [
      ...new Set(
        facts.sorted
          .filter((r) => (r.line.installment?.number ?? 0) >= 1 && r.line.installment?.cuota_amount != null)
          .map((r) => r.line.installment!.cuota_amount!)
      ),
    ].sort((a, b) => a - b);
    documentPlans.push({
      ...plan,
      id: nextPlanId++,
      source: "pdf",
      cuota_split: ccCuotaSplitRuleForAccount(accountId),
      printed_cuotas,
    });
  }

  const prepayment_roles: [number, PlanPrepaymentLineRole][] = [];
  const pending_prepayment_credits: number[] = [];
  for (const r of planPrepaymentRows(accountId)) {
    if (r.credit_line_id == null) pending_prepayment_credits.push(r.amount);
    if (r.line_id != null) prepayment_roles.push([r.line_id, "prepayment"]);
    if (r.credit_line_id != null) prepayment_roles.push([r.credit_line_id, "credit"]);
  }

  const planted = listPlantedPaymentLines(accountId);
  const incoming: PlanDocStatement[] = [...byStmt].map(([key, { statement, lines }]) => {
    const close = closeKey(statement.close, statement.currency);
    const cardGroup = ccCardGroupOrDefault(statement.card_group);
    return {
      key,
      statement_id: afterHeaders.statementIdByKey.get(key)!,
      listing: isListingSourceKind(ccStatementSourceKindOf(statement.document)),
      currency: statement.currency,
      close,
      lines: lines.map((line) => {
        const columns = storedLineColumns(statement, line);
        // In the line's own currency: a plan matches a line only in its currency.
        const oneShotAmount = line.installment == null && line.amount != null ? roundToCurrency(line.amount, line.currency) : null;
        return {
          id: 0,
          transaction_date: columns.transaction_date,
          posting_date: columns.posting_date,
          merchant: columns.merchant,
          amount: line.amount,
          currency: line.currency,
          installment_flag: line.installment != null,
          kind: line.kind,
          nro_cuota_current: columns.nro_cuota_current,
          nro_cuota_total: columns.nro_cuota_total,
          parser_row_id: columns.parser_row_id,
          origin_card_last4: line.origin_card_last4 ?? statement.card_last4,
          plan_match_amount: oneShotAmount != null && oneShotAmount > 0 ? oneShotAmount : null,
          raw_dedupe_keys: canonicalLineDedupeKeys(cardGroup, line),
          date_iso: line.transaction_date ?? line.posting_date ?? null,
        };
      }),
    };
  });

  /** The closes the bank's statements on file print, by currency. */
  const closesOnFile = new Set(
    listCcStatementsForAccount(accountId).flatMap((st) => {
      const close = isStatementSourceKind(st.source_kind) ? closedPeriodIsoRange([st])?.to : null;
      return close ? [`${st.currency}|${close}`] : [];
    })
  );
  return {
    account_id: accountId,
    headers_on_file: headersOnFile,
    document_plans_new: documentPlans.length,
    statements: afterHeaders.statements,
    json_superseded_statement_ids: [...json.supersededJsonStatementIds],
    replaced_statement_ids: [...replacedStatementIds].filter((id) => !json.supersededJsonStatementIds.includes(id)),
    file_lines,
    bucket_repair_moves: afterHeaders.bucketRepairMoves,
    incoming,
    plans_before: listPlansForLineMatching(accountId),
    plans_after: dedupeInstallmentPurchaseLedgerRows([...rawPlans, ...documentPlans]),
    plan_source_lines: [...sourceLinesOfPlans(accountId)],
    closed_months: afterHeaders.closedMonths,
    months_closed_before: monthsClosedBefore,
    open_billing_month: afterHeaders.openBillingMonth,
    annulments: listAnnulledPurchases(accountId).map((a) => ({
      ...a,
      no_statement_yet: a.basis === "statement_close" && !closesOnFile.has(`${a.currency}|${a.annulled_on}`),
      arrival: arrivalOf(a.flow_id),
    })),
    planted_payments: planted,
    card_payments: cardPaymentsOnFile(accountId, planted),
    header_payments: afterHeaders.headerPayments,
    prepayment_roles,
    pending_prepayment_credits,
    renames_unproved: latestFeedBillingClose(accountId) == null,
  };
}

/** A statement's close as a takeover compares it: its ISO close day and its currency. */
function closeKey(statementDate: string, currency: string): string {
  return `${parseDdMmYyToIso(statementDate.trim()) ?? statementDate.trim()}\t${currency}`;
}

/**
 * Whether every statement of the import has its header on file exactly as the import would write it
 * (`resolveCcStatementHeader`: same row, same columns, same fingerprint). Read only.
 */
export function cardStatementHeadersOnFile(accountId: number, statements: readonly CardCanonicalStatement[]): boolean {
  const byStmt = statementsByLedgerKey(statements);
  if (byStmt.size === 0) return false;
  for (const { statement, lines } of byStmt.values()) {
    const r = resolveCcStatementHeader(accountId, statement, lines);
    if (r.statementId == null || !r.unchanged) return false;
  }
  return true;
}

/**
 * The facts that depend on the incoming headers, read with them written in a rolled-back savepoint;
 * `headersOnFile`: they are on file as the import would write them, read as they stand.
 */
function readFactsAfterHeaders(
  accountId: number,
  statements: readonly CardCanonicalStatement[],
  byStmt: ReturnType<typeof statementsByLedgerKey>,
  supersededJsonStatementIds: readonly number[],
  replaceKeys: ReadonlySet<string>,
  headersOnFile: boolean
): {
  statementIdByKey: Map<string, number>;
  /** Statements whose lines the import deletes first: a superseded JSON close, a statement it replaces. */
  replacedStatementIds: Set<number>;
  statements: PlanStatement[];
  closedMonths: PlanClosedMonth[];
  openBillingMonth: string | null;
  bucketRepairMoves: CardStatementLinePlanInput["bucket_repair_moves"];
  headerPayments: CardHeaderPayment[];
} {
  let out: ReturnType<typeof readFactsAfterHeaders> | null = null;
  const read = () => {
      if (!headersOnFile) deleteJsonStatementsByIds(supersededJsonStatementIds);
      const statementIdByKey = new Map<string, number>();
      const replacedStatementIds = new Set<number>(supersededJsonStatementIds);
      for (const [key, { statement, lines }] of byStmt) {
        const header = headersOnFile
          ? { statementId: resolveCcStatementHeader(accountId, statement, lines).statementId!, existed: true }
          : upsertCcStatementHeader(accountId, statement, lines);
        statementIdByKey.set(key, header.statementId);
        if (header.existed && replaceKeys.has(key)) replacedStatementIds.add(header.statementId);
      }
      const after = listCcStatementsForAccount(accountId);
      const closedMonths: PlanClosedMonth[] = pdfClosedBillingMonthsFromImport(statements).map((bm) => {
        const pdfStatements = after.filter((st) => st.billing_month === bm && isStatementSourceKind(st.source_kind));
        return {
          billing_month: bm,
          statement_currencies: [...new Set(pdfStatements.map((st) => st.currency))],
          closed_period: closedPeriodIsoRange(pdfStatements),
          next_start: nextPeriodStartIsoForBillingMonth(accountId, bm, after).iso,
          statement_ids: pdfStatements.map((st) => st.id),
        };
      });
      // Where the bucket repair moves a line (`repairMisplacedOpenWebPasteBuckets`).
      const meta = creditCardMasterMetaForAccount(accountId);
      const repairOpenBm = targetBillingMonthForManualImports(accountId);
      const bucketRepairMoves: CardStatementLinePlanInput["bucket_repair_moves"] = [];
      const newBucketIds = new Map<string, number>();
      for (const st of after) {
        const bucketBm = parseOpenWebPasteBillingMonth(st.source_pdf);
        if (!bucketBm) continue;
        const nextStart = nextPeriodStartIsoForBillingMonth(accountId, bucketBm, after).iso;
        for (const line of listCcStatementLinesForStatement(st.id)) {
          const target = misplacedBucketLineTarget(accountId, line, bucketBm, nextStart, repairOpenBm, after);
          if (target == null) continue;
          // The target month's bucket of the line's own currency.
          const document = openWebPasteSourcePdf(target, line.currency);
          const existing = after.find((s) => s.card_group === meta.cardGroup && s.source_pdf === document);
          let to = existing?.id ?? newBucketIds.get(document);
          if (to == null) {
            to = -(newBucketIds.size + 1);
            newBucketIds.set(document, to);
          }
          if (to !== st.id) {
            bucketRepairMoves.push({ line_id: line.id, to_statement_id: to, to_billing_month: target, to_currency: line.currency });
          }
        }
      }
      out = {
        statementIdByKey,
        replacedStatementIds,
        statements: after.map(planStatementOf),
        closedMonths,
        openBillingMonth: billingMonthForManualLedgerPurchase(accountId),
        bucketRepairMoves,
        headerPayments: cardHeaderPayments(accountId),
      };
  };
  if (headersOnFile) {
    read();
    return out!;
  }
  try {
    db.transaction(() => {
      read();
      throw new RollBack();
    })();
  } catch (e) {
    if (!(e instanceof RollBack)) throw e;
  }
  return out!;
}

