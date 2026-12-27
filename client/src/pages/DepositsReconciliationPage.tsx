import { useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Button } from "@crfrsr/ui";
import { api } from "../api";
import { ConfirmDialog } from "../components/ui/ConfirmDialog";
import { invalidateResources, resources } from "../queries/resources";
import { useCashDepositSearch, useHeldFlowsDepositsReconciliation } from "../queries/hooks";
import { PageGridTile } from "../components/layout/PageGridTile";
import { FlowMonthList, MonthRowDay } from "../components/flows/FlowMonthList";
import { OutsideDepositAnswer, OutsideDepositsBar, useOutsideDeposits } from "../components/flows/OutsideDeposits";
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
  DepositReturnCreditRow,
  DepositSentBackWireRow,
  DepositUntotalledList,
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
  resolved_outside_deposit: "depositsReconciliation.sectionResolvedOutsideDeposit",
  linked: "depositsReconciliation.sectionLinked",
};

const REDEMPTION_SECTION_TITLE: Record<DepositRedemptionStatus, string> = {
  unlinked_for_person: "depositsReconciliation.sectionForPerson",
  unlinked_checking_present: "depositsReconciliation.redemptionSectionNeedsAttention",
  unlinked_no_checking_source: "depositsReconciliation.redemptionSectionNoCheckingSource",
  resolved_internal_transfer: "depositsReconciliation.sectionResolvedInternalTransfer",
  taken_in_cash: "depositsReconciliation.redemptionSectionTakenInCash",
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
  sent_back_wires: { waiting: { count: 0, months: [] }, confirmed: { count: 0, months: [] } },
  own_transfers: { count: 0, months: [] },
  fx_conversion_error: false,
  fx_conversion_warnings: [],
};

/** An amount in the payload's unit; one with no rate on file reads «—». */
function money(v: number | null, unit: DisplayUnit): string {
  return v == null ? "—" : formatFlowMoney(v, unit);
}

type AskedKind = "confirm" | "cash" | "removeCash" | "undo" | "line";

const ASKED_TITLE: Record<AskedKind, string> = {
  confirm: "depositsReconciliation.confirmReturnTitle",
  cash: "depositsReconciliation.cashTitle",
  removeCash: "depositsReconciliation.cashTitle",
  undo: "depositsReconciliation.undoReturnTitle",
  line: "depositsReconciliation.confirmLineTitle",
};

const ASKED_CONFIRM: Record<AskedKind, string> = {
  confirm: "depositsReconciliation.confirmReturn",
  cash: "depositsReconciliation.confirmReturn",
  removeCash: "depositsReconciliation.cashRemoveDeposit",
  undo: "depositsReconciliation.undoReturn",
  line: "depositsReconciliation.confirmReturn",
};

/** The question before an answer is written: what changes in income and expenses. */
function askedMessage(kind: AskedKind, row: AskedRow, credits: number): string {
  if (kind === "line") return "depositsReconciliation.confirmLineMessage";
  if (kind === "removeCash") return "depositsReconciliation.cashRemoveMessage";
  if (kind === "cash" && "taken_in_cash" in row && row.taken_in_cash) return "depositsReconciliation.cashAddMessage";
  if (kind === "cash") return credits > 0 ? "depositsReconciliation.cashDepositedMessage" : "depositsReconciliation.cashSpentMessage";
  if (kind === "confirm") return "depositsReconciliation.confirmReturnMessage";
  return "cash_spent" in row && row.cash_spent != null ? "depositsReconciliation.undoCashMessage" : "depositsReconciliation.undoReturnMessage";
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

type ReturnRow = DepositRedemptionRow | DepositSentBackWireRow;
/** A row whose question is open: an outgoing movement, or a deposit that several bank lines may have paid. */
type AskedRow = ReturnRow | DepositReconciliationRow;

/** What a person says of the bank rows a movement may be: the page asks before it writes. */
type ReturnActions = {
  busy: boolean;
  /** `line` paid the deposit. */
  line: (row: DepositReconciliationRow, line: DepositReturnCreditRow) => void;
  refuseLine: (row: DepositReconciliationRow, line: DepositReturnCreditRow) => void;
  /** Taken in cash: `credit` is the cash deposit that is part of it, null when none is. */
  cash: (row: ReturnRow, credit: DepositReturnCreditRow | null) => void;
  /** One of several cash deposits is not part of it. */
  removeCash: (row: ReturnRow, credit: DepositReturnCreditRow) => void;
  confirm: (row: ReturnRow, credits: DepositReturnCreditRow[]) => void;
  undo: (row: ReturnRow) => void;
  refuse: (row: ReturnRow, credits: DepositReturnCreditRow[]) => void;
};

function lineText(r: { occurred_on: string; account_name: string; amount: number | null }, unit: DisplayUnit): string {
  return `${r.occurred_on} · ${r.account_name} · ${money(r.amount, unit)}`;
}

function Credit({ credit, unit, children }: { credit: DepositReturnCreditRow; unit: DisplayUnit; children?: ReactNode }) {
  return (
    <span className={styles.credit}>
      {lineText(credit, unit)}
      <span className={listStyles.sub}>{credit.description}</span>
      {children}
    </span>
  );
}

/** The credits an outgoing movement may be, each set with its buttons, and the ones a person confirmed. */
function ReturnAnswers({ row, intro, unit, actions }: { row: ReturnRow; intro: string; unit: DisplayUnit; actions: ReturnActions }) {
  const { t } = useTranslation();
  // Each deposit of a withdrawal taken in cash is one the person added, so one of several goes by itself.
  const removable = "taken_in_cash" in row && row.taken_in_cash && row.confirmed.length > 1;
  return (
    <>
      {row.offers.length > 0 ? <span className={listStyles.sub}>{intro}</span> : null}
      {row.offers.map((set) => (
        <span key={set.map((c) => c.movement_id).join("-")} className={styles.answer}>
          {set.map((c) => (
            <Credit key={c.movement_id} credit={c} unit={unit} />
          ))}
          <span className={styles.actions}>
            <Button variant="ghost" disabled={actions.busy} onClick={() => actions.confirm(row, set)}>
              {t("depositsReconciliation.confirmReturn")}
            </Button>
            <Button variant="ghost" disabled={actions.busy} onClick={() => actions.refuse(row, set)}>
              {t("depositsReconciliation.refuseReturn")}
            </Button>
          </span>
        </span>
      ))}
      {row.confirmed.length > 0 ? (
        <>
          <span className={listStyles.sub}>{t("depositsReconciliation.confirmedIntro")}</span>
          <span className={styles.answer}>
            {row.confirmed.map((c) => (
              <Credit key={c.movement_id} credit={c} unit={unit}>
                {removable ? (
                  <span className={styles.actions}>
                    <Button variant="ghost" disabled={actions.busy} onClick={() => actions.removeCash(row, c)}>
                      {t("depositsReconciliation.cashRemoveDeposit")}
                    </Button>
                  </span>
                ) : null}
              </Credit>
            ))}
            <span className={styles.actions}>
              <Button variant="ghost" disabled={actions.busy} onClick={() => actions.undo(row)}>
                {t(removable ? "depositsReconciliation.undoAll" : "depositsReconciliation.undoReturn")}
              </Button>
            </span>
          </span>
        </>
      ) : null}
    </>
  );
}

/** A cash deposit a person may say is part of a withdrawal, with its button. */
function CashDeposits({ row, credits, unit, actions }: { row: DepositRedemptionRow; credits: DepositReturnCreditRow[]; unit: DisplayUnit; actions: ReturnActions }) {
  const { t } = useTranslation();
  return credits.map((c) => (
    <span key={c.movement_id} className={styles.answer}>
      <Credit credit={c} unit={unit} />
      <span className={styles.actions}>
        <Button variant="ghost" disabled={actions.busy} onClick={() => actions.cash(row, c)}>
          {t("depositsReconciliation.cashDeposited")}
        </Button>
      </span>
    </span>
  ));
}

/**
 * «Taken in cash…»: the cash deposits near a withdrawal, those of a wider search the person asks for, and «it was spent». Of
 * one already answered so, another deposit. Opened by the person, never proposed.
 */
function CashChoices({ row, near, unit, actions }: { row: DepositRedemptionRow; near: DepositReturnCreditRow[]; unit: DisplayUnit; actions: ReturnActions }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [searching, setSearching] = useState(false);
  const search = useCashDepositSearch(row.movement_id, unit, open && searching);
  const waiting = searching && search.isPending;
  const listed = new Set(near.map((c) => c.movement_id));
  const further = search.data?.credits.filter((c) => !listed.has(c.movement_id));
  return (
    <span className={styles.answer}>
      <Button variant="ghost" aria-expanded={open} disabled={actions.busy} onClick={() => setOpen((o) => !o)}>
        {t(row.taken_in_cash ? "depositsReconciliation.cashAddDeposit" : "depositsReconciliation.cashAnswer")}
      </Button>
      {open ? (
        <>
          <span className={listStyles.sub}>{t(near.length > 0 ? "depositsReconciliation.cashExplain" : "depositsReconciliation.cashNoDeposits")}</span>
          <CashDeposits row={row} credits={near} unit={unit} actions={actions} />
          {search.data != null && further != null ? (
            <>
              <span className={listStyles.sub}>
                {t(further.length > 0 ? "depositsReconciliation.cashSearchFound" : "depositsReconciliation.cashSearchNone", { from: search.data.from, to: search.data.to })}
              </span>
              <CashDeposits row={row} credits={further} unit={search.data.unit} actions={actions} />
            </>
          ) : null}
          {search.error != null ? (
            <span className="error" role="alert">
              {search.error.message}
            </span>
          ) : null}
          <span className={styles.actions}>
            {search.data == null ? (
              <Button variant="ghost" aria-busy={waiting} disabled={actions.busy || waiting} onClick={() => (searching ? void search.refetch() : setSearching(true))}>
                {t("depositsReconciliation.cashSearch")}
              </Button>
            ) : null}
            {row.taken_in_cash ? null : (
              <Button variant="ghost" disabled={actions.busy} onClick={() => actions.cash(row, null)}>
                {t("depositsReconciliation.cashNotDeposited")}
              </Button>
            )}
          </span>
        </>
      ) : null}
    </span>
  );
}

/** A redemption's answers, and what a person may say, or said, of cash. */
function RedemptionAnswers({ row, unit, actions }: { row: DepositRedemptionRow; unit: DisplayUnit; actions: ReturnActions }) {
  const { t } = useTranslation();
  return (
    <>
      {row.cash_spent != null ? (
        <span className={listStyles.sub}>
          <Link to="/flows/expenses">{t("depositsReconciliation.cashSpent", { amount: money(row.cash_spent.amount, unit) })}</Link>
        </span>
      ) : null}
      <ReturnAnswers row={row} intro={t("depositsReconciliation.offersIntro")} unit={unit} actions={actions} />
      {row.cash_spent != null && row.confirmed.length === 0 ? (
        <span className={styles.actions}>
          <Button variant="ghost" disabled={actions.busy} onClick={() => actions.undo(row)}>
            {t("depositsReconciliation.undoReturn")}
          </Button>
        </span>
      ) : null}
      {row.cash_credits != null ? <CashChoices row={row} near={row.cash_credits} unit={unit} actions={actions} /> : null}
    </>
  );
}

/** The bank lines that may have paid a deposit, each with its buttons. */
function DepositLines({ row, unit, actions }: { row: DepositReconciliationRow; unit: DisplayUnit; actions: ReturnActions }) {
  const { t } = useTranslation();
  if (row.lines.length === 0) return null;
  return (
    <>
      <span className={listStyles.sub}>{t("depositsReconciliation.offersIntroDeposit")}</span>
      {row.lines.map((l) => (
        <span key={l.movement_id} className={styles.answer}>
          <span className={styles.credit}>
            {lineText(l, unit)}
            <span className={listStyles.sub}>{l.description}</span>
          </span>
          <span className={styles.actions}>
            <Button variant="ghost" disabled={actions.busy} onClick={() => actions.line(row, l)}>
              {t("depositsReconciliation.confirmReturn")}
            </Button>
            <Button variant="ghost" disabled={actions.busy} onClick={() => actions.refuseLine(row, l)}>
              {t("depositsReconciliation.refuseReturn")}
            </Button>
          </span>
        </span>
      ))}
    </>
  );
}

/** A deposit or a redemption: day, account with its category as a tag, the credits of a redemption, amount. */
function movementRow(r: DepositReconciliationRow | DepositRedemptionRow, unit: DisplayUnit, answers: ReactNode): ReactNode {
  return (
    <>
      <MonthRowDay ymd={r.occurred_on} />
      <span className={listStyles.account}>
        <Link to={`/account/${r.account_id}`}>{r.account_name}</Link>
        <span className={listStyles.chip}>{depositFlowCategoryLabel(r.category)}</span>
        {answers}
      </span>
      <span className={cn("mono", listStyles.num)}>{money(r.amount, unit)}</span>
    </>
  );
}

/**
 * One side's status sections, in the server's order: every status is a tile (title, count, total,
 * its months), an empty one reading zero, so the page keeps one layout from the placeholder on.
 */
function StatusSections<S extends DepositReconciliationStatus | DepositRedemptionStatus, R extends DepositReconciliationRow | DepositRedemptionRow>({
  idPrefix,
  sections,
  titleKeys,
  rowKey,
  answers,
  footer,
  unit,
  loading,
}: {
  idPrefix: string;
  sections: DepositReconciliationSection<S, R>[];
  titleKeys: Record<S, string>;
  rowKey: (row: R, index: number) => string | number;
  /** What a row lists under its account. */
  answers?: (row: R) => ReactNode;
  /** What a section shows under its rows. */
  footer?: (rows: R[]) => ReactNode;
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
            renderRow={(r) => movementRow(r, unit, answers?.(r))}
          />
          {footer?.(s.months.flatMap((m) => m.rows))}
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

/** Lines of a bank account, by month, with no totals: what the bank printed, and what a row lists under it. */
function BankLines<R extends DepositReturnCreditRow>({
  id,
  title,
  explain,
  block,
  answers,
  unit,
  loading,
  children,
}: {
  id: string;
  title: string;
  explain?: string;
  block: DepositUntotalledList<R>;
  answers?: (row: R) => ReactNode;
  unit: DisplayUnit;
  loading: boolean;
  children?: ReactNode;
}) {
  return (
    <PageGridTile id={id}>
      <ListHeading as="h3" title={title} count={block.count} loading={loading} />
      {explain ? <p className={cn("muted", styles.intro)}>{explain}</p> : null}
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
              {answers?.(r)}
            </span>
            <span className={cn("mono", listStyles.num)}>{money(r.amount, unit)}</span>
          </>
        )}
      />
      {children}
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
  const queryClient = useQueryClient();
  const outside = useOutsideDeposits();
  const [asked, setAsked] = useState<{ kind: AskedKind; row: AskedRow; credits: DepositReturnCreditRow[] } | null>(null);
  const answer = useMutation({
    mutationFn: ({ kind, row, credits }: { kind: AskedKind | "refuse" | "refuseLine"; row: AskedRow; credits: DepositReturnCreditRow[] }): Promise<unknown> => {
      if (kind === "line") {
        const [line] = credits;
        if (line == null) throw new Error("no bank line was chosen");
        return api.confirmDepositLine({ deposit_movement_id: row.movement_id, line_movement_id: line.movement_id });
      }
      if (kind === "refuseLine") return api.rejectMovementMirrors(credits.map((c) => ({ out_movement_id: c.movement_id, in_movement_id: row.movement_id })));
      if (kind === "undo") return api.undoCapitalReturn({ withdrawal_movement_id: row.movement_id });
      if (kind === "cash") return api.confirmCashWithdrawal({ withdrawal_movement_id: row.movement_id, credit_movement_id: credits[0]?.movement_id ?? null });
      if (kind === "removeCash") return Promise.all(credits.map((c) => api.removeCashDeposit({ withdrawal_movement_id: row.movement_id, credit_movement_id: c.movement_id })));
      if (kind === "refuse") return api.rejectMovementMirrors(credits.map((c) => ({ out_movement_id: row.movement_id, in_movement_id: c.movement_id })));
      return api.confirmCapitalReturn({ withdrawal_movement_id: row.movement_id, credit_movement_ids: credits.map((c) => c.movement_id) });
    },
    // A refused answer means the page is out of date: read it again either way.
    onSettled: () => {
      setAsked(null);
      void invalidateResources(queryClient, resources.everything());
    },
  });
  const err = error instanceof Error ? error.message : error ? t("common.loadFailed") : null;

  if (err) {
    return <p className="error">{err}</p>;
  }

  // The placeholder frame (headings, zero totals, no rows) only while there is nothing to show.
  const loading = !data || query.loading;
  const page = data ?? PLACEHOLDER;
  const unit = data?.unit ?? displayUnit;
  const { manual_assertions: manual, sent_back_wires: sentBack } = page;
  const actions: ReturnActions = {
    busy: answer.isPending,
    confirm: (row, credits) => setAsked({ kind: "confirm", row, credits }),
    cash: (row, credit) => setAsked({ kind: "cash", row, credits: credit == null ? [] : [credit] }),
    removeCash: (row, credit) => setAsked({ kind: "removeCash", row, credits: [credit] }),
    undo: (row) => setAsked({ kind: "undo", row, credits: row.confirmed }),
    refuse: (row, credits) => answer.mutate({ kind: "refuse", row, credits }),
    line: (row, line) => setAsked({ kind: "line", row, credits: [line] }),
    refuseLine: (row, line) => answer.mutate({ kind: "refuseLine", row, credits: [line] }),
  };
  const answersOf = (intro: string) => (r: ReturnRow) => <ReturnAnswers row={r} intro={intro} unit={unit} actions={actions} />;

  return (
    <>
      <h2 className="flow-section-title">{t("depositsReconciliation.title")}</h2>
      {answer.error ? (
        <p className="error" role="alert">
          {answer.error instanceof Error ? answer.error.message : String(answer.error)}
        </p>
      ) : null}

      {outside.error ? (
        <p className="error" role="alert">
          {outside.error.message}
        </p>
      ) : null}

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
          answers={(r) => (
            <>
              <DepositLines row={r} unit={unit} actions={actions} />
              <OutsideDepositAnswer movementId={r.movement_id} state={r.outside_deposit} control={outside} />
            </>
          )}
          footer={(rows) => <OutsideDepositsBar movementIds={rows.map((r) => r.movement_id)} control={outside} />}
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
          answers={(r) => <RedemptionAnswers row={r} unit={unit} actions={actions} />}
          unit={unit}
          loading={loading}
        />
      </div>

      <BankLines
        id="sent-back-wires"
        title={t("depositsReconciliation.sentBackTitle")}
        explain={t("depositsReconciliation.sentBackExplain")}
        block={sentBack.waiting}
        answers={answersOf(t("depositsReconciliation.offersIntroWire"))}
        unit={unit}
        loading={loading}
      />
      <BankLines
        id="sent-back-wires-confirmed"
        title={t("depositsReconciliation.sentBackConfirmedTitle")}
        block={sentBack.confirmed}
        answers={answersOf(t("depositsReconciliation.offersIntroWire"))}
        unit={unit}
        loading={loading}
      />
      <BankLines
        id="own-transfers"
        title={t("depositsReconciliation.ownTransfersTitle")}
        explain={t("depositsReconciliation.ownTransfersExplain")}
        block={page.own_transfers}
        unit={unit}
        loading={loading}
      >
        {page.own_transfers.count > 0 ? (
          <p className={cn("muted", styles.note)}>
            <Link to="/panel/mirror-pairs">{t("depositsReconciliation.openMirrors")}</Link>
          </p>
        ) : null}
      </BankLines>
      <BrokerLines block={page.broker_lines} unit={unit} loading={loading} />

      <ConfirmDialog
        open={asked != null}
        title={t(ASKED_TITLE[asked?.kind ?? "confirm"])}
        message={
          asked == null
            ? ""
            : t(askedMessage(asked.kind, asked.row, asked.credits.length), {
                out: lineText(asked.row, unit),
                credits: asked.credits.map((c) => lineText(c, unit)).join(" + "),
              })
        }
        confirmLabel={t(ASKED_CONFIRM[asked?.kind ?? "confirm"])}
        cancelLabel={t("depositsReconciliation.cancel")}
        confirmDisabled={answer.isPending}
        onConfirm={() => {
          if (asked != null) answer.mutate(asked);
        }}
        onCancel={() => setAsked(null)}
      />
    </>
  );
}
