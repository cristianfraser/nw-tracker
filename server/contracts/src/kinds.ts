import type { z } from "zod";
import type { IngestKindDefinition } from "./defineKind.js";
import { bankAccountMovementsKind } from "./kinds/bankAccountMovements.js";
import { bankAccountBalancesKind } from "./kinds/bankAccountBalances.js";
import { bankProductSummaryKind } from "./kinds/bankProductSummary.js";
import { bankAccountTransferNoticesKind } from "./kinds/bankAccountTransferNotices.js";
import { bankAccountIncomingWiresKind } from "./kinds/bankAccountIncomingWires.js";
import { paymentProcessorReceiptsKind } from "./kinds/paymentProcessorReceipts.js";
import { bankAccountStatementsKind } from "./kinds/bankAccountStatements.js";
import { bankAccountForeignStatementsKind } from "./kinds/bankAccountForeignStatements.js";
import { brokerMovementsKind } from "./kinds/brokerMovements.js";
import { brokerNotificationsKind } from "./kinds/brokerNotifications.js";
import { brokerGoalsKind } from "./kinds/brokerGoals.js";
import { brokerPositionsKind } from "./kinds/brokerPositions.js";
import { brokerBalancesKind } from "./kinds/brokerBalances.js";
import { brokerHoldingsKind } from "./kinds/brokerHoldings.js";
import { cardPaymentReceiptKind } from "./kinds/cardPaymentReceipt.js";
import { cardStatementKind } from "./kinds/cardStatement.js";
import { cardUnbilledMovementsKind } from "./kinds/cardUnbilledMovements.js";
import { merchantPurchaseDocumentKind } from "./kinds/merchantPurchaseDocument.js";
import { pensionAccountCertificatesKind } from "./kinds/pensionAccountCertificates.js";
import { pensionAccountBalanceKind } from "./kinds/pensionAccountBalance.js";
import { unemploymentFundBalanceKind } from "./kinds/unemploymentFundBalance.js";
import { payrollParametersKind } from "./kinds/payrollParameters.js";
import { storeReceiptKind } from "./kinds/storeReceipt.js";
import { storeReceiptBacklogKind } from "./kinds/storeReceiptBacklog.js";
import { employmentPayslipsKind } from "./kinds/employmentPayslips.js";
import { brokerDividendStatementKind } from "./kinds/brokerDividendStatement.js";
import { brokerDj1929FileKind } from "./kinds/brokerDj1929File.js";
import { exchangeAccountHistoryKind } from "./kinds/exchangeAccountHistory.js";
import { fundAccountTransactionsKind } from "./kinds/fundAccountTransactions.js";
import { unemploymentFundDocumentsKind } from "./kinds/unemploymentFundDocuments.js";
import { utilityBillKind } from "./kinds/utilityBill.js";
import { mortgagePaymentReceiptKind } from "./kinds/mortgagePaymentReceipt.js";
import { mortgagePrepaymentSimulationKind } from "./kinds/mortgagePrepaymentSimulation.js";
import { termDepositReceiptKind } from "./kinds/termDepositReceipt.js";
import { termDepositCertificateKind } from "./kinds/termDepositCertificate.js";
import { mortgageLenderStatementKind } from "./kinds/mortgageLenderStatement.js";
import { mortgageLoanFactsKind } from "./kinds/mortgageLoanFacts.js";
import { purchaseShipmentsKind } from "./kinds/purchaseShipments.js";
import { shipmentTrackingKind } from "./kinds/shipmentTracking.js";
import { cardPromotionsKind } from "./kinds/cardPromotions.js";
import { holidayCalendarsKind } from "./kinds/holidayCalendars.js";
import { marketSessionsKind } from "./kinds/marketSessions.js";
import { brokerCatalogKind } from "./kinds/brokerCatalog.js";
import { brokerListedTradesKind } from "./kinds/brokerListedTrades.js";
import { securityIssuersKind } from "./kinds/securityIssuers.js";

export { defineIngestKind, type IngestKindDefinition, type IngestRefMode } from "./defineKind.js";

/** Every kind the server accepts. */
export const INGEST_KINDS = [cardUnbilledMovementsKind, bankAccountMovementsKind, cardPaymentReceiptKind, brokerNotificationsKind, brokerMovementsKind, brokerPositionsKind, brokerGoalsKind, brokerBalancesKind, brokerHoldingsKind, pensionAccountCertificatesKind, pensionAccountBalanceKind, cardStatementKind, merchantPurchaseDocumentKind, bankAccountStatementsKind, bankAccountForeignStatementsKind, storeReceiptKind, storeReceiptBacklogKind, employmentPayslipsKind, brokerDividendStatementKind, brokerDj1929FileKind, exchangeAccountHistoryKind, fundAccountTransactionsKind, unemploymentFundDocumentsKind, unemploymentFundBalanceKind, bankAccountBalancesKind, bankProductSummaryKind, bankAccountTransferNoticesKind, bankAccountIncomingWiresKind, paymentProcessorReceiptsKind, payrollParametersKind, utilityBillKind, mortgagePaymentReceiptKind, mortgagePrepaymentSimulationKind, termDepositReceiptKind, termDepositCertificateKind, mortgageLenderStatementKind, mortgageLoanFactsKind, purchaseShipmentsKind, shipmentTrackingKind, cardPromotionsKind, holidayCalendarsKind, marketSessionsKind, brokerCatalogKind, brokerListedTradesKind, securityIssuersKind] as const satisfies readonly IngestKindDefinition[];

export type IngestKind = (typeof INGEST_KINDS)[number];
export type IngestKindName = IngestKind["kind"];
export type IngestPayloadOf<K extends IngestKindName> = z.infer<
  Extract<IngestKind, { kind: K }>["payload"]
>;

/** Looks a kind up by name among `kinds`; null when the name is unknown. */
export function findIngestKind(
  kinds: readonly IngestKindDefinition[],
  name: string
): IngestKindDefinition | null {
  return kinds.find((k) => k.kind === name) ?? null;
}

/** Throws when two definitions share a name — a registry must be unambiguous. */
export function assertUniqueIngestKinds(kinds: readonly IngestKindDefinition[]): void {
  const seen = new Set<string>();
  for (const k of kinds) {
    if (seen.has(k.kind)) throw new Error(`Duplicate ingest kind: ${k.kind}`);
    seen.add(k.kind);
  }
}
