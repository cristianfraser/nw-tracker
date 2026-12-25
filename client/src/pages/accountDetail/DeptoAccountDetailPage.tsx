import { useState } from "react";
import { playDialogOpening } from "../../uiSounds";
import { useTranslation } from "../../i18n";
import { AccountDetailSharedLayout } from "./AccountDetailSharedLayout";
import { PageGridTile } from "../../components/layout/PageGridTile";
import { AccountFlowsSection } from "../../components/account/AccountFlowsSection";
import { AccountActions } from "../../components/account/AccountActions";
import { MortgagePaymentForm } from "../../components/account/MortgagePaymentForm";
import { LoanBankPayments } from "../../components/account/LoanBankPayments";
import { LoanData } from "../../components/account/LoanData";
import { MortgageMinimumForm } from "../../components/account/MortgageMinimumForm";
import { DeptoHeader } from "../../components/depto/DeptoHeader";
import { DeptoPropertyBands } from "../../components/depto/DeptoPropertyGlance";
import { DeptoAgreedProjection, DeptoBalanceBand, DeptoProjection } from "../../components/depto/DeptoMortgageGlance";
import { DeptoPaymentsList } from "../../components/depto/DeptoPaymentsList";
import { ModalDrawer } from "../../components/ui/ModalDrawer";
import { loadableClass } from "../../components/ui/Loadable";
import { useAccountMovementForm } from "./accountSurfaces";
import { isDeptoMortgageCategory } from "./shared";
import type { AccountDetailPageData } from "./useAccountDetailPageData";
import type { DeptoPaymentRowDto } from "../../types";

/**
 * A property or its mortgage (server `depto_glance`, `deptoGlance.ts`): one header (the hero in the
 * loan currency, the día / mes / año / total strip), then the property's value, P/L and
 * cost-of-living bands, or the mortgage's payments list, balance band and payoff projection (every
 * movement on a loan is a payment of that list, so the mortgage has no movements list of its own). The
 * page only picks and formats. While the bundle is pending the frames render dimmed (the page kind
 * from the account's category); a loan with no ledger rows (`depto_glance` null) shows that.
 */
export function DeptoAccountDetailPage({ data }: { data: AccountDetailPageData }) {
  const { t } = useTranslation();
  const { summary } = data;
  const loading = data.contentLoading;
  const glance = data.deptoGlance;
  const isMortgage = glance ? glance.kind === "mortgage" : isDeptoMortgageCategory(summary.category_slug);
  const { form: addMovementsForm } = useAccountMovementForm(data);
  const [flowsOpen, setFlowsOpen] = useState(false);
  const [paymentOpen, setPaymentOpen] = useState(false);
  const [minimumRow, setMinimumRow] = useState<DeptoPaymentRowDto | null>(null);
  const unit = glance?.unit ?? data.unit;
  // Undefined while the bundle is pending: the bands render their frames and format nothing.
  const loanCurrency = glance?.loan_currency;
  const payCurrency = glance?.payment_currency;
  const paymentCreate = summary.mortgage_payment_create ?? null;
  const property = glance?.kind === "property" ? glance.property : undefined;
  const mortgage = glance?.kind === "mortgage" ? glance.mortgage : undefined;

  return (
    <AccountDetailSharedLayout
      title={data.ts.name}
      titleRow={
        <DeptoHeader
          title={data.ts.name}
          glance={glance ?? undefined}
          exportPath={`/api/accounts/${summary.account_id}/export.xlsx`}
          loading={loading}
        />
      }
      strip={null}
      toolbar={<AccountActions accountId={summary.account_id} movementForm={addMovementsForm} withExport={false} />}
      loading={loading}
    >
      {glance === null ? (
        <PageGridTile id="depto-none">
          <p className="muted">{t("accountDetail.depto.noLedger")}</p>
        </PageGridTile>
      ) : isMortgage ? (
        <>
          <DeptoBalanceBand
            balance={mortgage?.balance}
            asOf={glance?.as_of}
            unit={unit}
            loanCurrency={loanCurrency}
            loading={loading}
          />
          {mortgage?.projection && loanCurrency && payCurrency ? (
            <DeptoProjection
              balance={mortgage.balance}
              projection={mortgage.projection}
              unit={unit}
              loanCurrency={loanCurrency}
              payCurrency={payCurrency}
            />
          ) : null}
          {mortgage?.agreed_projection && loanCurrency && payCurrency ? (
            <DeptoAgreedProjection
              balance={mortgage.balance}
              projection={mortgage.agreed_projection}
              loanCurrency={loanCurrency}
              payCurrency={payCurrency}
            />
          ) : null}
          <PageGridTile id="depto-payments">
            <h2>{t("accountDetail.depto.paymentsTitle")}</h2>
            <div className={loadableClass(loading)} aria-busy={loading || undefined}>
              {mortgage && loanCurrency && payCurrency ? (
                <DeptoPaymentsList
                  scope={{ accountId: summary.account_id }}
                  payments={{ ...mortgage.payments, next: mortgage.payments.next ? [mortgage.payments.next] : [] }}
                  loanCurrency={loanCurrency}
                  payCurrency={payCurrency}
                  onRegisterPayment={
                    paymentCreate
                      ? () => {
                          playDialogOpening();
                          setPaymentOpen(true);
                        }
                      : null
                  }
                  onEditMinimum={paymentCreate ? setMinimumRow : null}
                />
              ) : null}
            </div>
          </PageGridTile>
          {paymentCreate && payCurrency ? (
            <PageGridTile id="depto-loan-data">
              <h2>{t("accountDetail.depto.loanData.title")}</h2>
              <LoanData accountId={summary.account_id} payCurrency={payCurrency} />
            </PageGridTile>
          ) : null}
          {paymentCreate ? (
            <PageGridTile id="depto-bank-payments">
              <h2>{t("accountDetail.depto.bank.title")}</h2>
              <LoanBankPayments accountId={summary.account_id} />
            </PageGridTile>
          ) : null}
          {paymentCreate ? (
            <ModalDrawer
              open={paymentOpen}
              onClose={() => setPaymentOpen(false)}
              title={t("accountDetail.depto.registerPayment")}
              closeAriaLabel={t("accountDetail.checking.monthModalClose")}
            >
              <MortgagePaymentForm accountId={summary.account_id} schema={paymentCreate} />
            </ModalDrawer>
          ) : null}
          {paymentCreate && loanCurrency ? (
            <ModalDrawer
              open={minimumRow != null}
              onClose={() => setMinimumRow(null)}
              title={minimumRow ? t("accountDetail.depto.editMinimumTitle", { cuota: minimumRow.key }) : ""}
              closeAriaLabel={t("accountDetail.checking.monthModalClose")}
            >
              {minimumRow ? (
                <MortgageMinimumForm
                  key={minimumRow.key}
                  accountId={summary.account_id}
                  cuota={minimumRow.key}
                  minLoan={minimumRow.min_loan}
                  loanCurrency={loanCurrency}
                  onDone={() => setMinimumRow(null)}
                />
              ) : null}
            </ModalDrawer>
          ) : null}
        </>
      ) : (
        <>
          <DeptoPropertyBands
            glance={property}
            unit={unit}
            loanCurrency={loanCurrency}
            loading={loading}
            plScope={{ accountId: summary.account_id }}
            plSurfaceId={`account.${summary.account_id}.pl`}
            onToggleMovements={() => setFlowsOpen((v) => !v)}
          />
          {flowsOpen ? (
            <AccountFlowsSection
              accountId={summary.account_id}
              unitsKind={summary.units_kind}
            />
          ) : null}
        </>
      )}
    </AccountDetailSharedLayout>
  );
}
