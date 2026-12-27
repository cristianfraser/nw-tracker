import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { formatMoney } from "../../format";
import type { TaxReturnResponse } from "../../types";
import type { TaxFact } from "./TaxHeader";
import { TaxDetailList, TaxSection } from "./TaxSection";
import { countLabel } from "./taxCount";
import styles from "./TaxRows.module.css";

type MissingDividends = TaxReturnResponse["missing_dividends"];

/** The header's red fact of a year whose figures lack a dividend (either return); none when none is known. */
export function missingDividendFacts(t: TFunction, dividends: MissingDividends): TaxFact[] {
  if (dividends.length === 0) return [];
  return [{ key: "missingDividends", tone: "bad", value: countLabel(t, "taxReturn.missingDividends.fact", "taxReturn.missingDividends.factOne", dividends.length) }];
}

/** Which dividends the year's figures lack: printed by a broker's document, with no record in the ledger. */
export function MissingDividendsSection({ dividends }: { dividends: MissingDividends }) {
  const { t } = useTranslation();
  if (dividends.length === 0) return null;
  return (
    <TaxSection
      id="missing-dividends"
      title={t("taxReturn.missingDividends.title")}
      summary={<span className={styles.bad}>{countLabel(t, "taxReturn.count.lines", "taxReturn.count.linesOne", dividends.length)}</span>}
    >
      <p className="muted">{t("taxReturn.missingDividends.explain")}</p>
      <TaxDetailList
        rows={dividends}
        rowKey={(d) => `${d.date}|${d.ticker}|${d.net}`}
        lead={{ header: t("taxReturn.missingDividends.date"), cell: (d) => d.date }}
        name={{ header: t("taxReturn.missingDividends.ticker"), cell: (d) => d.ticker }}
        columns={[]}
        headline={{ key: "net", header: t("taxReturn.missingDividends.net"), cell: (d) => formatMoney({ value: d.net, currency: d.currency }) }}
      />
    </TaxSection>
  );
}
