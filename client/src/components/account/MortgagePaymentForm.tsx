import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { api } from "../../api";
import { useDisplayPreferences } from "../../context/DisplayPreferencesContext";
import { formatMoney, formatNumberInput, parseNumberInputOrThrow } from "../../format";
import { formatUfDayPesos } from "../../formatNative";
import { invalidateResources, resources } from "../../queries/resources";
import type {
  AccountSummaryResponse,
  MortgagePaymentInputDto,
  MortgagePaymentPreviewResponse,
} from "../../types";
import {
  brokerageMovementFieldLabelStyle,
  brokerageMovementFieldRowStyle,
} from "../panel/BrokerageMovementsSection";
import styles from "../../pages/AccountDetailPage.module.css";
import { cn } from "../../cn";
import { PageGridTile } from "../layout/PageGridTile";
import { Button, Field, Input } from "@crfrsr/ui";

type Props = {
  accountId: number;
  schema: NonNullable<AccountSummaryResponse["mortgage_payment_create"]>;
};

/**
 * Field parsers: null when empty or out of range; each throws the localized message when the
 * field isn't a number (`parseNumberInput` — the decimal-separator setting reads «1.500»).
 */
function parsePayInput(raw: string): number | null {
  const n = parseNumberInputOrThrow(raw);
  return n != null && n >= 0 ? n : null;
}

/** The lender's minimum installment, in the loan's currency — positive. */
function parseMinLoanInput(raw: string): number | null {
  const n = parseNumberInputOrThrow(raw);
  return n != null && n > 0 ? n : null;
}

/** Bank-stated remaining balance, in the loan's currency — non-negative (a final payment can land on 0). */
function parseLoanBalanceInput(raw: string): number | null {
  const n = parseNumberInputOrThrow(raw);
  return n != null && n >= 0 ? n : null;
}

/**
 * The request body from the typed fields: the payment and its parts in the loan's payment
 * currency (`_pay`), the lender's minimum and stated balance in the loan's own (`_loan`).
 */
function buildBody(
  occurredOn: string,
  pago: string,
  interes: string,
  incendio: string,
  desgravamen: string,
  minLoan: string,
  amortExt: string,
  creditoRestante: string,
  cuota: string,
  useDesgravamenOverride: boolean,
  useAmortExtOverride: boolean,
  fixedPayment: boolean
): MortgagePaymentInputDto | null {
  const pago_pay = parsePayInput(pago);
  const interes_pay = parsePayInput(interes);
  const incendio_pay = parsePayInput(incendio);
  if (pago_pay == null || interes_pay == null || incendio_pay == null) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(occurredOn.trim())) return null;
  const body: MortgagePaymentInputDto = {
    occurred_on: occurredOn.trim(),
    pago_pay,
    interes_pay,
    incendio_pay,
  };
  if (cuota.trim()) body.cuota = cuota.trim();
  if (useDesgravamenOverride) {
    const des = parsePayInput(desgravamen);
    if (des == null) return null;
    body.desgravamen_pay = des;
  }
  // The split needs EITHER the bank's minimum installment (min_loan) OR an explicit prepago; a fixed
  // payment has neither: what is no interest or insurance is its principal.
  if (!fixedPayment && useAmortExtOverride) {
    const ext = parsePayInput(amortExt);
    if (ext == null) return null;
    body.amortizacion_ext_pay = ext;
  } else if (!fixedPayment) {
    const min_loan = parseMinLoanInput(minLoan);
    if (min_loan == null) return null;
    body.min_loan = min_loan;
  }
  // Optional bank-stated balance: empty = derive; a non-empty unparsable value blocks.
  if (creditoRestante.trim()) {
    const credito_restante_loan = parseLoanBalanceInput(creditoRestante);
    if (credito_restante_loan == null) return null;
    body.credito_restante_loan = credito_restante_loan;
  }
  return body;
}

export function MortgagePaymentForm({
  accountId,
  schema,
}: Props) {
  const { t } = useTranslation();
  const { decimalSeparator, language } = useDisplayPreferences();
  const queryClient = useQueryClient();
  const fixedPayment = schema.fixed_payment === true;
  const [occurredOn, setOccurredOn] = useState("");
  const [pagoClp, setPagoClp] = useState("");
  const [interesClp, setInteresClp] = useState("");
  const [incendioClp, setIncendioClp] = useState(
    schema.default_incendio_pay != null ? formatNumberInput(schema.default_incendio_pay) : ""
  );
  const [desgravamenClp, setDesgravamenClp] = useState("");
  const [useDesgravamenOverride, setUseDesgravamenOverride] = useState(schema.desgravamen_required === true);
  const [minUf, setMinUf] = useState("");
  const [amortExtClp, setAmortExtClp] = useState("");
  const [creditoRestanteUf, setCreditoRestanteUf] = useState("");
  const [useAmortExtOverride, setUseAmortExtOverride] = useState(false);
  // The cuota field is an editable form seed from the schema; later schema updates must not overwrite typed input.
  // react-doctor-disable-next-line react-doctor/no-derived-useState
  const [cuota, setCuota] = useState(schema.next_cuota);
  const [preview, setPreview] = useState<MortgagePaymentPreviewResponse | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  // A field that isn't a number blocks the preview and names itself in `inputError`. The
  // separator setting decides how «1.500» reads and the message is translated, so both are
  // dependencies too.
  const { previewBody, inputError } = useMemo(() => {
    try {
      return {
        previewBody: buildBody(
          occurredOn,
          pagoClp,
          interesClp,
          incendioClp,
          desgravamenClp,
          minUf,
          amortExtClp,
          creditoRestanteUf,
          cuota,
          useDesgravamenOverride,
          useAmortExtOverride,
          fixedPayment
        ),
        inputError: null,
      };
    } catch (err) {
      return { previewBody: null, inputError: err instanceof Error ? err.message : String(err) };
    }
  }, [
    occurredOn,
    pagoClp,
    interesClp,
    incendioClp,
    desgravamenClp,
    minUf,
    amortExtClp,
    creditoRestanteUf,
    cuota,
    useDesgravamenOverride,
    useAmortExtOverride,
    fixedPayment,
    decimalSeparator,
    language,
  ]);

  useEffect(() => {
    if (!previewBody) {
      setPreview(null);
      setPreviewError(null);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      api
        .previewMortgagePayment(accountId, previewBody)
        .then((res) => {
          if (!cancelled) {
            setPreview(res);
            setPreviewError(null);
            if (!useDesgravamenOverride && res.desgravamen_default_pay != null) {
              setDesgravamenClp(formatNumberInput(res.desgravamen_default_pay));
            }
          }
        })
        .catch((err: Error) => {
          if (!cancelled) {
            setPreview(null);
            setPreviewError(err.message);
          }
        });
    }, 350);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [accountId, previewBody, useDesgravamenOverride]);

  const saveMutation = useMutation({
    mutationFn: async () => {
      if (!previewBody) throw new Error(inputError ?? t("accountDetail.mortgagePayment.invalid"));
      return api.commitMortgagePayment(accountId, previewBody);
    },
    onSuccess: () => {
      setFormError(null);
      setSaved(true);
      setOccurredOn("");
      setPagoClp("");
      setInteresClp("");
      setMinUf("");
      setAmortExtClp("");
      setCreditoRestanteUf("");
      setPreview(null);
      void invalidateResources(
        queryClient,
        resources.loanBenchmarks(),
        resources.accountPage(accountId),
        resources.dashboardAndNav(),
      );
    },
    onError: (err: Error) => {
      setFormError(err.message);
      setSaved(false);
    },
  });

  if (schema.payment_type_required) {
    return (
      <PageGridTile id="mortgage-payment">
        <h2>{t("accountDetail.mortgagePayment.sectionTitle")}</h2>
        <p>{t("accountDetail.mortgagePayment.paymentTypeRequired")}</p>
      </PageGridTile>
    );
  }

  return (
    <PageGridTile id="mortgage-payment">
      <h2>{t("accountDetail.mortgagePayment.sectionTitle")}</h2>
      <p className={cn("muted", styles.proseMutedXs)}>
        {t("accountDetail.mortgagePayment.sectionHint")}
      </p>

      <div style={{ display: "flex", flexDirection: "column", gap: "var(--space-5)", maxWidth: "28rem" }}>
        <Field label={t("accountDetail.mortgagePayment.cuotaLabel")}>
          <Input value={cuota} onChange={(e) => setCuota(e.target.value)} />
        </Field>
        <Field label={t("accountDetail.bookLedger.dateLabel")}>
          <Input type="date" value={occurredOn} onChange={(e) => setOccurredOn(e.target.value)} />
        </Field>
        <Field label={t("accountDetail.mortgagePayment.pagoClpLabel")}>
          <Input value={pagoClp} onChange={(e) => setPagoClp(e.target.value)} inputMode="numeric" />
        </Field>
        <Field label={t("accountDetail.mortgagePayment.interesClpLabel")}>
          <Input value={interesClp} onChange={(e) => setInteresClp(e.target.value)} inputMode="numeric" />
        </Field>
        {fixedPayment ? null : (
          <Field label={t("accountDetail.mortgagePayment.minUfLabel")}>
            <Input
              value={minUf}
              onChange={(e) => setMinUf(e.target.value)}
              inputMode="decimal"
              disabled={useAmortExtOverride}
              placeholder={formatNumberInput(13.2041)}
            />
            <span className="muted" style={{ fontSize: "var(--font-size-prose-sm)" }}>
              {t("accountDetail.mortgagePayment.minUfHint")}
            </span>
          </Field>
        )}
        <Field label={t("accountDetail.mortgagePayment.creditoRestanteUfLabel")}>
          <Input
            value={creditoRestanteUf}
            onChange={(e) => setCreditoRestanteUf(e.target.value)}
            inputMode="decimal"
            placeholder={formatNumberInput(1642.7955)}
          />
          <span className="muted" style={{ fontSize: "var(--font-size-prose-sm)" }}>
            {t("accountDetail.mortgagePayment.creditoRestanteUfHint")}
          </span>
        </Field>
        <Field label={t("accountDetail.mortgagePayment.incendioClpLabel")}>
          <Input value={incendioClp} onChange={(e) => setIncendioClp(e.target.value)} inputMode="numeric" />
        </Field>
        {/* Not a Field: the override checkbox brings its own <label>, which may
            not nest inside the field's wrapping label. */}
        <div style={{ ...brokerageMovementFieldRowStyle(), alignItems: "flex-start" }}>
          <span style={brokerageMovementFieldLabelStyle()}>{t("accountDetail.mortgagePayment.desgravamenClpLabel")}</span>
          <span style={{ display: "flex", flexDirection: "column", gap: "var(--space-3)", flex: 1 }}>
            <Input
              value={desgravamenClp}
              onChange={(e) => setDesgravamenClp(e.target.value)}
              inputMode="numeric"
              disabled={!useDesgravamenOverride}
            />
            <label style={{ fontSize: "var(--font-size-prose)" }}>
              <input
                type="checkbox"
                checked={useDesgravamenOverride}
                disabled={schema.desgravamen_required === true}
                onChange={(e) => setUseDesgravamenOverride(e.target.checked)}
              />{" "}
              <span data-focus-label="">{t("accountDetail.mortgagePayment.desgravamenOverride")}</span>
            </label>
          </span>
        </div>
        {fixedPayment ? null : (
          <div style={{ ...brokerageMovementFieldRowStyle(), alignItems: "flex-start" }}>
            <span style={brokerageMovementFieldLabelStyle()}>{t("accountDetail.mortgagePayment.amortExtClpLabel")}</span>
            <span style={{ display: "flex", flexDirection: "column", gap: "var(--space-3)", flex: 1 }}>
              <Input
                value={amortExtClp}
                onChange={(e) => setAmortExtClp(e.target.value)}
                inputMode="numeric"
                disabled={!useAmortExtOverride}
              />
              <label style={{ fontSize: "var(--font-size-prose)" }}>
                <input
                  type="checkbox"
                  checked={useAmortExtOverride}
                  onChange={(e) => setUseAmortExtOverride(e.target.checked)}
                />{" "}
                <span data-focus-label="">{t("accountDetail.mortgagePayment.amortExtOverride")}</span>
              </label>
            </span>
          </div>
        )}
      </div>

      {(inputError ?? previewError) ? (
        <p className={cn("error", styles.errorText)} style={{ margin: 0 }}>
          {inputError ?? previewError}
        </p>
      ) : null}

      {preview ? (
        <div className={cn("cards", styles.cardsBelow)}>
          <div className="card">
            <div className="label">{t("accountDetail.mortgagePayment.previewAmort")}</div>
            <div className="value mono">
              {formatMoney({ value: preview.sheet.amortizacion_pay ?? 0, currency: preview.payment_currency })}
            </div>
          </div>
          {fixedPayment ? null : (
            <div className="card">
              <div className="label">{t("accountDetail.mortgagePayment.previewAmortExt")}</div>
              <div className="value mono">
                {preview.sheet.amortizacion_ext_pay != null
                  ? formatMoney({ value: preview.sheet.amortizacion_ext_pay, currency: preview.payment_currency })
                  : "—"}
              </div>
            </div>
          )}
          <div className="card">
            <div className="label">{t("accountDetail.mortgagePayment.previewUfDay")}</div>
            <div className="value mono">
              {preview.sheet.loan_rate_day != null ? formatUfDayPesos(preview.sheet.loan_rate_day) : "—"}
            </div>
          </div>
          <div className="card">
            <div className="label">{t("accountDetail.mortgagePayment.previewCreditoUf")}</div>
            <div className="value mono">
              {preview.sheet.credito_restante_loan != null
                ? formatMoney({ value: preview.sheet.credito_restante_loan, currency: preview.loan_currency }, { precision: "full" })
                : "—"}
            </div>
            {preview.credito_restante_used_override &&
            preview.credito_restante_derived_loan !== preview.sheet.credito_restante_loan ? (
              <div className="muted" style={{ fontSize: "var(--font-size-card-label)" }}>
                {t("accountDetail.mortgagePayment.previewCreditoDerived", {
                  value: formatMoney({ value: preview.credito_restante_derived_loan, currency: preview.loan_currency }, { precision: "full" }),
                })}
              </div>
            ) : null}
          </div>
          <div className="card">
            <div className="label">{t("accountDetail.mortgagePayment.previewMortgageClp")}</div>
            <div className="value mono">{formatMoney({ value: preview.mortgage_balance_pay, currency: preview.payment_currency })}</div>
          </div>
          <div className="card">
            <div className="label">{t("accountDetail.mortgagePayment.previewNetClp")}</div>
            <div className="value mono">{formatMoney({ value: preview.property_net_pay, currency: preview.payment_currency })}</div>
          </div>
          <div className="card">
            <div className="label">{t("accountDetail.mortgagePayment.previewPagoUf")}</div>
            <div className="value mono">
              {preview.sheet.pago_loan != null ? formatMoney({ value: preview.sheet.pago_loan, currency: preview.loan_currency }, { precision: "full" }) : "—"}
            </div>
          </div>
        </div>
      ) : null}

      <div>
        <Button
          disabled={saveMutation.isPending || !previewBody || preview == null}
          onClick={() => saveMutation.mutate()}
        >
          {saveMutation.isPending ? t("common.loading") : t("accountDetail.mortgagePayment.saveBtn")}
        </Button>
      </div>

      {formError ? (
        <p className="error" style={{ margin: 0 }}>
          {formError}
        </p>
      ) : null}
      {saved ? (
        <p className="muted" style={{ fontSize: "var(--font-size-prose)", margin: 0 }}>
          {t("accountDetail.mortgagePayment.saveSuccess")}
        </p>
      ) : null}
    </PageGridTile>
  );
}
