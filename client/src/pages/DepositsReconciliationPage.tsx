import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { useHeldFlowsDepositsReconciliation } from "../queries/hooks";
import { PageGridTile } from "../components/layout/PageGridTile";
import { FlowMonthList, MonthRowDay } from "../components/flows/FlowMonthList";
import listStyles from "../components/flows/FlowMonthRows.module.css";
import { loadableClass } from "../components/ui/Loadable";
import { useDisplayPreferences } from "../context/DisplayPreferencesContext";
import { cn } from "../cn";
import { useTranslation, depositFlowCategoryLabel } from "../i18n";
import { formatFlowMoney } from "../flowsDisplay";
import { formatGroupedDecimal } from "../format";
import type {
  DepositBrokerLineReason,
  DepositManualAssertionRow,
  DepositReconciliationRow,
  DepositReconciliationSection,
  DepositReconciliationStatus,
  DepositRedemptionRow,
  DepositRedemptionStatus,
  DepositsReconciliationPayload,
} from "../types";
import type { DisplayUnit } from "../queries/keys";
import styles from "./DepositsReconciliationPage.module.css";

const DEPOSIT_SECTION_TITLE: Record<DepositReconciliationStatus, string> = {
  unlinked_for_person: "depositsReconciliation.sectionForPerson",
  unlinked_checking_present: "depositsReconciliation.sectionNeedsAttention",
  unlinked_no_checking_source: "depositsReconciliation.sectionNoCheckingSource",
  resolved_internal_transfer: "depositsReconciliation.sectionResolvedInternalTransfer",
  resolved_tax_refund: "depositsReconciliation.sectionResolvedTaxRefund",
  linked: "depositsReconciliation.sectionLinked",
};

const REDEMPTION_SECTION_TITLE: Record<DepositRedemptionStatus, string> = {
  unlinked_for_person: "depositsReconciliation.sectionForPerson",
  unlinked_checking_present: "depositsReconciliation.redemptionSectionNeedsAttention",
  unlinked_no_checking_source: "depositsReconciliation.redemptionSectionNoCheckingSource",
  resolved_internal_transfer: "depositsReconciliation.sectionResolvedInternalTransfer",
  linked: "depositsReconciliation.redemptionSectionLinked",
};

const BROKER_LINE_REASON: Record<DepositBrokerLineReason, string> = {
  waiting_for_person: "depositsReconciliation.openMirrors",
  no_matching_row: "depositsReconciliation.brokerLineNoMatchingRow",
  after_last_document: "depositsReconciliation.brokerLineAfterLast",
  before_first_document: "depositsReconciliation.brokerLineBeforeFirst",
};

const emptySection = <S extends string>(status: S) => ({ status, count: 0, total: 0, months: [] });

/**
 * The frame drawn while there is no payload to show: every heading with a zero total and no rows (a
 * guess at the shape, as `coldPageShape.ts` is). The sections follow the key order of the two title
 * maps above, which must stay the server's (`DEPOSIT_SECTION_ORDER` / `REDEMPTION_SECTION_ORDER`
 * in `flowsDepositsReconciliation.ts`), or the tiles swap places when the payload lands.
 */
const PLACEHOLDER: DepositsReconciliationPayload = {
  unit: "",
  deposits: {
    count: 0,
    total: 0,
    sections: (Object.keys(DEPOSIT_SECTION_TITLE) as DepositReconciliationStatus[]).map(emptySection),
    by_month: [],
  },
  redemptions: {
    count: 0,
    total: 0,
    sections: (Object.keys(REDEMPTION_SECTION_TITLE) as DepositRedemptionStatus[]).map(emptySection),
  },
  manual_assertions: { count: 0, total: 0, linked_count: 0, months: [] },
  broker_lines: { count: 0, months: [] },
  fx_conversion_error: false,
  fx_conversion_warnings: [],
};

/** An amount in the payload's unit; one with no rate on file reads «—». */
function money(v: number | null, unit: DisplayUnit): string {
  return v == null ? "—" : formatFlowMoney(v, unit);
}

/** A list's heading: its title, how many rows it holds and their total. */
function ListHeading({
  as: Heading,
  title,
  count,
  total,
  loading,
}: {
  as: "h3" | "h4";
  title: string;
  count?: number;
  total?: string;
  loading: boolean;
}) {
  const { t } = useTranslation();
  return (
    <Heading className={styles.heading}>
      <span>{title}</span>
      {count != null ? (
        <span className={loadableClass(loading, styles.count)}>
          <span aria-hidden="true">{formatGroupedDecimal(count, 0)}</span>
          <span className="visually-hidden">
            {count === 1
              ? t("depositsReconciliation.rowCountOne")
              : t("depositsReconciliation.rowCount", { count: formatGroupedDecimal(count, 0) })}
          </span>
        </span>
      ) : null}
      {total != null ? <span className={loadableClass(loading, cn("mono", styles.total))}>{total}</span> : null}
    </Heading>
  );
}

/** A deposit or a redemption: day, account with its category as a tag, amount. */
function movementRow(r: DepositReconciliationRow | DepositRedemptionRow, unit: DisplayUnit): ReactNode {
  return (
    <>
      <MonthRowDay ymd={r.occurred_on} />
      <span className={listStyles.account}>
        <Link to={`/account/${r.account_id}`}>{r.account_name}</Link>
        <span className={listStyles.chip}>{depositFlowCategoryLabel(r.category)}</span>
      </span>
      <span className={cn("mono", listStyles.num)}>{money(r.amount, unit)}</span>
    </>
  );
}

/**
 * One side's status sections, in the server's order: every status is a tile (title, count, total,
 * its months), an empty one reading zero, so the page keeps one layout from the placeholder on.
 */
function StatusSections<S extends DepositReconciliationStatus, R extends DepositReconciliationRow | DepositRedemptionRow>({
  idPrefix,
  sections,
  titleKeys,
  rowKey,
  unit,
  loading,
}: {
  idPrefix: string;
  sections: DepositReconciliationSection<S, R>[];
  titleKeys: Record<S, string>;
  rowKey: (row: R, index: number) => string | number;
  unit: DisplayUnit;
  loading: boolean;
}) {
  const { t } = useTranslation();
  return (
    <>
      {sections.map((s) => (
        <PageGridTile key={s.status} id={`${idPrefix}-${s.status}`}>
          <ListHeading
            as="h4"
            title={t(titleKeys[s.status])}
            count={s.count}
            total={money(s.total, unit)}
            loading={loading}
          />
          <FlowMonthList
            months={s.months}
            loading={loading}
            monthHeading="h5"
            monthTotal={(m) => money(m.total, unit)}
            rowKey={rowKey}
            renderRow={(r) => movementRow(r, unit)}
          />
          {s.status === "unlinked_for_person" && s.count > 0 ? (
            <p className={cn("muted", styles.note)}>
              <Link to="/panel/mirror-pairs">{t("depositsReconciliation.openMirrors")}</Link>
            </p>
          ) : null}
        </PageGridTile>
      ))}
    </>
  );
}

function manualAssertionNote(r: DepositManualAssertionRow, t: (k: string, o?: Record<string, unknown>) => string): string {
  const candidates =
    r.candidate_count === 0
      ? t("depositsReconciliation.assertedNoCandidate")
      : r.candidate_count === 1
        ? t("depositsReconciliation.assertedCandidatesOne")
        : t("depositsReconciliation.assertedCandidates", { count: r.candidate_count });
  return r.merchant ? `${r.merchant} · ${candidates}` : candidates;
}

/** The checking outflows marked as deposits that found no deposit, as the same list by month. */
function ManualAssertions({
  block,
  unit,
  loading,
}: {
  block: DepositsReconciliationPayload["manual_assertions"];
  unit: DisplayUnit;
  loading: boolean;
}) {
  const { t } = useTranslation();
  return (
    <PageGridTile id="asserted">
      <ListHeading
        as="h4"
        title={t("depositsReconciliation.assertedTitle")}
        count={block.count}
        total={money(block.total, unit)}
        loading={loading}
      />
      <FlowMonthList
        months={block.months}
        loading={loading}
        monthHeading="h5"
        monthTotal={(m) => money(m.total, unit)}
        rowKey={(r) => r.purchase_key}
        renderRow={(r) => (
          <>
            <MonthRowDay ymd={r.occurred_on} />
            <span className={listStyles.account}>
              <Link to={`/account/${r.account_id}`}>{r.account_name}</Link>
              <span className={listStyles.sub}>{manualAssertionNote(r, t)}</span>
            </span>
            <span className={cn("mono", listStyles.num)}>{money(r.amount, unit)}</span>
          </>
        )}
      />
      {block.linked_count > 0 ? (
        <p className={cn("muted", styles.note)}>
          {block.linked_count === 1
            ? t("depositsReconciliation.assertedLinkedSummaryOne")
            : t("depositsReconciliation.assertedLinkedSummary", { count: block.linked_count })}
        </p>
      ) : null}
    </PageGridTile>
  );
}

/** The bank lines that name a broker with no movement of it, each with the reason; credits and debits, so no totals. */
function BrokerLines({
  block,
  unit,
  loading,
}: {
  block: DepositsReconciliationPayload["broker_lines"];
  unit: DisplayUnit;
  loading: boolean;
}) {
  const { t } = useTranslation();
  return (
    <PageGridTile id="broker-lines">
      <ListHeading as="h3" title={t("depositsReconciliation.brokerLinesTitle")} count={block.count} loading={loading} />
      <p className={cn("muted", styles.intro)}>{t("depositsReconciliation.brokerLinesExplain")}</p>
      <FlowMonthList
        months={block.months}
        loading={loading}
        rowKey={(r) => r.movement_id}
        renderRow={(r) => (
          <>
            <MonthRowDay ymd={r.occurred_on} />
            <span className={listStyles.account}>
              <Link to={`/account/${r.account_id}`}>{r.account_name}</Link>
              <span className={listStyles.sub}>{r.description}</span>
              <span className={listStyles.sub}>
                {r.reason === "waiting_for_person" ? (
                  <Link to="/panel/mirror-pairs">{t(BROKER_LINE_REASON[r.reason])}</Link>
                ) : (
                  t(BROKER_LINE_REASON[r.reason])
                )}
              </span>
            </span>
            <span className={cn("mono", listStyles.num)}>{money(r.amount, unit)}</span>
          </>
        )}
      />
    </PageGridTile>
  );
}

/** «By month»: the same list, a month's rows being the statuses with deposits in it. */
function ByMonth({
  months,
  unit,
  loading,
}: {
  months: DepositsReconciliationPayload["deposits"]["by_month"];
  unit: DisplayUnit;
  loading: boolean;
}) {
  const { t } = useTranslation();
  return (
    <PageGridTile id="by-month">
      <ListHeading as="h4" title={t("depositsReconciliation.byMonth")} loading={loading} />
      <FlowMonthList
        months={months.map((m) => ({ month: m.month, total: m.total, rows: m.statuses }))}
        loading={loading}
        monthHeading="h5"
        monthTotal={(m) => money(m.total, unit)}
        rowKey={(r) => r.status}
        renderRow={(r) => (
          <>
            <span className={listStyles.span2}>{t(`depositsReconciliation.statusShort.${r.status}`)}</span>
            <span className={cn("mono", listStyles.num)}>{money(r.total, unit)}</span>
          </>
        )}
      />
    </PageGridTile>
  );
}

export function DepositsReconciliationPage() {
  const { t } = useTranslation();
  const { displayUnit } = useDisplayPreferences();
  // Held across a unit switch: its own tiles and figures, dimmed, in its own `unit`.
  const query = useHeldFlowsDepositsReconciliation("flows.depositsReconciliation", displayUnit);
  const { data, error } = query;
  const err = error instanceof Error ? error.message : error ? t("common.loadFailed") : null;

  if (err) {
    return <p className="error">{err}</p>;
  }

  // The placeholder frame (headings, zero totals, no rows) only while there is nothing to show.
  const loading = !data || query.loading;
  const page = data ?? PLACEHOLDER;
  const unit = data?.unit ?? displayUnit;
  const { manual_assertions: manual } = page;

  return (
    <>
      <h2 className="flow-section-title">{t("depositsReconciliation.title")}</h2>

      <div className={styles.side}>
        <PageGridTile id="deposits-head">
          <ListHeading
            as="h3"
            title={t("depositsReconciliation.depositsTitle")}
            total={money(page.deposits.total, unit)}
            loading={loading}
          />
        </PageGridTile>
        <StatusSections
          idPrefix="reconciliation"
          sections={page.deposits.sections}
          titleKeys={DEPOSIT_SECTION_TITLE}
          rowKey={(r) => r.movement_id}
          unit={unit}
          loading={loading}
        />
        {/* Every tile is drawn whatever the payload holds: an empty one reads zero, never vanishes. */}
        <ManualAssertions block={manual} unit={unit} loading={loading} />
        <ByMonth months={page.deposits.by_month} unit={unit} loading={loading} />
      </div>

      <div className={cn(styles.side, styles.sideEnd)}>
        <PageGridTile id="redemptions-head">
          <ListHeading
            as="h3"
            title={t("depositsReconciliation.redemptionsTitle")}
            total={money(page.redemptions.total, unit)}
            loading={loading}
          />
        </PageGridTile>
        <StatusSections
          idPrefix="redemption"
          sections={page.redemptions.sections}
          titleKeys={REDEMPTION_SECTION_TITLE}
          rowKey={(r, idx) => `${r.account_id}-${r.occurred_on}-${idx}`}
          unit={unit}
          loading={loading}
        />
      </div>

      <BrokerLines block={page.broker_lines} unit={unit} loading={loading} />
    </>
  );
}
