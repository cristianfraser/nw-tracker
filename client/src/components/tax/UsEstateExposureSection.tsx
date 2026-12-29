import type { CSSProperties } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { ApiStatusError } from "../../api";
import { cn } from "../../cn";
import { formatPct } from "../../format";
import { formatUsEstateDollars } from "../../formatNative";
import { useUsEstateExposure } from "../../queries/hooks";
import { queryLoadError, queryShowsLoading } from "../../queries/pageShapeReady";
import type { UsEstateExposureClass, UsEstateExposureReason, UsEstateExposureResponse, UsEstateExposureRow } from "../../types";
import { PageGridTile } from "../layout/PageGridTile";
import { loadableClass } from "../ui/Loadable";
import { LoadError } from "../ui/LoadError";
import { TaxDetailList, TaxSection } from "./TaxSection";
import { countLabel } from "./taxCount";
import styles from "./TaxRows.module.css";

/** Literal keys, so the key-integrity test sees each one. */
const REASON_KEY: Record<UsEstateExposureReason, string> = {
  us_issuer: "taxReturn.estate.reasons.us_issuer",
  money_market_fund: "taxReturn.estate.reasons.money_market_fund",
  option_contract: "taxReturn.estate.reasons.option_contract",
  broker_cash: "taxReturn.estate.reasons.broker_cash",
  cash_holder_unknown: "taxReturn.estate.reasons.cash_holder_unknown",
  foreign_issuer: "taxReturn.estate.reasons.foreign_issuer",
  foreign_issuer_us_isin: "taxReturn.estate.reasons.foreign_issuer_us_isin",
  us_bank_deposit: "taxReturn.estate.reasons.us_bank_deposit",
  foreign_bank_deposit: "taxReturn.estate.reasons.foreign_bank_deposit",
  short_option: "taxReturn.estate.reasons.short_option",
};

/** The reason in words; a foreign issuer behind a US ISIN names its country when the SEC states one. */
function reasonText(t: TFunction, r: UsEstateExposureRow): string {
  if (r.reason === "foreign_issuer_us_isin" && r.issuer_country != null) {
    return t("taxReturn.estate.reasons.foreign_issuer_us_isin_in", { country: r.issuer_country });
  }
  return t(REASON_KEY[r.reason]);
}

const CLASS_TITLE_KEY: Record<UsEstateExposureClass, string> = {
  counted: "taxReturn.estate.classes.counted",
  ambiguous: "taxReturn.estate.classes.ambiguous",
  excluded: "taxReturn.estate.classes.excluded",
};

const CLASSES: readonly UsEstateExposureClass[] = ["counted", "ambiguous", "excluded"];

/** A share of the threshold drawn on the bar: at most the whole bar. */
const barShare = (share: number) => `${Math.max(0, Math.min(1, share)) * 100}%`;

function summaryOf(t: TFunction, data: UsEstateExposureResponse | undefined, failed: boolean) {
  if (failed) return <span className={styles.bad}>{t("taxReturn.estate.summaryFailed")}</span>;
  if (!data) return null;
  if (!data.totals) return t("taxReturn.estate.summaryUsDomicile");
  const text = t("taxReturn.estate.summary", {
    counted: formatUsEstateDollars(data.totals.counted),
    threshold: formatUsEstateDollars(data.filing_threshold),
  });
  return data.totals.over_threshold_counted ? <span className={styles.bad}>{text}</span> : <b>{text}</b>;
}

function ExposureRows({ rows }: { rows: readonly UsEstateExposureRow[] }) {
  const { t } = useTranslation();
  return (
    <TaxDetailList
      rows={rows}
      rowKey={(r) => r.account_id}
      lead={{ header: t("taxReturn.estate.table.symbol"), cell: (r) => r.symbol ?? t("taxReturn.estate.cash") }}
      name={{ header: t("taxReturn.estate.table.account"), cell: (r) => r.account_name }}
      columns={[
        { key: "reason", header: t("taxReturn.estate.table.reason"), text: true, wrap: true, cell: (r) => reasonText(t, r) },
        { key: "isin", header: t("taxReturn.estate.table.isin"), text: true, cell: (r) => r.isin ?? "—" },
      ]}
      headline={{ key: "value", header: t("taxReturn.estate.table.value"), cell: (r) => formatUsEstateDollars(r.value) }}
    />
  );
}

function ExposureBody({ data }: { data: UsEstateExposureResponse }) {
  const { t } = useTranslation();
  const totals = data.totals;
  if (!totals) {
    return (
      <p className={styles.notice}>
        {t("taxReturn.estate.usDomicile", { since: data.residency.since ?? "" })}
      </p>
    );
  }
  const threshold = formatUsEstateDollars(data.filing_threshold);
  return (
    <>
      <p className={styles.notice}>
        {t("taxReturn.estate.intro", { threshold, credit: formatUsEstateDollars(data.unified_credit), date: data.as_of_date })}
      </p>
      <div
        className={styles.estateBar}
        role="img"
        aria-label={t("taxReturn.estate.barLabel", {
          counted: formatUsEstateDollars(totals.counted),
          withAmbiguous: formatUsEstateDollars(totals.counted_with_ambiguous),
          threshold,
        })}
        style={
          {
            "--estate-counted": barShare(totals.threshold_share_counted),
            "--estate-ambiguous": barShare(totals.threshold_share_with_ambiguous),
          } as CSSProperties
        }
      >
        <span className={styles.estateAmbiguous} />
        <span className={cn(styles.estateCounted, totals.over_threshold_counted && styles.estateOver)} />
      </div>
      <dl className={styles.pairs}>
        <dt>{t("taxReturn.estate.figures.counted")}</dt>
        <dd className={styles.num}>
          {formatUsEstateDollars(totals.counted)} · {formatPct(totals.threshold_share_counted * 100, 0)}
        </dd>
        <dt>{t("taxReturn.estate.figures.withAmbiguous")}</dt>
        <dd className={styles.num}>
          {formatUsEstateDollars(totals.counted_with_ambiguous)} · {formatPct(totals.threshold_share_with_ambiguous * 100, 0)}
        </dd>
        <dt>{t("taxReturn.estate.figures.taxCounted")}</dt>
        <dd className={cn(styles.num, totals.tax_counted > 0 && styles.bad)}>{formatUsEstateDollars(totals.tax_counted)}</dd>
        <dt>{t("taxReturn.estate.figures.taxWithAmbiguous")}</dt>
        <dd className={cn(styles.num, totals.tax_with_ambiguous > 0 && styles.bad)}>{formatUsEstateDollars(totals.tax_with_ambiguous)}</dd>
      </dl>
      {CLASSES.map((cls) => {
        const rows = data.rows.filter((r) => r.class === cls);
        if (rows.length === 0) return null;
        return (
          <section key={cls}>
            <h3 className={styles.estateClassHead}>
              {t(CLASS_TITLE_KEY[cls])} · {countLabel(t, "taxReturn.count.lines", "taxReturn.count.linesOne", totals.counts[cls])}
            </h3>
            <ExposureRows rows={rows} />
          </section>
        );
      })}
      <p className={cn(styles.notice, styles.quiet)}>{t("taxReturn.estate.foreignIssuers")}</p>
      <p className={cn(styles.notice, styles.quiet)}>{t("taxReturn.estate.notModelled")}</p>
      <p className={cn(styles.notice, styles.quiet)}>{t("taxReturn.estate.notAdvice")}</p>
    </>
  );
}

/**
 * The US estate-tax exposure meter, folded, the page's last tile whatever the year or return: what
 * a US estate tax would reach if the person died today as a nonresident not a citizen
 * (server `usEstateExposure.ts`). One rendering at every width (`TaxDetailList`).
 */
export function UsEstateExposureSection() {
  const { t } = useTranslation();
  const q = useUsEstateExposure();
  const error = queryLoadError(q);
  const missing = error instanceof ApiStatusError && error.missing != null;
  const data = error ? undefined : q.data;
  return (
    <PageGridTile id="us-estate" className={loadableClass(queryShowsLoading(q))}>
      <TaxSection id="us-estate" title={t("taxReturn.estate.title")} summary={summaryOf(t, data, error != null && !missing)}>
        {missing ? <LoadError error={error} /> : error ? <p className="error">{(error as Error).message}</p> : data ? <ExposureBody data={data} /> : null}
      </TaxSection>
    </PageGridTile>
  );
}
