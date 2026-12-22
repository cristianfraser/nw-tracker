import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { loadableClass } from "../ui/Loadable";
import { PageGridTile } from "../layout/PageGridTile";
import { useDisplayPreferences } from "../../context/DisplayPreferencesContext";
import { currencyFormatInfo, formatNumberInput, parseNumberInput } from "../../format";
import { useCreditCardConfig, usePatchCreditCardConfigMutation } from "../../queries/hooks";
import type { CcCupoEntry, CreditCardConfigPatchBody } from "../../types";
import { Button, Field, Input } from "@crfrsr/ui";
import {
  brokerageMovementFieldRowStyle,
} from "../panel/BrokerageMovementsSection";

type Props = {
  accountId: number;
};

/** Whole day of month 1–31; null when empty, undefined when out of range. */
function cycleDayFromInput(parsed: number | null): number | null | undefined {
  if (parsed == null) return null;
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 31) return undefined;
  return parsed;
}

/** Edit form for `credit_card_account_config` (cupo + billing cycle). */
export function CreditCardConfigSection({ accountId }: Props) {
  const { t } = useTranslation();
  const { decimalSeparator } = useDisplayPreferences();
  const { data, error } = useCreditCardConfig(String(accountId));
  const patchMutation = usePatchCreditCardConfigMutation(String(accountId));

  // One input per currency the config lists a cupo for (the issuer's currencies), by currency code.
  const [cupos, setCupos] = useState<Record<string, string>>({});
  const [cycleStart, setCycleStart] = useState("");
  const [cycleEnd, setCycleEnd] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const config = data?.config;

  // Prefills are written in the separator setting's convention, so a setting change re-derives them.
  useEffect(() => {
    if (!config) return;
    setCupos(Object.fromEntries(config.cupo.map((c) => [c.currency, c.value != null ? formatNumberInput(c.value) : ""])));
    setCycleStart(formatNumberInput(config.billing_cycle_start_day));
    setCycleEnd(
      config.billing_cycle_end_day != null ? formatNumberInput(config.billing_cycle_end_day) : ""
    );
  }, [config, decimalSeparator]);

  if (error instanceof Error) {
    return (
      <PageGridTile id="cc-config">
        <h2 className="flow-section-title">{t("accountDetail.creditCard.configTitle")}</h2>
        <p className="error">{error.message}</p>
      </PageGridTile>
    );
  }
  // The config is always present once loaded (the server defaults a missing row): `!config` only
  // means pending, so the form frames itself empty, dimmed and inert until it arrives.
  const pending = !config;
  const cupoCurrencies = config?.cupo.map((c) => c.currency) ?? [];

  const onSave = () => {
    setSaved(false);
    const cupoInputs = cupoCurrencies.map((currency) => parseNumberInput(cupos[currency] ?? ""));
    const [startInput, endInput] = [cycleStart, cycleEnd].map((raw) => parseNumberInput(raw));
    for (const input of [...cupoInputs, startInput!, endInput!]) {
      if (!input.ok) {
        setFormError(input.message);
        return;
      }
    }
    const cupo: CcCupoEntry[] = [];
    for (const [i, currency] of cupoCurrencies.entries()) {
      const input = cupoInputs[i]!;
      const value = input.ok ? input.value : null;
      // A currency counted in whole units takes no decimals.
      if (value != null && (value < 0 || (currencyFormatInfo(currency).minorDigits === 0 && !Number.isInteger(value)))) {
        setFormError(t("accountDetail.creditCard.configInvalidCupo"));
        return;
      }
      cupo.push({ currency, value });
    }
    const startValue = startInput!.ok ? startInput!.value : null;
    const endValue = endInput!.ok ? endInput!.value : null;
    const start = cycleDayFromInput(startValue);
    const end = cycleDayFromInput(endValue);
    if (start === undefined || start === null || end === undefined) {
      setFormError(t("accountDetail.creditCard.configInvalidCycleDay"));
      return;
    }
    setFormError(null);
    const body: CreditCardConfigPatchBody = {
      billing_cycle_start_day: start,
      billing_cycle_end_day: end,
      cupo,
    };
    patchMutation.mutate(body, {
      onSuccess: () => setSaved(true),
      onError: (err: Error) => setFormError(err.message),
    });
  };

  const onFieldChange = (setter: (v: string) => void) => (v: string) => {
    setter(v);
    setSaved(false);
    setFormError(null);
  };

  return (
    <PageGridTile id="cc-config" className={loadableClass(pending)} aria-busy={pending || undefined}>
      <h2 className="flow-section-title">{t("accountDetail.creditCard.configTitle")}</h2>
      {config?.card_last4 ? (
        <p className="muted" style={{ fontSize: "var(--font-size-prose)", margin: 0 }}>
          {t("accountDetail.creditCard.configCardLabel")} <span className="mono">·{config.card_last4}</span>
        </p>
      ) : null}

      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fill, minmax(min(100%, 9rem), 1fr))",
          gap: "var(--space-4) var(--space-6)",
          alignItems: "end",
        }}
      >
        {cupoCurrencies.map((currency) => (
          <Field key={currency} label={t("accountDetail.creditCard.configCupoLabel", { currency: currency.toUpperCase() })}>
            <Input
              type="text"
              inputMode="decimal"
              value={cupos[currency] ?? ""}
              disabled={pending}
              onChange={(e) => onFieldChange((v) => setCupos((prev) => ({ ...prev, [currency]: v })))(e.target.value)}
            />
          </Field>
        ))}
        <Field label={t("accountDetail.creditCard.configCycleStartLabel")}>
          <Input
            type="text"
            inputMode="numeric"
            value={cycleStart}
            disabled={pending}
            placeholder="21"
            onChange={(e) => onFieldChange(setCycleStart)(e.target.value)}
          />
        </Field>
        <Field label={t("accountDetail.creditCard.configCycleEndLabel")}>
          <Input
            type="text"
            inputMode="numeric"
            value={cycleEnd}
            disabled={pending}
            placeholder="20"
            onChange={(e) => onFieldChange(setCycleEnd)(e.target.value)}
          />
        </Field>
        {/* The action takes a line of its own: a label longer than one field's column must not push it past the tile. */}
        <div style={{ ...brokerageMovementFieldRowStyle(), gridColumn: "1 / -1", display: "flex" }}>
          <Button disabled={pending || patchMutation.isPending} onClick={onSave}>
            {patchMutation.isPending
              ? t("common.loading")
              : t("accountDetail.creditCard.configSaveBtn")}
          </Button>
        </div>
      </div>

      {formError ? (
        <p className="error" style={{ margin: 0 }}>
          {formError}
        </p>
      ) : null}
      {saved ? (
        <p className="muted" style={{ fontSize: "var(--font-size-prose)", margin: 0 }}>
          {t("accountDetail.creditCard.configSaved")}
        </p>
      ) : null}
    </PageGridTile>
  );
}
