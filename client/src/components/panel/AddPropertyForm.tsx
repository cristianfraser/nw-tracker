import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { Button } from "@crfrsr/ui";
import { LOAN_PAYMENT_TYPES, OUTSIDE_BALANCE_ANSWERS, type LoanPaymentType, type OutsideBalanceAnswer } from "nw-tracker-contracts/dto/apiConstants";
import type { LoanPaymentTerms } from "nw-tracker-contracts/requests/mortgage";
import { api } from "../../api";
import { formatMoney, formatNumberInput, parseNumberInputOrThrow } from "../../format";
import { queryKeys } from "../../queries/keys";
import { useCurrencies } from "../../queries/hooks";
import { invalidateResources, resources } from "../../queries/resources";
import { cn } from "../../cn";
import type { PropertyCreateResponse } from "../../types";
import { useFormCheck } from "../ui/formCheck";
import { mortgageFieldNames } from "../account/mortgageFieldNames";
import { missingPaymentTerms, statedLoanValues, type StatedLoanValues } from "./statedLoan";
import styles from "./PanelForm.module.css";

/** The tier a payment can be charged in: a currency money moves in, so not an index like the UF. */
const PAID_TIER = "core";
/** The tiers a property or a loan can be stated in: the display units, and the UF. */
const STATED_TIERS: readonly string[] = ["core", "index"];

/**
 * A property, and its mortgage when it has one, entered by hand (`POST /api/real-estate/properties`,
 * server `realEstateSetup.ts`): the figures of one day, from which the loan's page records payments.
 * When a lender's documents wait for their loan (`GET /api/real-estate/completeness`), what they state
 * is shown and not asked, and the created loan takes them.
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
  const completeness = useQuery({ queryKey: queryKeys.mortgageCompleteness(), queryFn: api.mortgageCompleteness });
  const waiting = (completeness.data?.entries ?? []).flatMap((e) => (e.stated ? [{ ...e.stated, key: `${e.stated.lender}:${e.stated.credit_number}`, missing: [...e.missing_required.filter((f) => f !== "loan.payment_type"), ...missingPaymentTerms(e.stated)] }] : []));
  // Null until the person chooses: with one credit waiting the form starts from it.
  const [documentsKey, setDocumentsKey] = useState<string | null>(null);
  const [laterDay, setLaterDay] = useState(false);
  const shownDocumentsKey = documentsKey ?? (waiting.length === 1 ? waiting[0]?.key : null) ?? "";
  const documents = waiting.find((w) => w.key === shownDocumentsKey) ?? null;
  const given: StatedLoanValues = documents ? statedLoanValues(documents, laterDay) : {};
  const shownAppraisalCurrency = given.appraisalCurrency ?? (appraisalCurrency || stated[0]?.code || "");
  const shownLoanCurrency = given.loanCurrency ?? (loanCurrency || stated[0]?.code || "");
  const [paymentCurrency, setPaymentCurrency] = useState("");
  const paid = stated.filter((c) => c.tier === PAID_TIER);
  const shownPaymentCurrency = given.paymentCurrency ?? (paymentCurrency || paid[0]?.code || "");
  const [loanTicked, setHasLoan] = useState(true);
  const hasLoan = loanTicked || documents != null;
  const [loanName, setLoanName] = useState("");
  const [balance, setBalance] = useState("");
  const [equityPaid, setEquityPaid] = useState("");
  const [paymentType, setPaymentType] = useState<LoanPaymentType | "">("");
  const shownPaymentType = given.paymentType ?? paymentType;
  const [cuotaDay, setCuotaDay] = useState("");
  const [graceCuotas, setGraceCuotas] = useState("");
  const [firstCuotaNumber, setFirstCuotaNumber] = useState("");
  const [chargedOutside, setChargedOutside] = useState("");
  const [outsideOwed, setOutsideOwed] = useState<OutsideBalanceAnswer | "">("");
  const [agreedPayment, setAgreedPayment] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<PropertyCreateResponse | null>(null);

  const positive = (text: string, field: string): number => {
    const n = parseNumberInputOrThrow(text);
    if (n == null || !(n > 0)) throw new Error(t("panelAccounts.addProperty.numberRequired", { field }));
    return n;
  };
  /** 0 is an answer; nothing typed is not. */
  const zeroOrMore = (text: string, field: string): number => {
    const n = parseNumberInputOrThrow(text);
    if (n == null || n < 0) throw new Error(t("panelAccounts.addProperty.zeroOrMoreRequired", { field }));
    return n;
  };
  const appraisalLabel = t("panelAccounts.addProperty.appraisal");
  const balanceLabel = t("panelAccounts.addProperty.balance");
  const equityLabel = t("panelAccounts.addProperty.equityPaid");
  const cuotaDayLabel = t("mortgageFields.loan.cuota_day");
  const graceCuotasLabel = t("mortgageFields.loan.grace_cuotas");
  const firstCuotaNumberLabel = t("mortgageFields.loan.first_cuota_number");
  const chargedOutsideLabel = `${t("mortgageFields.loan.charged_outside_balance")} (${shownLoanCurrency.toUpperCase()})`;
  const agreedPaymentLabel = `${t("mortgageFields.loan.agreed_payment")} (${shownLoanCurrency.toUpperCase()})`;
  const paymentTerms = (): LoanPaymentTerms => {
    if (shownPaymentType === "") throw new Error(t("panelAccounts.addProperty.paymentTypeRequired"));
    const cuota_day = given.cuotaDay ?? positive(cuotaDay, cuotaDayLabel);
    return shownPaymentType === "fixed"
      ? { payment_type: "fixed", cuota_day, agreed_payment_loan: given.agreedPayment ?? positive(agreedPayment, agreedPaymentLabel) }
      : { payment_type: "variable", cuota_day };
  };
  // Only months of grace leave open how the first payment after them is numbered.
  const asksFirstNumber = given.graceCuotas != null ? given.graceCuotas > 0 : /[1-9]/.test(graceCuotas);
  // Nor is anything owed or not beyond the balance until an amount is.
  const asksOutsideOwed = given.chargedOutsideBalance != null ? given.chargedOutsideBalance > 0 : /[1-9]/.test(chargedOutside);
  const graceData = () => {
    const charged_outside_balance_loan = given.chargedOutsideBalance ?? zeroOrMore(chargedOutside, chargedOutsideLabel);
    const outside_balance_owed = given.outsideBalanceOwed ?? outsideOwed;
    if (charged_outside_balance_loan > 0 && outside_balance_owed === "") throw new Error(t("panelAccounts.addProperty.outsideOwedRequired"));
    const grace_cuotas = given.graceCuotas ?? zeroOrMore(graceCuotas, graceCuotasLabel);
    return {
      grace_cuotas,
      ...(grace_cuotas > 0 ? { first_cuota_number: given.firstCuotaNumber ?? positive(firstCuotaNumber, firstCuotaNumberLabel) } : {}),
      charged_outside_balance_loan,
      ...(charged_outside_balance_loan > 0 && outside_balance_owed !== "" ? { outside_balance_owed } : {}),
    };
  };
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
        name: given.name ?? name.trim(),
        opened_on: given.openedOn ?? openedOn,
        appraisal: given.appraisal ?? positive(appraisal, appraisalLabel),
        appraisal_currency: shownAppraisalCurrency,
        loan: hasLoan
          ? {
              name: given.loanName ?? loanName.trim(),
              currency: shownLoanCurrency,
              payment_currency: shownPaymentCurrency,
              balance_loan: given.balance ?? positive(balance, balanceLabel),
              equity_paid_pay: given.equityPaid ?? positive(equityPaid, equityLabel),
              payment_terms: paymentTerms(),
              ...graceData(),
              credit: documents ? { lender: documents.lender, credit_number: documents.credit_number } : null,
            }
          : null,
      }),
    onSuccess: (result) => {
      setCreated(result);
      setError(null);
      void invalidateResources(
        queryClient,
        resources.loanBenchmarks(),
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

  /** A field the documents state is shown, not asked. */
  const field = (label: string, value: string | undefined, input: ReactNode, wide = false) => {
    const className = cn(styles.field, wide && styles.fieldWide);
    if (value == null) {
      return (
        <label className={className}>
          <span className="muted">{label}</span>
          {input}
        </label>
      );
    }
    return (
      <div className={className}>
        <span className="muted">{label}</span>
        <span className={styles.given}>{value}</span>
      </div>
    );
  };
  const money = (value: number | undefined, currency: string) => (value == null ? undefined : formatMoney({ value, currency }));
  const documentsValue = documents?.property;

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
      {waiting.length > 0 ? (
        <>
          <label className={cn(styles.field, styles.fieldWide)}>
            <span className="muted">{t("panelAccounts.addProperty.documents")}</span>
            <select value={shownDocumentsKey} onChange={(e) => setDocumentsKey(e.target.value)}>
              {waiting.map((w) => (
                <option key={w.key} value={w.key}>
                  {t("panelAccounts.addProperty.documentsOf", { lender: w.lender, number: w.credit_number })}
                </option>
              ))}
              <option value="">{t("panelAccounts.addProperty.noDocuments")}</option>
            </select>
          </label>
          {documents ? (
            <>
              <p className={styles.line}>
                {documents.missing.length > 0
                  ? t("panelAccounts.addProperty.documentsNote", { fields: mortgageFieldNames(t, documents.missing) })
                  : t("panelAccounts.addProperty.documentsComplete")}
              </p>
              <div className={styles.line}>
                <label className={styles.check}>
                  <input type="checkbox" checked={laterDay} onChange={(e) => setLaterDay(e.target.checked)} />
                  <span data-focus-label="">{t("panelAccounts.addProperty.laterDay")}</span>
                </label>
              </div>
            </>
          ) : null}
        </>
      ) : null}
      {field(
        t("panelAccounts.addProperty.name"),
        given.name,
        <input type="text" value={name} onChange={(e) => setName(e.target.value)} maxLength={80} required />,
        true
      )}
      {field(
        t("panelAccounts.addProperty.openedOn"),
        given.openedOn,
        <input type="date" value={openedOn} onChange={(e) => setOpenedOn(e.target.value)} required />
      )}
      {field(
        appraisalLabel,
        money(given.appraisal, shownAppraisalCurrency),
        <input type="text" inputMode="decimal" value={appraisal} onChange={(e) => setAppraisal(e.target.value)} required />
      )}
      {field(
        t("panelAccounts.addProperty.appraisalCurrency"),
        given.appraisalCurrency?.toUpperCase(),
        <select value={shownAppraisalCurrency} onChange={(e) => setAppraisalCurrency(e.target.value)}>
          {currencyOptions}
        </select>
      )}
      {given.appraisal == null && documentsValue?.value != null && documentsValue.value_currency != null && documentsValue.valued_on != null ? (
        <p className={cn("muted", styles.line)}>
          {t("panelAccounts.addProperty.valuedAt", {
            amount: formatMoney({ value: documentsValue.value, currency: documentsValue.value_currency }),
            date: documentsValue.valued_on,
          })}
        </p>
      ) : null}
      {documents ? null : (
        <div className={styles.line}>
          <label className={styles.check}>
            <input type="checkbox" checked={hasLoan} onChange={(e) => setHasLoan(e.target.checked)} />
            <span data-focus-label="">{t("panelAccounts.addProperty.hasLoan")}</span>
          </label>
        </div>
      )}
      {hasLoan ? (
        <>
          {field(
            t("panelAccounts.addProperty.loanName"),
            given.loanName,
            <input type="text" value={loanName} onChange={(e) => setLoanName(e.target.value)} maxLength={80} required />,
            true
          )}
          {field(
            balanceLabel,
            money(given.balance, shownLoanCurrency),
            <input type="text" inputMode="decimal" value={balance} onChange={(e) => setBalance(e.target.value)} required />
          )}
          {field(
            t("panelAccounts.addProperty.loanCurrency"),
            given.loanCurrency?.toUpperCase(),
            <select value={shownLoanCurrency} onChange={(e) => setLoanCurrency(e.target.value)}>
              {currencyOptions}
            </select>
          )}
          {field(
            equityLabel,
            money(given.equityPaid, shownPaymentCurrency),
            <input type="text" inputMode="decimal" value={equityPaid} onChange={(e) => setEquityPaid(e.target.value)} required />
          )}
          {field(
            t("panelAccounts.addProperty.paymentCurrency"),
            given.paymentCurrency?.toUpperCase(),
            <select value={shownPaymentCurrency} onChange={(e) => setPaymentCurrency(e.target.value)}>
              {optionsOf(paid)}
            </select>
          )}
          {field(
            t("mortgageFields.loan.payment_type"),
            given.paymentType && t(`accountDetail.depto.loanData.paymentType.${given.paymentType}`),
            <select value={paymentType} onChange={(e) => setPaymentType(LOAN_PAYMENT_TYPES.find((type) => type === e.target.value) ?? "")} required>
              <option value="">{t("accountDetail.depto.loanData.paymentType.none")}</option>
              {LOAN_PAYMENT_TYPES.map((type) => (
                <option key={type} value={type}>
                  {t(`accountDetail.depto.loanData.paymentType.${type}`)}
                </option>
              ))}
            </select>,
            true
          )}
          {shownPaymentType === ""
            ? null
            : field(
                cuotaDayLabel,
                given.cuotaDay == null ? undefined : formatNumberInput(given.cuotaDay),
                <input type="text" inputMode="numeric" value={cuotaDay} onChange={(e) => setCuotaDay(e.target.value)} required />
              )}
          {shownPaymentType === "fixed"
            ? field(
                agreedPaymentLabel,
                money(given.agreedPayment, shownLoanCurrency),
                <input type="text" inputMode="decimal" value={agreedPayment} onChange={(e) => setAgreedPayment(e.target.value)} required />,
                true
              )
            : null}
          {field(
            graceCuotasLabel,
            given.graceCuotas == null ? undefined : formatNumberInput(given.graceCuotas),
            <input type="text" inputMode="numeric" value={graceCuotas} onChange={(e) => setGraceCuotas(e.target.value)} required />
          )}
          {asksFirstNumber
            ? field(
                firstCuotaNumberLabel,
                given.firstCuotaNumber == null ? undefined : formatNumberInput(given.firstCuotaNumber),
                <input type="text" inputMode="numeric" value={firstCuotaNumber} onChange={(e) => setFirstCuotaNumber(e.target.value)} required />
              )
            : null}
          {field(
            chargedOutsideLabel,
            money(given.chargedOutsideBalance, shownLoanCurrency),
            <input type="text" inputMode="decimal" value={chargedOutside} onChange={(e) => setChargedOutside(e.target.value)} required />,
            true
          )}
          {asksOutsideOwed
            ? field(
                t("mortgageFields.loan.outside_balance_owed"),
                given.outsideBalanceOwed && t(`accountDetail.depto.loanData.outsideOwed.${given.outsideBalanceOwed}`),
                <select value={outsideOwed} onChange={(e) => setOutsideOwed(OUTSIDE_BALANCE_ANSWERS.find((a) => a === e.target.value) ?? "")} required>
                  <option value="">{t("accountDetail.depto.loanData.outsideOwed.none")}</option>
                  {OUTSIDE_BALANCE_ANSWERS.map((a) => (
                    <option key={a} value={a}>
                      {t(`accountDetail.depto.loanData.outsideOwed.${a}`)}
                    </option>
                  ))}
                </select>,
                true
              )
            : null}
          <p className={cn("muted", styles.line)}>{t("panelAccounts.addProperty.graceNote")}</p>
        </>
      ) : null}
      <div className={styles.actions}>
        <Button type="submit" disabled={create.isPending || completeness.isPending}>
          {create.isPending ? t("common.loading") : t("panelAccounts.addProperty.create")}
        </Button>
      </div>
      {completeness.error ? <p className={cn("error", styles.line)}>{t("accountDetail.depto.loanData.loadFailed", { error: completeness.error.message })}</p> : null}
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
