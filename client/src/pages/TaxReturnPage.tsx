import { useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { PageTitleRow } from "../components/layout/PageTitleRow";
import { Loadable } from "../components/ui/Loadable";
import { useTaxReturn, useTaxReturnYears, useUsTaxReturn } from "../queries/hooks";
import { F22ReturnSections } from "../components/tax/F22ReturnSections";
import { UsTaxReturnSections } from "../components/tax/UsTaxReturnSections";
import { UsEstateExposureSection } from "../components/tax/UsEstateExposureSection";
import { useChosenKeyView } from "../queries/chosenKeyView";
import { queryLoadError } from "../queries/pageShapeReady";
import formStyles from "../components/panel/PanelForm.module.css";
import styles from "../components/tax/TaxRows.module.css";
import { LoadError } from "../components/ui/LoadError";
import { PageGridTile } from "../components/layout/PageGridTile";
import { ApiStatusError } from "../api";

type Jurisdiction = "cl" | "us";

const JURISDICTIONS: readonly Jurisdiction[] = ["cl", "us"];

/**
 * Why a return could not be drafted. A refusal (409) says what to enter and where: its own words
 * stay in the body, also where the theme's error box would replace them with a general sentence.
 */
function ReturnLoadError({ error }: { error: unknown }) {
  const { t } = useTranslation();
  // Nothing to work a return from yet: the empty state other pages show, not an error.
  if (error instanceof ApiStatusError && error.missing) return <p className="muted">{t(error.missing.key, error.missing.params)}</p>;
  if (error instanceof ApiStatusError && error.status === 409) return <p className="error">{error.message}</p>;
  return <LoadError error={error} />;
}

/**
 * `/tax-return`: a tax year's return as figures first (filed, draft, difference, settlement), the
 * form's codes against their sources, and the detail behind them as folded sections. The year and,
 * for a year that also has a US return, the return (F22 / Form 1040) are picked in the header.
 * The picker and the switch read their own request, so a year that fails leaves them in place.
 */
export function TaxReturnPage() {
  const { t } = useTranslation();
  const [taxYear, setTaxYear] = useState<number | null>(null);
  const [chosenJurisdiction, setJurisdiction] = useState<Jurisdiction>("cl");
  const yearsQ = useTaxReturnYears();
  const years = yearsQ.data;
  const selectedTaxYear = taxYear ?? years?.default_tax_year;
  // First load, or the previous year's return held while the chosen year's loads.
  const { data, loading, error: clError } = useChosenKeyView(useTaxReturn(taxYear), taxYear);
  // The US return only exists for a year with a 1040; another year shows the F22.
  const usTaxYear = years?.years.find((y) => y.tax_year === selectedTaxYear)?.us_tax_year ?? null;
  const jurisdiction: Jurisdiction = usTaxYear != null ? chosenJurisdiction : "cl";
  const shownUsTaxYear = jurisdiction === "us" ? usTaxYear : null;
  const us = useChosenKeyView(useUsTaxReturn(shownUsTaxYear), shownUsTaxYear);
  const failure = jurisdiction === "us" ? us.error : clError;

  const controls: ReactNode = (
    <div className={formStyles.form}>
      <label className={formStyles.field}>
        <span className="muted">{t("taxReturn.taxYearLabel")}</span>
        <select value={selectedTaxYear ?? ""} disabled={loading || years == null} onChange={(e) => setTaxYear(Number(e.target.value))}>
          {(years?.years ?? []).map(({ tax_year: y }) => (
            <option key={y} value={y}>
              {t("taxReturn.taxYearOption", { year: y, income: y - 1 })}
            </option>
          ))}
        </select>
      </label>
      {/* Drawn for every year, so the header keeps its shape: «Form 1040» only for a year with one. */}
      <div className={styles.returnField}>
        <span className="muted" id="tax-return-switch">
          {t("taxReturn.us.tabsLabel")}
        </span>
        <div className={`surface-controls ${styles.returnSwitch}`}>
          <span className="surface-controls__set" role="group" aria-labelledby="tax-return-switch" data-page-tabs="">
            {JURISDICTIONS.map((j) => (
              <button
                key={j}
                type="button"
                className={j === jurisdiction ? "is-on" : undefined}
                aria-pressed={j === jurisdiction}
                disabled={loading || (j === "us" && usTaxYear == null)}
                onClick={() => setJurisdiction(j)}
              >
                {t(j === "cl" ? "taxReturn.us.tabChile" : "taxReturn.us.tabUs")}
              </button>
            ))}
          </span>
        </div>
      </div>
    </div>
  );

  return (
    <main>
      {/* The tab's title follows the h1: each return names its own form. */}
      <PageTitleRow title={t(jurisdiction === "us" ? "taxReturn.us.pageTitle" : "taxReturn.title")} />
      {queryLoadError(yearsQ) ? <LoadError error={yearsQ.error} /> : null}
      <Loadable loading={loading} className="page-grid">
        {failure ? (
          // No figures of a return that failed: the picker, the switch and what is missing.
          <PageGridTile id="tax-result">
            {controls}
            <div className={styles.refusal}>
              <ReturnLoadError error={failure} />
            </div>
          </PageGridTile>
        ) : jurisdiction === "us" ? (
          <UsTaxReturnSections data={us.data} loading={us.loading} controls={controls} />
        ) : (
          <F22ReturnSections data={data} loading={loading} controls={controls} />
        )}
      </Loadable>
      {/* Not a return's: mounted once, last, whatever the year or the return picked. */}
      <UsEstateExposureSection />
    </main>
  );
}
