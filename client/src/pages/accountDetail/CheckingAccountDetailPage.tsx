import { useState } from "react";
import { useTranslation } from "../../i18n";
import { AccountDetailSharedLayout } from "./AccountDetailSharedLayout";
import { PageGridTile } from "../../components/layout/PageGridTile";
import { AccountActions } from "../../components/account/AccountActions";
import { CashOpeningNotice, EarlyHistoryNotice } from "../../components/account/AccountHistoryNotice";
import { CheckingLedgerAnchorForm } from "../../components/account/CheckingLedgerAnchorForm";
import { CheckingStatement } from "../../components/account/CheckingStatement";
import { GlanceTitleLine } from "../../components/account/PositionGlance";
import { ModalDrawer } from "../../components/ui/ModalDrawer";
import { PeriodReturnsWithBenchmark } from "../../components/perf/PeriodReturnsTable";
import styles from "./PositionAccountDetailPage.module.css";
import { useAccountMovementForm } from "./accountSurfaces";
import type { AccountDetailPageData } from "./useAccountDetailPageData";

type Props = {
  data: AccountDetailPageData;
};

/**
 * A cash ledger (a cuenta corriente / cuenta vista, a broker's cash, a foreign-currency account): a
 * balance and its ledger. The title line carries today's balance in the account's own currency, with
 * its value in the display unit beside it when that is another currency; the statement
 * (`CheckingStatement`) is the page, its balance strip following the month in view. A cartola
 * account's ledger anchor is the statement's first line, edited in a modal. Under the statement,
 * Rentabilidad (the full list: no chart sits beside it here) — the cash's own return and what the
 * same money would have made in the benchmark; absent once the bundle says the account has none
 * (no month on file yet).
 */
export function CheckingAccountDetailPage({ data }: Props) {
  const { t } = useTranslation();
  const { summary, checkingGlance: glance, checkingCartolaMonths, periodReturns } = data;
  const loading = data.contentLoading;
  const { form: addMovementsForm } = useAccountMovementForm(data);
  const [anchorOpen, setAnchorOpen] = useState(false);

  return (
    <AccountDetailSharedLayout
      title={data.ts.name}
      titleRow={
        <GlanceTitleLine
          title={data.ts.name}
          value={glance ? { value: glance.balance, currency: glance.currency } : null}
          secondary={glance?.display_value ?? null}
          // A unit switch holds the previous unit's bundle: its value in that unit dims until the new one lands.
          secondaryLoading={loading}
          day={null}
          loading={glance === undefined}
        />
      }
      strip={null}
      toolbar={<AccountActions accountId={summary.account_id} movementForm={addMovementsForm} />}
      loading={loading}
    >
      {/* A broker's cash that spent money no document brought in: the mark and the «balance held before» form. */}
      {data.openingBalance != null ? (
        <PageGridTile id="history-missing" className={styles.fullRow}>
          <CashOpeningNotice key={summary.account_id} accountId={summary.account_id} opening={data.openingBalance} />
        </PageGridTile>
      ) : data.historyMarks?.history_missing_before != null ? (
        <PageGridTile id="history-missing" className={styles.fullRow}>
          <EarlyHistoryNotice before={data.historyMarks.history_missing_before} />
        </PageGridTile>
      ) : null}

      <PageGridTile id="statement">
        {/* Keyed by account: the filters, the search and the range are this account's. */}
        <CheckingStatement
          key={summary.account_id}
          accountId={summary.account_id}
          glance={glance}
          loading={loading}
          onAdjustOpening={() => setAnchorOpen(true)}
        />
      </PageGridTile>

      {periodReturns !== null ? (
        <PageGridTile id="returns" className={styles.fullRow}>
          <PeriodReturnsWithBenchmark
            title={t("periodReturns.title")}
            data={periodReturns ?? null}
            scope={{ accountId: summary.account_id }}
            surfaceId={`account.${summary.account_id}.returns`}
            loading={loading}
          />
        </PageGridTile>
      ) : null}

      <ModalDrawer
        open={anchorOpen}
        onClose={() => setAnchorOpen(false)}
        title={t("accountDetail.checking.ledgerAnchorTitle")}
        closeAriaLabel={t("accountDetail.checking.monthModalClose")}
      >
        {checkingCartolaMonths ? (
          <CheckingLedgerAnchorForm
            accountId={summary.account_id}
            ledgerAnchor={checkingCartolaMonths.ledger_anchor}
            cartolaDerivedAnchor={checkingCartolaMonths.cartola_derived_anchor}
          />
        ) : null}
      </ModalDrawer>
    </AccountDetailSharedLayout>
  );
}
