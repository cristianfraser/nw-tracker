import { memo, startTransition, useDeferredValue, useEffect, useEffectEvent, useMemo, useRef, useState, type RefObject } from "react";
import { Link } from "react-router-dom";
import { HeadingLink } from "../ui/HeadingLink";
import { useTranslation } from "../../i18n";
import { useHeldLatestMovements } from "../../queries/hooks";
import { useWhenAppSettled } from "../../queries/useWhenAppSettled";
import type { CcExpenseBigGroupDto, CcExpenseCategoryDto, LatestCardPayment, LatestIncomeMovement } from "../../types";
import { PageGridTile } from "../layout/PageGridTile";
import {
  CreditCardExpenseLinesTable,
  ExpenseListStaticRow,
  MoneyAmount,
  expenseListVendorClassName,
  type ExpenseListItem,
  type ExpenseRowFlow,
} from "../credit-card/CreditCardExpenseLinesTable";
import { ExpenseOriginIcon } from "../credit-card/ExpenseOriginIcon";
import { ExpenseVendorLabel } from "../credit-card/ExpenseVendorLabel";
import { PillPicker } from "../ui/PillPicker";
import { useDisplayPreferences } from "../../context/DisplayPreferencesContext";
import styles from "./LatestMovementsTable.module.css";

/**
 * Rows the list shows first, and the whole list (the server's window): fetched in the background
 * once the page has loaded, shown once the list is scrolled near its end.
 */
const LATEST_MOVEMENTS_FIRST = 15;
const LATEST_MOVEMENTS_MAX = 100;

/** The list grows once only this many of its rows are left below what is in view. */
const ROWS_LEFT_BEFORE_GROWING = 5;

/** An income credit drawn in the expense rows' grid: origin, date, its kind as a pill, the payer, the pesos. */
function IncomeMovementRow({ on, income, flow }: { on: string; income: LatestIncomeMovement; flow: ExpenseRowFlow }) {
  const { t } = useTranslation();
  return (
    <ExpenseListStaticRow
      origin={
        <ExpenseOriginIcon
          origin={{
            kind: income.source === "checking" ? "checking" : "manual",
            account_name: income.account_label,
            card_last4: null,
            additional: false,
          }}
        />
      }
      date={on}
      pills={
        <PillPicker
          readOnly
          value={income.income_kind ? { key: income.income_kind, label: t(`income.chart.${income.income_kind}`) } : null}
          emptyLabel={t("income.chart.other")}
          options={[]}
          onSelect={() => undefined}
          onClear={() => undefined}
          clearLabel=""
          ariaLabel=""
        />
      }
      vendor={
        <ExpenseVendorLabel
          // The server's name for the credit («Transf. de <payer>»), the bank's description in the ⓘ card.
          source={{
            name: income.name,
            name_detail: income.name_detail,
            link_label: income.link_label,
            transfer_counterparty: income.transfer_counterparty,
          }}
          note={null}
          className={expenseListVendorClassName}
        />
      }
      amount={<MoneyAmount money={income} direction={flow.direction} />}
      flow={flow}
    />
  );
}

/**
 * A card payment, once: «Pago Lider ·0101 · desde Santander ·0781» / «… · desde Cuenta corriente»,
 * its amount in its own currency, and in its ⋯ panel the evidence lines (the PAGO on the card paid,
 * the paying charge or plan) with their own category and note controls.
 */
function CardPaymentRow({
  on,
  payment,
  flow,
  categories,
  bigGroups,
  unit,
}: {
  on: string;
  payment: LatestCardPayment;
  flow: ExpenseRowFlow;
  categories: readonly CcExpenseCategoryDto[];
  bigGroups: readonly CcExpenseBigGroupDto[];
  /** The unit the panel's payload was requested in. */
  unit: string | null;
}) {
  const { t } = useTranslation();
  const from =
    payment.from.kind === "card"
      ? t("dashboard.latestMovements.fromCard", { brand: payment.from.card_brand, last4: payment.from.card_last4 })
      : payment.from.account_name;
  const name = t("dashboard.latestMovements.cardPayment", {
    brand: payment.to.card_brand,
    last4: payment.to.card_last4,
    from,
  });
  return (
    <ExpenseListStaticRow
      origin={
        <ExpenseOriginIcon
          origin={{
            kind: payment.from.kind === "card" ? "card" : "checking",
            account_name: payment.from.kind === "account" ? payment.from.account_name : null,
            card_last4: payment.from.kind === "card" ? payment.from.card_last4 : null,
            additional: false,
          }}
        />
      }
      date={on}
      pills={
        <PillPicker
          readOnly
          value={{ key: "card_payment", label: t("dashboard.latestMovements.cardPaymentPill") }}
          emptyLabel=""
          options={[]}
          onSelect={() => undefined}
          onClear={() => undefined}
          clearLabel=""
          ariaLabel=""
        />
      }
      vendor={<ExpenseVendorLabel source={{ name: { kind: "text", text: name } }} note={null} className={expenseListVendorClassName} />}
      amount={<MoneyAmount money={payment} direction={flow.direction} />}
      flow={flow}
      moreAriaLabel={t("expenses.creditCard.lineRow.moreAria", { merchant: name })}
      panel={
        payment.lines.length > 0 ? (
          <CreditCardExpenseLinesTable
            lines={payment.lines}
            unit={unit}
            categories={categories}
            bigGroups={bigGroups}
            showBigGroupControls
            enableCheckingNotes
            hideHeader
            emptyLabel=""
          />
        ) : null
      }
    />
  );
}

/**
 * Calls `onVisible` once the row `ROWS_LEFT_BEFORE_GROWING` from the end of `listRef`'s list comes
 * into view — inside the rail's scroll box or the page, whichever scrolls (an observer on the
 * viewport sees through the clipping of the scroll box). `watchKey` changes whenever the rows or
 * the chance to grow change: an observer reports only changes, so a row still in view after the
 * list grew would never ask again.
 */
function useGrowWhenNearEnd(listRef: RefObject<HTMLDivElement | null>, watchKey: string, enabled: boolean, onVisible: () => void) {
  const grow = useEffectEvent(onVisible);
  useEffect(() => {
    const rows = listRef.current?.querySelector('[role="list"]')?.children;
    if (!enabled || !rows || rows.length === 0) return;
    const target = rows[Math.max(0, rows.length - ROWS_LEFT_BEFORE_GROWING)]!;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) grow();
    });
    observer.observe(target);
    return () => observer.disconnect();
  }, [listRef, watchKey, enabled]);
}

/**
 * Home «Últimos movimientos»: the newest expense lines across every source (card, checking,
 * manual, payroll) and the income credits, interleaved by the day they happened, as the server
 * lists them (`GET /api/dashboard/latest-movements`). Expense rows are the Expenses page's own row
 * (`CreditCardExpenseLinesTable`: category and big-group pills, note, linked details) dated by the
 * movement's day; income rows share its grid. The list shows 15 rows; once the page has loaded it
 * fetches the server's whole window of 100 in the background, and shows them once only 5 rows are
 * left below what is in view (a scroll that gets there first asks for them itself), with room
 * reserved under the rows meanwhile; then it ends on a link to the Expenses page.
 */
/** Memoized: the dashboard page re-renders on every price move, this tile only on its own data. */
export const LatestMovementsTable = memo(function LatestMovementsTable() {
  const { t } = useTranslation();
  const preferences = useDisplayPreferences();
  const { displayUnit } = preferences;
  // The window asked of the server, and how many of its rows are drawn: the whole window arrives
  // ahead of the scroll that shows it (the order is prefix-stable, so its first rows are the ones
  // on screen and nothing moves when it lands).
  const [limit, setLimit] = useState(LATEST_MOVEMENTS_FIRST);
  const [drawnRows, setDrawnRows] = useState(LATEST_MOVEMENTS_FIRST);
  // The longer window failed to load: back to the first rows, which stay on screen, and no
  // further growing until the panel mounts again (each try would fail the same way).
  const [growFailed, setGrowFailed] = useState(false);
  // The background fetch of the whole window ran (and failed): it is not tried again; a scroll
  // reaching the end still asks for the rows itself.
  const [prefetchFailed, setPrefetchFailed] = useState(false);
  // Held across a unit switch, in the unit it was requested in (`query.unit`: the payload has none),
  // and across a longer window, which shows the shorter one's rows until it lands.
  const query = useHeldLatestMovements("home.latestMovements", limit, displayUnit);
  // Drawn from a deferred copy: the query hands its data over in a synchronous store update, and a
  // window of 100 rich rows landing that way would be one long render that stops a scroll in the
  // middle. Deferred, React builds the new rows in slices between frames and keeps the rows on
  // screen meanwhile; everything below reads one snapshot, so the rows and their unit never part.
  const shown = useDeferredValue(
    useMemo(
      () => ({ data: query.data, unit: query.unit, held: query.held, loading: query.loading }),
      [query.data, query.unit, query.held, query.loading]
    )
  );
  const data = shown.data;
  const windowRows = data?.rows;
  const rows = useMemo(() => (windowRows ?? []).slice(0, drawnRows), [windowRows, drawnRows]);
  // The payload names no unit: the one it was requested in.
  const unit = shown.unit ?? null;
  // Dimmed while nothing is shown or the rows are another unit's; a longer window loading below
  // the rows on screen dims nothing.
  const loading = data == null || (shown.loading && shown.unit !== displayUnit);
  if (query.error != null && limit !== LATEST_MOVEMENTS_FIRST) {
    // Adjusting state while rendering: the first window's cached rows show again at once.
    setLimit(LATEST_MOVEMENTS_FIRST);
    if (drawnRows === LATEST_MOVEMENTS_FIRST) setPrefetchFailed(true);
    else {
      setDrawnRows(LATEST_MOVEMENTS_FIRST);
      setGrowFailed(true);
    }
  }
  const loadError = limit === LATEST_MOVEMENTS_FIRST ? query.error : null;
  // More rows follow: fetched and not drawn yet, or still on the server.
  const moreToLoad = data != null && !growFailed && ((windowRows?.length ?? 0) > drawnRows || data.has_more);
  const canGrow = moreToLoad && drawnRows < LATEST_MOVEMENTS_MAX;
  const listRef = useRef<HTMLDivElement>(null);
  useGrowWhenNearEnd(listRef, `${rows.length}:${canGrow}`, canGrow, () => {
    // A transition, like the deferred data above: the rows already fetched are drawn in slices
    // between frames, so the scroll that reached the end keeps going while they are built.
    startTransition(() => setDrawnRows(LATEST_MOVEMENTS_MAX));
    setLimit(LATEST_MOVEMENTS_MAX);
  });
  // Once the page has loaded, the whole window is fetched in the background (never during the
  // page's own requests): the rows a scroll reaches are then on hand, not a request away.
  useWhenAppSettled(limit === LATEST_MOVEMENTS_FIRST && !prefetchFailed && !growFailed && data?.has_more === true && !shown.held, () =>
    setLimit(LATEST_MOVEMENTS_MAX)
  );

  // The rows are built once per shown snapshot (and display preferences, below): the store update that delivers a new window
  // re-renders this tile before the deferred render does, and that pass must not rebuild the rows
  // on screen (it is the part of a window landing that a scroll cannot get past).
  const items = useMemo((): ExpenseListItem[] => rows.map((r) => {
    const flow: ExpenseRowFlow = { direction: r.direction, credit_kind: r.credit_kind, pays_debt: r.pays_debt };
    if (r.kind === "expense") return { kind: "expense", on: r.on, line: r.line, flow, arrivalKey: r.arrival_key };
    if (r.kind === "income") {
      return { kind: "custom", key: r.income.key, arrivalKey: r.arrival_key, node: <IncomeMovementRow on={r.on} income={r.income} flow={flow} /> };
    }
    return {
      kind: "custom",
      key: r.payment.key,
      arrivalKey: r.arrival_key,
      node: (
        <CardPaymentRow
          on={r.on}
          payment={r.payment}
          flow={flow}
          categories={data?.categories ?? []}
          bigGroups={data?.big_groups ?? []}
          unit={unit}
        />
      ),
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- preferences: the income and payment rows built here format at render.
  }), [rows, data, unit, preferences]);
  // `preferences` stands for what the rows format with (language, number format, chart style): a
  // change of any of them is a new context value, so the list is drawn again.
  const list = useMemo(
    () => (
      <CreditCardExpenseLinesTable
        items={items}
        categories={data?.categories ?? []}
        bigGroups={data?.big_groups ?? []}
        showBigGroupControls
        enableCheckingNotes
        hideHeader
        emptyLabel={t("dashboard.latestMovements.empty")}
        loading={loading}
        unit={unit}
        animateArrivals
      />
    ),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- preferences: the rows format at render (no cached format).
    [items, data, loading, unit, t, preferences]
  );

  return (
    <PageGridTile id="latest-movements" className="dashboard-rail-fill">
      <h2>
        <HeadingLink to="/flows/expenses">{t("dashboard.latestMovements.title")}</HeadingLink>
      </h2>
      {loadError ? (
        <p className="error">
          {loadError instanceof Error ? loadError.message : t("common.loadFailedTables")}
        </p>
      ) : (
        <div className="dashboard-rail-fill__scroll" ref={listRef}>
          {list}
          {moreToLoad ? (
            // Room for the rows still to come, so a scroll reaching the end of the list keeps
            // going while they load.
            <div className={styles.pending} aria-hidden="true" />
          ) : rows.length > 0 && !loading ? (
            <p className={`muted ${styles.end}`}>
              <Link to="/flows/expenses" className="text-link">
                {t("dashboard.latestMovements.seeAll")}
              </Link>
            </p>
          ) : null}
        </div>
      )}
    </PageGridTile>
  );
});
