import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../cn";
import { formatF22Pesos, formatPesosPerDollar } from "../../formatNative";
import type { Dj1929BrokerComparison, Dj1929BrokerField, Dj1929BrokerRow } from "../../types";
import { TaxDetailList } from "./TaxSection";
import styles from "./TaxRows.module.css";

const brokerName = (slug: string) => slug.charAt(0).toUpperCase() + slug.slice(1);
const fieldOf = (row: Dj1929BrokerRow, field: Dj1929BrokerField["field"]) => row.fields.find((f) => f.field === field);

/** The broker's printed figure, then the app's at the broker's basis; amber when they differ. */
function FigureCell({ f }: { f: Dj1929BrokerField | undefined }) {
  const { t } = useTranslation();
  if (!f) return <>—</>;
  const pesos = (v: number | null) => (v == null ? "—" : formatF22Pesos(v));
  return (
    <span className={cn(f.differs && styles.warn)}>
      {pesos(f.informed)} <span className={styles.quiet}>({t("taxReturn.dj1929.brokers.app", { value: pesos(f.app_at_broker_basis) })})</span>
    </span>
  );
}

function RowName({ row }: { row: Dj1929BrokerRow }) {
  const { t } = useTranslation();
  const only = row.only === "file" ? t("taxReturn.dj1929.brokers.onlyFile") : row.only === "app" ? t("taxReturn.dj1929.brokers.onlyApp") : null;
  return (
    <>
      {row.name}
      {row.ticker ? <span className={styles.quiet}> · {row.ticker}</span> : null}
      {only ? <span className={styles.warn}> · {only}</span> : null}
    </>
  );
}

function BrokerRows({ rows, operation }: { rows: Dj1929BrokerRow[]; operation: 13 | 10 | 11 }) {
  const { t } = useTranslation();
  if (rows.length === 0) return null;
  const col = (key: Dj1929BrokerField["field"], header: string) => ({ key, header, cell: (r: Dj1929BrokerRow): ReactNode => <FigureCell f={fieldOf(r, key)} /> });
  const common = {
    rows,
    rowKey: (r: Dj1929BrokerRow) => `${r.operation}:${r.tax_id ?? ""}:${r.ticker ?? ""}:${r.only ?? ""}`,
    name: { header: t("taxReturn.dj1929.table.name"), cell: (r: Dj1929BrokerRow) => <RowName row={r} /> },
    rowClassName: (r: Dj1929BrokerRow) => (r.only != null || r.fields.some((f) => f.differs) ? styles.mismatch : undefined),
  };
  return operation === 13 ? (
    <TaxDetailList
      {...common}
      columns={[col("gains", t("taxReturn.dj1929.table.gains")), col("losses", t("taxReturn.dj1929.table.losses"))]}
      headline={col("value_dec31", t("taxReturn.dj1929.table.value"))}
    />
  ) : operation === 11 ? (
    <TaxDetailList {...common} columns={[]} headline={col("interest", t("taxReturn.dj1929.table.interest"))} />
  ) : (
    <TaxDetailList {...common} columns={[col("tax_paid", t("taxReturn.dj1929.table.taxPaid"))]} headline={col("dividends", t("taxReturn.dj1929.table.dividends"))} />
  );
}

function BrokerBlock({ b }: { b: Dj1929BrokerComparison }) {
  const { t } = useTranslation();
  const basis = b.rate && b.price_date
    ? t("taxReturn.dj1929.brokers.basisBoth", { rate_date: b.rate.date, rate: formatPesosPerDollar(b.rate.clp), price_date: b.price_date })
    : b.rate
      ? t("taxReturn.dj1929.brokers.basisRate", { date: b.rate.date, rate: formatPesosPerDollar(b.rate.clp) })
      : b.price_date
        ? t("taxReturn.dj1929.brokers.basisPrice", { date: b.price_date })
        : null;
  return (
    <>
      <h3 className={styles.estateClassHead}>
        {t("taxReturn.dj1929.brokers.heading", { broker: brokerName(b.broker), file: b.file_name, date: b.received_at.slice(0, 10) })}{" "}
        <span className={b.status === "differs" ? styles.bad : b.status === "agrees" ? styles.good : styles.quiet}>
          {b.status === "agrees" ? t("taxReturn.dj1929.brokers.agrees") : b.status === "differs" ? t("taxReturn.dj1929.brokers.differs") : t("taxReturn.dj1929.brokers.notCompared")}
        </span>
      </h3>
      {b.status === "not_compared" ? <p className={cn(styles.notice, styles.quiet)}>{t("taxReturn.dj1929.brokers.notComparedNote")}</p> : null}
      {basis ? <p className={cn(styles.notice, styles.quiet)}>{basis}</p> : null}
      {b.status !== "not_compared" ? (
        b.rows.length === 0 ? (
          <p className={cn(styles.notice, styles.quiet)}>{t("taxReturn.dj1929.brokers.noRows")}</p>
        ) : (
          <>
            <p className={cn(styles.notice, styles.quiet)}>{t("taxReturn.dj1929.brokers.figureHint")}</p>
            <BrokerRows rows={b.rows.filter((r) => r.operation === 13)} operation={13} />
            <BrokerRows rows={b.rows.filter((r) => r.operation === 10)} operation={10} />
            <BrokerRows rows={b.rows.filter((r) => r.operation === 11)} operation={11} />
          </>
        )
      ) : null}
    </>
  );
}

/** Each broker's own DJ 1929 file against the app's rows (server `dj1929/brokerCompare.ts`); the client only words it. */
export function Dj1929Brokers({ brokers }: { brokers: Dj1929BrokerComparison[] }) {
  const { t } = useTranslation();
  if (brokers.length === 0) return null;
  return (
    <>
      <h3 className={styles.estateClassHead}>{t("taxReturn.dj1929.brokers.title")}</h3>
      {brokers.map((b) => (
        <BrokerBlock key={`${b.broker}:${b.file_name}`} b={b} />
      ))}
    </>
  );
}
