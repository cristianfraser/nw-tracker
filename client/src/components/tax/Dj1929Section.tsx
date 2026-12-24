import { YearEndObservadoWarning } from "../rates/YearEndObservadoWarning";
import { useState } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { cn } from "../../cn";
import { downloadFile } from "../../downloadFile";
import { formatInstrumentUnits } from "../../format";
import { formatF22Pesos, formatPesosPerDollar, formatTaxDocumentDollars } from "../../formatNative";
import { useDj1929 } from "../../queries/hooks";
import { queryLoadError } from "../../queries/pageShapeReady";
import type { Dj1929AssetRow, Dj1929DividendRow, Dj1929InterestRow, Dj1929Payload, Dj1929ProblemCode } from "../../types";
import { Button } from "@crfrsr/ui";
import { Dj1929Brokers } from "./Dj1929Brokers";
import { TaxDetailList, TaxSection } from "./TaxSection";
import { countLabel } from "./taxCount";
import styles from "./TaxRows.module.css";

/** Literal keys, so the key-integrity test sees each one. */
const PROBLEM_KEY: Record<Dj1929ProblemCode, string> = {
  dividend_instrument_missing: "taxReturn.dj1929.problems.dividend_instrument_missing",
  dividend_detail_pending: "taxReturn.dj1929.problems.dividend_detail_pending",
  isin_missing: "taxReturn.dj1929.problems.isin_missing",
  name_missing: "taxReturn.dj1929.problems.name_missing",
  issuer_missing: "taxReturn.dj1929.problems.issuer_missing",
  interest_payer_missing: "taxReturn.dj1929.problems.interest_payer_missing",
};

type Dj1929Row = Dj1929AssetRow | Dj1929DividendRow | Dj1929InterestRow;
const isAsset = (r: Dj1929Row): r is Dj1929AssetRow => r.operation === 13;
const isDividend = (r: Dj1929Row): r is Dj1929DividendRow => r.operation === 10;
const isInterest = (r: Dj1929Row): r is Dj1929InterestRow => r.operation === 11;

function summaryOf(t: TFunction, data: Dj1929Payload | undefined, failed: boolean) {
  if (failed) return <span className={styles.bad}>{t("taxReturn.dj1929.summaryFailed")}</span>;
  if (!data) return null;
  if (data.status === "blocked") return <span className={styles.bad}>{t("taxReturn.dj1929.summaryBlocked")}</span>;
  if (data.status !== "built") return t("taxReturn.dj1929.summaryNotRequired");
  const assets = data.rows.filter(isAsset);
  const differs = data.brokers.some((b) => b.status === "differs");
  const differsMark = differs ? <span className={styles.bad}> · {t("taxReturn.dj1929.brokers.summaryDiffers")}</span> : null;
  if (data.totals == null || data.rows.length === 0) {
    return (
      <>
        {t("taxReturn.dj1929.summaryNone")}
        {differsMark}
      </>
    );
  }
  const interestMark =
    data.totals.interest_clp > 0 ? (assets.length > 0 ? " · " : "") + t("taxReturn.dj1929.summaryInterest", { value: formatF22Pesos(data.totals.interest_clp) }) : "";
  return (
    <>
      <b>
        {assets.length > 0
          ? t("taxReturn.dj1929.summary", {
              rows: countLabel(t, "taxReturn.count.securities", "taxReturn.count.securitiesOne", assets.length),
              value: formatF22Pesos(data.totals.value_dec31_clp),
            })
          : null}
        {interestMark}
      </b>
      {differsMark}
    </>
  );
}

function DownloadButton({ taxYear }: { taxYear: number }) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const onClick = async () => {
    setBusy(true);
    setError(null);
    try {
      await downloadFile(`/api/tax-return/dj1929.csv?tax_year=${taxYear}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <p>
        <Button variant="secondary" disabled={busy} onClick={() => void onClick()}>
          {t("taxReturn.dj1929.download")}
        </Button>
      </p>
      {error ? <p className="error">{t("taxReturn.dj1929.downloadFailed", { message: error })}</p> : null}
    </>
  );
}

function Dj1929Body({ data }: { data: Dj1929Payload }) {
  const { t } = useTranslation();
  if (data.status === "not_required") return <p className={styles.notice}>{t("taxReturn.dj1929.nonresident")}</p>;
  if (data.status === "not_built") return <p className={styles.notice}>{t("taxReturn.dj1929.departureYear")}</p>;
  if (data.status === "blocked") {
    return (
      <>
        <p className={styles.notice}>{t("taxReturn.dj1929.blockedIntro")}</p>
        <ul>
          {data.problems.map((p) => (
            <li key={p.code} className={styles.bad}>
              {t(PROBLEM_KEY[p.code], { tickers: p.tickers.join(", ") })}
            </li>
          ))}
        </ul>
        <Dj1929Brokers brokers={data.brokers} />
      </>
    );
  }
  const assets = data.rows.filter(isAsset);
  const dividends = data.rows.filter(isDividend);
  const interest = data.rows.filter(isInterest);
  return (
    <>
      <p className={styles.notice}>
        {t("taxReturn.dj1929.intro", { date: data.valued_on ?? "", rate: formatPesosPerDollar(data.year_end_observado) })}
      </p>
      {data.provisional ? <p className={styles.notice}>{t("taxReturn.dj1929.provisional")}</p> : null}
      <YearEndObservadoWarning substitutions={data.year_end_observado_substitution ? [data.year_end_observado_substitution] : []} />
      {assets.length === 0 ? (
        data.rows.length === 0 ? <p className={styles.notice}>{t("taxReturn.dj1929.empty", { year: data.income_year })}</p> : null
      ) : (
        <>
          <h3 className={styles.estateClassHead}>{t("taxReturn.dj1929.assetsTitle")}</h3>
          <TaxDetailList
            rows={assets}
            rowKey={(r) => r.ticker}
            lead={{ header: t("taxReturn.dj1929.table.ticker"), cell: (r) => r.ticker }}
            name={{ header: t("taxReturn.dj1929.table.name"), cell: (r) => r.name }}
            columns={[
              { key: "tax_id", header: t("taxReturn.dj1929.table.taxId"), text: true, cell: (r) => r.tax_id },
              { key: "units", header: t("taxReturn.dj1929.table.units"), cell: (r) => formatInstrumentUnits(r.units, "shares") },
              { key: "gains", header: t("taxReturn.dj1929.table.gains"), cell: (r) => formatF22Pesos(r.gains_clp) },
              { key: "losses", header: t("taxReturn.dj1929.table.losses"), cell: (r) => formatF22Pesos(r.losses_clp) },
            ]}
            headline={{ key: "value", header: t("taxReturn.dj1929.table.value"), cell: (r) => formatF22Pesos(r.value_dec31_clp) }}
          />
        </>
      )}
      {dividends.length > 0 ? (
        <>
          <h3 className={styles.estateClassHead}>{t("taxReturn.dj1929.dividendsTitle")}</h3>
          <TaxDetailList
            rows={dividends}
            rowKey={(r) => r.ticker}
            lead={{ header: t("taxReturn.dj1929.table.ticker"), cell: (r) => r.ticker }}
            name={{ header: t("taxReturn.dj1929.table.name"), cell: (r) => r.name }}
            columns={[
              { key: "issuer", header: t("taxReturn.dj1929.table.issuer"), text: true, wrap: true, cell: (r) => `${r.domicile} · ${r.city}` },
              { key: "tax_paid", header: t("taxReturn.dj1929.table.taxPaid"), cell: (r) => formatF22Pesos(r.tax_paid_clp) },
            ]}
            headline={{ key: "dividends", header: t("taxReturn.dj1929.table.dividends"), cell: (r) => formatF22Pesos(r.dividends_clp) }}
          />
        </>
      ) : null}
      {interest.length > 0 ? (
        <>
          <h3 className={styles.estateClassHead}>{t("taxReturn.dj1929.interestTitle")}</h3>
          <TaxDetailList
            rows={interest}
            rowKey={(r) => r.payer_key}
            name={{ header: t("taxReturn.dj1929.table.payer"), cell: (r) => r.name }}
            columns={[
              { key: "tax_id", header: t("taxReturn.dj1929.table.payerTaxId"), text: true, cell: (r) => r.tax_id ?? "—" },
              { key: "country", header: t("taxReturn.dj1929.table.country"), text: true, cell: (r) => r.country },
              { key: "interest_usd", header: t("taxReturn.dj1929.table.interestUsd"), cell: (r) => formatTaxDocumentDollars(r.interest_usd) },
            ]}
            headline={{ key: "interest", header: t("taxReturn.dj1929.table.interest"), cell: (r) => formatF22Pesos(r.interest_clp) }}
          />
        </>
      ) : null}
      <Dj1929Brokers brokers={data.brokers} />
      {!data.provisional && data.rows.length > 0 ? <DownloadButton taxYear={data.tax_year} /> : null}
      <p className={cn(styles.notice, styles.quiet)}>{t("taxReturn.dj1929.notModelled")}</p>
    </>
  );
}

/**
 * The DJ 1929's Sección B for the year (server `dj1929/build.ts`), folded, the F22's last section:
 * its own query, so a missing ISIN or issuer address is said here and never breaks the return.
 */
export function Dj1929Section({ taxYear }: { taxYear: number }) {
  const { t } = useTranslation();
  const q = useDj1929(taxYear);
  const error = queryLoadError(q);
  const data = error ? undefined : q.data;
  return (
    <TaxSection id="dj1929" title={t("taxReturn.dj1929.title")} summary={summaryOf(t, data, error != null)}>
      {error ? <p className="error">{(error as Error).message}</p> : data ? <Dj1929Body data={data} /> : null}
    </TaxSection>
  );
}
