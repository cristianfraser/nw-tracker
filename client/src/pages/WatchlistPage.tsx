import { Fragment, useEffect, useState } from "react";
import { formatWhen } from "../storedInstant";
import { Link } from "react-router-dom";
import { PageTitleRow } from "../components/layout/PageTitleRow";
import { PageGridTile } from "../components/layout/PageGridTile";
import { loadableClass } from "../components/ui/Loadable";
import { Table } from "../components/ui/Table";
import { useDisplayPreferences } from "../context/DisplayPreferencesContext";
import { formatPct } from "../format";
import { formatMarketValue, HeatCells, HeatHeadCells } from "../components/watchlist/heatGrid";
import { OffHoursMarked, offHoursPriceOf } from "../components/offHours/OffHoursMark";
import { useTranslation } from "../i18n";
import {
  useAddWatchlistTicker,
  useDeleteWatchlistRow,
  usePatchWatchlistMarquee,
  useHeldWatchlist,
  useWatchlistSymbolSearch,
} from "../queries/hooks";
import type { WatchlistRow, WatchlistSymbolSearchResult } from "../types";
import { Button, Combobox, CommandItem } from "@crfrsr/ui";
import type { DisplayUnit } from "../queries/keys";
import { DASHBOARD_PATH } from "../dashboardPath";
import { Tooltip } from "../components/ui/Tooltip";
import { LoadError } from "../components/ui/LoadError";

function symbolLabel(row: WatchlistRow, t: (key: string) => string): string {
  if (row.label_i18n_key) {
    const translated = t(row.label_i18n_key);
    if (translated !== row.label_i18n_key) return translated;
  }
  if (row.kind === "equity" && row.series_key) return row.series_key;
  return row.label;
}

/** Why an equity row has no (or a stale) price: its last Yahoo fetch failed. */
function FetchErrorNote({ error }: { error: NonNullable<WatchlistRow["fetch_error"]> }) {
  const { t } = useTranslation();
  const label = error.stage === "live" ? t("watchlist.fetchErrorLive") : t("watchlist.fetchErrorHistory");
  const detail = `${error.message} (${formatWhen(error.failed_at)})`;
  return (
    <Tooltip content={`${label}: ${detail}`}>
      <span className="watchlist-table__fetch-error" role="note">
        {label}
        {/* On a phone only the label shows (the pinned column stays narrow); the tooltip keeps it all. */}
        <span className="watchlist-table__fetch-error-detail">: {detail}</span>
      </span>
    </Tooltip>
  );
}

const SEARCH_DEBOUNCE_MS = 300;

/** The add box: Yahoo's matches for what is typed; picking one adds it (the server checks it again). */
function AddSymbolCombobox() {
  const { t } = useTranslation();
  const addTicker = useAddWatchlistTicker();
  const [search, setSearch] = useState("");
  const [debounced, setDebounced] = useState("");
  useEffect(() => {
    const id = setTimeout(() => setDebounced(search.trim()), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(id);
  }, [search]);
  const results = useWatchlistSymbolSearch(debounced);
  const options = debounced ? (results.data?.results ?? []) : [];
  const waiting = search.trim() !== debounced || results.isFetching; // convention-ok: search results follow the typed query

  const emptyMessage = !search.trim()
    ? t("watchlist.searchPrompt")
    : results.isError
      ? results.error instanceof Error
        ? results.error.message
        : t("watchlist.searchError")
      : t("watchlist.searchNoResults");

  return (
    <div className="watchlist-add-form">
      <Combobox<WatchlistSymbolSearchResult>
        options={options}
        filteredOptions={options}
        isLoading={waiting && search.trim().length > 0}
        searchValue={search}
        onSearchChange={setSearch}
        onSelect={(option) => {
          if (!option.on_watchlist) addTicker.mutate(option.symbol);
        }}
        trigger={
          <Button type="button" variant="outline" disabled={addTicker.isPending}>
            {addTicker.isPending ? t("watchlist.adding") : t("watchlist.addTickerLabel")}
          </Button>
        }
        placeholder={t("watchlist.searchPlaceholder")}
        emptyMessage={emptyMessage}
        loadingMessage={t("common.loading")}
        popoverWidth="26rem"
        estimateItemSize={44}
        renderOption={(option, _index, onSelect) => (
          <CommandItem
            value={option.symbol}
            onSelect={onSelect}
            disabled={option.on_watchlist}
            className="watchlist-symbol-option"
          >
            <span className="watchlist-symbol-option__symbol mono">{option.symbol}</span>
            <span className="watchlist-symbol-option__detail">
              <span className="watchlist-symbol-option__name">{option.name ?? "—"}</span>
              <span className="watchlist-symbol-option__meta muted">
                {[option.type, option.exchange].filter(Boolean).join(" · ")}
                {option.on_watchlist ? ` · ${t("watchlist.alreadyListed")}` : ""}
              </span>
            </span>
          </CommandItem>
        )}
      />
      {addTicker.isError ? (
        <p className="error" role="alert">
          {addTicker.error instanceof Error ? addTicker.error.message : t("watchlist.addError")}
        </p>
      ) : null}
    </div>
  );
}

function watchlistTr({
  row,
  unit,
  symbol,
  symbolClassName,
  marquee,
  actions,
  showActionsColumn,
}: {
  row: Pick<WatchlistRow, "value" | "value_currency" | "quoted" | "changes" | "price_session" | "price_traded_at"> & {
    fetch_error?: WatchlistRow["fetch_error"];
    kind?: WatchlistRow["kind"];
  };
  /** The unit the rows are in: the converted column's. */
  unit: DisplayUnit;
  symbol: string;
  symbolClassName?: string;
  marquee?: React.ReactNode;
  actions?: React.ReactNode;
  showActionsColumn?: boolean;
}) {
  const changes = row.changes;
  const quoted = {
    kind: row.kind,
    value: row.quoted?.value ?? null,
    value_currency: row.quoted?.currency ?? "none",
  };
  // A rate or an index in another unit is not converted: it has no price in this one.
  const converted = row.value_currency === unit ? row.value : null;
  return (
    <tr
      data-sort-symbol={symbol}
      data-sort-price={quoted.value ?? ""}
      data-sort-converted={converted ?? ""}
      data-sort-day={changes?.day_pct ?? ""}
      data-sort-week={changes?.week_pct ?? ""}
      data-sort-mtd={changes?.mtd_pct ?? ""}
      data-sort-mom={changes?.mom_pct ?? ""}
      data-sort-ytd={changes?.ytd_pct ?? ""}
      data-sort-yoy={changes?.yoy_pct ?? ""}
      data-sort-y3={changes?.y3_pct ?? ""}
      data-sort-y5={changes?.y5_pct ?? ""}
      data-sort-y10={changes?.y10_pct ?? ""}
    >
      <td className="watchlist-table__marquee">{marquee ?? null}</td>
      <td className={symbolClassName ?? "watchlist-table__symbol mono"}>
        <span className="watchlist-table__symbol-text">
          {symbol}
          {row.fetch_error ? <FetchErrorNote error={row.fetch_error} /> : null}
        </span>
      </td>
      <td className="watchlist-table__price mono">
        <OffHoursMarked price={offHoursPriceOf(row)} placement="gutter" size={11}>
          <span>{formatMarketValue(quoted)}</span>
        </OffHoursMarked>
      </td>
      <td className="watchlist-table__price watchlist-table__price--converted mono">
        {formatMarketValue({ kind: row.kind, value: converted, value_currency: unit })}
      </td>
      <HeatCells changes={changes} />
      {showActionsColumn ? <td className="watchlist-table__actions">{actions ?? null}</td> : null}
    </tr>
  );
}

function WatchlistTable({
  rows,
  unit,
  showActions,
  expandCompositeHoldings,
  loading,
}: {
  rows: WatchlistRow[];
  unit: DisplayUnit;
  showActions?: boolean;
  expandCompositeHoldings?: boolean;
  loading?: boolean;
}) {
  const { t } = useTranslation();
  const patchMarquee = usePatchWatchlistMarquee();
  const deleteRow = useDeleteWatchlistRow();

  // Loading with no rows yet keeps the header and says nothing: the empty copy is for a loaded list.
  if (rows.length === 0 && !loading) {
    return <p className="muted">{showActions ? t("watchlist.emptyManual") : t("watchlist.emptyApp")}</p>;
  }

  return (
    <Table
      tableClassName="watchlist-table"
      // The one table allowed to scroll inside its own box: on a phone the heat grid keeps its
      // nine windows on one line and scrolls under a pinned symbol (client-ui «UI tables»).
      wrapClassName={loadableClass(loading, "watchlist-table-wrap")}
      header={
        <thead>
          <tr>
            <Tooltip content={t("watchlist.marqueeAria")}>
              <th className="watchlist-table__marquee">
                <span className="visually-hidden">{t("watchlist.colMarquee")}</span>
              </th>
            </Tooltip>
            <th className="watchlist-table__symbol" data-sort-key="symbol" data-sort-type="string">
              {t("watchlist.colSymbol")}
            </th>
            <th className="watchlist-table__price" data-sort-key="price" data-sort-type="number">
              {t("watchlist.colPrice")}
            </th>
            <th
              className="watchlist-table__price watchlist-table__price--converted"
              data-sort-key="converted"
              data-sort-type="number"
            >
              {t("watchlist.colPriceIn", { unit: unit.toUpperCase() })}
            </th>
            <HeatHeadCells sortable />
            {showActions ? (
              <th className="watchlist-table__actions">
                <span className="visually-hidden">{t("watchlist.colActions")}</span>
              </th>
            ) : null}
          </tr>
        </thead>
      }
    >
      {rows.map((row) => (
        <Fragment key={row.id}>
          {watchlistTr({
            row,
            unit,
            symbol: symbolLabel(row, t),
            showActionsColumn: showActions,
            actions: showActions ? (
              <Tooltip content={t("watchlist.removeTicker")}>
                <Button
                  variant="ghost"
                  size="icon"
                  className="watchlist-table__remove"
                  disabled={deleteRow.isPending}
                  aria-label={t("watchlist.removeTicker")}
                  onClick={() => deleteRow.mutate(row.id)}
                >
                  ✕
                </Button>
              </Tooltip>
            ) : undefined,
            marquee: (
              <label style={{ display: "inline-flex", alignItems: "center" }}>
                <input
                  type="checkbox"
                  checked={row.show_in_marquee === 1}
                  disabled={patchMarquee.isPending}
                  aria-label={t("watchlist.marqueeAria")}
                  onChange={(e) =>
                    patchMarquee.mutate({
                      id: row.id,
                      show_in_marquee: e.target.checked ? 1 : 0,
                    })
                  }
                />
              </label>
            ),
          })}
          {expandCompositeHoldings && row.kind === "composite" && row.composite_holdings?.length
            ? row.composite_holdings.map((holding) => {
                const weightPct = formatPct(holding.weight * 100, 1);
                return (
                  <Fragment key={`${row.id}-${holding.ticker}`}>
                    {watchlistTr({
                      row: holding,
                      unit,
                      symbol: `${holding.ticker} · ${weightPct}`,
                      symbolClassName: "watchlist-table__symbol watchlist-table__symbol--sub mono",
                      showActionsColumn: showActions,
                    })}
                  </Fragment>
                );
              })
            : null}
        </Fragment>
      ))}
    </Table>
  );
}

export function WatchlistPage() {
  const { t } = useTranslation();
  // Prices and changes follow the CLP/USD toggle (converted server-side, unit in the query key).
  const { displayUnit } = useDisplayPreferences();
  // Held across a unit switch: the other unit's rows, dimmed, in their own unit, while this unit's load.
  const { data, loading, error } = useHeldWatchlist("watchlist", displayUnit);
  // The rows' own unit, which during a switch is still the one before.
  const rowsUnit = data?.unit ?? displayUnit;
  if (error) {
    return (
      <main>
        <PageTitleRow title={t("watchlist.pageTitle")} />
        <p className="muted">
          <Link to={DASHBOARD_PATH}>
            <span aria-hidden="true" data-arrow="">
              ←{" "}
            </span>
            {t("common.backToDashboard")}
          </Link>
        </p>
        <LoadError error={error} line={error instanceof Error ? error.message : String(error)} />
      </main>
    );
  }

  return (
    <main>
      <PageTitleRow title={t("watchlist.pageTitle")} />
      <p className="muted">
        <Link to={DASHBOARD_PATH}>
          <span aria-hidden="true" data-arrow="">
            ←{" "}
          </span>
          {t("common.backToDashboard")}
        </Link>
      </p>

      <PageGridTile id="app">
        <h2>{t("watchlist.appSectionTitle")}</h2>
        <WatchlistTable rows={data?.app ?? []} unit={rowsUnit} expandCompositeHoldings loading={loading} />
      </PageGridTile>

      <PageGridTile id="manual">
        <h2>{t("watchlist.manualSectionTitle")}</h2>
        <AddSymbolCombobox />
        <WatchlistTable rows={data?.manual ?? []} unit={rowsUnit} showActions loading={loading} />
      </PageGridTile>
    </main>
  );
}
