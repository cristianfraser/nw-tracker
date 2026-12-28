import { useMemo } from "react";
import { useTranslation } from "../../i18n";
import {
  CreditCardDetalleSurface as PlainCreditCardDetalleSurface,
  CreditCardHistorialSurface as PlainCreditCardHistorialSurface,
  type CcSurfaceScope,
} from "../../components/liabilities/CreditCardLedgerSurfaces";
import { AccountFlowsSection as PlainAccountFlowsSection } from "../../components/account/AccountFlowsSection";
import { CreditCardGlance as PlainCreditCardGlance } from "../../components/credit-card/CreditCardGlance";
import { UnverifiedStatementsTile } from "../../components/credit-card/UnverifiedStatement";
import { memoWithDisplayPreferences } from "../../components/ui/memoWithDisplayPreferences";
import { AccountDetailSharedLayout } from "./AccountDetailSharedLayout";
import { PageGridTile } from "../../components/layout/PageGridTile";
import { AccountActions } from "../../components/account/AccountActions";
import { CardClosingNotice, CardOwedUnknownNotice, EarlyHistoryNotice } from "../../components/account/AccountHistoryNotice";
import { CreditCardConfigSection as PlainCreditCardConfigSection } from "../../components/account/CreditCardConfigSection";
import { CreditCardDetailSections as PlainCreditCardDetailSections } from "./CreditCardSections";
import type { AccountDetailPageData } from "./useAccountDetailPageData";
import styles from "../AccountDetailPage.module.css";

// Memoized: the page bundle refetches on every live-quotes tick, but a card's ledger and glance are
// in its billing currency and keep their objects (react-query's structural sharing), so a tick that
// changes nothing on the card redraws none of its sections.
const CreditCardGlance = memoWithDisplayPreferences(PlainCreditCardGlance);
const CreditCardHistorialSurface = memoWithDisplayPreferences(PlainCreditCardHistorialSurface);
const CreditCardDetalleSurface = memoWithDisplayPreferences(PlainCreditCardDetalleSurface);
const CreditCardConfigSection = memoWithDisplayPreferences(PlainCreditCardConfigSection);
const CreditCardDetailSections = memoWithDisplayPreferences(PlainCreditCardDetailSections);
const AccountFlowsSection = memoWithDisplayPreferences(PlainAccountFlowsSection);

type Props = {
  data: AccountDetailPageData;
};

export function CreditCardAccountDetailPage({ data }: Props) {
  const { t } = useTranslation();
  const { summary, ts, ccLedger } = data;

  // The historial chart and the detalle table each own a per-surface Período control
  // (`cc.<id>.historial` D/M/Y + Rango, `.detalle` M/Y) — the same pair the Pasivos /
  // credit-card group pages render (`CreditCardLedgerSurfaces`).
  const accountId = summary.account_id;
  const ccScope = useMemo((): CcSurfaceScope => ({ variant: "account", accountId }), [accountId]);

  // The card's own summary in the hero strip's place: the open and previous facturación, the cupo per currency.
  return (
    <AccountDetailSharedLayout
      title={ts.name}
      strip={ccLedger.glance === null ? null : <CreditCardGlance accountId={summary.account_id} glance={ccLedger.glance} />}
      toolbar={<AccountActions accountId={summary.account_id} movementForm={null} />}
      loading={data.contentLoading}
    >
      {data.owedUnknown != null ? (
        <PageGridTile id="cc-owed-unknown">
          <CardOwedUnknownNotice unknown={data.owedUnknown} />
        </PageGridTile>
      ) : null}
      {data.cardClosing != null ? (
        <PageGridTile id="cc-closing">
          <CardClosingNotice accountId={summary.account_id} closing={data.cardClosing} />
        </PageGridTile>
      ) : null}
      {data.historyMarks?.history_missing_before != null ? (
        <PageGridTile id="history-missing">
          <EarlyHistoryNotice before={data.historyMarks.history_missing_before} />
        </PageGridTile>
      ) : null}
      <CreditCardHistorialSurface ccLedger={ccLedger} scope={ccScope} loading={data.contentLoading} />

      <CreditCardDetalleSurface ccLedger={ccLedger} scope={ccScope} loading={data.contentLoading} />

      <CreditCardConfigSection accountId={summary.account_id} />

      <CreditCardDetailSections
        ledger={ccLedger}
        accountId={summary.account_id}
        loading={data.contentLoading}
      />

      <AccountFlowsSection
        accountId={summary.account_id}
      />

      {/* Known only from the ledger: last, so its arrival moves nothing above it. */}
      {(ccLedger.associated_card_last4s?.length ?? 0) > 0 ? (
        <PageGridTile id="cc-associated-cards">
          <h2>{t("accountDetail.creditCard.associatedCardsTitle")}</h2>
          <ul className={styles.proseSmTight}>
            {ccLedger.associated_card_last4s!.map((last4) => (
              <li key={last4} className="mono">
                ·{last4}
              </li>
            ))}
          </ul>
        </PageGridTile>
      ) : null}

      <UnverifiedStatementsTile accountId={summary.account_id} />
    </AccountDetailSharedLayout>
  );
}
