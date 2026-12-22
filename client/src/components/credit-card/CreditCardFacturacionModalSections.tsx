import { useTranslation } from "../../i18n";
import type { CcExpenseCategoryDto, FacturacionLineTotals } from "../../types";
import { CreditCardExpenseLinesTable } from "./CreditCardExpenseLinesTable";
import type { FacturacionModalBucket } from "./buildFacturacionModalBucket";
import { isFacturacionModalBucketEmpty } from "./buildFacturacionModalBucket";
import { formatMoney } from "../../format";

export function CreditCardFacturacionModalSections({
  bucket,
  totals,
  categories,
  unit,
}: {
  bucket: FacturacionModalBucket;
  /** The server's section totals, in the card's billing frame (`facturacion_totals`). */
  totals: FacturacionLineTotals;
  categories: readonly CcExpenseCategoryDto[];
  /** The unit the facturación's lines were requested in (the shown payload's). */
  unit: string;
}) {
  const { t } = useTranslation();

  if (isFacturacionModalBucketEmpty(bucket)) {
    return <p className="muted">{t("expenses.creditCard.monthModalEmpty")}</p>;
  }

  return (
    <>
      <h3 style={{ marginBottom: "var(--space-3)" }}>
        {t("expenses.creditCard.modalSectionGastos")}
        {bucket.gastos.length > 0 ? (
          <span className="muted mono" style={{ fontSize: "var(--font-size-prose)", marginLeft: "var(--space-4)" }}>
            {formatMoney(totals.gastos)}
          </span>
        ) : null}
      </h3>
      <CreditCardExpenseLinesTable
        unit={unit}
        lines={bucket.gastos}
        categories={categories}
        emptyLabel={t("expenses.creditCard.modalSectionEmpty")}
        showCategoryControls
      />

      <h3 style={{ margin: "var(--space-8) 0 var(--space-3)" }}>
        {t("accountDetail.creditCard.facturacionModalSectionFinancing")}
        {bucket.costeFinanciero.length > 0 ? (
          <span className="muted mono" style={{ fontSize: "var(--font-size-prose)", marginLeft: "var(--space-4)" }}>
            {formatMoney(totals.financing_cost)}
          </span>
        ) : null}
      </h3>
      <CreditCardExpenseLinesTable
        unit={unit}
        lines={bucket.costeFinanciero}
        categories={categories}
        emptyLabel={t("expenses.creditCard.modalSectionEmpty")}
        showCategoryControls
      />

      <h3 style={{ margin: "var(--space-8) 0 var(--space-3)" }}>
        {t("expenses.creditCard.modalSectionAbonos")}
        {bucket.abonos.length > 0 ? (
          <span className="muted mono" style={{ fontSize: "var(--font-size-prose)", marginLeft: "var(--space-4)" }}>
            {formatMoney(totals.abonos)}
          </span>
        ) : null}
      </h3>
      <CreditCardExpenseLinesTable
        unit={unit}
        lines={bucket.abonos}
        categories={categories}
        emptyLabel={t("expenses.creditCard.modalSectionEmpty")}
        showCategoryControls
      />
    </>
  );
}
