import {
  findIngestKind,
  INGEST_KINDS,
  type CardUnbilledMovementsApplyDetails,
  type IngestKindName,
  type IngestPayloadOf,
  type IngestResult,
  type IngestSource,
  type TermDepositCertificateApplied,
} from "nw-tracker-contracts";
import { db } from "./db.js";
import { receiveIngestDocument, type IngestApplyContext, type IngestHandlerResult } from "./ingestReceiver.js";
import { applyFetchedBankAccountMovements } from "./bankAccountMovementsApply.js";
import { applyBankAccountBalances } from "./bankAccountBalances.js";
import { applyBrokerBalances } from "./brokerBalances.js";
import { applyBrokerHoldings } from "./brokerHoldings.js";
import { applyBankProductSummary } from "./bankProductSummaryApply.js";
import { settleAutomaticMirrorPairs } from "./automaticMirrorSettle.js";
import { applyBankTransferNotices } from "./bankTransferNotices.js";
import { retryPaidWithdrawals } from "./fintualPaidWithdrawals.js";
import { applyForeignBankStatements } from "./foreignAccountStatements.js";
import { applyIncomingWires } from "./incomingWires.js";
import { buildFlowsExpenseLines } from "./flowsExpenses.js";
import { KINDS_THAT_MAY_SKIP_LINK_SYNC, requestExpenseLinkSync, TABLES_LINK_SYNC_NEVER_READS, withExpenseLinkSyncDeferred } from "./expenseLinkSync.js";
import { matchPaymentReceiptsToExpenseLines, storePaymentProcessorReceipts } from "./paymentProcessorReceipts.js";
import { applyBankAccountStatements } from "./bankAccountStatementsApply.js";
import { applyBrokerNotifications, settleBrokerCashOpenings, settleBrokerPositionOpenings } from "./brokerNotificationsApply.js";
import {
  applyBrokerPositions,
  registerBrokerPositionSymbols,
  type BrokerPositionRegistration,
} from "./brokerInstruments.js";
import { applyCardStatement } from "./cardStatementApply.js";
import { importCardStatements } from "./ccParsedStatementsApply.js";
import { applyMerchantPurchaseDocument } from "./merchantPurchaseDocumentApply.js";
import { applyPensionAccountBalance, applyPensionAccountCertificates, fetchPensionPrices } from "./pensionAccountCertificatesApply.js";
import { applyUnemploymentFundBalance } from "./unemploymentFundBalanceApply.js";
import type { FintualSerieLookups } from "./fintualGoalDiscovery.js";
import { applyFintualGoals, prepareFintualGoals } from "./fintualGoalsApply.js";
import { applyFintualWalletRead } from "./fintualWalletInterestApply.js";
import { applyRacionalRead } from "./racionalMovementsImport.js";
import { registerListedInstruments, type ListedInstrumentRegistration } from "./racionalPortfolio.js";
import { applyCardPaymentReceipt } from "./santanderCcPaymentReceipts.js";
import { applyStoreReceipt } from "./storeReceiptApply.js";
import { applyStoreReceiptBacklog } from "./storeReceiptBacklog.js";
import { applyEmploymentPayslips } from "./payslipsApply.js";
import { applyPayrollParameters } from "./payrollParametersApply.js";
import { applyBrokerDj1929File } from "./brokerDj1929FileApply.js";
import { applyExchangeAccountHistory, prepareExchangeCoins, type ExchangeCoinFacts } from "./exchangeHistoryApply.js";
import { applyBrokerDividendStatement } from "./brokerDividendStatementApply.js";
import { applyFundAccountTransactions, prepareFintualCertificado, type FintualCertificadoLookups } from "./fintualCertificadoApply.js";
import type { SpCesantiaRow } from "./afcCicSeries.js";
import type { SpAfpFundUnitRow } from "./spAfpFundUnits.js";
import { applyUnemploymentFundDocuments, fetchUnemploymentFundPrices } from "./afcCertImport.js";
import { applyMortgageLenderStatement, applyMortgageLoanFacts } from "./mortgageLenderReadings.js";
import { applyMortgagePaymentReceipt } from "./mortgagePaymentReceiptsApply.js";
import { applyTermDepositCertificate, applyTermDepositReceipt } from "./termDeposits.js";
import { applyMortgagePrepaymentSimulation } from "./mortgagePrepaymentSimulationApply.js";
import { settleBankInterest } from "./f22/bankInterestCheck.js";
import { chileCalendarTodayYmd } from "./chileDate.js";
import { applyPurchaseShipments, applyShipmentTracking } from "./shipments.js";
import { applyCardPromotions } from "./cardPromotions/cardPromotionsApply.js";
import { applyHolidayCalendars } from "./holidayCalendars/holidayCalendarsApply.js";
import { applyMarketSessions } from "./marketCalendars/marketSessionsApply.js";
import { applyBrokerCatalog, registerNotifiedFundSymbols } from "./brokerCatalog.js";
import { applyBrokerListedTrades } from "./brokerListedTrades.js";
import { settleFundNameContradictions } from "./brokerFundNames.js";
import { applySecurityIssuers } from "./secIssuers.js";
import { applyUtilityBills, settleUtilityBills } from "./utilityBillsApply.js";
import {
  applyCardUnbilledMovements,
  type CardUnbilledMovementsImportResult,
} from "./cardUnbilledMovementsApply.js";

export type { IngestApplyContext, IngestHandlerResult } from "./ingestReceiver.js";

/**
 * Applies one validated document to the ledger and reports what it did (`ingestReceiver.ts`
 * decides the status). Throws `IngestConflict` when the document disagrees with what the server
 * holds, anything else on a server fault (→ 500). Runs inside the receiver's transaction.
 */
export interface IngestHandler<P = unknown> {
  /**
   * Optional work that needs the network (asking a price provider about a symbol), run before the
   * receiver's transaction opens; what it returns reaches `apply` as `ctx.prepared`. It must write
   * nothing on a dry run.
   */
  prepare?(payload: P, opts: { dryRun: boolean }): Promise<unknown>;
  apply(ctx: IngestApplyContext<P>): IngestHandlerResult;
}

/** One handler per contract kind — the type makes a kind without a handler a compile error. */
export type IngestHandlerMap = { [K in IngestKindName]: IngestHandler<IngestPayloadOf<K>> };

/** The import result as the contract's `details` (what the feeder prints). */
function cardUnbilledDetails(result: CardUnbilledMovementsImportResult): CardUnbilledMovementsApplyDetails {
  return {
    cards: result.accounts.map((a) => ({
      account: a.account,
      account_id: a.account_id,
      lines: a.lines_parsed,
      inserted: a.inserted,
      skipped_duplicate: a.skipped_duplicate,
      skipped_cuota_billing: a.skipped_cuota_billing,
      batch_id: a.batch_id,
      close: a.feed_close
        ? {
            date: a.feed_close.close_iso,
            billing_month: a.feed_close.billing_month,
            status: a.feed_close.status,
            billed_clp: a.feed_close.saldo_inicial.clp ?? null,
            billed_usd: a.feed_close.saldo_inicial.usd ?? null,
            rows_billing_month: a.feed_close.rows_billing_month,
            lines_in_later_cycle: a.feed_close.lines_in_later_cycle,
            lines_moved_forward: a.feed_close.lines_moved_forward,
            provisional_check: a.feed_close.provisional_check,
          }
        : null,
      plans_created: a.plans_created,
      first_due_nudges: a.first_due_nudges,
      cuota_lines_tagged: a.cuota_lines_tagged,
      listing_plan: a.listing_plan
        ? {
            exact_key: a.listing_plan.exact_key,
            inserted: a.listing_plan.inserted,
            restated: a.listing_plan.restated.map(({ row_key: _key, ...r }) => r),
            skipped: a.listing_plan.skipped,
            ambiguous: a.listing_plan.ambiguous,
            unpaired_line_ids: a.listing_plan.unpaired_line_ids,
            // The contract's folds are the automatic charges' pending listings; a planted payment's fold is reported under `planted_payments`.
            folds: a.listing_plan.folds.flatMap((f) => (f.reason === "recurring_pending" && f.entry != null ? [{ from_line_id: f.from_line_id, into_line_id: f.into_line_id, entry: f.entry }] : [])),
            unproved_same_amount: a.listing_plan.unproved_same_amount.map((u) => ({ line_ids: u.line_ids })),
          }
        : null,
      planted_payments: {
        replaced: a.planted_payments.replaced.map((r) => ({
          planted_line_id: r.planted_line_id,
          bank_line_merchant: r.bank_line_merchant,
          bank_line_date: r.bank_line_date,
          amount: r.amount,
          currency: r.currency,
        })),
        confirmed_in_place: a.planted_payments.confirmed_in_place.map((r) => ({
          planted_line_id: r.planted_line_id,
          bank_line_merchant: r.bank_line_merchant,
          amount: r.amount,
          currency: r.currency,
        })),
        ambiguous: a.planted_payments.ambiguous,
      },
      removed_by_mirror: a.mirror?.removed ?? null,
      cupo_identity: a.cupo_identity,
      listing_short: a.listing_short,
      refused_plan_merges: a.refused_plan_merges,
    })),
    issuer_balances: result.bank_cupo,
  };
}

const HANDLERS: IngestHandlerMap = {
  "unemployment_fund.documents": {
    // The unit value's history, for the first certificate.
    prepare: (payload) => fetchUnemploymentFundPrices(payload),
    apply: ({ payload, prepared }) => ({ details: applyUnemploymentFundDocuments(payload, prepared as SpCesantiaRow[]) }),
  },
  "fund_account.transactions": {
    // The public series and prices that declare a goal and value it.
    prepare: (payload) => prepareFintualCertificado(payload),
    apply: ({ payload, prepared }) => ({ details: applyFundAccountTransactions(payload, prepared as FintualCertificadoLookups) }),
  },
  "broker.dividend_statement": { apply: ({ payload }) => ({ details: applyBrokerDividendStatement(payload) }) },
  "broker.dj1929_file": { apply: ({ payload }) => ({ details: applyBrokerDj1929File(payload) }) },
  "exchange.account_history": {
    // A coin nobody registered, and closes as old as its first event.
    prepare: (payload) => prepareExchangeCoins(payload),
    apply: ({ payload, prepared, envelope }) => ({ details: applyExchangeAccountHistory(payload, prepared as ExchangeCoinFacts[], envelope.source.channel === "api" ? "api" : "file") }),
  },
  "employment.payslips": { apply: ({ payload }) => ({ details: applyEmploymentPayslips(payload) }) },
  "store.receipt": {
    apply({ payload }) {
      const details = applyStoreReceipt(payload);
      // Waiting for its card line: the feeder sends it again.
      return { details, retry: !details.final };
    },
  },
  "store.receipt_backlog": { apply: ({ payload }) => ({ details: applyStoreReceiptBacklog(payload) }) },
  "bank_account.statements": { apply: ({ payload }) => ({ details: applyBankAccountStatements(payload) }) },
  "bank_account.foreign_statements": { apply: ({ payload }) => ({ details: applyForeignBankStatements(payload) }) },
  "merchant.purchase_document": {
    apply: ({ payload, envelope }) => ({ details: applyMerchantPurchaseDocument(payload, envelope.source.ref) }),
  },
  "card.statement": {
    apply: ({ payload }) => ({
      details:
        payload.format === "canonical"
          ? importCardStatements(payload.statements)
          : applyCardStatement(payload),
    }),
  },
  "payroll.parameters": { apply: ({ payload }) => ({ details: applyPayrollParameters(payload) }) },
  "pension_account.balance": { apply: ({ payload }) => ({ details: applyPensionAccountBalance(payload) }) },
  "unemployment_fund.balance": { apply: ({ payload }) => ({ details: applyUnemploymentFundBalance(payload) }) },
  "broker.positions": {
    prepare: (payload, { dryRun }) => registerBrokerPositionSymbols(payload, { dryRun }),
    apply({ payload, prepared }) {
      const details = applyBrokerPositions(payload, prepared as BrokerPositionRegistration);
      settleFundNameContradictions(payload.broker);
      return { details };
    },
  },
  "pension_account.certificates": {
    // The unit value's history, for a new account.
    prepare: (payload) => fetchPensionPrices(payload),
    apply({ payload, envelope, prepared }) {
      const details = applyPensionAccountCertificates(payload, envelope.source.ref, prepared as SpAfpFundUnitRow[]);
      // Kept files are judged again once what they disagreed with is settled, or the price a row waits for is published.
      return { details, retry: !details.applied || details.pending > 0 };
    },
  },
  "broker.movements": {
    // A listed instrument no account holds and the registry does not know: registered before the plan creates its position.
    prepare: (payload, { dryRun }) => registerListedInstruments(payload, { dryRun }),
    apply({ payload, envelope, prepared }) {
      const details =
        payload.broker === "fintual"
          ? applyFintualWalletRead(payload)
          : applyRacionalRead(payload, envelope.source.ref, prepared as ListedInstrumentRegistration);
      // The broker's own list may hold the purchase a position's mails lacked (`positionOpeningHoldings.ts`).
      settleBrokerPositionOpenings(payload.broker);
      // And the funding a cash account's mails lacked (`cashOpeningBalances.ts`).
      settleBrokerCashOpenings(payload.broker);
      return { details };
    },
  },
  "broker.balances": {
    apply: ({ payload, envelope }) => ({ details: applyBrokerBalances(payload, envelope.source.ref) }),
  },
  "broker.holdings": {
    apply: ({ payload, envelope }) => ({ details: applyBrokerHoldings(payload, envelope.source.ref) }),
  },
  "broker.notifications": {
    // A buy named only by a fund the catalog resolves: its symbol registered before the plan.
    prepare: (payload, { dryRun }) => registerNotifiedFundSymbols(payload, { dryRun }),
    apply: ({ payload }) => ({ details: applyBrokerNotifications(payload) }),
  },
  "broker.goals": {
    prepare: (payload) => prepareFintualGoals(payload),
    apply: ({ payload, envelope, prepared }) => ({ details: applyFintualGoals(payload, prepared as FintualSerieLookups, envelope.dry_run) }),
  },
  "broker.catalog": {
    apply({ payload }) {
      const details = applyBrokerCatalog(payload);
      settleFundNameContradictions(payload.broker);
      return { details };
    },
  },
  // Which mail is which trade is decided when the mails come, as they are the ones that print the names.
  "broker.listed_trades": { apply: ({ payload }) => ({ details: applyBrokerListedTrades(payload) }) },
  "security.issuers": { apply: ({ payload }) => ({ details: applySecurityIssuers(payload) }) },
  "card.payment_receipt": {
    apply({ payload, envelope }) {
      const details = applyCardPaymentReceipt(payload, envelope.source.ref);
      // Two debits fit (the next run may find one of them taken), or the bank's document is to come.
      return { details, retry: details.status === "ambiguous" || details.status === "waiting_for_bank_document" };
    },
  },
  "bank_account.balances": {
    apply: ({ payload, envelope }) => ({ details: applyBankAccountBalances(payload, envelope.source.ref) }),
  },
  "bank.product_summary": {
    apply: ({ payload, envelope }) => ({ details: applyBankProductSummary(payload, envelope.source.ref) }),
  },
  "bank_account.transfer_notices": {
    apply({ payload }) {
      const details = applyBankTransferNotices(payload);
      // A mail may have written the credit of a broker's withdrawal, and names the account a line went to.
      retryPaidWithdrawals();
      settleAutomaticMirrorPairs();
      return { details };
    },
  },
  "bank_account.incoming_wires": { apply: ({ payload }) => ({ details: applyIncomingWires(payload) }) },
  "payment.processor_receipts": {
    apply({ payload }) {
      const stored = storePaymentProcessorReceipts(payload);
      // The pairing is derived when the expense lines are built; report what the page will show.
      const match = matchPaymentReceiptsToExpenseLines(buildFlowsExpenseLines());
      return { details: { ...stored, paired: match.paired, unpaired: match.unpaired, ambiguous: match.ambiguous } };
    },
  },
  "bank_account.movements": {
    apply: ({ payload, envelope }) => {
      const fetched = envelope.source.fetched_at;
      return { details: applyFetchedBankAccountMovements(payload, envelope.source.ref, fetched ? new Date(fetched) : undefined) };
    },
  },
  "mortgage.lender_statement": { apply: ({ payload }) => ({ details: applyMortgageLenderStatement(payload) }) },
  "mortgage.loan_facts": { apply: ({ payload }) => ({ details: applyMortgageLoanFacts(payload) }) },
  "mortgage.payment_receipt": {
    apply: ({ payload, envelope }) => ({ details: applyMortgagePaymentReceipt(payload, envelope.source.ref) }),
  },
  "mortgage.prepayment_simulation": {
    apply: ({ payload, envelope }) => ({ details: applyMortgagePrepaymentSimulation(payload, envelope.source.ref) }),
  },
  "term_deposit.receipt": {
    apply: ({ payload, envelope }) => ({ details: applyTermDepositReceipt(payload, envelope.source.ref, chileCalendarTodayYmd()) }),
  },
  "term_deposit.certificate": {
    apply: ({ payload }) => {
      const today = chileCalendarTodayYmd();
      const applied = applyTermDepositCertificate(payload, today);
      const check = settleBankInterest(payload.year + 1, today);
      const details: TermDepositCertificateApplied = {
        ...applied,
        interest_check: check && { status: check.status, differences: check.differences, informants: check.informants, payers: check.payers },
      };
      return { details };
    },
  },
  "utility.bill": { apply: ({ payload }) => ({ details: applyUtilityBills(payload) }) },
  "purchase.shipments": { apply: ({ payload, envelope }) => applyPurchaseShipments(payload, envelope.source.ref) },
  "shipment.tracking": { apply: ({ payload }) => ({ details: applyShipmentTracking(payload) }) },
  "card.promotions": { apply: ({ payload }) => ({ details: applyCardPromotions(payload) }) },
  "calendar.holidays": { apply: ({ payload }) => ({ details: applyHolidayCalendars(payload) }) },
  "calendar.sessions": { apply: ({ payload }) => ({ details: applyMarketSessions(payload) }) },
  "card.unbilled_movements": {
    apply: ({ payload, envelope }) => ({ details: cardUnbilledDetails(applyCardUnbilledMovements(payload, envelope.source.ref)) }),
  },
};

const lastChangeIdStmt = db.prepare(`SELECT COALESCE(MAX(id), 0) AS id FROM mark_input_changes`);
const lastChangeId = (): number => (lastChangeIdStmt.get() as { id: number }).id;
// By id, the few newest rows: left to itself the planner walks the whole log's source index for the DISTINCT.
const tablesChangedSinceStmt = db.prepare(`SELECT DISTINCT source FROM mark_input_changes NOT INDEXED WHERE id > ?`);

/**
 * Whether an apply that began at `before` logged writes, all of them to tables the link sync never reads.
 * One that logged none does not count: nothing proves what it did.
 */
function wroteOnlyOutsideLinkSync(before: number): boolean {
  const tables = tablesChangedSinceStmt.all(before) as { source: string }[];
  return tables.length > 0 && tables.every((t) => TABLES_LINK_SYNC_NEVER_READS.has(t.source));
}

/**
 * An applied document can move what an expense line pairs with (a checking movement, a deposit,
 * a payslip, a card line): the expense deposit links re-sync once, at the end of the handler —
 * inside the document's transaction, so a dry run rolls the sync back with the rest. The sync builds
 * every expense line, so a document that only names what was bought (a receipt, a shipment) runs none.
 */
function syncingExpenseLinks(handlers: IngestHandlerMap): IngestHandlerMap {
  const out: Record<string, IngestHandler<unknown>> = {};
  for (const [name, handler] of Object.entries(handlers) as [IngestKindName, IngestHandler<unknown>][]) {
    const maySkip = KINDS_THAT_MAY_SKIP_LINK_SYNC.has(name);
    out[name] = {
      ...handler,
      apply: (ctx) =>
        withExpenseLinkSyncDeferred(() => {
          const before = lastChangeId();
          const result = handler.apply(ctx);
          if (!maySkip || !wroteOnlyOutsideLinkSync(before)) requestExpenseLinkSync();
          return result;
        }),
    };
  }
  return out as IngestHandlerMap;
}

/**
 * The tables whose rows a utility bill's charge is read from (`loadGastosLinesForRealEstateMatching`):
 * a checking movement, a card line or cuota purchase, and the transfer mail that names who a transfer
 * paid (it can turn a reading to one charge, `pickUtilityBillCharge`).
 */
const BILL_CHARGE_SOURCES = ["movements", "cc_statement_lines", "cc_installment_purchases", "movement_transfer_notices"] as const;
const chargeChangedSinceStmt = db.prepare(
  `SELECT 1 AS hit FROM mark_input_changes WHERE id > ? AND source IN (${BILL_CHARGE_SOURCES.map(() => "?").join(", ")}) LIMIT 1`
);

/**
 * A document that wrote a charge settles the utility bills it may pay in its own transaction
 * (`settleUtilityBills`), so the payment and the paid bill land together: the calendar's
 * «Upcoming» never shows a bill unpaid beside the movement that paid it. Run only when the apply
 * logged a write to a charge table (following the bills rebuilds the expense lines, seconds of
 * work); `utility.bill` follows them itself. The `utility_bills_settle` task stays the backstop
 * (a bill that arrives after its charge, and the overdue alarm). Bills it wrote rows for are
 * reported as `utility_bills_settled`.
 */
export function settlingUtilityBills(handlers: IngestHandlerMap): IngestHandlerMap {
  const out: Record<string, IngestHandler<unknown>> = {};
  for (const [name, handler] of Object.entries(handlers) as [string, IngestHandler<unknown>][]) {
    if (name === "utility.bill") {
      out[name] = handler;
      continue;
    }
    out[name] = {
      ...handler,
      apply: (ctx) => {
        const before = lastChangeId();
        const result = handler.apply(ctx);
        if (chargeChangedSinceStmt.get(before, ...BILL_CHARGE_SOURCES) == null) return result;
        const settled = settleUtilityBills().bills.filter(
          (b) => b.outcome === "created" || b.outcome === "filled" || b.outcome === "already_filed" || b.outcome === "nothing_to_pay"
        );
        if (settled.length === 0) return result;
        return { ...result, details: { ...result.details, utility_bills_settled: settled } };
      },
    };
  }
  return out as IngestHandlerMap;
}

export const INGEST_HANDLERS: IngestHandlerMap = syncingExpenseLinks(settlingUtilityBills(HANDLERS));

/**
 * Receives one document the way `POST /api/ingest/<kind>` does, without HTTP (tests, and a
 * server-side caller that holds a validated payload).
 */
export function receiveIngest<K extends IngestKindName>(
  name: K,
  payload: IngestPayloadOf<K>,
  options: { source: IngestSource; dryRun?: boolean }
): IngestResult {
  const kind = findIngestKind(INGEST_KINDS, name);
  if (!kind) throw new Error(`Unknown ingest kind: ${name}`);
  const handler = INGEST_HANDLERS[name] as IngestHandler<IngestPayloadOf<K>>;
  if (handler.prepare) throw new Error(`${name} has network work before its transaction: use receiveIngestPrepared`);
  return receiveIngestDocument(
    kind,
    { schema_version: kind.schema_version, feeder_id: "server", source: options.source, dry_run: options.dryRun ?? false, payload },
    (ctx) => handler.apply(ctx)
  );
}

/** `receiveIngest` for any kind, running the handler's `prepare` first as the route does. */
export async function receiveIngestPrepared<K extends IngestKindName>(
  name: K,
  payload: IngestPayloadOf<K>,
  options: { source: IngestSource; dryRun?: boolean }
): Promise<IngestResult> {
  const kind = findIngestKind(INGEST_KINDS, name);
  if (!kind) throw new Error(`Unknown ingest kind: ${name}`);
  const handler = INGEST_HANDLERS[name] as IngestHandler<IngestPayloadOf<K>>;
  const dryRun = options.dryRun ?? false;
  const prepared = handler.prepare ? await handler.prepare(payload, { dryRun }) : undefined;
  return receiveIngestDocument(
    kind,
    { schema_version: kind.schema_version, feeder_id: "server", source: options.source, dry_run: dryRun, payload },
    (ctx) => handler.apply({ ...ctx, prepared })
  );
}
