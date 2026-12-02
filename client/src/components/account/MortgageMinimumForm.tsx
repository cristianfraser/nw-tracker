import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, Field, Input } from "@crfrsr/ui";
import { api } from "../../api";
import { formatNumberInput, parseNumberInputOrThrow } from "../../format";
import { invalidateResources, resources } from "../../queries/resources";
import { cn } from "../../cn";
import styles from "../../pages/AccountDetailPage.module.css";

/**
 * Corrects one stored cuota's minimum payment (`PATCH …/mortgage-payments/:cuota/minimum`); the
 * server splits a hand-logged cuota's principal again from it. Prefilled with the stored minimum.
 */
export function MortgageMinimumForm({
  accountId,
  cuota,
  minLoan,
  loanCurrency,
  onDone,
}: {
  accountId: number;
  cuota: string;
  minLoan: number | null;
  loanCurrency: string;
  onDone: () => void;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [text, setText] = useState(() => (minLoan != null ? formatNumberInput(minLoan) : ""));
  const [error, setError] = useState<string | null>(null);

  const save = useMutation({
    mutationFn: () => {
      const min = parseNumberInputOrThrow(text);
      if (min == null || !(min > 0)) throw new Error(t("common.numberInvalid"));
      return api.editMortgageMinimum(accountId, cuota, { min_loan: min });
    },
    onSuccess: async () => {
      setError(null);
      await invalidateResources(queryClient, resources.accountPage(accountId), resources.dashboardAndNav());
      onDone();
    },
    onError: (e: Error) => setError(e.message),
  });

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate();
      }}
    >
      <p className="muted">{t("accountDetail.depto.editMinimumHint")}</p>
      <Field label={t("accountDetail.depto.editMinimumLabel", { currency: loanCurrency.toUpperCase() })}>
        <Input value={text} onChange={(e) => setText(e.target.value)} inputMode="decimal" autoFocus />
      </Field>
      {error ? (
        <p className={cn("error", styles.errorText)} style={{ margin: 0 }}>
          {error}
        </p>
      ) : null}
      <Button type="submit" disabled={save.isPending}>
        {t("accountDetail.depto.editMinimumSave")}
      </Button>
    </form>
  );
}
