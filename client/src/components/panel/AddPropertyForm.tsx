import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Link } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { Button } from "@crfrsr/ui";
import { api } from "../../api";
import { parseNumberInputOrThrow } from "../../format";
import { useCurrencies } from "../../queries/hooks";
import { invalidateResources, resources } from "../../queries/resources";
import { cn } from "../../cn";
import type { PropertyCreateResponse } from "../../types";
import { useFormCheck } from "../ui/formCheck";
import styles from "./PanelForm.module.css";

/** The tier a payment can be charged in: a currency money moves in, so not an index like the UF. */
const PAID_TIER = "core";
/** The tiers a property or a loan can be stated in: the display units, and the UF. */
const STATED_TIERS: readonly string[] = ["core", "index"];

/**
 * A property, and its mortgage when it has one, entered by hand (`POST /api/real-estate/properties`,
 * server `realEstateSetup.ts`): the figures of one day, from which the loan's page records payments.
 */
export function AddPropertyForm() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const formCheck = useFormCheck();
  const [name, setName] = useState("");
  const [openedOn, setOpenedOn] = useState("");
  const [appraisal, setAppraisal] = useState("");
  const [appraisalCurrency, setAppraisalCurrency] = useState("");
  const [loanCurrency, setLoanCurrency] = useState("");
  const { data: currencies } = useCurrencies();
  const stated = (currencies?.currencies ?? []).filter((c) => STATED_TIERS.includes(c.tier));
  // Until one is picked, each starts in the first currency the server lists.
  const shownAppraisalCurrency = appraisalCurrency || stated[0]?.code || "";
  const shownLoanCurrency = loanCurrency || stated[0]?.code || "";
  const [paymentCurrency, setPaymentCurrency] = useState("");
  const paid = stated.filter((c) => c.tier === PAID_TIER);
  const shownPaymentCurrency = paymentCurrency || paid[0]?.code || "";
  const [hasLoan, setHasLoan] = useState(true);
  const [loanName, setLoanName] = useState("");
  const [balance, setBalance] = useState("");
  const [equityPaid, setEquityPaid] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<PropertyCreateResponse | null>(null);

  const positive = (text: string, field: string): number => {
    const n = parseNumberInputOrThrow(text);
    if (n == null || !(n > 0)) throw new Error(t("panelAccounts.addProperty.numberRequired", { field }));
    return n;
  };
  const appraisalLabel = t("panelAccounts.addProperty.appraisal");
  const balanceLabel = t("panelAccounts.addProperty.balance");
  const equityLabel = t("panelAccounts.addProperty.equityPaid");
  const optionsOf = (list: typeof stated) =>
    list.map((c) => (
      <option key={c.code} value={c.code}>
        {c.code.toUpperCase()}
      </option>
    ));
  const currencyOptions = optionsOf(stated);

  const create = useMutation({
    mutationFn: async () =>
      api.createProperty({
        name: name.trim(),
        opened_on: openedOn,
        appraisal: positive(appraisal, appraisalLabel),
        appraisal_currency: shownAppraisalCurrency,
        loan: hasLoan
          ? {
              name: loanName.trim(),
              currency: shownLoanCurrency,
              payment_currency: shownPaymentCurrency,
              balance_loan: positive(balance, balanceLabel),
              equity_paid_pay: positive(equityPaid, equityLabel),
            }
          : null,
      }),
    onSuccess: (result) => {
      setCreated(result);
      setError(null);
      void invalidateResources(
        queryClient,
        resources.panelAccounts(),
        resources.sidebarNav(),
        resources.dashboardAndNav(),
        resources.accountPage(result.property_account_id)
      );
    },
    onError: (e: Error) => {
      setError(e.message);
      setCreated(null);
    },
  });

  return (
    <form
      className={styles.form}
      noValidate={formCheck.noValidate}
      onSubmit={(e) => {
        e.preventDefault();
        if (formCheck.check(e.currentTarget)) create.mutate();
      }}
    >
      <p className={cn("muted", styles.line)}>{t("panelAccounts.addProperty.note")}</p>
      <label className={cn(styles.field, styles.fieldWide)}>
        <span className="muted">{t("panelAccounts.addProperty.name")}</span>
        <input type="text" value={name} onChange={(e) => setName(e.target.value)} maxLength={80} required />
      </label>
      <label className={styles.field}>
        <span className="muted">{t("panelAccounts.addProperty.openedOn")}</span>
        <input type="date" value={openedOn} onChange={(e) => setOpenedOn(e.target.value)} required />
      </label>
      <label className={styles.field}>
        <span className="muted">{appraisalLabel}</span>
        <input type="text" inputMode="decimal" value={appraisal} onChange={(e) => setAppraisal(e.target.value)} required />
      </label>
      <label className={styles.field}>
        <span className="muted">{t("panelAccounts.addProperty.appraisalCurrency")}</span>
        <select value={shownAppraisalCurrency} onChange={(e) => setAppraisalCurrency(e.target.value)}>
          {currencyOptions}
        </select>
      </label>
      <div className={styles.line}>
        <label className={styles.check}>
          <input type="checkbox" checked={hasLoan} onChange={(e) => setHasLoan(e.target.checked)} />
          <span data-focus-label="">{t("panelAccounts.addProperty.hasLoan")}</span>
        </label>
      </div>
      {hasLoan ? (
        <>
          <label className={cn(styles.field, styles.fieldWide)}>
            <span className="muted">{t("panelAccounts.addProperty.loanName")}</span>
            <input type="text" value={loanName} onChange={(e) => setLoanName(e.target.value)} maxLength={80} required />
          </label>
          <label className={styles.field}>
            <span className="muted">{balanceLabel}</span>
            <input type="text" inputMode="decimal" value={balance} onChange={(e) => setBalance(e.target.value)} required />
          </label>
          <label className={styles.field}>
            <span className="muted">{t("panelAccounts.addProperty.loanCurrency")}</span>
            <select value={shownLoanCurrency} onChange={(e) => setLoanCurrency(e.target.value)}>
              {currencyOptions}
            </select>
          </label>
          <label className={styles.field}>
            <span className="muted">{equityLabel}</span>
            <input type="text" inputMode="decimal" value={equityPaid} onChange={(e) => setEquityPaid(e.target.value)} required />
          </label>
          <label className={styles.field}>
            <span className="muted">{t("panelAccounts.addProperty.paymentCurrency")}</span>
            <select value={shownPaymentCurrency} onChange={(e) => setPaymentCurrency(e.target.value)}>
              {optionsOf(paid)}
            </select>
          </label>
        </>
      ) : null}
      <div className={styles.actions}>
        <Button type="submit" disabled={create.isPending}>
          {create.isPending ? t("common.loading") : t("panelAccounts.addProperty.create")}
        </Button>
      </div>
      {error ? <p className={cn("error", styles.line)}>{error}</p> : null}
      {created ? (
        <p className={styles.line}>
          {t("panelAccounts.addProperty.created")}{" "}
          <Link to={`/account/${created.property_account_id}`}>{t("panelAccounts.addProperty.openProperty")}</Link>
          {created.loan_account_id != null ? (
            <>
              {" · "}
              <Link to={`/account/${created.loan_account_id}`}>{t("panelAccounts.addProperty.openLoan")}</Link>
            </>
          ) : null}
        </p>
      ) : null}
    </form>
  );
}
