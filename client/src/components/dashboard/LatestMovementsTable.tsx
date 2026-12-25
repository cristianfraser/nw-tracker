import { memo, startTransition, useDeferredValue, useEffect, useEffectEvent, useMemo, useRef, useState, type ReactNode, type RefObject, useCallback, useSyncExternalStore } from "react";
import { HeadingLink } from "../ui/HeadingLink";
import { flowTypeNameText, shownNameText, useTranslation } from "../../i18n";
import { Link } from "react-router-dom";
import { formatGroupedDecimal, formatInstrumentUnits, formatMoney, formatUnitsShort } from "../../format";
import { RowFacts } from "../ui/OpenRows";
import type {
  CcExpenseBigGroupDto,
  CcExpenseCategoryDto,
  LatestCardPayment,
  LatestIncomeMovement,
  LatestLedgerMovement,
  LatestMovementsResponse,
} from "../../types";
import { PageGridTile } from "../layout/PageGridTile";
import {
  CreditCardExpenseLinesTable,
  ExpenseListStaticRow,
  MoneyAmount,
  expenseListVendorClassName,
  lineAmountText,
  useLinesUnit,
  type ExpenseListItem,
  type ExpenseRowFlow,
} from "../credit-card/CreditCardExpenseLinesTable";
import { ExpenseOriginIcon } from "../credit-card/ExpenseOriginIcon";
import { ExpenseVendorLabel } from "../credit-card/ExpenseVendorLabel";
import { PillPicker } from "../ui/PillPicker";
import { useDisplayPreferences } from "../../context/DisplayPreferencesContext";
import { useQueryClient } from "@tanstack/react-query";
import type { DashboardBundle } from "../../queries/fetchers";
import { fetchedAt } from "../../queries/heldUnitPayload";
import { arrivalsAreNews } from "../../rowArrivalAnimation";
import { playUiSound, useUiSoundScheme } from "../../uiSounds";
import { queryKeys } from "../../queries/keys";
import styles from "./LatestMovementsTable.module.css";

/** Rows the list draws first; the rest of the bundle's window is drawn once the list is scrolled near its end. */
const LATEST_MOVEMENTS_FIRST = 15;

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
 * A ledger movement no other row shows (a trade, a dividend, a pension credit, a transfer between
 * own accounts, a conversion): the account it moved on, its type as a pill, «from → to» for a
 * transfer, the amount in its own currency with the units it moved; its note is in the ⋯ panel.
 */
export function LedgerMovementRow({ on, movement, flow }: { on: string; movement: LatestLedgerMovement; flow: ExpenseRowFlow }) {
  const { t } = useTranslation();
  const unit = useLinesUnit();
  const accounts = movement.from ? `${movement.from.name} → ${movement.to.name}` : movement.to.name;
  const units = movement.units_delta != null ? formatUnitsShort(movement.units_delta) : null;
  return (
    <ExpenseListStaticRow
      origin={
        <ExpenseOriginIcon
          origin={{ kind: "checking", account_name: (movement.from ?? movement.to).name, card_last4: null, additional: false }}
        />
      }
      date={on}
      pills={
        <PillPicker
          readOnly
          value={{ key: movement.flow_type, label: flowTypeNameText(movement.flow_type_name) }}
          emptyLabel=""
          options={[]}
          onSelect={() => undefined}
          onClear={() => undefined}
          clearLabel=""
          ariaLabel=""
        />
      }
      vendor={
        <ExpenseVendorLabel
          source={{ name: { kind: "text", text: accounts } }}
          note={null}
          className={expenseListVendorClassName}
        />
      }
      amount={
        <>
          <MoneyAmount money={movement} direction={flow.direction} />
          {units ? <sup className={styles.units}>{units}</sup> : null}
        </>
      }
      flow={flow}
      moreAriaLabel={t("expenses.creditCard.lineRow.moreAria", { merchant: accounts })}
      copy={[
        on,
        accounts,
        lineAmountText(movement, unit, flow.direction),
        flowTypeNameText(movement.flow_type_name),
        units,
      ]}
      panel={<LedgerMovementPanel movement={movement} />}
    />
  );
}

/**
 * A ledger movement's details, as the server states them: each account (a link to its page) with
 * the leg it moved, a conversion's rate, the units in full and the price per unit, its note, the
 * bank's own text behind it, and the movement's id.
 */
export function LedgerMovementPanel({ movement }: { movement: LatestLedgerMovement }) {
  const { t } = useTranslation();
  const leg = (account: LatestLedgerMovement["to"], money: { value: number; currency: string }) => (
    <>
      <Link to={`/account/${account.id}`}>{account.name}</Link>
      {" \u00b7 "}
      <span className="mono">{formatMoney(money)}</span>
    </>
  );
  const facts: [string, ReactNode][] = movement.from
    ? [
        [t("dashboard.latestMovements.movementPanel.from"), leg(movement.from, movement.amount)],
        [t("dashboard.latestMovements.movementPanel.to"), leg(movement.to, movement.counter_amount ?? movement.amount)],
      ]
    : [[t("dashboard.latestMovements.movementPanel.account"), leg(movement.to, movement.amount)]];
  if (movement.rate) {
    facts.push([
      t("dashboard.latestMovements.movementPanel.rate"),
      t("dashboard.latestMovements.movementPanel.rateValue", {
        base: movement.rate.base.toUpperCase(),
        quote: movement.rate.quote.toUpperCase(),
        rate: formatGroupedDecimal(movement.rate.rate, 2, 4),
      }),
    ]);
  }
  if (movement.units_delta != null) {
    facts.push([t("dashboard.latestMovements.movementPanel.units"), formatInstrumentUnits(movement.units_delta, "coin")]);
  }
  if (movement.counter_units_delta != null) {
    facts.push([
      t("dashboard.latestMovements.movementPanel.unitsReceived"),
      formatInstrumentUnits(movement.counter_units_delta, "coin"),
    ]);
  }
  if (movement.unit_price) {
    facts.push([t("dashboard.latestMovements.movementPanel.unitPrice"), formatMoney(movement.unit_price, { digits: 2 })]);
  }
  if (movement.name) {
    facts.push([t("dashboard.latestMovements.movementPanel.note"), shownNameText(movement.name)]);
  }
  if (movement.name_detail?.bank_text) {
    facts.push([t("dashboard.latestMovements.movementPanel.bankText"), movement.name_detail.bank_text]);
  }
  facts.push([t("dashboard.latestMovements.movementPanel.movement"), `#${movement.movement_id}`]);
  return <RowFacts facts={facts} />;
}

/**
 * A card payment, once: «Pago Lider ·6666 · desde Santander ·1111» / «… · desde Cuenta corriente»,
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
      copy={
        unit == null
          ? undefined
          : [on, name, lineAmountText(payment, unit, flow.direction), t("dashboard.latestMovements.cardPaymentPill")]
      }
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
 * lists them (`latest_movements` of the page bundle, beside «Upcoming» and the strip, so the three
 * always show one state of the data). Expense rows are the Expenses page's own row
 * (`CreditCardExpenseLinesTable`: category and big-group pills, note, linked details) dated by the
 * movement's day; income rows share its grid. The list draws 15 rows, and the rest of the bundle's
 * window (100) once only 5 rows are left below what is in view (the heading links to the Expenses
 * page). With `maxRows` (the phone) it draws that many rows, no scroll box and no growing, so the tiles after it come soon.
 *
 * `data` is the bundle's block as the page shows it (held across a unit switch, in `unit`, the
 * unit it was requested in); `loading` dims it, `error` is the bundle's load error.
 *
 * Memoized: the dashboard page re-renders on every price move, this tile only on its own data.
 */
export const LatestMovementsTable = memo(function LatestMovementsTable({
  data: bundleData,
  unit: bundleUnit,
  loading: bundleLoading,
  error,
  maxRows,
}: {
  data: LatestMovementsResponse | null;
  unit: string | null;
  loading: boolean;
  error: unknown;
  /** Draw only this many rows, then a «more» link to the Expenses page (the phone). */
  maxRows?: number;
}) {
  const { t } = useTranslation();
  const preferences = useDisplayPreferences();
  // How many of the window's rows are drawn (the order is prefix-stable, so the first rows are the
  // ones on screen and nothing moves when more are drawn).
  const [drawnRows, setDrawnRows] = useState(LATEST_MOVEMENTS_FIRST);
  // Drawn from a deferred copy: a new bundle lands in a synchronous store update, and up to 100
  // rich rows built that way would be one long render that stops a scroll in the middle. Deferred,
  // React builds the new rows in slices between frames and keeps the rows on screen meanwhile;
  // everything below reads one snapshot, so the rows and their unit never part.
  const queryClient = useQueryClient();
  // Nothing is watched while nothing can be heard.
  const hearsArrivals = useUiSoundScheme() !== "none" && preferences.uiSounds;
  // When the rows given were last fetched, an unchanged answer included; 0 while they are not the
  // cache's own (held from before, or the answer is in the cache and not yet here).
  const bundleFetchedAt = useSyncExternalStore(
    useCallback(
      (changed: () => void) => (hearsArrivals ? queryClient.getQueryCache().subscribe(changed) : () => {}),
      [queryClient, hearsArrivals]
    ),
    () => {
      if (!hearsArrivals || bundleUnit == null) return 0;
      const key = queryKeys.dashboard(bundleUnit);
      return queryClient.getQueryData<DashboardBundle>(key)?.latestMovements === bundleData ? fetchedAt(queryClient, key) : 0;
    }
  );
  const shown = useDeferredValue(
    useMemo(
      () => ({ data: bundleData, unit: bundleUnit, loading: bundleLoading, fetchedAt: bundleFetchedAt }),
      [bundleData, bundleUnit, bundleLoading, bundleFetchedAt]
    )
  );
  // New rows are heard against the list committed before them: the table's effect runs before this one.
  const [mountedAt] = useState(() => Date.now());
  const comparedFetchedAt = useRef(shown.fetchedAt);
  useEffect(() => {
    if (shown.fetchedAt > 0) comparedFetchedAt.current = shown.fetchedAt;
  }, [shown]);
  const data = shown.data;
  const windowRows = data?.rows;
  const rowCap = maxRows ?? drawnRows;
  const rows = useMemo(() => (windowRows ?? []).slice(0, rowCap), [windowRows, rowCap]);
  const unit = shown.unit;
  const loading = data == null || shown.loading;
  const loadError = data == null ? error : null;
  // Rows of the window not drawn yet.
  const moreToDraw = maxRows == null && (windowRows?.length ?? 0) > drawnRows;
  const listRef = useRef<HTMLDivElement>(null);
  useGrowWhenNearEnd(listRef, `${rows.length}:${moreToDraw}`, moreToDraw, () => {
    // A transition, like the deferred data above: the rows are drawn in slices between frames, so
    // the scroll that reached the end keeps going while they are built.
    startTransition(() => setDrawnRows(windowRows?.length ?? LATEST_MOVEMENTS_FIRST));
  });

  // The rows are built once per shown snapshot (and display preferences, below): the store update that delivers a new window
  // re-renders this tile before the deferred render does, and that pass must not rebuild the rows
  // on screen (it is the part of a window landing that a scroll cannot get past).
  const items = useMemo((): ExpenseListItem[] => rows.map((r): ExpenseListItem => {
    const flow: ExpenseRowFlow = { direction: r.direction, credit_kind: r.credit_kind, pays_debt: r.pays_debt, neutral_tone: r.neutral_tone };
    if (r.kind === "movement") {
      return { kind: "custom", key: r.movement.key, arrivalKey: r.arrival_key, node: <LedgerMovementRow on={r.on} movement={r.movement} flow={flow} /> };
    }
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
        loadingRows={maxRows ?? 0}
        unit={unit}
        animateArrivals
        onRowsArrived={() => {
          if (arrivalsAreNews(comparedFetchedAt.current, mountedAt)) playUiSound("rows-arrived");
        }}
      />
    ),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- preferences: the rows format at render (no cached format).
    [items, data, loading, maxRows, unit, t, preferences]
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
        <div className={maxRows == null ? "dashboard-rail-fill__scroll" : undefined} ref={listRef}>
          {list}
          {moreToDraw ? (
            // Room for the rows still to come, so a scroll reaching the end of the list keeps
            // going while they are drawn.
            <div className={styles.pending} aria-hidden="true" />
          ) : null}
        </div>
      )}
    </PageGridTile>
  );
});
