import { cn } from "../../cn";
import { useTranslation } from "../../i18n";
import { PageTitleRow, PageTitleSecondary, PageTitleValue } from "../layout/PageTitleRow";
import { loadableClass } from "../ui/Loadable";
import { ExportToolbarButton } from "../export/ExportModal";
import type { DeptoGlanceDto, DeptoGlanceHeaderDto } from "../../types";
import { pct1, pct1Signed, signedMoney, toneOf } from "./deptoFormat";
import styles from "./Depto.module.css";
import { formatCurrency, formatMoney } from "../../format";

const BLANK = " ";

/** A share as a percent: signed only when negative («1,2%», «−0,8%»). */
function pctLoose(share: number): string {
  return share < 0 ? pct1Signed(share) : pct1(share);
}

/**
 * The head both depto pages share: the account's name, the hero in the loan currency with its
 * display-unit value beside it (none when the unit is the loan currency), and the día / mes / año /
 * total strip (the property's P/L, the mortgage's financing cost) with «exportar». `glance`
 * undefined while the bundle is pending (blank figures at the loaded height).
 */
export function DeptoHeader({
  title,
  glance,
  exportPath,
  loading,
}: {
  title: string;
  glance: DeptoGlanceDto | undefined;
  exportPath: string;
  loading: boolean;
}) {
  const header = glance?.header;
  return (
    <DeptoHeaderView
      title={title}
      figures={
        header && glance
          ? {
              unit: glance.unit,
              hero: formatCurrency(header.hero_loan, glance.loan_currency),
              secondary: header.hero != null ? formatMoney({ value: header.hero, currency: glance.unit }) : null,
              strip: header.strip,
            }
          : undefined
      }
      exportPath={exportPath}
      loading={loading}
    />
  );
}

/**
 * The depto header's frame over figures already picked: the hero as text (the caller formats it in
 * its currency), an optional quieter figure beside it, an optional line under both, the strip in `unit`. The property and mortgage pages, and
 * the real-estate group page (its hero the properties' net equity in the unit).
 */
export function DeptoHeaderView({
  title,
  figures,
  hasSub = false,
  exportPath,
  loading,
}: {
  title: string;
  figures: { unit: string; hero: string; secondary?: string | null; sub?: string; strip: DeptoGlanceHeaderDto["strip"] } | undefined;
  /** The figures will carry a `sub` line: it keeps its place, blank, while they are pending. */
  hasSub?: boolean;
  /** Undefined until the page knows what it exports: no «exportar» yet. */
  exportPath: string | undefined;
  loading: boolean;
}) {
  const { t } = useTranslation();
  const header = figures;
  const unit = figures?.unit;
  const cells: { key: string; label: string; value: number | null | undefined; pct: number | null | undefined }[] = [
    { key: "day", label: t("accountDetail.depto.day"), value: header?.strip.day, pct: null },
    { key: "month", label: t("accountDetail.depto.month"), value: header?.strip.month, pct: null },
    { key: "year", label: t("accountDetail.depto.year"), value: header?.strip.year, pct: header?.strip.year_pct },
    { key: "total", label: t("accountDetail.depto.total"), value: header?.strip.total, pct: header?.strip.total_pct },
  ];
  return (
    <PageTitleRow
      title={title}
      loading={loading}
      className={exportPath ? styles.headExport : undefined}
      figures={
        <>
          <PageTitleValue>{header ? header.hero : BLANK}</PageTitleValue>
          {header?.secondary ? <PageTitleSecondary>{header.secondary}</PageTitleSecondary> : null}
        </>
      }
      sub={header ? header.sub : hasSub ? BLANK : undefined}
      aside={
        <div className={cn("mono", styles.strip)}>
          {cells.map((c) => (
            <div key={c.key} className={loadableClass(loading)}>
              <em>{c.label}</em>
              <span>
                {c.value != null && unit ? (
                  <span className={styles[toneOf(c.value) ?? "muted"]}>{signedMoney(c.value, unit)}</span>
                ) : (
                  BLANK
                )}
                {c.pct != null ? <span className={styles.muted}> {pctLoose(c.pct)}</span> : null}
              </span>
            </div>
          ))}
          {exportPath ? (
            <div className={styles.exp} data-command-row="">
              <ExportToolbarButton exportPath={exportPath} triggerClassName={styles.lnk} />
            </div>
          ) : null}
        </div>
      }
    />
  );
}
